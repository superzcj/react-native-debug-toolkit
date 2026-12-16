// @ts-expect-error __DEV__ is a React Native global
global.__DEV__ = true;

import { AppState, type AppStateStatus } from 'react-native';
import * as nativeBridge from '../../utils/nativeBridge';
import { HubClient } from '../../utils/HubClient';
import { isHttpUrlIgnored } from '../../utils/httpInterceptor';
import type { FeatureDataProvider } from '../../types';
import { _resetNetworkForTesting } from '../../features/network';

function response(status: number, body: Record<string, unknown>) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve();
  }
}

function createFeatureProvider(): FeatureDataProvider {
  return {
    features: [],
  };
}

const openBody = {
  ok: true,
  sessionId: '123e4567-e89b-42d3-a456-426614174000',
  deviceId: 'ios-test',
  expectedSequence: 1,
  ackThrough: 0,
};

type Init = { body?: string };
function acknowledge(url: string, body: any) {
  return url.endsWith('/events')
    ? response(200, { ok: true, ackThrough: body.events.at(-1).sequence, rejected: [] })
    : response(201, { ...openBody, sessionId: body.sessionId ?? openBody.sessionId });
}
const transport = (reply: (url: string, body: any) => ReturnType<typeof response> | Promise<ReturnType<typeof response>> = acknowledge) =>
  jest.fn(async (url: string, init: Init) => reply(url, JSON.parse(init.body!)));
const makeClient = (fetch: ReturnType<typeof transport>) => {
  const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
  client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
  return client;
};
const batches = (fetch: ReturnType<typeof transport>) => fetch.mock.calls.filter(([url]) => url.endsWith('/events'))
  .map(([, init]) => JSON.parse(init.body!));

