import { Children, isValidElement, useState, type ReactNode } from 'react';
import { StyleSheet, Text } from 'react-native';
import { CopyButton } from '../../ui/shared/CopyButton';
import { Colors } from '../../ui/theme/colors';
import { LogChannelTab } from '../../features/logChannels/LogChannelTab';
import { FullPanelDetailShell } from '../../ui/panel/PanelOverlayContext';
import { FormattedLogDetail } from '../../ui/shared/FormattedLogDetail';
import { filterFeatureSnapshot } from '../../ui/panel/filterFeatureSnapshot';
import { FeatureStatusView } from '../../ui/panel/FeatureStatusView';
import { configureLocale, getLocale } from '../../i18n';
import type { DebugFeature } from '../../types/feature';
import {
  selectChannelLogs,
  channelPreview,
  channelSignal,
  formatChannelDetail,
  channelRows,
  channelTime,
  normalizeChannelCategory,
} from '../../features/logChannels/presentation';
import type { LogChannelDescriptor, LogChannelEntry } from '../../types/logChannel';

const entries: LogChannelEntry[] = [
  {
    id: '1',
    timestamp: 1,
    receivedAt: 2,
    channelTitle: '蓝牙',
    message: 'queued',
    detail: true,
  },
  {
    id: '2',
    timestamp: 3,
    receivedAt: 4,
    channelTitle: '蓝牙',
    message: 'raw evidence',
    summary: '已发送',
    category: 'tx',
    data: { frame: { plaintextPdu: '00 01 ff', ciphertext: 'aa bb cc' } },
  },
];

const categorized = [
  { ...entries[0]!, category: ' Tx ' },
  { ...entries[1]!, category: 'tx' },
  { ...entries[1]!, id: '3', category: 'rx', message: 'reply' },
  { ...entries[1]!, id: '4', category: ' ' },
  { ...entries[0]!, id: '5', category: 'cmd' },
];

test('category filters normalize non-empty labels', () => {
  expect(normalizeChannelCategory(' tX ')).toBe('TX');
  expect(normalizeChannelCategory(' ')).toBeNull();
});

test('category filters combine with monotonic level thresholds', () => {
  expect(selectChannelLogs(categorized, 'info', 'tx').map(entry => entry.id)).toEqual(['2']);
  expect(selectChannelLogs(categorized, 'debug', 'TX').map(entry => entry.id)).toEqual(['1', '2']);
  expect(selectChannelLogs(categorized, 'info', 'missing')).toEqual([]);
});

test.each([
  ['en', 'Channel logs appear here after they are recorded.'],
  ['zh-CN', '记录通道日志后会显示在此处。'],
] as const)('the empty channel hint is translated for %s', (locale, hint) => {
  const previous = getLocale();
  configureLocale(locale);
  try {
    const output = FeatureStatusView({ name: 'channel.gateway', status: { phase: 'empty', issues: [] } });
    expect(output?.props.children[1].props.children).toBe(hint);
  } finally {
    configureLocale(previous);
  }
});

test('monotonic level thresholds include warn and error under default info threshold', () => {
  const levels: LogChannelEntry[] = [
    ...entries,
    { ...entries[0]!, id: 'trace', level: 'trace' },
    { ...entries[0]!, id: 'info', level: 'info' },
    { ...entries[0]!, id: 'warn', level: 'warn' },
    { ...entries[0]!, id: 'fatal', level: 'fatal' },
  ];
  expect(selectChannelLogs(levels).map(e => e.id)).toEqual(['2', 'info', 'warn', 'fatal']);
  expect(selectChannelLogs(levels, 'warn').map(e => e.id)).toEqual(['warn', 'fatal']);
  expect(selectChannelLogs(levels, 'error').map(e => e.id)).toEqual(['fatal']);
  expect(selectChannelLogs(levels, 'debug')).toEqual(levels);
});

const channel: DebugFeature<LogChannelEntry[]> & { channelDescriptor?: LogChannelDescriptor } = {
  name: 'channel.ble',
  label: '蓝牙',
  status: { phase: 'ready', issues: [] },
  channelDescriptor: { id: 'channel.ble', title: '蓝牙', categories: ['TX', 'RX', 'CTRL'] },
  start() {},
  dispose() {},
  getSnapshot: () => entries,
  filterSnapshot: (items) => items,
};

test('panel passes through the snapshot for independent channel filters', () => {
  const snapshot = filterFeatureSnapshot(channel, entries, 'raw evidence', 'all') as LogChannelEntry[];
  expect(snapshot).toEqual(entries);
});

