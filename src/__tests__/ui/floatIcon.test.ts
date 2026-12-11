import { Children, isValidElement, useEffect, useState, type ReactNode } from 'react';
import { Animated, StyleSheet } from 'react-native';
import { FloatIcon } from '../../ui/floating/FloatIcon';
import { useReducedMotion } from '../../ui/floating/useReducedMotion';

jest.mock('react-native', () => {
  const actual = jest.requireActual('../helpers/react-native.mock.js');
  class MockAnimatedValue {
    value: number;
    constructor(value = 0) { this.value = value; }
    setValue = jest.fn((next: number) => { this.value = next; });
    stopAnimation = jest.fn();
    interpolate = jest.fn((config: unknown) => ({ __interpolated: config }));
  }
  class MockAnimatedValueXY {
    x = new MockAnimatedValue();
    y = new MockAnimatedValue();
    setValue = jest.fn();
    stopAnimation = jest.fn();
  }
  return {
    ...actual,
    SafeAreaView: 'SafeAreaView',
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    Animated: {
      ...actual.Animated,
      Value: MockAnimatedValue,
      ValueXY: MockAnimatedValueXY,
      timing: jest.fn((value: unknown, config: unknown) => ({ value, config, start: jest.fn(), stop: jest.fn() })),
      sequence: jest.fn((steps: unknown[]) => ({ steps, start: jest.fn(), stop: jest.fn() })),
      loop: jest.fn((animation: unknown) => ({ animation, start: jest.fn(), stop: jest.fn(), reset: jest.fn() })),
    },
  };
});

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (callback: unknown) => callback,
  useEffect: jest.fn(),
  useRef: (current: unknown) => ({ current }),
  useState: jest.fn(),
}));
jest.mock('../../ui/floating/QuickActionsMenu', () => ({ QuickActionsMenu: 'QuickActionsMenu' }));
jest.mock('../../ui/floating/useReducedMotion', () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock('../../utils/debugPreferences', () => ({
  ...jest.requireActual('../../utils/debugPreferences'),
  getPreference: jest.fn(async () => null),
  persistPreference: jest.fn(async () => null),
}));

function renderElement(node: ReactNode): ReactNode {
  if (!isValidElement<{ children?: ReactNode }>(node)) {
    return node;
  }
  if (typeof node.type === 'function') {
    const Component = node.type as (props: Record<string, unknown>) => ReactNode;
    return renderElement(Component(node.props as Record<string, unknown>));
  }
  return node;
}

function findByTestId(node: ReactNode, testID: string): ReactNode | undefined {
  const resolved = renderElement(node);
  if (!isValidElement<{ testID?: string; children?: ReactNode }>(resolved)) {
    return undefined;
  }
  if (resolved.props.testID === testID) {
    return resolved;
  }
  for (const child of Children.toArray(resolved.props.children)) {
    const found = findByTestId(child, testID);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function findBadgeStyle(node: ReactNode, label: string): Record<string, unknown> | undefined {
  const resolved = renderElement(node);
  if (!isValidElement<{ style?: unknown; children?: ReactNode }>(resolved)) {
    return undefined;
  }
  const children = Children.toArray(resolved.props.children);
  if (children.some(child => isValidElement<{ children?: ReactNode }>(child) && child.props.children === label)) {
    return StyleSheet.flatten(resolved.props.style as never) as Record<string, unknown>;
  }
  for (const child of children) {
    const found = findBadgeStyle(child, label);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function resetHooks() {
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
}

describe('FloatIcon live upload badge (D1)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.mocked(useReducedMotion).mockReturnValue(false);
    resetHooks();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('renders top-right D1 chevron badge when streaming and hides it when idle', () => {
    const idleTree = FloatIcon({ visible: true, onPress: jest.fn(), badge: null, streaming: false });
    expect(findByTestId(idleTree, 'debug-toolkit-live-badge')).toBeUndefined();

    resetHooks();
    const liveTree = FloatIcon({ visible: true, onPress: jest.fn(), badge: null, streaming: true });
    const liveBadge = findByTestId(liveTree, 'debug-toolkit-live-badge');
    expect(liveBadge).toBeDefined();
    expect(isValidElement(liveBadge) ? liveBadge.props.pointerEvents : undefined).toBe('none');
  });

  test('starts bottom-to-top staggered wave animation when visible and stops cleanly on cleanup', () => {
    const starts: jest.Mock[] = [];
    const stops: jest.Mock[] = [];
    jest.mocked(Animated.loop).mockImplementation(() => {
      const start = jest.fn();
      const stop = jest.fn();
      starts.push(start);
      stops.push(stop);
      return { start, stop, reset: jest.fn() };
    });

    const liveTree = FloatIcon({ visible: true, onPress: jest.fn(), badge: null, streaming: true });
    findByTestId(liveTree, 'debug-toolkit-live-badge');
    const cleanups = jest.mocked(useEffect).mock.calls.map(([effect]) => effect()).filter(Boolean) as Array<() => void>;

    expect(starts).toHaveLength(2);
    expect(starts[0]).toHaveBeenCalledTimes(1);
    expect(starts[1]).not.toHaveBeenCalled();

    jest.advanceTimersByTime(220);
    expect(starts[1]).toHaveBeenCalledTimes(1);

    cleanups.forEach(cleanup => cleanup());
    expect(stops[0]).toHaveBeenCalledTimes(1);
    expect(stops[1]).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('skips loop animation when reduceMotion is enabled or launcher is hidden', () => {
    jest.mocked(useReducedMotion).mockReturnValue(true);

    const reducedTree = FloatIcon({ visible: true, onPress: jest.fn(), badge: null, streaming: true });
    expect(findByTestId(reducedTree, 'debug-toolkit-live-badge')).toBeDefined();
    jest.mocked(useEffect).mock.calls.forEach(([effect]) => effect());
    expect(Animated.loop).not.toHaveBeenCalled();

    resetHooks();
    jest.mocked(useReducedMotion).mockReturnValue(false);
    const hiddenTree = FloatIcon({ visible: false, onPress: jest.fn(), badge: null, streaming: true });
    expect(findByTestId(hiddenTree, 'debug-toolkit-live-badge')).toBeDefined();
    jest.mocked(useEffect).mock.calls.forEach(([effect]) => effect());
    expect(Animated.loop).not.toHaveBeenCalled();
  });

  test('moves optional env badge to the left while top-right live badge is active', () => {
    const liveWithBadge = FloatIcon({
      visible: true,
      onPress: jest.fn(),
      badge: { label: 'QA', color: '#F5A524' },
      streaming: true,
    });
    const styleLive = findBadgeStyle(liveWithBadge, 'QA');
    expect(styleLive?.left).toBe(-8);
    expect(styleLive?.right).toBeUndefined();

    resetHooks();
    const idleWithBadge = FloatIcon({
      visible: true,
      onPress: jest.fn(),
      badge: { label: 'QA', color: '#F5A524' },
      streaming: false,
    });
    const styleIdle = findBadgeStyle(idleWithBadge, 'QA');
    expect(styleIdle?.right).toBe(-8);
    expect(styleIdle?.left).toBeUndefined();
  });
});
