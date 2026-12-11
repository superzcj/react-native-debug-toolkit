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

  it('excludes the configured Hub origin via instance-scoped ignoredEndpoints and releases on disconnect', () => {
    const client = new HubClient({ fetch: jest.fn(), featureProvider: createFeatureProvider() });

    client.configure({ appId: 'com.example.audit', endpoint: 'http://10.20.4.10:3800' });
    expect(isHttpUrlIgnored('http://10.20.4.10:3800/api/v1/apps/com.example.audit/sessions'))
      .toBe(true);

    client.disconnect();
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
      severity: 'info',
    });
    expect(fetch.mock.calls[1]![1].headers).toMatchObject({
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    });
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
});