test('built-in console search and bad filtering continue to run in the panel', () => {
  const { createConsoleLogFeature } = require('../../features/console') as typeof import('../../features/console');
  const { createLogRuntime } = require('../../utils/logRuntime') as typeof import('../../utils/logRuntime');
  const { MemoryStorageAdapter } = require('../../utils/StorageAdapter') as typeof import('../../utils/StorageAdapter');
  const runtime = createLogRuntime({
    history: { enabled: false, maxSessions: 1 },
    logDisk: new MemoryStorageAdapter(),
    preferenceDisk: new MemoryStorageAdapter(),
  });
  const consoleFeature = createConsoleLogFeature(undefined, runtime);
  const logs = [{ id: '1', timestamp: 1, level: 'info' as const, data: ['good'] }, { id: '2', timestamp: 2, level: 'error' as const, data: ['bad'] }];
  expect(filterFeatureSnapshot(consoleFeature, logs, 'bad', 'bad')).toEqual([logs[1]]);
});

test('channelPreview prefers explicit summary and falls back to first message line', () => {
  expect(channelPreview({ message: 'first line\nsecond line', summary: ' headline ' })).toBe('headline');
  expect(channelPreview({ message: 'first line\nsecond line' })).toBe('first line');
});

test('formatChannelDetail pretty-prints standalone or trailing JSON without domain hardcoding', () => {
  expect(formatChannelDetail('{"a":1}')).toBe('{\n  "a": 1\n}');
  expect(formatChannelDetail('POST /sync\n{"ok":true}')).toBe('POST /sync\n\n{\n  "ok": true\n}');
  expect(formatChannelDetail('POST /sync\n{"truncated":')).toBe('POST /sync\n{"truncated":');
});

test('channelSignal marks error level or HTTP >= 400 status as error', () => {
  expect(channelSignal({ level: 'info', status: 200, durationMs: 42 })).toEqual({
    status: '200',
    timing: '42ms',
    error: false,
  });
  expect(channelSignal({ level: 'info', status: 503, durationMs: 175 })).toEqual({
    status: '503',
    timing: '175ms',
    error: true,
  });
  expect(channelSignal({ level: 'error', status: 'FAILED' })).toEqual({
    status: 'FAILED',
    timing: '',
    error: true,
  });
});

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (cb: unknown) => cb,
  useContext: () => null,
  useEffect: jest.fn(),
  useRef: (current: unknown) => ({ current }),
  useState: jest.fn(),
}));
jest.mock('react-native', () => ({
  ...jest.requireActual('react-native'),
  FlatList: 'FlatList',
  TextInput: 'TextInput',
  ScrollView: 'ScrollView',
  TouchableOpacity: 'TouchableOpacity',
}));

function descendants(node: ReactNode): { type: unknown; props: Record<string, unknown> }[] {
  if (Array.isArray(node)) {return Children.toArray(node).flatMap(descendants);}
  if (!isValidElement<{ children?: ReactNode }>(node)) {
    return [];
  }
  return [node, ...Children.toArray(node.props.children).flatMap(descendants)];
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {return String(node);}
  if (isValidElement<{ children?: ReactNode }>(node)) {return textContent(node.props.children);}
  return Array.isArray(node) ? node.map(textContent).join('') : '';
}

test('toolbar merges declared channelDescriptor.categories with observed categories and exposes Fold in Debug', () => {
  const errorEntry = { ...entries[1]!, level: 'error' as const, category: 'EXTRA' };
  const filterLabels = (level: string) => {
    let slot = 0;
    jest.mocked(useState).mockImplementation((initial?: unknown) => [slot++ === 0 ? level : initial, jest.fn()]);
    const controls = descendants(LogChannelTab({ snapshot: [errorEntry], feature: channel }));
    return controls
      .filter(node => node.type === 'TouchableOpacity')
      .flatMap(node => descendants(node.props.children as ReactNode).map(child => child.props.children));
  };
  expect(filterLabels('info')).toEqual(['Info', 'Warn', 'Error (1)', 'Debug', 'ALL', 'TX', 'RX', 'CTRL', 'EXTRA']);
  expect(filterLabels('debug')).toEqual(['Info', 'Warn', 'Error (1)', 'Debug', 'Fold ×N', 'ALL', 'TX', 'RX', 'CTRL', 'EXTRA']);
});

