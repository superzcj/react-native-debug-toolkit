'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { createHubServer } = require('../src/server/hubServer');
const packageVersion = require('../../../package.json').version;

const appId = 'com.example.audit';
const sessionId = '123e4567-e89b-42d3-a456-426614174000';

function request(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: body ? { 'content-type': 'application/json' } : undefined }, (res) => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function requestText(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathname }, (res) => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: raw }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Local Hub HTTP flow', () => {
  it('serves the device-list console workflow', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-toolkit-console-'));
    const server = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
    const started = await server.start();

    try {
      const consolePage = await requestText(started.address.port, '/console');

      expect(consolePage.status).toBe(200);
      expect(consolePage.body).toContain('class="device-grid"');
      expect(consolePage.body).toContain("t('web.backDevices')");
      expect(consolePage.body).toContain("t('panel.searchLogs')");
      expect(consolePage.body).toContain('device.manufacturer');
      expect(consolePage.body).toContain('if (session.sourceIp) parts.push(session.sourceIp)');
      expect(consolePage.body).toContain('device.appVersion');
      expect(consolePage.body).toContain('word-break:break-word');
      expect(consolePage.body).toContain('.back-link{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--text3);margin-bottom:0;padding:6px 0;cursor:pointer;background:none;border:0}');
      expect(consolePage.body).toContain('function renderEventDetails(event)');
      expect(consolePage.body).toContain('function renderNetworkData(data, event)');
      expect(consolePage.body).toContain("t('web.rawEvent')");
      expect(consolePage.body).toContain("renderEventData(event) + renderCollapsedSection(t('web.eventMetadata')");
      expect(consolePage.body).toContain("toggle.setAttribute('aria-expanded', String(entry.classList.toggle('expanded')))");
      expect(consolePage.body).toContain('<button type="button" class="log-expand" aria-expanded="false"');
      expect(consolePage.body).toMatch(/\.log-row'\)\?\.addEventListener\('click'[\s\S]*classList\.toggle\('expanded'\)/);
      expect(consolePage.body).toContain('function formatJson(');
      expect(consolePage.body).toMatch(/function statusBadge\(event\)[\s\S]*event\.type === 'network'[\s\S]*response\.status/);
      expect(consolePage.body).toContain('id="liveButton"');
      expect(consolePage.body).toContain('aria-pressed');
      expect(consolePage.body).toContain('function formatUrlParts(');
      expect(consolePage.body).toContain('function buildCurl(');
      expect(consolePage.body).toContain('function copyPayload(');
      expect(consolePage.body).toContain('function refreshLogList(');
      expect(consolePage.body).toContain('data-copy-kind');
      expect(consolePage.body).toContain('log-entry.is-failed');
      expect(consolePage.body).toContain('method-get');
      expect(consolePage.body).toMatch(/searchInput[\s\S]*addEventListener\('input'[\s\S]*refreshLogList\(/);
      expect(consolePage.body).toContain('function readHash(');
      expect(consolePage.body).toContain('function writeHash(');
      expect(consolePage.body).toContain('function sessionStatus(');
      expect(consolePage.body).toContain('didAutoOpen');
      expect(consolePage.body).toContain('detail-chrome');
      expect(consolePage.body).toContain('position:sticky;top:56px');
      expect(consolePage.body).toContain('formatAge(session.lastSeenAt)');
      expect(consolePage.body).toContain('ackThrough');
      expect(consolePage.body).toContain("label: t('web.online')");
      const liveHandler = consolePage.body.match(
        /stream\.addEventListener\('event', message => \{([\s\S]*?)\}\);\s*stream\.onerror/
      );
      expect(consolePage.body).toContain('function appendLiveEvent(event)');
      expect(liveHandler?.[1]).toContain('appendLiveEvent(event)');
      expect(liveHandler?.[1]).not.toContain('renderDetail()');
      expect(consolePage.body).toContain('window.scrollBy(0, entry.offsetHeight)');

      const ready = await request(started.address.port, 'GET', '/ready');
      expect(ready.body.version).toBe(packageVersion);
      const health = await request(started.address.port, 'GET', '/health');
      expect(health.body.version).toBe(packageVersion);
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('accepts App events without generation or payloadHash', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-toolkit-server-'));
    const server = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
    const started = await server.start();
    const port = started.address.port;
    const device = { platform: 'ios', osVersion: '18', nativeApplicationId: 'com.example.audit' };
    const opened = await request(port, 'POST', `/api/v1/apps/${appId}/sessions`, {
      protocolVersion: 1, canonicalVersion: 1, sessionId, startedAt: Date.now(), clientAckThrough: 0, device,
    });
    expect(opened.status).toBe(201);
    expect(opened.body).not.toHaveProperty('generation');
    expect(opened.body).not.toHaveProperty('bindingEpoch');
    expect(opened.body).toMatchObject({ ok: true, ackThrough: 0, expectedSequence: 1 });

    const event = {
      sequence: 1, timestamp: Date.now(), type: 'console', severity: 'info', data: { message: 'hello' },
    };
    const appended = await request(port, 'POST', `/api/v1/apps/${appId}/sessions/${sessionId}/events`, {
      firstSequence: 1, events: [event],
    });
    expect(appended.body).toMatchObject({ ok: true, ackThrough: 1 });

    const sessions = await request(port, 'GET', `/api/v1/apps/${appId}/sessions`);
    expect(sessions.body.sessions[0]).toMatchObject({ sessionId });

    const context = await request(port, 'GET', `/api/v1/apps/${appId}/sessions/${sessionId}/context`);
    expect(context.body.throughSequence).toBe(1);
    expect(context.body.events.some(e => e.data?.message === 'hello')).toBe(true);
    expect(context.body).not.toHaveProperty('snapshotCursor');

    const ready = await request(port, 'GET', '/ready');
    expect(ready.body).toMatchObject({ ok: true, apps: [appId] });
    expect(ready.body.storage).toEqual(expect.objectContaining({ usedBytes: expect.any(Number), limitBytes: 20000000000 }));

    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('queries the last 1000 events for one type and returns them in sequence order', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-toolkit-event-tail-'));
    const server = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
    const { address: { port } } = await server.start();
    const pathPrefix = `/api/v1/apps/${appId}/sessions`;
    const eventsPath = `${pathPrefix}/${sessionId}/events`;
    try {
      const timestamp = Date.now();
      expect((await request(port, 'POST', pathPrefix, {
        protocolVersion: 1, canonicalVersion: 1, sessionId, startedAt: timestamp, device: { platform: 'ios' },
      })).status).toBe(201);
      const events = Array.from({ length: 1050 }, (_, index) => ({
        sequence: index + 1, timestamp, type: index % 50 === 0 ? 'console' : 'channel.ble',
        severity: 'info', data: { message: 'fixture' },
      }));
      for (let i = 0; i < events.length; i += 50) {
        expect((await request(port, 'POST', eventsPath, {
          firstSequence: i + 1, events: events.slice(i, i + 50),
        })).status).toBe(200);
      }
      const typed = events.filter(event => event.type === 'channel.ble');
      const tail = await request(port, 'GET', eventsPath + '?type=channel.ble&order=desc&limit=2000');
      expect(tail.body).toMatchObject({ total: typed.length, ackThrough: 1050, hasMore: true, nextSequence: 1050 });
      expect(tail.body.events.map(event => event.sequence)).toEqual(typed.slice(-1000).map(event => event.sequence));
      const normal = await request(port, 'GET', eventsPath + '?type=channel.ble&limit=1000&sinceSequence=0');
      expect(normal.body.events.map(event => event.sequence)).toEqual(typed.slice(0, 200).map(event => event.sequence));
      const ordinary = await request(port, 'GET', eventsPath + '?window=ordinary&limit=1000');
      expect(ordinary.body.events.map(event => event.sequence)).toEqual(events.filter(event => event.type === 'console').map(event => event.sequence));
      expect((await request(port, 'GET', eventsPath + '?window=')).status).toBe(200);
      for (const query of ['order=desc', 'type=channel.ble&order=invalid', 'type=channel.ble&order=desc&sinceSequence=0',
        'type=channel.ble&order=desc&cursor=bad', 'type=channel.ble,console&order=desc',
        'type=channel.ble&type=console&order=desc', 'type=console&window=ordinary',
        'window=invalid', 'window=ordinary&type=']) {
        expect((await request(port, 'GET', eventsPath + '?' + query)).status).toBe(400);
      }
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps healthy sessions available when another session database is damaged', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-toolkit-damaged-session-'));
    const goodSessionId = '123e4567-e89b-42d3-a456-426614174001';
    const badSessionId = '123e4567-e89b-42d3-a456-426614174002';
    const server = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
    const started = await server.start();
    const device = { platform: 'ios', osVersion: '18', nativeApplicationId: appId };
    await request(started.address.port, 'POST', `/api/v1/apps/${appId}/sessions`, {
      protocolVersion: 1, canonicalVersion: 1, sessionId: goodSessionId, startedAt: Date.now(), clientAckThrough: 0, device,
    });
    await server.stop();

    const badDir = path.join(dataDir, appId, badSessionId);
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'manifest.json'), JSON.stringify({
      sessionId: badSessionId, appId, ackThrough: 0,
    }));
    fs.writeFileSync(path.join(badDir, 'session.db'), 'not a sqlite database');

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const restarted = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
    try {
      const again = await restarted.start();
      const sessions = await request(again.address.port, 'GET', `/api/v1/apps/${appId}/sessions`);
      expect(sessions.status).toBe(200);
      expect(sessions.body.sessions.map(session => session.sessionId)).toEqual([goodSessionId]);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(path.join(badDir, 'session.db')));
    } finally {
      errorSpy.mockRestore();
      await restarted.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects reopening a JSONL session without changing its history or ACK', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-toolkit-old-jsonl-'));
    const sessionDir = path.join(dataDir, appId, sessionId);
    const device = { platform: 'ios', nativeApplicationId: appId };
    const manifest = JSON.stringify({ sessionId, appId, device, ackThrough: 4 });
    const events = '{"sequence":1}\n';
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'manifest.json'), manifest);
    fs.writeFileSync(path.join(sessionDir, 'events.jsonl'), events);
    const server = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
    try {
      const { address } = await server.start();
      const opened = await request(address.port, 'POST', `/api/v1/apps/${appId}/sessions`, {
        protocolVersion: 1, canonicalVersion: 1, sessionId, startedAt: Date.now(), clientAckThrough: 4, device,
      });
      expect(opened.status).toBe(409);
      expect(opened.body.error).toMatchObject({
        code: 'SESSION_ID_CONFLICT',
        message: expect.stringContaining('Reload the app'),
      });
      expect(fs.existsSync(path.join(sessionDir, 'session.db'))).toBe(false);
      expect(fs.readFileSync(path.join(sessionDir, 'manifest.json'), 'utf8')).toBe(manifest);
      expect(fs.readFileSync(path.join(sessionDir, 'events.jsonl'), 'utf8')).toBe(events);
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('diagnostic Hub HTTP context and pagination', () => {
  it('selects by event time independently of receivedAt and rejects invalid timeBasis', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-toolkit-dualclock-'));
    const server = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
    const started = await server.start();
    const port = started.address.port;
    const device = { platform: 'ios', osVersion: '18', nativeApplicationId: appId };
    await request(port, 'POST', `/api/v1/apps/${appId}/sessions`, {
      protocolVersion: 1, canonicalVersion: 1, sessionId, startedAt: Date.now(), clientAckThrough: 0, device,
    });
    await request(port, 'POST', `/api/v1/apps/${appId}/sessions/${sessionId}/events`, {
      firstSequence: 1,
      events: [{
        sequence: 1,
        timestamp: Date.parse('2026-08-17T02:32:00.000Z'),
        type: 'console',
        severity: 'error',
        data: { message: 'crash' },
      }],
    });

    await server.stop();
    const db = new DatabaseSync(path.join(dataDir, appId, sessionId, 'session.db'));
    const receivedAt = '2026-08-17T02:40:00.000Z';
    db.prepare("UPDATE events SET received_at = ?, data_json = json_set(data_json, '$.receivedAt', ?) WHERE session_id = ? AND sequence = ?")
      .run(receivedAt, receivedAt, sessionId, 1);
    db.close();

    const restarted = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
    const again = await restarted.start();
    const p2 = again.address.port;

    try {
      const eventHit = await request(
        p2,
        'GET',
        `/api/v1/apps/${appId}/sessions/${sessionId}/context?timeBasis=event&since=2026-08-17T02:31:00.000Z&until=2026-08-17T02:33:00.000Z`,
      );
      expect(eventHit.body.events.some((event) => event.data?.message === 'crash')).toBe(true);
      expect(eventHit.body.window.timeBasis).toBe('event');
      expect(eventHit.body.completeness).toMatchObject({
        matched: 1,
        selected: 1,
        omitted: 0,
      });
      expect(eventHit.body.selection).toMatchObject({ total: 1, selected: 1, omitted: 0 });
      expect(eventHit.body.ranges.event).toEqual({
        since: '2026-08-17T02:32:00.000Z',
        until: '2026-08-17T02:32:00.000Z',
      });

      const defaultMiss = await request(
        p2,
        'GET',
        `/api/v1/apps/${appId}/sessions/${sessionId}/context?since=2026-08-17T02:31:00.000Z&until=2026-08-17T02:33:00.000Z`,
      );
      expect(defaultMiss.body.events).toHaveLength(0);

      const receivedHit = await request(
        p2,
        'GET',
        `/api/v1/apps/${appId}/sessions/${sessionId}/context?since=2026-08-17T02:39:00.000Z&until=2026-08-17T02:41:00.000Z`,
      );
      expect(receivedHit.body.events.some((event) => event.data?.message === 'crash')).toBe(true);

      const invalid = await request(
        p2,
        'GET',
        `/api/v1/apps/${appId}/sessions/${sessionId}/context?timeBasis=banana`,
      );
      expect(invalid.status).toBe(400);
      expect(invalid.body.error.code).toBe('INVALID_ARGUMENT');

      const locale = await request(
        p2,
        'GET',
        `/api/v1/apps/${appId}/sessions/${sessionId}/context?since=08/17/2026`,
      );
      expect(locale.status).toBe(400);
    } finally {
      await restarted.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('pages 55 Sessions over HTTP without duplicates', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-toolkit-pages-'));
    const server = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
    const started = await server.start();
    const port = started.address.port;
    const device = { platform: 'ios', osVersion: '18', nativeApplicationId: appId };
    try {
      for (let i = 1; i <= 55; i += 1) {
        const id = `123e4567-e89b-42d3-a456-42661417${String(4000 + i).padStart(4, '0')}`;
        const opened = await request(port, 'POST', `/api/v1/apps/${appId}/sessions`, {
          protocolVersion: 1, canonicalVersion: 1, sessionId: id, startedAt: Date.now(), clientAckThrough: 0, device,
        });
        expect(opened.status).toBe(201);
      }

      const { listAllSessions } = require('../src/cli/httpClient');
      const all = await listAllSessions(`http://127.0.0.1:${port}`, appId);
      expect(all.sessions).toHaveLength(55);
      expect(all.pages).toBeGreaterThanOrEqual(2);
      expect(new Set(all.sessions.map((session) => session.sessionId)).size).toBe(55);
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('maps Hub read errors without leaking response bodies', () => {
    const { toHubReadError } = require('../src/cli/httpClient');
    const mapped = toHubReadError('http://127.0.0.1:3800', '/ready', {
      status: 503,
      body: { ok: false, error: { code: 'HUB_NOT_READY', message: 'secret-body' } },
      raw: 'secret-body',
    });
    expect(mapped.code).toBe('HUB_NOT_READY');
    expect(mapped.httpStatus).toBe(503);
    expect(mapped.message).not.toContain('secret-body');
    expect(mapped).not.toHaveProperty('raw');
  });

  it('updates, persists across restart, validates, and clears session notes via PATCH', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-toolkit-note-'));
    const sid = '123e4567-e89b-42d3-a456-426614179901';
    const device = { platform: 'ios', osVersion: '18.2', model: 'iPhone 16', nativeApplicationId: appId };
    let server = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
    try {
      let port = (await server.start()).address.port;
      const opened = await request(port, 'POST', `/api/v1/apps/${appId}/sessions`, {
        protocolVersion: 1, canonicalVersion: 1, sessionId: sid, startedAt: Date.now(), clientAckThrough: 0, device,
      });
      expect(opened.status).toBe(201);

      const saved = await request(port, 'PATCH', `/api/v1/apps/${appId}/sessions/${sid}`, {
        note: '  地库 ·\n蓝牙开坐桶超时  ',
      });
      expect(saved.status).toBe(200);
      expect(saved.body).toEqual({ ok: true, sessionId: sid, note: '地库 · 蓝牙开坐桶超时' });

      const tooLong = await request(port, 'PATCH', `/api/v1/apps/${appId}/sessions/${sid}`, {
        note: 'x'.repeat(121),
      });
      expect(tooLong.status).toBe(400);
      expect(tooLong.body.error.code).toBe('INVALID_ARGUMENT');

      const missing = await request(port, 'PATCH', `/api/v1/apps/${appId}/sessions/123e4567-e89b-42d3-a456-426614179999`, {
        note: 'missing',
      });
      expect(missing.status).toBe(404);
      expect(missing.body.error.code).toBe('NO_SESSION');

      await server.stop();
      server = createHubServer({ dataDir, bindAddress: '127.0.0.1', port: 0 });
      port = (await server.start()).address.port;

      const listed = await request(port, 'GET', `/api/v1/apps/${appId}/sessions`);
      expect(listed.status).toBe(200);
      expect(listed.body.sessions[0].note).toBe('地库 · 蓝牙开坐桶超时');

      const cleared = await request(port, 'PATCH', `/api/v1/apps/${appId}/sessions/${sid}`, { note: '   ' });
      expect(cleared.status).toBe(200);
      expect(cleared.body).toEqual({ ok: true, sessionId: sid, note: null });

      const afterClear = await request(port, 'GET', `/api/v1/apps/${appId}/sessions`);
      expect(afterClear.body.sessions[0].note).toBeNull();
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
