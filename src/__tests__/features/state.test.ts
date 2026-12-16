import { createStateFeature } from '../../features/state';
import { resolveStateLogTitle } from '../../features/state/StateLogTab';
import { summarizeStateDiff } from '../../features/state/summarizeStateDiff';
import type { FeatureContext } from '../../core/runtimeTypes';

function context() {
  const controller = new AbortController();
  const ctx: FeatureContext = { owner: Symbol(), signal: controller.signal, isCurrent: () => !controller.signal.aborted, setStatus: jest.fn() };
  return { controller, ctx };
}

test('initial snapshot is not a change; later changes preserve serializable before and after with computed summary', () => {
  const action = jest.fn();
  let state: Record<string, unknown> = { count: 0, action };
  state.self = state;
  let notify!: () => void;
  const release = jest.fn();
  const feature = createStateFeature({ adapters: [{ id: 'cart', getSnapshot: () => state, subscribe(listener) { notify = listener; return release; } }] });
  const { controller, ctx } = context();
  feature.start(ctx);
  expect(feature.getSnapshot()).toEqual([]);
  state.count = 99;
  state = { count: 1, action }; notify(); notify();
  state.count = 100;
  expect(feature.getSnapshot()).toEqual([
    expect.objectContaining({
      storeId: 'cart',
      action: 'change',
      summary: 'count: 0→1, self: [Circular]→undefined',
      before: { count: 0, action: '[Function]', self: '[Circular]' },
      after: { count: 1, action: '[Function]' },
    }),
  ]);
  expect(action).not.toHaveBeenCalled();
  controller.abort(); feature.dispose();
  expect(release).toHaveBeenCalledTimes(1);
});

test('manual channel works without adapters and discards calls before start or after cancellation', () => {
  const appended: Array<Record<string, unknown>> = [];
  const feature = createStateFeature({ maxLogs: 1 }, entry => appended.push(entry as unknown as Record<string, unknown>));
  const { ctx, controller } = context();
  feature.record('cart', { action: 'early', before: 0, after: 1 });
  feature.start(ctx);
  expect(ctx.setStatus).toHaveBeenLastCalledWith({ phase: 'empty', issues: [] });
  expect(feature.getSnapshot()).toEqual([]);
  feature.record('cart', { action: 'add', before: 1, after: 2 });
  feature.record('cart', { action: 'remove', before: 2, after: 1 });
  expect(feature.getSnapshot()).toEqual([expect.objectContaining({ action: 'remove', summary: '2→1' })]);
  expect(appended[0]).toMatchObject({ storeId: 'cart', action: 'add', before: 1, after: 2, summary: '1→2' });
  expect(appended[0]).not.toHaveProperty('storeName');
  expect(appended[0]).not.toHaveProperty('prevState');
  expect(appended[0]).not.toHaveProperty('nextState');
  controller.abort(); feature.record('cart', { action: 'late', before: 1, after: 9 });
  expect(feature.getSnapshot()).toEqual([]);
});

test('one broken source reports its path and does not prevent other subscriptions or cleanup', () => {
  let notify!: () => void;
  let value = 1;
  const release = jest.fn(() => { throw new Error('release'); });
  const feature = createStateFeature({ adapters: [
    { id: 'broken', getSnapshot() { throw new Error('broken'); }, subscribe: jest.fn() },
    { id: 'working', getSnapshot: () => value, subscribe(listener) { notify = listener; return release; } },
  ] });
  const { ctx } = context(); feature.start(ctx);
  expect(ctx.setStatus).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'error', issues: [expect.objectContaining({ path: 'state.adapters[0]' })] }));
  value = 2; notify();
  expect(feature.getSnapshot()).toHaveLength(1);
  expect(() => feature.dispose()).not.toThrow();
  expect(release).toHaveBeenCalledTimes(1);
});

test('summarizeStateDiff formats field diffs, truncates strings >24 chars, collapses objects/arrays, caps at 3 fields, and skips functions', () => {
  const unchangedSubtree = { huge: Array.from({ length: 50 }, (_, i) => i) };
  expect(summarizeStateDiff(
    {
      locked: true,
      power: 'off',
      unchangedSubtree,
      setLocked: () => {},
    },
    {
      locked: false,
      power: 'on',
      unchangedSubtree,
      setLocked: () => {},
    },
    'change',
  )).toBe('locked: true→false, power: off→on');

  expect(summarizeStateDiff(
    {
      soc: 82,
      alerts: ['low'],
      profile: { name: 'a' },
      note: 'short',
      extra: 1,
    },
    {
      soc: 81,
      alerts: ['low', 'tire'],
      profile: { name: 'b' },
      note: 'abcdefghijklmnopqrstuvwxyz012345',
      extra: 2,
    },
    'change',
  )).toBe('soc: 82→81, alerts: […], profile: {…} (+2 more)');

  expect(summarizeStateDiff(
    { note: 'old' },
    { note: 'abcdefghijklmnopqrstuvwxyz012345' },
  )).toBe('note: old→abcdefghijklmnopqrstuvwx…');

  expect(summarizeStateDiff({ a: 1 }, { a: 1 }, 'change')).toBe('');
  expect(summarizeStateDiff({ a: 1 }, { a: 1 }, 'hydrate')).toBe('hydrate');
});

test('resolveStateLogTitle prefers precomputed summary and falls back cleanly for legacy entries', () => {
  const withSummary = resolveStateLogTitle({
    id: '1',
    timestamp: 1000,
    storeId: 'vehicle',
    action: 'change',
    before: { locked: true },
    after: { locked: false },
    summary: 'locked: true→false',
  });
  expect(withSummary.title).toBe('locked: true→false');
  expect(withSummary.changes).toEqual(['locked']);

  const legacyWithoutSummary = resolveStateLogTitle({
    id: '2',
    timestamp: 1001,
    storeId: 'vehicle',
    action: 'change',
    before: { locked: true, power: 'off' },
    after: { locked: false, power: 'on' },
  });
  expect(legacyWithoutSummary.title).toBe('locked: true→false, power: off→on');
});