test('row arrow expands inline with formatted Copy and opens full-panel detail via Details entry', () => {
  const timestamp = new Date(2026, 11, 9, 12, 0, 0, 3).getTime();
  expect(channelTime(timestamp)).toBe('12:00:00.003');
  const message = 'POST /orders\n{"orderId":"ord-1"}';
  const entry: LogChannelEntry = {
    ...entries[1]!,
    timestamp,
    level: 'error',
    category: 'HTTP',
    status: 503,
    durationMs: 175,
    summary: 'POST /orders',
    message,
  };
  let index = 0;
  const state: unknown[] = ['info'];
  jest.mocked(useState).mockImplementation((initial?: unknown) => {
    const slot = index++;
    if (!(slot in state)) {state[slot] = initial;}
    return [state[slot], (value: unknown) => { state[slot] = value; }];
  });
  const renderTab = () => {
    index = 0;
    return descendants(LogChannelTab({ snapshot: [entry], feature: channel }));
  };
  const renderRow = () => {
    const tree = renderTab();
    const list = tree.find(node => node.type === 'FlatList')!;
    const row = (list.props.renderItem as (input: { item: unknown }) => ReactNode)({ item: (list.props.data as unknown[])[0] });
    return descendants(row);
  };

  const closed = renderRow();
  const toggle = closed.find(node => node.type === 'TouchableOpacity')!;
  expect(toggle.props.accessibilityState).toEqual({ expanded: false });
  expect(closed.some(node => node.type === Text && textContent(node.props.children as ReactNode) === '›')).toBe(true);
  expect(closed.some(node => node.type === Text && textContent(node.props.children as ReactNode) === '503')).toBe(true);
  expect(closed.some(node => node.type === Text && textContent(node.props.children as ReactNode) === '175ms')).toBe(true);
  expect(StyleSheet.flatten(closed.find(node => node.props.children === 'POST /orders')?.props.style))
    .toEqual(expect.objectContaining({ color: Colors.error }));

  (toggle.props.onPress as () => void)();
  const opened = renderRow();
  expect(opened.some(node => node.type === Text && textContent(node.props.children as ReactNode) === '⌄')).toBe(true);
  const expectedFormatted = formatChannelDetail(message, entry.data);
  expect(expectedFormatted).toContain('"orderId": "ord-1"');
  expect(expectedFormatted).toContain('DATA:\n');
  expect(expectedFormatted).toContain('"plaintextPdu": "00 01 ff"');
  expect(opened.filter(node => node.type === CopyButton).map(node => node.props.text)).toEqual([expectedFormatted]);
  expect(opened.some(node => node.type === Text && node.props.selectable === true && textContent(node.props.children as ReactNode) === expectedFormatted)).toBe(true);

  const detailBtn = opened.find(
    node => node.type === 'TouchableOpacity' && textContent(node.props.children as ReactNode).includes('Details'),
  )!;
  (detailBtn.props.onPress as () => void)();
  const withDetail = renderTab();
  const shell = withDetail.find(node => node.type === FullPanelDetailShell)!;
  expect(shell).toBeDefined();
  const bodyNodes = descendants(shell.props.body as ReactNode);
  const detail = bodyNodes.find(node => node.type === FormattedLogDetail)!;
  expect(detail.props.rawMessage).toBe(message);
  expect(detail.props.data).toEqual(entry.data);
  expect(detail.props.meta).toMatchObject({
    title: '蓝牙',
    category: 'HTTP',
    level: 'error',
    timestamp,
  });
});

test('mobile list is newest first with numeric ID tie-breaks and folds adjacent single-line or summarized debug repeats', () => {
  jest.mocked(useState).mockImplementation((initial?: unknown) => [initial, jest.fn()]);
  const snapshot = [
    { ...entries[1]!, id: '2', timestamp: 10 },
    { ...entries[1]!, id: '99', timestamp: 9 },
    { ...entries[1]!, id: '10', timestamp: 10 },
  ];
  const list = descendants(LogChannelTab({ snapshot, feature: channel })).find(node => node.type === 'FlatList')!;
  expect((list.props.data as ReturnType<typeof channelRows>).map(row => row.entry.id)).toEqual(['10', '2', '99']);

  const debugLogs: LogChannelEntry[] = [
    { ...entries[1]!, id: '0', timestamp: 0, category: 'PUSH', level: 'debug', summary: 'heartbeat topic=A', message: 'hb 1' },
    { ...entries[1]!, id: '1', timestamp: 1, category: 'PUSH', level: 'debug', summary: 'heartbeat topic=B', message: 'hb 2' },
    { ...entries[1]!, id: '2', timestamp: 2, category: 'PUSH', level: 'debug', summary: 'heartbeat topic=B', message: 'hb 3' },
  ];
  expect(channelRows(debugLogs, true).map(row => [row.entry.id, row.count, row.last])).toEqual([
    ['1', 2, 2],
    ['0', 1, 0],
  ]);
});
