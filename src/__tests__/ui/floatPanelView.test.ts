import { Children, isValidElement, useEffect, useState, type ReactNode } from 'react';
import type { AnyDebugFeature } from '../../types';
import { FloatPanelView } from '../../ui/panel/FloatPanelView';
import { getPreference } from '../../utils/debugPreferences';

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (callback: unknown) => callback,
  useEffect: jest.fn(),
  useLayoutEffect: jest.fn(),
  useMemo: (create: () => unknown) => create(),
  useReducer: (_: unknown, initial: unknown) => [initial, jest.fn()],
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
    setup: jest.fn(),
    getSnapshot: () => null,
    cleanup: jest.fn(),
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