describe('HubClient transport', () => {
  it.each([true, false])('isolates an explicit copy while unrelated logs stay paused (initial live: %s)', async live => {
    jest.useFakeTimers();
    const fetch = transport();
    const client = makeClient(fetch);
    client.capture('console', { timestamp: Date.now(), message: 'queued' });
    client.connect({ live });
    await flushPromises();
    client.pauseSync();
    const copy = client.sendCopy('only this copy', 'Selection');
    try {
      await jest.advanceTimersByTimeAsync(0);
      expect(await copy).toBe('delivered');
      expect(batches(fetch)).toHaveLength(1);
      expect(batches(fetch)[0].events).toEqual([expect.objectContaining({
        sequence: 1, data: expect.objectContaining({ data: ['Selection', 'only this copy'] }),
      })]);
      await jest.advanceTimersByTimeAsync(100);
      expect(batches(fetch)).toHaveLength(1);
      expect(client.isSyncPaused()).toBe(true);
      client.resumeSync();
      await jest.advanceTimersByTimeAsync(0);
      expect(batches(fetch)[1].events).toEqual([expect.objectContaining({
        sequence: 2, data: expect.objectContaining({ message: 'queued' }),
      })]);
    } finally { client.disconnect(); }
  });

  it.each(['events', 'heartbeat', 'sessions'])('keeps the existing ID on terminal %s errors until explicit restart', async endpoint => {
    jest.useFakeTimers();
    let fail = true;
    const fetch = transport((path, body) => {
      if (path.endsWith('/' + endpoint) && fail) {
        fail = false;
        return response(endpoint === 'events' ? 413 : endpoint === 'heartbeat' ? 410 : 409, { ok: false });
      }
      return acknowledge(path, body);
    });
    const client = makeClient(fetch);
    client.connect();
    try {
      if (endpoint === 'events') client.capture('console', { message: 'numbered' });
      await jest.advanceTimersByTimeAsync(15_000);
      expect(client.getStatus()).toMatchObject({ state: 'session_error', numbered: endpoint === 'events' ? 1 : 0 });
      client.capture('console', { message: 'keep' });
      await jest.advanceTimersByTimeAsync(500);
      const opens = () => fetch.mock.calls.filter(([url]) => url.endsWith('/sessions')).map(([, init]) => JSON.parse(init.body!));
      expect(opens()).toHaveLength(1);
      client.restartSession();
      await jest.advanceTimersByTimeAsync(100);
      expect(opens()[1].sessionId).not.toBe(opens()[0].sessionId);
      expect(batches(fetch).at(-1).events).toEqual([expect.objectContaining({
        sequence: 1, data: { message: 'keep' },
      })]);
    } finally { client.disconnect(); }
  });

  it('blocks copy when an unknown ordinary batch is paused', async () => {
    jest.useFakeTimers();
    const fetch = transport((path, body) => path.endsWith('/events') ? response(503, {}) : acknowledge(path, body));
    const client = makeClient(fetch);
    client.connect();
    client.capture('console', { message: 'waiting' });
    try {
      await jest.advanceTimersByTimeAsync(60);
      client.pauseSync();
      await expect(client.sendCopy('blocked')).rejects.toThrow('Resume or use Upload Once');
      await jest.advanceTimersByTimeAsync(2000);
      expect(batches(fetch)).toHaveLength(1);
    } finally { client.disconnect(); }
  });

  it('reports an explicit Hub rejection even when the ACK covers the copy', async () => {
    const fetch = transport((path, body) => path.endsWith('/events')
      ? response(200, { ok: true, ackThrough: 1, rejected: [{ sequence: 1, reason: 'VALIDATION_ERROR' }] })
      : acknowledge(path, body));
    const client = makeClient(fetch);
    client.connect({ live: false });
    await flushPromises();
    try {
      await expect(client.sendCopy('rejected')).rejects.toThrow('Hub rejected the copy');
      expect(client.getStatus()).toMatchObject({ state: 'paused', numbered: 0 });
    } finally { client.disconnect(); }
  });

  it('keeps the same numbered copy body after an unknown timeout or partial ACK', async () => {
    jest.useFakeTimers();
    const fetch = transport((path, body) => path.endsWith('/events')
      ? response(200, { ok: true, ackThrough: 0, rejected: [] }) : acknowledge(path, body));
    const client = makeClient(fetch);
    client.connect({ live: false });
    await flushPromises();
    try {
      const copy = expect(client.sendCopy('unknown')).rejects.toThrow('delivery is unknown');
      await jest.advanceTimersByTimeAsync(10_000);
      await copy;
      expect(client.getStatus().numbered).toBe(1);
      expect(batches(fetch).length).toBeGreaterThan(1);
      expect(batches(fetch).every(batch => JSON.stringify(batch) === JSON.stringify(batches(fetch)[0]))).toBe(true);
    } finally { client.disconnect(); }
  });

  it('isolates an ACK arriving after disconnect', async () => {
    jest.useFakeTimers();
    let finish!: (value: ReturnType<typeof response>) => void;
    const fetch = transport((path, body) => path.endsWith('/events')
      ? new Promise(resolve => { finish = resolve; }) : acknowledge(path, body));
    const client = makeClient(fetch);
    client.connect();
    await flushPromises();
    const copy = expect(client.sendCopy('cancelled')).rejects.toThrow('delivery is unknown');
    await jest.advanceTimersByTimeAsync(0);
    client.disconnect();
    await copy;
    finish(response(200, { ok: true, ackThrough: 1, rejected: [] }));
    await flushPromises();
    expect(client.getStatus().session).toBeNull();
    expect(await client.sendCopy('disconnected')).toBe('unavailable');
  });

  it('keeps Release paused after a failed Once and retries the same body on manual Upload Once', async () => {
    jest.useFakeTimers();
    let reject = true;
    const fetch = transport((path, body) => path.endsWith('/events') && reject ? response(507, {}) : acknowledge(path, body));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    client.setDebugBuild(false);
    client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
    client.capture('console', { message: 'pending' });
    try {
      await expect(client.syncNow()).rejects.toThrow('507');
      expect(client.getStatus().state).toBe('storage_full');
      await jest.advanceTimersByTimeAsync(3000);
      expect(batches(fetch)).toHaveLength(1);
      reject = false;
      const once = client.syncNow();
      await jest.advanceTimersByTimeAsync(5);
      await once;
      expect(batches(fetch)[1]).toEqual(batches(fetch)[0]);
      expect(client.isSyncPaused()).toBe(true);
    } finally { client.disconnect(); }
  });

  it.each(['timeout', 'network', '503'])('restores paused with the Upload Once error after %s', async failure => {
    jest.useFakeTimers();
    const message = failure === '503' ? 'Hub batch failed (HTTP 503).' : 'Hub batch was not acknowledged.';
    const fetch = transport((url, body) => {
      if (!url.endsWith('/events')) return acknowledge(url, body);
      if (failure === 'timeout') return new Promise(() => {});
      if (failure === 'network') return Promise.reject(new Error('Offline'));
      return response(503, {});
    });
    const client = makeClient(fetch);
    try {
      client.connect({ live: false });
      client.capture('console', { message: 'pending' });
      const failed = expect(client.syncNow()).rejects.toThrow(message);
      await jest.advanceTimersByTimeAsync(10_000);
      await failed;
      expect(client.getStatus()).toMatchObject({ state: 'paused', error: message, numbered: 1 });
      await jest.advanceTimersByTimeAsync(3000);
      expect(batches(fetch)).toHaveLength(1);
    } finally { client.disconnect(); }
  });

  it('holds requests during initial background and device-info races', async () => {
    jest.useFakeTimers();
    let appState!: (state: AppStateStatus) => void;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
      appState = listener;
      return { remove: jest.fn() };
    });
    let deviceReady!: (value: null) => void;
    jest.spyOn(nativeBridge, 'getNativeAppInfo')
      .mockImplementationOnce(() => new Promise(resolve => { deviceReady = resolve; }))
      .mockResolvedValue(null);
    const setState = (state: AppStateStatus) => { AppState.currentState = state; appState(state); };
    const fetch = transport();
    const client = makeClient(fetch);
    AppState.currentState = 'background';
    client.connect();
    try {
      expect(fetch).not.toHaveBeenCalled();
      setState('active');
      setState('background');
      deviceReady(null);
      await flushPromises();
      expect(fetch).not.toHaveBeenCalled();
      setState('active');
      await flushPromises();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(client.getStatus().state).toBe('connected');
    } finally {
      AppState.currentState = 'active';
      client.disconnect();
    }
  });

  it('keeps startup logs when a saved manual endpoint overrides the first configured endpoint', async () => {
    jest.useFakeTimers();
    const fetch = transport();
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    try {
      client.capture('console', { message: 'before configuration' });
      client.configure({ appId: 'app', endpoint: 'http://configured:3800' });
      client.setRuntimeEndpoint('http://manual:3800');
      expect(client.getStatus()).toMatchObject({ state: 'hub_unreachable', session: null, queued: 1 });
      expect(fetch).not.toHaveBeenCalled();
      client.connect({ live: true });
      await jest.advanceTimersByTimeAsync(50);
      expect(fetch.mock.calls.every(([url]) => url.startsWith('http://manual:3800/'))).toBe(true);
      expect(batches(fetch)[0].events).toEqual([expect.objectContaining({
        sequence: 1, data: { message: 'before configuration' },
      })]);
    } finally { client.disconnect(); }
  });

  it.each([[true, 'hub_unreachable'], [false, 'paused']])('recovers discovery after clearing the only manual address (live: %s)', async (live, state) => {
    jest.useFakeTimers();
    const fetch = jest.fn().mockResolvedValue(response(201, openBody));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    client.configure({ appId: 'app' });
    client.setRuntimeEndpoint('http://manual:3800');
    try {
      client.connect({ live });
      await flushPromises();
      client.capture('console', { message: 'old endpoint' });
      const interrupted = expect(client.syncNow()).rejects.toThrow('Hub connection changed');
      client.clearRuntimeEndpoint();
      await interrupted;
      expect(client.isActive()).toBe(true);
      expect(client.getStatus()).toMatchObject({ state, session: null, queued: 0 });
      expect(jest.getTimerCount()).toBe(0);
      client.setDiscoveredEndpoint('http://automatic:3800');
      await flushPromises();
      expect(client.getStatus().session).not.toBeNull();
      expect(fetch.mock.calls.at(-1)[0]).toContain('http://automatic:3800/');
    } finally { client.disconnect(); }
  });

  it.each(['discovery', 'manual', 'session'] as const)('clears old discovery errors after %s succeeds', async recovery => {
    jest.useFakeTimers();
    const client = new HubClient({ fetch: jest.fn().mockResolvedValue(response(201, openBody)), featureProvider: createFeatureProvider() });
    const observed = jest.fn();
    client.subscribeStatus(observed);
    client.configure({ appId: 'app', endpoint: recovery === 'session' ? 'http://hub:3800' : undefined });
    client.markDiscoveryFailed(['http://failed:3800']);
    expect(client.getStatus().error).toContain('No compatible Hub');
    if (recovery === 'discovery') { client.setDiscoveredEndpoint('http://automatic:3800'); }
    if (recovery === 'manual') { client.setRuntimeEndpoint('http://manual:3800'); }
    if (recovery === 'session') { client.connect(); await flushPromises(); }
    expect(client.getStatus().error).toBeUndefined();
    expect(observed).toHaveBeenLastCalledWith(expect.objectContaining({ error: undefined }));
    client.disconnect();
  });
  it('does not install a heartbeat after a connected observer disconnects the client', async () => {
    jest.useFakeTimers();
    const client = new HubClient({ fetch: jest.fn().mockResolvedValue(response(201, openBody)), featureProvider: createFeatureProvider() });
    client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
    client.setOnStatusChange(status => { if (status.state === 'connected') { client.disconnect(); } });
    client.connect();
    await flushPromises();
    expect(client.isActive()).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });
  it('uses the resolved native Release mode for one-shot uploads', async () => {
    const fetch = jest.fn().mockResolvedValue(response(201, openBody));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    client.setDebugBuild(false);
    client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
    await client.syncNow();
    expect(client.isSyncPaused()).toBe(true);
    client.disconnect();
  });

  it('aborts an old endpoint request and keeps its late result out of the replacement session', async () => {
    jest.useFakeTimers();
    let finish!: (value: ReturnType<typeof response>) => void;
    const fetch = jest.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(response(201, { ...openBody, sessionId: 'new-session' }));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    client.configure({ appId: 'app', endpoint: 'http://original:3800' });
    client.connect();
    await flushPromises();
    const oldSignal = fetch.mock.calls[0][1].signal;
    client.setRuntimeEndpoint('http://replacement:3800');
    await flushPromises();
    finish(response(201, { ...openBody, sessionId: 'stale-session' }));
    await flushPromises();
    expect(oldSignal.aborted).toBe(true);
    expect(client.getStatus().session?.sessionId).toBe('new-session');
    expect(fetch.mock.calls[1][0]).toContain('http://replacement:3800/');
    client.disconnect();
    expect(jest.getTimerCount()).toBe(0);
  });
  it('keeps configured endpoints above discovered endpoints', () => {
    const client = new HubClient({ featureProvider: createFeatureProvider() });
    client.configure({ appId: 'app', endpoint: 'http://configured:3800' });
    client.setDiscoveredEndpoint('http://automatic:3800');
    expect(client.getEffectiveEndpoint()).toBe('http://configured:3800');
    client.setRuntimeEndpoint('http://manual:3800');
    expect(client.getEffectiveEndpoint()).toBe('http://manual:3800');
    client.clearRuntimeEndpoint();
    expect(client.getEffectiveEndpoint()).toBe('http://configured:3800');
  });

  it('ignores and aborts a session response completed after disconnect', async () => {
    jest.useFakeTimers();
    let finish!: (value: ReturnType<typeof response>) => void;
    const fetch = jest.fn(() => new Promise<ReturnType<typeof response>>(resolve => { finish = resolve; }));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
    client.connect();
    await flushPromises();
    const signal = (fetch.mock.calls[0] as unknown as [string, { signal: AbortSignal }])[1].signal;
    client.disconnect();
    expect(signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    finish(response(201, openBody));
    await flushPromises();
    expect(client.getStatus().session).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  });
  afterEach(() => {
    // @ts-expect-error __DEV__ is a React Native global
    global.__DEV__ = true;
    jest.useRealTimers();
    jest.restoreAllMocks();
    _resetNetworkForTesting();
  });

  it('excludes the configured Hub origin via instance-scoped ignoredEndpoints and releases on dispose', () => {
    const client = new HubClient({ fetch: jest.fn(), featureProvider: createFeatureProvider() });

    client.configure({ appId: 'com.example.audit', endpoint: 'http://10.20.4.10:3800' });
    expect(isHttpUrlIgnored('http://10.20.4.10:3800/api/v1/apps/com.example.audit/sessions'))
      .toBe(true);

    client.dispose();
    expect(isHttpUrlIgnored('http://10.20.4.10:3800/api/v1/apps/com.example.audit/sessions'))
      .toBe(false);
  });

  it('uploads events without payloadHash or generation', async () => {
    const fetch = jest.fn()
      .mockResolvedValueOnce(response(201, openBody))
      .mockResolvedValueOnce(response(200, {
        ok: true,
        ackThrough: 1,
        expectedSequence: 2,
        rejected: [],
      }));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });

    client.configure({ appId: 'com.example.audit', endpoint: 'http://10.20.4.10:3800' });
    client.connect();
    await flushPromises();
    client.capture('console', { message: 'hello' });
    await client.syncNow();

    const request = JSON.parse(fetch.mock.calls[1]![1].body);
    expect(request.generation).toBeUndefined();
    expect(request.events[0].payloadHash).toBeUndefined();
    expect(request.events[0]).toMatchObject({
      sequence: 1,
      type: 'console',
      severity: 'debug',
    });
    expect(fetch.mock.calls[1]![1].headers).toMatchObject({
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    });
    client.disconnect();
  });

  it('maps console.log and native trace/unknown to debug severity while keeping info/warn/error intact', async () => {
    const fetch = jest.fn()
      .mockResolvedValueOnce(response(201, openBody))
      .mockResolvedValueOnce(response(200, {
        ok: true,
        ackThrough: 7,
        expectedSequence: 8,
        rejected: [],
      }));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });

    client.configure({ appId: 'com.example.audit', endpoint: 'http://10.20.4.10:3800' });
    client.connect({ live: false });
    await flushPromises();
    client.capture('console', { level: 'log', data: ['noise'] });
    client.capture('console', { level: 'info', data: ['milestone'] });
    client.capture('console', { level: 'warn', data: ['careful'] });
    client.capture('console', { level: 'error', data: ['boom'] });
    client.capture('native', { level: 'trace', message: 'trace-msg' });
    client.capture('native', { level: 'unknown', message: 'unknown-msg' });
    client.capture('native', { level: 'info', message: 'info-msg' });
    await client.syncNow();

    const batch = JSON.parse(fetch.mock.calls[1]![1].body);
    expect(batch.events.map((e: { type: string; severity: string; data: { level: string } }) => [
      e.type,
      e.data.level,
      e.severity,
    ])).toEqual([
      ['console', 'log', 'debug'],
      ['console', 'info', 'info'],
      ['console', 'warn', 'warn'],
      ['console', 'error', 'error'],
      ['native', 'trace', 'debug'],
      ['native', 'unknown', 'debug'],
      ['native', 'info', 'info'],
    ]);
    client.disconnect();
  });

  it('normalizes fractional native log timestamps before uploading', async () => {
    const fetch = jest.fn()
      .mockResolvedValueOnce(response(201, openBody))
      .mockResolvedValueOnce(response(200, {
        ok: true,
        ackThrough: 1,
        expectedSequence: 2,
        rejected: [],
      }));
    const client = new HubClient({
      fetch,
      featureProvider: createFeatureProvider(),
    });

    client.configure({ appId: 'com.example.audit', endpoint: 'http://10.20.4.10:3800' });
    client.connect();
    await flushPromises();
    client.capture('native', { timestamp: 1700000000000.625, level: 'warn' });
    await client.syncNow();

    const request = JSON.parse(fetch.mock.calls[1]![1].body);
    expect(request.events[0]).toMatchObject({
      type: 'native',
      timestamp: 1700000000000,
    });
    client.disconnect();
  });

  it('uploads captured records and returns to paused in a release build', async () => {
    // @ts-expect-error __DEV__ is a React Native global
    global.__DEV__ = false;
    const fetch = jest.fn()
      .mockResolvedValueOnce(response(201, openBody))
      .mockResolvedValueOnce(response(200, {
        ok: true,
        ackThrough: 1,
        expectedSequence: 2,
        rejected: [],
      }));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });

    client.configure({ appId: 'com.example.audit', endpoint: 'http://10.20.4.10:3800' });
    client.capture('console', { message: 'hello' });
    await client.syncNow();

    const eventRequest = fetch.mock.calls.find(([url, init]) =>
      String(url).includes('/events') && init?.method === 'POST',
    );
    expect(eventRequest).toBeDefined();
    expect(JSON.parse(eventRequest![1]!.body).events).toHaveLength(1);
    expect(client.getStatus().state).toBe('paused');
    client.disconnect();
  });

  it('coalesces concurrent session opens into one request', async () => {
    const fetch = jest.fn().mockResolvedValue(response(201, openBody));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    const internals = client as unknown as { _openSession(): Promise<void> };

    client.configure({ appId: 'com.example.audit', endpoint: 'http://10.20.4.10:3800' });
    client.connect();
    const reopenFromEvents = internals._openSession();
    const reopenFromHeartbeat = internals._openSession();

    try {
      await flushPromises();
      expect(fetch).toHaveBeenCalledTimes(1);
      await Promise.all([reopenFromEvents, reopenFromHeartbeat]);
    } finally {
      await flushPromises();
      client.disconnect();
    }
  });

  it('freezes the sanitized JSON snapshot at capture time', async () => {
    const fetch = transport();
    const client = makeClient(fetch);
    const entry = { timestamp: 1700000000000, response: { value: 'before' } };
    client.capture('network', entry);
    entry.response.value = 'after';
    client.connect();
    try {
      await client.syncNow();
      expect(batches(fetch)[0].events[0].data.response).toEqual({ value: 'before' });
    } finally { client.disconnect(); }
  });

  it('retries the same in-flight batch after a transient events failure', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const fetch = jest.fn()
      .mockResolvedValueOnce(response(201, openBody))
      .mockResolvedValueOnce(response(503, { ok: false }))
      .mockResolvedValueOnce(response(200, {
        ok: true,
        ackThrough: 1,
        expectedSequence: 2,
        rejected: [],
      }));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    client.configure({ appId: 'com.example.audit', endpoint: 'http://10.20.4.10:3800' });
    client.connect();
    client.capture('console', { message: 'retry-me' });
    await jest.advanceTimersByTimeAsync(50);
    expect(fetch).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(1005);

    expect(fetch).toHaveBeenCalledTimes(3);
    const firstAttempt = JSON.parse(fetch.mock.calls[1]![1].body);
    const retry = JSON.parse(fetch.mock.calls[2]![1].body);
    expect(retry.firstSequence).toBe(firstAttempt.firstSequence);
    expect(retry.events).toEqual(firstAttempt.events);
    client.disconnect();
  });
  it('coalesces Upload Once, freezes its boundary and includes the frozen gap', async () => {
    jest.useFakeTimers();
    const fetch = transport();
    const client = makeClient(fetch);
    client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
    client.connect({ live: false });
    try {
      for (let i = 0; i < 4097; i++) client.capture('channel.ble', { message: 'frame', i });
      const once = client.syncNow();
      expect(client.syncNow()).toBe(once);
      await jest.advanceTimersByTimeAsync(2);
      client.capture('channel.ble', { message: 'after cutoff' });
      await jest.advanceTimersByTimeAsync(100);
      await once;
      const events = batches(fetch).flatMap(batch => batch.events);
      expect(events.map(event => event.sequence)).toEqual(Array.from({ length: 4097 }, (_, i) => i + 1));
      expect(events.at(-1)).toMatchObject({ type: 'gap', data: { dropped: 1, byType: { 'channel.ble': 1 } } });
      expect(client.getStatus().queued).toBe(1);
      expect(client.isSyncPaused()).toBe(true);
    } finally { client.disconnect(); }
  });

  it('sizes UTF-8 batches and sums dropped records', async () => {
    jest.useFakeTimers();
    const fetch = transport();
    const client = makeClient(fetch);
    client.connect({ live: false });
    try {
      const message = '中'.repeat(20_000);
      for (let i = 0; i < 71; i++) client.capture('console', { message });
      const once = client.syncNow();
      await jest.advanceTimersByTimeAsync(200);
      await once;
      const events = batches(fetch).flatMap(batch => batch.events);
      expect(events.filter(event => event.type === 'gap')).toEqual([expect.objectContaining({ data: expect.objectContaining({ dropped: 2 }) })]);
      expect(events.filter(event => event.type === 'console')).toHaveLength(69);
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/events')).every(([, init]) => Buffer.byteLength(init.body!) <= 256 * 1024)).toBe(true);
    } finally { client.disconnect(); }
  });
  it('sends a standalone gap after the only producer stops without an admissible record', async () => {
    jest.useFakeTimers();
    const fetch = transport();
    const client = makeClient(fetch);
    client.connect({ live: false });
    try {
      client.capture('console', { message: '中'.repeat(22_000) });
      const once = client.syncNow();
      await jest.advanceTimersByTimeAsync(5);
      await once;
      expect(batches(fetch)).toEqual([{ firstSequence: 1, events: [expect.objectContaining({
        sequence: 1, type: 'gap', data: { dropped: 1, byType: { console: 1 }, stage: 'hub-buffer' },
      })] }]);
    } finally { client.disconnect(); }
  });

  it('retains endpoint ignore lease across disconnect and releases it on dispose', async () => {
    const { isHttpUrlIgnored } = require('../../utils/httpInterceptor') as typeof import('../../utils/httpInterceptor');
    const fetch = transport();
    const client = makeClient(fetch);
    client.configure({ appId: 'com.test.app', endpoint: 'http://hub.example.test:3800' });
    expect(isHttpUrlIgnored('http://hub.example.test:3800/api/v1/apps/com.test.app/sessions')).toBe(true);
    client.disconnect();
    expect(isHttpUrlIgnored('http://hub.example.test:3800/api/v1/apps/com.test.app/sessions')).toBe(true);
    client.dispose();
    expect(isHttpUrlIgnored('http://hub.example.test:3800/api/v1/apps/com.test.app/sessions')).toBe(false);
  });

  it('syncs session meta on open, deduplicates identical updates, and patches dynamic changes', async () => {
    const fetch = jest.fn()
      .mockResolvedValueOnce(response(201, openBody))
      .mockResolvedValueOnce(response(200, { ok: true }))
      .mockResolvedValueOnce(response(200, { ok: true }))
      .mockResolvedValueOnce(response(200, { ok: true }));
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    try {
      client.configure({ appId: 'com.example.audit', endpoint: 'http://10.20.4.10:3800' });
      const initialMeta = {
        account: { id: 'acc-1', label: '138****0001' },
        items: [{ id: 'VIN-1', label: 'Model A', active: true }],
      };
      client.setSessionMeta(initialMeta);
      client.connect();
      await flushPromises();

      const patchCalls = () => fetch.mock.calls.filter(([, init]) => init.method === 'PATCH');
      expect(patchCalls()).toHaveLength(1);
      expect(JSON.parse(patchCalls()[0]![1].body)).toEqual({ meta: initialMeta });

      // Identical payload should be deduplicated
      client.setSessionMeta({
        account: { id: 'acc-1', label: '138****0001' },
        items: [{ id: 'VIN-1', label: 'Model A', active: true }],
      });
      await flushPromises();
      expect(patchCalls()).toHaveLength(1);

      // Switching active vehicle sends a new PATCH
      const switchedMeta = {
        account: { id: 'acc-1', label: '138****0001' },
        items: [
          { id: 'VIN-1', label: 'Model A' },
          { id: 'VIN-2', label: 'Model B', active: true },
        ],
      };
      client.setSessionMeta(switchedMeta);
      await flushPromises();
      expect(patchCalls()).toHaveLength(2);
      expect(JSON.parse(patchCalls()[1]![1].body)).toEqual({ meta: switchedMeta });

    } finally {
      client.disconnect();
    }
  });

  it.each([
    { previousStatus: 200, nextAccount: 'account-b' },
    { previousStatus: 400, nextAccount: 'account-a' },
  ])('clears session metadata when reconfigured for a different app (previous PATCH: $previousStatus)', async ({ previousStatus, nextAccount }) => {
    jest.useFakeTimers();
    const requests: { url: string; method: string; body: any }[] = [];
    const fetch = jest.fn(async (url: string, init: { method: string; body?: string }) => {
      requests.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      if (url.endsWith('/sessions')) return response(201, { ...openBody, sessionId: JSON.parse(init.body!).sessionId });
      if (init.method === 'PATCH' && url.includes('/apps/app-a/')) return response(previousStatus, { ok: previousStatus === 200 });
      return response(200, { ok: true });
    });
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    try {
      client.configure({ appId: 'app-a', endpoint: 'http://hub:3800' });
      client.setSessionMeta({ account: { id: 'account-a' } });
      client.connect();
      await jest.advanceTimersByTimeAsync(1);

      const patches = () => requests.filter(request => request.method === 'PATCH');
      expect(patches()).toHaveLength(1);
      expect(patches()[0]!.body).toEqual({ meta: { account: { id: 'account-a' } } });
      if (previousStatus === 400) expect(client.getStatus().error).toContain('400');

      client.configure({ appId: 'app-b', endpoint: 'http://hub:3800' });
      expect(client.getStatus().error).toBeUndefined();
      client.connect();
      await jest.advanceTimersByTimeAsync(1);

      expect(patches()).toHaveLength(1);
      expect(requests.filter(request => request.url.includes('/apps/app-b/'))).toHaveLength(1);

      client.setSessionMeta({ account: { id: nextAccount } });
      await jest.advanceTimersByTimeAsync(1);
      expect(patches()).toHaveLength(2);
      expect(patches()[1]!.url).toContain('/apps/app-b/');
      expect(patches()[1]!.body).toEqual({ meta: { account: { id: nextAccount } } });
    } finally { client.disconnect(); }
  });

  it('retains session metadata set before configuration when reconfiguring the same app', async () => {
    jest.useFakeTimers();
    const patches: { url: string; body: unknown }[] = [];
    const fetch = jest.fn(async (url: string, init: { method: string; body?: string }) => {
      const body = JSON.parse(init.body!);
      if (init.method === 'PATCH') patches.push({ url, body });
      return url.endsWith('/sessions') ? response(201, { ...openBody, sessionId: body.sessionId }) : response(200, { ok: true });
    });
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    const meta = { account: { id: 'account-a' } };
    try {
      client.setSessionMeta(meta);
      client.configure({ appId: 'app-a', endpoint: 'http://hub:3800' });
      client.connect();
      await jest.advanceTimersByTimeAsync(1);

      client.configure({ appId: 'app-a', endpoint: 'http://other-hub:3800' });
      client.connect();
      await jest.advanceTimersByTimeAsync(1);

      expect(patches.map(request => request.url.split('/api/')[0])).toEqual(['http://hub:3800', 'http://other-hub:3800']);
      expect(patches.map(request => request.body)).toEqual([{ meta }, { meta }]);
    } finally { client.disconnect(); }
  });

  it('keeps each account’s queued logs in its own session when uploading after a switch', async () => {
    jest.useFakeTimers();
    const requests: { url: string; method: string; body: any }[] = [];
    const fetch = jest.fn(async (url: string, init: { method: string; body?: string }) => {
      const body = JSON.parse(init.body!);
      requests.push({ url, method: init.method, body });
      if (url.endsWith('/sessions')) return response(201, { ...openBody, sessionId: body.sessionId });
      if (url.endsWith('/events')) return response(200, { ok: true, ackThrough: body.events.at(-1).sequence, rejected: [] });
      return response(200, { ok: true });
    });
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    try {
      client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
      client.setSessionMeta({ account: { id: 'A' } });
      client.connect({ live: false });
      const initial = client.syncNow();
      await jest.advanceTimersByTimeAsync(5);
      await initial;
      const previousPatchCount = requests.filter(request => request.method === 'PATCH').length;
      client.capture('console', { message: 'A log' });
      client.setSessionMeta(null);
      client.setSessionMeta({ account: { id: 'B' } });
      client.capture('console', { message: 'B log' });
      await jest.advanceTimersByTimeAsync(30_000);
      expect(requests.filter(request => request.method === 'PATCH')).toHaveLength(previousPatchCount);
      expect(requests.filter(request => request.url.endsWith('/events'))).toHaveLength(0);

      const upload = client.syncNow();
      await jest.advanceTimersByTimeAsync(50);
      await upload;
      const patches = requests.filter(request => request.method === 'PATCH');
      const events = requests.filter(request => request.url.endsWith('/events'));
      const a = patches.find(request => request.body.meta?.account?.id === 'A')!;
      const b = patches.find(request => request.body.meta?.account?.id === 'B')!;
      expect(a.url).not.toBe(b.url);
      expect(events.map(request => [request.url, request.body.events[0].data.message])).toEqual([
        [a.url + '/events', 'A log'],
        [b.url + '/events', 'B log'],
      ]);
      expect(client.isSyncPaused()).toBe(true);
    } finally { client.disconnect(); }
  });

  it('uses the latest queued account when an earlier metadata PATCH finishes', async () => {
    jest.useFakeTimers();
    let finishPatch!: () => void;
    const pending = new Promise<void>(resolve => { finishPatch = resolve; });
    const accounts = new Map<string, string>();
    const delivered: Array<[string | undefined, string]> = [];
    const client = new HubClient({ featureProvider: createFeatureProvider(), fetch: async (url, init) => {
      const body = JSON.parse(init.body!);
      if (url.endsWith('/sessions')) return response(201, { ...openBody, sessionId: body.sessionId });
      if (init.method === 'PATCH') {
        accounts.set(url, body.meta.account.id);
        if (body.meta.account.id === 'A') await pending;
      }
      if (url.endsWith('/events')) {
        delivered.push([accounts.get(url.slice(0, -'/events'.length)), body.events[0].data.message]);
        return response(200, { ok: true, ackThrough: body.events.at(-1).sequence, rejected: [] });
      }
      return response(200, { ok: true });
    } });
    try {
      client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
      client.setSessionMeta({ account: { id: 'A' } });
      client.connect({ live: true });
      await jest.advanceTimersByTimeAsync(1);
      expect([...accounts.values()]).toEqual(['A']);
      client.setSessionMeta({ account: { id: 'B' } });
      await jest.advanceTimersByTimeAsync(1);
      client.setSessionMeta({ account: { id: 'C' } });
      client.capture('console', { message: 'C log' });
      finishPatch();
      await jest.advanceTimersByTimeAsync(500);
      expect(delivered).toEqual([['C', 'C log']]);
    } finally { client.disconnect(); }
  });

  it('stores logs under separate account sessions through the actual Hub API', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { createHubServer } = require('../../../node/hub/src/server/hubServer');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-account-regression-'));
    const server = createHubServer({ dataDir: dir, port: 0, bindAddress: '127.0.0.1' });
    const started = await server.start();
    const base = `http://127.0.0.1:${started.address.port}`;
    const client = new HubClient({ featureProvider: createFeatureProvider() });
    try {
      client.configure({ appId: 'review.app', endpoint: base });
      client.setSessionMeta({ account: { id: 'A' }, items: [{ id: 'VIN-A', active: true }] });
      client.connect({ live: false });
      await client.syncNow();
      client.capture('console', { message: 'A log' });
      client.setSessionMeta(null);
      client.setSessionMeta({ account: { id: 'B' }, items: [{ id: 'VIN-B', active: true }] });
      client.capture('console', { message: 'B log' });
      await client.syncNow();

      const list = await (await fetch(`${base}/api/v1/apps/review.app/sessions`)).json() as {
        sessions: { sessionId: string; meta: { account: { id: string } } }[];
      };
      expect(list.sessions).toHaveLength(2);
      for (const session of list.sessions) {
        const result = await (await fetch(`${base}/api/v1/apps/review.app/sessions/${session.sessionId}/events`)).json() as {
          events: { data: { message: string } }[];
        };
        expect(result.events.map(event => event.data.message)).toEqual([`${session.meta.account.id} log`]);
      }
    } finally {
      client.disconnect();
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('limits a large garage while keeping the selected vehicle and reporting omissions', async () => {
    const requests: any[] = [];
    const fetch = jest.fn(async (url: string, init: { method: string; body?: string }) => {
      const body = JSON.parse(init.body!);
      if (init.method === 'PATCH') requests.push(body);
      return url.endsWith('/sessions') ? response(201, { ...openBody, sessionId: body.sessionId }) : response(200, { ok: true });
    });
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    try {
      client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
      client.setSessionMeta({ account: { id: 'A' }, items: Array.from({ length: 40 }, (_, index) => ({
        id: `VIN-${index}`, label: '车型'.repeat(35), ...(index === 39 ? { active: true } : {}),
      })) });
      client.connect();
      await flushPromises();
      const meta = requests[0].meta;
      expect(meta.items.length).toBeLessThanOrEqual(32);
      expect(meta.items[0]).toMatchObject({ id: 'VIN-39', active: true });
      expect(meta.omittedItems).toBe(40 - meta.items.length);
      expect(Buffer.byteLength(JSON.stringify(meta))).toBeLessThanOrEqual(4096);
      expect(require('../../../node/hub/src/protocol/validation').normalizeSessionMeta(meta).ok).toBe(true);
    } finally { client.disconnect(); }
  });

  it('reports a rejected metadata update once and retries only after the data changes', async () => {
    jest.useFakeTimers();
    let patchCount = 0;
    const fetch = jest.fn(async (url: string, init: { method: string; body?: string }) => {
      const body = JSON.parse(init.body!);
      if (init.method === 'PATCH') { patchCount++; return response(patchCount === 1 ? 400 : 200, { ok: patchCount !== 1 }); }
      return url.endsWith('/sessions') ? response(201, { ...openBody, sessionId: body.sessionId }) : response(200, { ok: true });
    });
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    try {
      client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
      client.setSessionMeta({ account: { id: 'A' } });
      client.connect();
      await jest.advanceTimersByTimeAsync(30_000);
      expect(patchCount).toBe(1);
      expect(client.getStatus().error).toContain('400');
      client.setSessionMeta({ account: { id: 'A', label: 'changed' } });
      await jest.advanceTimersByTimeAsync(1);
      expect(patchCount).toBe(2);
      expect(client.getStatus().error).toBeUndefined();
    } finally { client.disconnect(); }
  });

  it('retries an unacknowledged in-flight batch before rotating across an account boundary', async () => {
    jest.useFakeTimers();
    let failFirstEvents = true;
    const requests: { url: string; method: string; body: any }[] = [];
    const fetch = jest.fn(async (url: string, init: { method: string; body?: string }) => {
      const body = JSON.parse(init.body!);
      requests.push({ url, method: init.method, body });
      if (url.endsWith('/sessions')) return response(201, { ...openBody, sessionId: body.sessionId });
      if (url.endsWith('/events')) {
        if (failFirstEvents) {
          failFirstEvents = false;
          return response(503, { ok: false });
        }
        return response(200, { ok: true, ackThrough: body.events.at(-1).sequence, rejected: [] });
      }
      return response(200, { ok: true });
    });
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    try {
      client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
      client.setSessionMeta({ account: { id: 'A' } });
      client.connect();
      await flushPromises();

      client.capture('console', { message: 'A-before-switch' });
      client.setSessionMeta({ account: { id: 'B' } });
      client.capture('console', { message: 'B-after-switch' });

      await jest.advanceTimersByTimeAsync(60);
      expect(client.getStatus().state).toBe('hub_not_ready');

      await jest.advanceTimersByTimeAsync(1100);
      await jest.advanceTimersByTimeAsync(100);

      const sessions = requests.filter(r => r.url.endsWith('/sessions')).map(r => r.body.sessionId);
      expect(sessions).toHaveLength(2);
      const [sessionA, sessionB] = sessions;
      const deliveredEvents = requests.filter((r, idx) => r.url.endsWith('/events') && idx > requests.findIndex(first => first.url.endsWith('/events')));
      expect(deliveredEvents.map(r => [r.url.includes(sessionA) ? 'A' : r.url.includes(sessionB) ? 'B' : '?', r.body.firstSequence, r.body.events[0].data.message])).toEqual([
        ['A', 1, 'A-before-switch'],
        ['B', 1, 'B-after-switch'],
      ]);
      expect(client.getStatus()).toMatchObject({ state: 'connected', queued: 0, numbered: 0 });
    } finally { client.disconnect(); }
  });

  it('retries transient metadata PATCH failure via backoff even when event buffer is empty and restores connected state', async () => {
    jest.useFakeTimers();
    let patchAttempts = 0;
    const fetch = jest.fn(async (url: string, init: { method: string; body?: string }) => {
      const body = JSON.parse(init.body!);
      if (url.endsWith('/sessions')) return response(201, { ...openBody, sessionId: body.sessionId });
      if (init.method === 'PATCH') {
        patchAttempts += 1;
        return patchAttempts === 1 ? response(503, { ok: false }) : response(200, { ok: true });
      }
      return response(200, { ok: true });
    });
    const client = new HubClient({ fetch, featureProvider: createFeatureProvider() });
    try {
      client.configure({ appId: 'app', endpoint: 'http://hub:3800' });
      client.setSessionMeta({ account: { id: 'A' } });
      client.connect();
      await jest.advanceTimersByTimeAsync(0);
      expect(patchAttempts).toBe(1);
      expect(client.getStatus().state).toBe('hub_not_ready');

      await jest.advanceTimersByTimeAsync(1100);
      expect(patchAttempts).toBe(2);
      expect(client.getStatus()).toMatchObject({ state: 'connected', error: undefined });
    } finally { client.disconnect(); }
  });
});
