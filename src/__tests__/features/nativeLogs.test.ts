import { NativeModules } from 'react-native';
import { createNativeLogsFeature, _resetNativeLogsForTesting } from '../../features/nativeLogs';
import type { FeatureContext } from '../../types/feature';
import { MemoryStorageAdapter } from '../../utils/StorageAdapter';
import { createLogRuntime } from '../../utils/logRuntime';

const testCtx = (): FeatureContext => ({
  owner: Symbol('native-test'),
  signal: new AbortController().signal,
  isCurrent: () => true,
  setStatus() {},
});

async function flushPromises(n = 5): Promise<void> {
  for (let i = 0; i < n; i++) {
    await Promise.resolve();
  }
}

describe('createNativeLogsFeature', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    NativeModules.DebugToolkitNativeLogs = {
      startCapture: jest.fn(async () => ({ ok: true })),
      drainLogs: jest.fn(async () => [
        { timestamp: 10, platform: 'android', level: 'info', source: 'logcat', tag: 'Demo', message: 'ready' },
        { timestamp: 11, platform: 'android', level: 'debug', source: 'logcat', tag: 'Skip', message: 'ignore' },
      ]),
      stopCapture: jest.fn(async () => ({ ok: true })),
      getStatus: jest.fn(async () => ({ available: true, capturing: true })),
    };
    _resetNativeLogsForTesting();
  });

  afterEach(() => {
    jest.useRealTimers();
    delete NativeModules.DebugToolkitNativeLogs;
    _resetNativeLogsForTesting();
  });

  it('starts native capture, drains logs, filters tags, and stores entries', async () => {
    const logStorage = new MemoryStorageAdapter();
    const feature = createNativeLogsFeature(
      { pollIntervalMs: 100, includeTags: ['Demo'] },
      testRuntime(logStorage),
    );

    feature.start(testCtx());
    await flushPromises();
    jest.advanceTimersByTime(100);
    await flushPromises();

    expect(feature.getSnapshot()).toEqual([{
      id: '0', timestamp: 10, platform: 'android', level: 'info',
      source: 'logcat', tag: 'Demo', message: 'ready',
    }]);

    feature.dispose();
    expect(NativeModules.DebugToolkitNativeLogs.stopCapture).toHaveBeenCalled();
  });

  it('does not start a timer when native capability is missing', () => {
    delete NativeModules.DebugToolkitNativeLogs;
    const logStorage = new MemoryStorageAdapter();
    const feature = createNativeLogsFeature(undefined, testRuntime(logStorage));
    feature.start(testCtx());
    expect(jest.getTimerCount()).toBe(0);
    feature.dispose();
  });

  it('filters levels and stateful tags repeatedly while respecting maxLogs', async () => {
    const pattern = /Demo/g;
    pattern.lastIndex = 3;
    const runtime = testRuntime();
    const feature = createNativeLogsFeature({ minLevel: 'info', includeTags: [pattern], maxLogs: 1 }, runtime);
    feature.start(testCtx());
    await flushPromises();
    for (let i = 0; i < 3; i++) { jest.advanceTimersByTime(500); await flushPromises(); }
    expect(feature.getSnapshot()).toHaveLength(1);
    expect(feature.getSnapshot()[0]!.message).toBe('ready');
    expect(pattern.lastIndex).toBe(3);
    feature.dispose();
  });

  it('does not install a timer after pending native start is cancelled', async () => {
    let resolve!: (value: { ok: boolean }) => void;
    NativeModules.DebugToolkitNativeLogs.startCapture.mockImplementation(() => new Promise(r => { resolve = r; }));
    const runtime = testRuntime();
    const feature = createNativeLogsFeature(undefined, runtime);
    feature.start(testCtx());
    feature.dispose();
    NativeModules.DebugToolkitNativeLogs.stopCapture.mockClear();
    resolve({ ok: true });
    await flushPromises();
    expect(jest.getTimerCount()).toBe(0);
    expect(NativeModules.DebugToolkitNativeLogs.stopCapture).toHaveBeenCalled();
  });

  it('late startup from a released owner cannot stop its replacement', async () => {
    let resolveFirst!: (value: { ok: boolean }) => void;
    NativeModules.DebugToolkitNativeLogs.startCapture.mockImplementationOnce(() => new Promise(r => { resolveFirst = r; }));
    const first = createNativeLogsFeature(undefined, testRuntime());
    const second = createNativeLogsFeature(undefined, testRuntime());
    first.start(testCtx());
    first.dispose();
    second.start(testCtx());
    await flushPromises(10);
    expect(jest.getTimerCount()).toBe(1);
    NativeModules.DebugToolkitNativeLogs.stopCapture.mockClear();
    resolveFirst({ ok: true });
    await flushPromises(10);
    expect(NativeModules.DebugToolkitNativeLogs.stopCapture).not.toHaveBeenCalled();
    jest.advanceTimersByTime(500);
    await flushPromises(10);
    expect(second.getSnapshot()).toHaveLength(2);
    expect(first.getSnapshot()).toHaveLength(0);
    second.dispose();
    expect(NativeModules.DebugToolkitNativeLogs.stopCapture).toHaveBeenCalledTimes(1);
  });

  it('releasing one mounted owner leaves the other owner capturing', async () => {
    const first = createNativeLogsFeature(undefined, testRuntime());
    const second = createNativeLogsFeature(undefined, testRuntime());
    first.start(testCtx()); second.start(testCtx());
    await flushPromises(10);
    NativeModules.DebugToolkitNativeLogs.stopCapture.mockClear();
    first.dispose();
    expect(NativeModules.DebugToolkitNativeLogs.stopCapture).not.toHaveBeenCalled();
    second.dispose();
    expect(NativeModules.DebugToolkitNativeLogs.stopCapture).toHaveBeenCalledTimes(1);
  });

  it('waits for a retiring stop before starting a replacement', async () => {
    const first = createNativeLogsFeature(undefined, testRuntime());
    first.start(testCtx());
    await flushPromises(10);
    let finishStop!: (value: { ok: boolean }) => void;
    NativeModules.DebugToolkitNativeLogs.stopCapture.mockImplementationOnce(() => new Promise(r => { finishStop = r; }));
    first.dispose();
    NativeModules.DebugToolkitNativeLogs.startCapture.mockClear();
    const second = createNativeLogsFeature(undefined, testRuntime());
    second.start(testCtx());
    await flushPromises(10);
    expect(NativeModules.DebugToolkitNativeLogs.startCapture).not.toHaveBeenCalled();
    finishStop({ ok: true });
    await flushPromises(10);
    expect(NativeModules.DebugToolkitNativeLogs.startCapture).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);
    second.dispose();
  });

  it('stops the retained capture when its replacement fails to start', async () => {
    const first = createNativeLogsFeature(undefined, testRuntime());
    first.start(testCtx());
    await flushPromises(10);
    let failStart!: (value: { ok: boolean }) => void;
    NativeModules.DebugToolkitNativeLogs.startCapture.mockImplementationOnce(() => new Promise(r => { failStart = r; }));
    const second = createNativeLogsFeature(undefined, testRuntime());
    second.start(testCtx());
    first.dispose();
    NativeModules.DebugToolkitNativeLogs.stopCapture.mockClear();
    failStart({ ok: false });
    await flushPromises(10);
    expect(NativeModules.DebugToolkitNativeLogs.stopCapture).toHaveBeenCalledTimes(1);
    second.dispose();
  });

  it.each(['false', 'reject'] as const)('releasing the last pending owner stops retained capture before its startup returns %s', async outcome => {
    const first = createNativeLogsFeature(undefined, testRuntime());
    first.start(testCtx());
    await flushPromises(10);
    let resolveStart!: (value: { ok: boolean }) => void;
    let rejectStart!: (error: Error) => void;
    NativeModules.DebugToolkitNativeLogs.startCapture.mockImplementationOnce(() => new Promise((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    }));
    const second = createNativeLogsFeature(undefined, testRuntime());
    second.start(testCtx());
    NativeModules.DebugToolkitNativeLogs.stopCapture.mockClear();
    first.dispose();
    expect(NativeModules.DebugToolkitNativeLogs.stopCapture).not.toHaveBeenCalled();
    second.dispose();
    expect(NativeModules.DebugToolkitNativeLogs.stopCapture).toHaveBeenCalledTimes(1);
    if (outcome === 'false') { resolveStart({ ok: false }); }
    else { rejectStart(new Error('cancelled startup failed')); }
    await flushPromises(10);
    expect(NativeModules.DebugToolkitNativeLogs.stopCapture).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('reports a failed native start without polling', async () => {
    NativeModules.DebugToolkitNativeLogs.startCapture.mockResolvedValue({ ok: false });
    const runtime = testRuntime();
    const feature = createNativeLogsFeature(undefined, runtime);
    feature.start(testCtx());
    await flushPromises();
    expect(jest.getTimerCount()).toBe(0);
    expect(runtime.getCapabilityIssues()).toContainEqual(expect.objectContaining({ path: 'native' }));
    feature.dispose();
  });

  it('clears persisted native logs', async () => {
    const logStorage = new MemoryStorageAdapter();
    const feature = createNativeLogsFeature({ pollIntervalMs: 100 }, testRuntime(logStorage));

    feature.start(testCtx());
    await flushPromises();
    jest.advanceTimersByTime(100);
    await flushPromises();

    feature.clear?.();
    expect(feature.getSnapshot()).toEqual([]);
    feature.dispose();
  });
});

function testRuntime(logDisk = new MemoryStorageAdapter()) {
  return createLogRuntime({
    history: { enabled: true, maxSessions: 5 },
    logDisk,
    preferenceDisk: new MemoryStorageAdapter(),
  });
}
