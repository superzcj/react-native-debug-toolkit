import { createConsoleLogFeature, _resetConsoleForTesting, type ConsoleFeature } from '../../features/console';
import type { FeatureContext } from '../../types/feature';
import { createLogRuntime, type LogRuntimeContext } from '../../utils/logRuntime';
import { MemoryStorageAdapter } from '../../utils/StorageAdapter';

const testCtx = (): FeatureContext => ({
  owner: Symbol('console-test'),
  signal: new AbortController().signal,
  isCurrent: () => true,
  setStatus() {},
});

describe('console subscription notifications', () => {
  let feature: ConsoleFeature;
  let runtime: LogRuntimeContext;

  beforeEach(async () => {
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      jest.spyOn(console, level).mockImplementation(() => {});
    }
    runtime = createLogRuntime({
      history: { enabled: false, maxSessions: 5 },
      logDisk: new MemoryStorageAdapter(),
      preferenceDisk: new MemoryStorageAdapter(),
    });
    feature = createConsoleLogFeature({ maxLogs: 3 }, runtime);
    await feature.start(testCtx());
  });

  afterEach(() => {
    feature.dispose();
    runtime.dispose();
    _resetConsoleForTesting();
    jest.restoreAllMocks();
  });

  it('captures synchronously but coalesces subscriber notifications after the logging call stack', async () => {
    const listener = jest.fn();
    let unsubscribe = () => {};
    const notified = new Promise<void>(resolve => {
      unsubscribe = feature.subscribe!(() => { listener(); resolve(); });
    });
    const data = { count: 1 };

    console.log('first');
    console.info('second');
    console.warn(data);
    data.count = 2;
    console.error('last');

    expect(listener).not.toHaveBeenCalled();
    expect(feature.getSnapshot().map(entry => entry.level)).toEqual(['info', 'warn', 'error']);
    expect(feature.getSnapshot()[1]!.data).toEqual([{ count: 1 }]);
    await notified;
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('does not deliver a queued notification after unsubscribe', async () => {
    const listener = jest.fn();
    const unsubscribe = feature.subscribe!(listener);
    feature.record('queued');
    unsubscribe();

    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(listener).not.toHaveBeenCalled();
    expect(feature.getSnapshot()[0]!.data).toEqual(['queued']);
  });

  it('notifies the cleared snapshot without resurrecting pending logs', async () => {
    const listener = jest.fn();
    let unsubscribe = () => {};
    const notified = new Promise<void>(resolve => {
      unsubscribe = feature.subscribe!(() => { listener(feature.getSnapshot()); resolve(); });
    });
    feature.record('queued before clear');
    feature.clear?.();

    expect(feature.getSnapshot()).toEqual([]);
    await notified;
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith([]);
    unsubscribe();
  });

  it('does not notify after feature dispose', async () => {
    const listener = jest.fn();
    const unsubscribe = feature.subscribe!(listener);
    feature.record('queued before dispose');
    feature.dispose();

    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(listener).not.toHaveBeenCalled();
    expect(feature.getSnapshot()).toEqual([]);
    unsubscribe();
  });

  it('defers and coalesces host setStatus updates to a microtask on console logs and record', async () => {
    feature.dispose();
    const setStatus = jest.fn();
    feature = createConsoleLogFeature({ maxLogs: 5 }, runtime);
    await feature.start({ ...testCtx(), setStatus });
    setStatus.mockClear();

    console.warn('render warning');
    feature.record('direct log');
    expect(setStatus).not.toHaveBeenCalled();

    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(setStatus).toHaveBeenCalledTimes(1);
    expect(setStatus).toHaveBeenCalledWith({ phase: 'ready', issues: [] });
  });

  it('does not publish queued setStatus updates after feature dispose', async () => {
    feature.dispose();
    const setStatus = jest.fn();
    feature = createConsoleLogFeature({ maxLogs: 5 }, runtime);
    await feature.start({ ...testCtx(), setStatus });
    setStatus.mockClear();

    console.warn('before dispose');
    feature.dispose();

    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(setStatus).not.toHaveBeenCalled();
  });
});
