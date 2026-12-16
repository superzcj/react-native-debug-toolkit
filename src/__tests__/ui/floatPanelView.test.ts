import { Children, isValidElement, useEffect, useReducer, useState, type ReactElement, type ReactNode } from 'react';
import type { AnyDebugFeature } from '../../types';
import { ConsoleLogTab } from '../../features/console/ConsoleLogTab';
import { NativeLogTab } from '../../features/nativeLogs/NativeLogTab';
import { LogListScreen } from '../../ui/shared/LogListScreen';
import { FloatPanelView } from '../../ui/panel/FloatPanelView';
import { getPreference } from '../../utils/debugPreferences';

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (callback: unknown) => callback,
  useEffect: jest.fn(),
  useLayoutEffect: jest.fn(),
  useMemo: (create: () => unknown) => create(),
  useReducer: jest.fn((_: unknown, initial: unknown) => [initial, jest.fn()]),
  useRef: (current: unknown) => ({ current }),
  useState: jest.fn(),
}));
jest.mock('../../ui/floating/FloatIcon', () => ({ FloatIcon: 'FloatIcon' }));
jest.mock('../../ui/panel/DebugPanel', () => ({ DebugPanel: 'DebugPanel' }));
jest.mock('../../utils/debugPreferences', () => ({
  ...jest.requireActual('../../utils/debugPreferences'),
  getPreference: jest.fn(),
  persistPreference: jest.fn(),
}));

function feature(name: string, phase: AnyDebugFeature['status']['phase'] = 'ready'): AnyDebugFeature {
  return {
    name,
    label: name,
    action: name === 'viewInspector',
    status: { phase, issues: [] },
    start: jest.fn(),
    getSnapshot: () => null,
    dispose: jest.fn(),
  };
}

function visiblePage(node: ReactNode): string | undefined {
  if (!isValidElement<{ children?: ReactNode; testID?: string }>(node)) {
    return;
  }
  return node.props.testID ?? Children.toArray(node.props.children).map(visiblePage).find(Boolean);
}

test('keeps the channel page active when a leading View Inspector action times out', async () => {
  const state: unknown[] = [];
  let nextState = 0;
  jest.mocked(useState).mockImplementation((initial?: unknown) => {
    const index = nextState++;
    if (!(index in state)) {
      state[index] = typeof initial === 'function' ? initial() : initial;
    }
    return [state[index], (value: unknown) => { state[index] = value; }];
  });
  jest.mocked(getPreference).mockResolvedValue(null);

  const vehicle = feature('channel.vehicle');
  const network = feature('network');
  function render(inspector: AnyDebugFeature) {
    nextState = 0;
    return FloatPanelView({
      features: [inspector, vehicle, network],
      panelOpen: true,
      onOpenPanel: jest.fn(),
      onClosePanel: jest.fn(),
      onClearAll: jest.fn(),
    });
  }

  expect(visiblePage(render(feature('viewInspector', 'initializing')))).toBe('debug-page-channel.vehicle');
  for (const [effect] of jest.mocked(useEffect).mock.calls) {
    effect();
  }
  await Promise.resolve();
  expect(visiblePage(render(feature('viewInspector', 'error')))).toBe('debug-page-channel.vehicle');
});

function findByType(node: ReactNode, type: string): Record<string, unknown> | undefined {
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (node.type === type) return node.props;
  for (const child of Children.toArray(node.props.children as ReactNode)) {
    const found = findByType(child, type);
    if (found) return found;
  }
  return undefined;
}

test('wires host hubStatus to FloatIcon streaming dot, DebugPanel header, and skips connect snapshot peeking when closed', () => {
  jest.mocked(useEffect).mockClear();
  const state: unknown[] = [];
  let nextState = 0;
  jest.mocked(useState).mockImplementation((initial?: unknown) => {
    const index = nextState++;
    if (!(index in state)) {
      state[index] = typeof initial === 'function' ? initial() : initial;
    }
    return [state[index], (value: unknown) => { state[index] = value; }];
  });
  jest.mocked(getPreference).mockResolvedValue(null);

  const subscribe = jest.fn(() => jest.fn());
  const connect: AnyDebugFeature = {
    name: 'connect',
    label: 'Connect',
    status: { phase: 'ready', issues: [] },
    start: jest.fn(),
    dispose: jest.fn(),
    subscribe,
    getSnapshot: () => null,
  };

  nextState = 0;
  const closed = FloatPanelView({
    features: [connect],
    hubStatus: { state: 'connected', streaming: true, endpoint: 'http://192.0.2.55:3800' },
    panelOpen: false,
    onOpenPanel: jest.fn(),
    onClosePanel: jest.fn(),
    onClearAll: jest.fn(),
  });
  expect(findByType(closed, 'FloatIcon')).toMatchObject({ streaming: true });
  for (const [effect] of jest.mocked(useEffect).mock.calls) {
    effect();
  }
  expect(subscribe).not.toHaveBeenCalled();

  nextState = 0;
  const openedLive = FloatPanelView({
    features: [connect],
    hubStatus: { state: 'connected', streaming: true, endpoint: 'http://192.0.2.55:3800' },
    panelOpen: true,
    onOpenPanel: jest.fn(),
    onClosePanel: jest.fn(),
    onClearAll: jest.fn(),
  });
  expect(findByType(openedLive, 'DebugPanel')).toMatchObject({ syncLabel: 'Live uploading' });

  nextState = 0;
  const openedPaused = FloatPanelView({
    features: [connect],
    hubStatus: { state: 'paused', streaming: false, endpoint: 'http://192.0.2.55:3800' },
    panelOpen: true,
    onOpenPanel: jest.fn(),
    onClosePanel: jest.fn(),
    onClearAll: jest.fn(),
  });
  expect(findByType(openedPaused, 'FloatIcon')).toMatchObject({ streaming: false });
  expect(findByType(openedPaused, 'DebugPanel')).toMatchObject({ syncLabel: 'Paused' });
});

