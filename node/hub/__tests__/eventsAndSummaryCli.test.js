'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createHubServer } = require('../src/server/hubServer');
const { PROTOCOL_VERSION } = require('../src/protocol/constants');
const { createResumeState } = require('../src/cli/diagnoseResumeToken');
const { resolveDiagnoseTarget } = require('../src/cli/diagnoseTargetResolver');
const { projectContextEvent } = require('../src/storage/contextSelector');
const { extractStructuredSummary } = require('../src/protocol/eventSummary');

const BIN = path.join(__dirname, '../../../bin/debug-toolkit.js');
const APP_ID = 'com.example.vehicle';

function runCli(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    delete env.NODE_OPTIONS;
    delete env.JEST_WORKER_ID;
    const child = spawn(process.execPath, [BIN, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function sendJson(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

describe('diagnose meta matching and multi-hit selection', () => {
  const nowMs = Date.parse('2026-12-15T03:20:00.000Z');
  const obs = {
    matchedEventCount: 3,
    eventTimeRange: { since: '2026-12-15T03:15:00.000Z', until: '2026-12-15T03:19:00.000Z' },
    receivedTimeRange: { since: '2026-12-15T03:15:00.000Z', until: '2026-12-15T03:19:00.000Z' },
    nearestEventTimestamp: '2026-12-15T03:19:00.000Z',
  };

  function makeSession(id, overrides = {}) {
    return {
      sessionId: id,
      sourceIp: '172.16.55.170',
      connectionState: 'active',
      syncState: 'live',
      lastSeenAt: '2026-12-15T03:20:00.000Z',
      device: { platform: 'ios', model: 'iPhone', appVersion: '1.0.0' },
      observation: obs,
      ...overrides,
    };
  }

  it('matches account phone, VIN item, note, and narrows active over stale sessions', () => {
    const hubs = [{
      endpoint: 'http://172.16.55.55:3800',
      ready: true,
      apps: [{
        appId: APP_ID,
        sessions: [
          makeSession('active-user', {
            meta: {
              account: { id: 'acc-1', label: '+8615639297874' },
              items: [{ id: 'MELONPOC000000055', label: 'TST', detail: '车主', active: true }],
            },
          }),
          makeSession('stale-user', {
            connectionState: 'stale',
            meta: {
              account: { id: 'acc-1', label: '+8615639297874' },
              items: [{ id: 'MELONPOC000000055', label: 'TST', detail: '车主', active: true }],
            },
          }),
          makeSession('other-user', {
            note: 'qa bench unit',
            meta: { account: { id: 'acc-2', label: '+8613800138000' }, items: [] },
          }),
        ],
      }],
    }];

    const byPhone = resolveDiagnoseTarget({
      hubs,
      options: { targetMatch: '15639297874' },
      resumeState: createResumeState({ targetMatch: '15639297874' }),
      nowMs,
    });
    expect(byPhone.kind).toBe('selected');
    expect(byPhone.target.control.sessionId).toBe('active-user');
    expect(byPhone.target.label.text).toContain('+8615639297874');
    expect(byPhone.target.label.text).toContain('MELONPOC000000055');

    const byVin = resolveDiagnoseTarget({
      hubs,
      options: { targetMatch: 'MELONPOC000000055' },
      resumeState: createResumeState({ targetMatch: 'MELONPOC000000055' }),
      nowMs,
    });
    expect(byVin.kind).toBe('selected');
    expect(byVin.target.control.sessionId).toBe('active-user');

    const byNote = resolveDiagnoseTarget({
      hubs,
      options: { targetMatch: 'qa bench' },
      resumeState: createResumeState({ targetMatch: 'qa bench' }),
      nowMs,
    });
    expect(byNote.kind).toBe('selected');
    expect(byNote.target.control.sessionId).toBe('other-user');
  });

  it('matches plain-object meta.tags, preserves CONFIRM_TIME on time mismatch, and ignores targetMatch once session is explicit', () => {
    const emptyWindowObs = {
      matchedEventCount: 0,
      eventTimeRange: { since: '2026-12-15T02:00:00.000Z', until: '2026-12-15T02:10:00.000Z' },
      receivedTimeRange: { since: '2026-12-15T02:00:00.000Z', until: '2026-12-15T02:10:00.000Z' },
      nearestEventTimestamp: '2026-12-15T02:10:00.000Z',
    };
    const hubs = [
      {
        endpoint: 'http://127.0.0.1:3800',
        ready: true,
        apps: [{
          appId: APP_ID,
          sessions: [makeSession('local-active', { meta: { account: { id: 'local', label: 'local-dev' } } })],
        }],
      },
      {
        endpoint: 'http://172.16.55.55:3800',
        ready: true,
        apps: [{
          appId: APP_ID,
          sessions: [
            makeSession('shared-stale', {
              connectionState: 'stale',
              observation: emptyWindowObs,
              meta: {
                account: { id: 'acc-9', label: '+8615639297874' },
                tags: { env: 'staging-qa', region: 'shanghai' },
              },
            }),
          ],
        }],
      },
    ];

    const byTag = resolveDiagnoseTarget({
      hubs,
      options: { targetMatch: 'staging-qa', allowStale: true },
      resumeState: createResumeState({ targetMatch: 'staging-qa', allowStale: true }),
      nowMs,
    });
    expect(byTag.kind).toBe('fact');
    expect(byTag.reasonCode).toBe('empty_session');

    const timeMismatch = resolveDiagnoseTarget({
      hubs,
      options: { targetMatch: '15639297874', at: '2026-12-15T11:18:00+08:00' },
      resumeState: createResumeState({ targetMatch: '15639297874', at: '2026-12-15T11:18:00+08:00' }),
      nowMs,
    });
    expect(timeMismatch.kind).toBe('fact');
    expect(timeMismatch.reasonCode).toBe('no_time_overlap');
    expect(timeMismatch.candidates[0].control.sessionId).toBe('shared-stale');

    const explicit = resolveDiagnoseTarget({
      hubs,
      options: {
        hub: 'http://127.0.0.1:3800',
        appId: APP_ID,
        session: 'local-active',
        targetMatch: 'nonexistent-after-meta-change',
      },
      resumeState: createResumeState({
        hub: 'http://127.0.0.1:3800',
        appId: APP_ID,
        session: 'local-active',
        targetMatch: 'nonexistent-after-meta-change',
      }),
      nowMs,
    });
    expect(explicit.kind).toBe('selected');
    expect(explicit.target.control.sessionId).toBe('local-active');
  });

  it('returns selection_required when target-match hits 2..20 active sessions', () => {
    const hubs = [{
      endpoint: 'http://172.16.55.55:3800',
      ready: true,
      apps: [{
        appId: APP_ID,
        sessions: [
          makeSession('dev-a', { meta: { account: { id: 'a', label: '+8615639297874' } } }),
          makeSession('dev-b', { meta: { account: { id: 'a', label: '+8615639297874' } } }),
        ],
      }],
    }];
    const res = resolveDiagnoseTarget({
      hubs,
      options: { targetMatch: '15639297874' },
      resumeState: createResumeState({ targetMatch: '15639297874' }),
      nowMs,
    });
    expect(res.kind).toBe('selection');
    expect(res.total).toBe(2);
  });
});

describe('events summary, inspect --around, diagnose --summary, and preview summary', () => {
  let server;
  let dataDir;
  let endpoint;
  let sessionId;
  let baseTs;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-events-cli-'));
    server = createHubServer({ bindAddress: '127.0.0.1', port: 0, dataDir });
    const started = await server.start();
    endpoint = `http://127.0.0.1:${started.address.port}`;
    sessionId = '11111111-1111-4111-8111-111111111111';

    const reg = await sendJson('POST', `${endpoint}/api/v1/apps/${APP_ID}/sessions`, {
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      startedAt: Date.now() - 20_000,
      clientAckThrough: 0,
      device: {
        platform: 'ios',
        model: 'iPhone 16',
        appVersion: '0.2.0',
        logChannels: [{ id: 'channel.vehicle', title: '整车日志' }],
      },
    });
    expect(reg.ok).toBe(true);
    const patched = await sendJson('PATCH', `${endpoint}/api/v1/apps/${APP_ID}/sessions/${sessionId}`, {
      meta: {
        account: { id: 'u1', label: '+8615639297874' },
        items: [{ id: 'MELONPOC000000055', label: 'TST', active: true }],
      },
    });
    expect(patched.ok).toBe(true);
    baseTs = Date.now() - 10_000;
    const ing = await sendJson('POST', `${endpoint}/api/v1/apps/${APP_ID}/sessions/${sessionId}/events`, {
      protocolVersion: PROTOCOL_VERSION,
      firstSequence: 1,
      events: [
        {
          sequence: 1,
          timestamp: baseTs,
          type: 'channel.vehicle',
          severity: 'info',
          data: { category: 'BLE', summary: 'BLE scan started', payload: 'p'.repeat(400) },
        },
        {
          sequence: 2,
          timestamp: baseTs + 1000,
          type: 'network',
          severity: 'error',
          data: {
            request: { method: 'POST', url: 'https://api.example.com/v1/vehicle/unlock' },
            response: { status: 502, body: 'x'.repeat(1500) },
            duration: 420,
          },
        },
        {
          sequence: 3,
          timestamp: baseTs + 2000,
          type: 'channel.vehicle',
          severity: 'error',
          data: { category: '4G', summary: 'unlock command timeout vin=MELONPOC000000055', detail: 'd'.repeat(500) },
        },
        {
          sequence: 4,
          timestamp: baseTs + 3000,
          type: 'console',
          severity: 'warn',
          data: { message: 'retrying unlock flow' },
        },
      ],
    });
    expect(ing.ok).toBe(true);
  });

  afterAll(async () => {
    if (server) {
      await server.stop();
    }
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('queries events in local compact text by default, supports --tz utc, JSON with --json, and full mode with --full', async () => {
    const seq3Ts = baseTs + 2000;
    const shanghaiExpected = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      fractionalSecondDigits: 3,
      hour12: false,
    }).format(new Date(seq3Ts));

    const compactRes = await runCli([
      'events', '--hub', endpoint, '--app-id', APP_ID, '--session', sessionId,
      '--type', 'channel.vehicle', '--text', 'timeout',
    ], { TZ: 'Asia/Shanghai' });
    expect(compactRes.status).toBe(0);
    expect(compactRes.stdout).toContain(`session=${sessionId} count=1`);
    expect(compactRes.stdout).toContain('tz=+08:00');
    expect(compactRes.stdout).toContain(`#3 ${shanghaiExpected} [channel.vehicle/error]`);
    expect(compactRes.stdout).toContain('unlock command timeout');
    expect(compactRes.stdout).toContain('[+]');

    const utcRes = await runCli([
      'events', '--hub', endpoint, '--app-id', APP_ID, '--session', sessionId,
      '--type', 'channel.vehicle', '--text', 'timeout', '--tz', 'utc',
    ], { TZ: 'Asia/Shanghai' });
    expect(utcRes.status).toBe(0);
    expect(utcRes.stdout).toContain('tz=UTC');
    expect(utcRes.stdout).toMatch(/#3 \d{2}:\d{2}:\d{2}\.\d{3}Z \[channel\.vehicle\/error\]/);

    const summaryRes = await runCli([
      'events', '--hub', endpoint, '--app-id', APP_ID, '--session', sessionId,
      '--type', 'channel.vehicle', '--text', 'timeout', '--json',
    ]);
    expect(summaryRes.status).toBe(0);
    const summaryJson = JSON.parse(summaryRes.stdout);
    expect(summaryJson.mode).toBe('summary');
    expect(summaryJson.count).toBe(1);
    expect(summaryJson.events[0]).toMatchObject({
      entryId: `${sessionId}:3`,
      type: 'channel.vehicle',
      category: '4G',
      hasDetail: true,
    });
    expect(summaryJson.events[0].summary).toContain('unlock command timeout');
    expect(summaryJson.events[0].data).toBeUndefined();

    const fullRes = await runCli([
      'events', '--hub', endpoint, '--app-id', APP_ID, '--session', sessionId,
      '--type', 'channel.vehicle', '--text', 'timeout', '--full',
    ]);
    expect(fullRes.status).toBe(0);
    const fullJson = JSON.parse(fullRes.stdout);
    expect(fullJson.mode).toBe('full');
    expect(fullJson.events[0].data.detail).toHaveLength(500);
  });

  it('fetches single and batch full entries plus compact neighboring summaries via inspect --around', async () => {
    const res = await runCli([
      'inspect', `${sessionId}:2`, '--hub', endpoint, '--app-id', APP_ID, '--around', '1',
    ]);
    expect(res.status).toBe(0);
    const payload = JSON.parse(res.stdout);
    expect(payload.ok).toBe(true);
    expect(payload.event.sequence).toBe(2);
    expect(payload.event.data.response.body).toHaveLength(1500);
    expect(payload.before).toHaveLength(1);
    expect(payload.before[0]).toMatchObject({ sequence: 1, category: 'BLE' });
    expect(payload.before[0].data).toBeUndefined();
    expect(payload.after).toHaveLength(1);
    expect(payload.after[0]).toMatchObject({ sequence: 3, category: '4G' });

    const batchRes = await runCli([
      'inspect', '--hub', endpoint, '--app-id', APP_ID, `${sessionId}:2`, `${sessionId}:3`, '--around', '1',
    ]);
    expect(batchRes.status).toBe(0);
    const batch = JSON.parse(batchRes.stdout);
    expect(batch.ok).toBe(true);
    expect(batch.count).toBe(2);
    expect(batch.entries[0].event.sequence).toBe(2);
    expect(batch.entries[1].event.sequence).toBe(3);
    expect(batch.entries[1].after[0]).toMatchObject({ sequence: 4, type: 'console' });
  });

  it('compacts diagnose context events with --summary and formats state/navigation/channel summaries cleanly', async () => {
    const diagRes = await runCli([
      'diagnose', '--hub', endpoint, '--target-match', '15639297874', '--summary',
    ]);
    expect(diagRes.status).toBe(0);
    const diag = JSON.parse(diagRes.stdout);
    expect(diag.state).toBe('evidence_ready');
    const netEvent = diag.context.events.find((e) => e.sequence === 2);
    expect(netEvent.preview.isPreview).toBe(true);
    expect(netEvent.data._summary).toContain('POST /v1/vehicle/unlock -> 502');
    const vehicleEvent = diag.context.events.find((e) => e.sequence === 3);
    expect(vehicleEvent.data).toMatchObject({ _summary: true, category: '4G' });
    expect(vehicleEvent.data.detail).toBeUndefined();

    const projected = projectContextEvent({
      entryId: 's:1',
      type: 'network',
      sequence: 1,
      timestamp: Date.now(),
      receivedAt: new Date().toISOString(),
      severity: 'error',
      data: { request: { method: 'GET', url: 'https://x.test/a' }, response: { status: 500, body: 'z'.repeat(1200) } },
    });
    expect(projected.data).toMatchObject({ _preview: true, _entryId: 's:1' });
    expect(projected.data._summary).toContain('GET /a -> 500');

    expect(extractStructuredSummary({
      type: 'console',
      data: { level: 'error', data: ['BLE timeout', { code: 408 }] },
    })).toBe('BLE timeout {"code":408}');
    expect(extractStructuredSummary({
      type: 'native',
      data: { tag: 'BleManager', raw: 'disconnect status=19' },
    })).toBe('[BleManager] disconnect status=19');
    expect(extractStructuredSummary({
      type: 'state',
      data: { storeId: 'vehicleStore', action: 'setLockState' },
    })).toBe('vehicleStore: setLockState');
    expect(extractStructuredSummary({
      type: 'state',
      data: { storeId: 'vehicle', action: 'change', summary: 'locked: true→false, power: off→on' },
    })).toBe('vehicle: locked: true→false, power: off→on');
    expect(extractStructuredSummary({
      type: 'state',
      data: { storeId: 'counter', action: 'add', summary: 'count: 1→2' },
    })).toBe('counter: add · count: 1→2');
    expect(extractStructuredSummary({
      type: 'state',
      data: { storeId: 'vehicle', action: 'change' },
    })).toBe('vehicle');
    expect(extractStructuredSummary({
      type: 'navigation',
      data: { path: '/home', to: '/vehicle/detail' },
    })).toBe('/home -> /vehicle/detail');
    expect(extractStructuredSummary({
      type: 'navigation',
      data: { action: 'change' },
    })).toBe('');

    const twoLineVehicleSummary = [
      'App->BT data_fields=0x84 type=Command opcode=0x21 uuid=74219834-abcd-1234-ef56-000000000055 vin=MELONPOC000000055',
      'BT->App data_fields=0x84 type=Response opcode=0x21 status=0x00 ok=true rtt=118ms ack_seq=19283',
    ].join('\n');
    expect(twoLineVehicleSummary.length).toBeGreaterThan(180);
    const extractedVehicle = extractStructuredSummary({
      type: 'channel.vehicle',
      data: { category: 'BLE', summary: twoLineVehicleSummary },
    });
    expect(extractedVehicle).toContain('App->BT data_fields=0x84');
    expect(extractedVehicle).toContain('BT->App data_fields=0x84');
    expect(extractedVehicle).toContain('rtt=118ms ack_seq=19283');
    expect(extractedVehicle.endsWith('…')).toBe(false);

    const fallbackFromRawMessage = extractStructuredSummary({
      type: 'channel.vehicle',
      data: {
        category: 'BLE',
        message: '12-15 16:20:23.012 [Info] AppBleLog: App->BT cmd=UNLOCK\n12-15 16:20:23.130 [Info] AppBleLog: BT->App ok=true rtt=118ms',
      },
    });
    expect(fallbackFromRawMessage).toBe('[BLE] App->BT cmd=UNLOCK BT->App ok=true rtt=118ms');

    const largeConsole = projectContextEvent({
      entryId: 's:2',
      type: 'console',
      sequence: 2,
      timestamp: Date.now(),
      receivedAt: new Date().toISOString(),
      severity: 'error',
      data: { level: 'error', data: ['fatal sync error', 'x'.repeat(1200)] },
    });
    expect(largeConsole.data._summary).toContain('fatal sync error');
  });

  it('rejects invalid severity, tz, sequence bounds, malformed entryIds, and CLI integer parse errors with consistent JSON', async () => {
    const badSeverity = await runCli([
      'events', '--hub', endpoint, '--app-id', APP_ID, '--session', sessionId, '--severity', 'warning',
    ]);
    expect(badSeverity.status).toBe(2);
    expect(JSON.parse(badSeverity.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });

    const badTz = await runCli([
      'events', '--hub', endpoint, '--app-id', APP_ID, '--session', sessionId, '--tz', 'Asia/Shanghai',
    ]);
    expect(badTz.status).toBe(2);
    expect(JSON.parse(badTz.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });

    const badSeq = await runCli([
      'events', '--hub', endpoint, '--app-id', APP_ID, '--session', sessionId, '--since-sequence', 'abc',
    ]);
    expect(badSeq.status).toBe(2);
    expect(JSON.parse(badSeq.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });

    const badLimit = await runCli([
      'events', '--hub', endpoint, '--app-id', APP_ID, '--session', sessionId, '--limit', 'abc', '--json',
    ]);
    expect(badLimit.status).toBe(2);
    expect(JSON.parse(badLimit.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });

    const badAround = await runCli([
      'inspect', '--hub', endpoint, '--app-id', APP_ID, `${sessionId}:1`, '--around', 'abc',
    ]);
    expect(badAround.status).toBe(2);
    expect(JSON.parse(badAround.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });

    const emptySessionEntry = await runCli([
      'inspect', '--hub', endpoint, '--app-id', APP_ID, ':1',
    ]);
    expect(emptySessionEntry.status).toBe(2);
    expect(JSON.parse(emptySessionEntry.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });

    const sciSeqEntry = await runCli([
      'inspect', '--hub', endpoint, '--app-id', APP_ID, `${sessionId}:1e2`,
    ]);
    expect(sciSeqEntry.status).toBe(2);
    expect(JSON.parse(sciSeqEntry.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
  });
});