test('passes totalCount and onShowAll to severity tabs and renders hidden-logs action when filtered empty', () => {
  const dispatch = jest.fn();
  jest.mocked(useReducer).mockImplementation((_: unknown, initial: unknown) => [initial, dispatch]);
  const state: unknown[] = [];
  let nextState = 0;
  jest.mocked(useState).mockImplementation((initial?: unknown) => {
    const index = nextState++;
    if (!(index in state)) {
      state[index] = typeof initial === 'function' ? initial() : initial;
    }
    return [state[index], (value: unknown) => { state[index] = value; }];
  });
  jest.mocked(getPreference).mockResolvedValue(null);

  const renderContent = jest.fn(() => null);
  const consoleFeature: AnyDebugFeature = {
    name: 'console',
    label: 'Console',
    status: { phase: 'ready', issues: [] },
    start: jest.fn(),
    dispose: jest.fn(),
    renderContent,
    getSnapshot: () => [
      { id: '1', timestamp: 1, level: 'log', data: ['debug-only'] },
      { id: '2', timestamp: 2, level: 'log', data: ['debug-only-2'] },
    ],
  };

  nextState = 0;
  const tree = FloatPanelView({
    features: [consoleFeature],
    panelOpen: true,
    onOpenPanel: jest.fn(),
    onClosePanel: jest.fn(),
    onClearAll: jest.fn(),
  });

  function findTabProps(node: ReactNode): Record<string, unknown> | undefined {
    if (!isValidElement<Record<string, unknown>>(node)) return undefined;
    if (node.type === renderContent) return node.props;
    for (const child of Children.toArray(node.props.children as ReactNode)) {
      const found = findTabProps(child);
      if (found) return found;
    }
    return undefined;
  }

  const tabProps = findTabProps(tree);
  expect(tabProps).toBeDefined();
  expect(tabProps?.snapshot).toEqual([]);
  expect(tabProps?.totalCount).toBe(2);
  expect(typeof tabProps?.onShowAll).toBe('function');

  (tabProps?.onShowAll as () => void)();
  expect(dispatch).toHaveBeenCalledWith({ type: 'set-query', query: '' });
  expect(dispatch).toHaveBeenCalledWith({ type: 'set-level', level: 'debug' });

  const ConsoleRender = (ConsoleLogTab as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
  const consoleEmptyEl = ConsoleRender({
    snapshot: [],
    totalCount: 2,
    onShowAll: tabProps?.onShowAll,
    feature: consoleFeature,
  });
  expect(isValidElement(consoleEmptyEl) && consoleEmptyEl.type === LogListScreen).toBe(true);
  expect((consoleEmptyEl as ReactElement<Record<string, unknown>>).props).toMatchObject({
    emptyText: 'Logs hidden by the current filters (2)',
    emptyActionLabel: 'Show all',
    onEmptyAction: tabProps?.onShowAll,
  });

  const NativeRender = (NativeLogTab as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
  const nativeEmptyEl = NativeRender({
    snapshot: [],
    totalCount: 3,
    onShowAll: tabProps?.onShowAll,
    feature: feature('native'),
  });
  expect(isValidElement(nativeEmptyEl) && nativeEmptyEl.type === LogListScreen).toBe(true);
  expect((nativeEmptyEl as ReactElement<Record<string, unknown>>).props).toMatchObject({
    emptyText: 'Logs hidden by the current filters (3)',
    emptyActionLabel: 'Show all',
    onEmptyAction: tabProps?.onShowAll,
  });
});
