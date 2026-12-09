import { Children, isValidElement, useState, type ReactNode } from 'react';
import { StyleSheet, Text } from 'react-native';
import { CopyButton } from '../../ui/shared/CopyButton';
import { Colors } from '../../ui/theme/colors';
import { LogChannelTab } from '../../features/logChannels/LogChannelTab';
import { filterFeatureSnapshot } from '../../ui/panel/filterFeatureSnapshot';
import { FeatureStatusView } from '../../ui/panel/FeatureStatusView';
import { configureLocale, getLocale } from '../../i18n';
import type { DebugFeature } from '../../types/feature';
import {
  selectChannelLogs,
  channelPreview,
  formatChannelDetail,
  channelRows,
  channelTime,
  normalizeChannelCategory,
} from '../../features/logChannels/presentation';
import type { LogChannelEntry } from '../../types/logChannel';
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

test('category filters combine with level filters', () => {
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
    const output = FeatureStatusView({ name: 'channel.vehicle', status: { phase: 'empty', issues: [] } });
    expect(output?.props.children[1].props.children).toBe(hint);
  } finally {
    configureLocale(previous);
  }
});

test('explicit levels take precedence over detail', () => {
  const levels = [
    ...entries,
    { ...entries[0]!, id: 'trace', level: 'trace' },
    { ...entries[0]!, id: 'info', level: 'info' },
    { ...entries[0]!, id: 'warn', level: 'warn' },
    { ...entries[0]!, id: 'fatal', level: 'fatal' },
  ] satisfies LogChannelEntry[];
  expect(selectChannelLogs(levels).map((e) => e.id)).toEqual(['2', 'info', 'warn', 'fatal']);
  expect(selectChannelLogs(levels, 'info').map((e) => e.id)).toEqual(['2', 'info']);
  expect(selectChannelLogs(levels, 'debug')).toEqual(levels);
  expect(selectChannelLogs(levels, 'error').map((e) => e.id)).toEqual(['warn', 'fatal']);
  expect(selectChannelLogs(levels, ['debug']).map((e) => e.id)).toEqual(['1', 'trace']);
});

const channel: DebugFeature<LogChannelEntry[]> = {
  name: 'channel.ble', label: '蓝牙', status: { phase: 'ready', issues: [] },
  setup() {}, cleanup() {}, getSnapshot: () => entries,
};

test('panel passes through the snapshot for independent channel filters', () => {
  const snapshot = filterFeatureSnapshot(channel, entries, 'raw evidence', 'all') as LogChannelEntry[];
  expect(snapshot).toEqual(entries);
});

test('built-in console search and bad filtering continue to run in the panel', () => {
  const consoleFeature = { ...channel, name: 'console' };
  const logs = [{ level: 'info', message: 'good' }, { level: 'error', message: 'bad' }];
  expect(filterFeatureSnapshot(consoleFeature, logs, 'bad', 'bad')).toEqual([logs[1]]);
});

jest.mock('react', () => ({ ...jest.requireActual('react'), useState: jest.fn() }));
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

test('vehicle Info only shows wire records, Error is exact, and Debug folds adjacent repeats only', () => {
  const timestamp = new Date(2026, 11, 9, 12, 0, 0, 3).getTime();
  const item = (id: string, message: string, level: LogChannelEntry['level'] = 'info'): LogChannelEntry =>
    ({ ...entries[1]!, id, message, level, timestamp, category: '4G' });
  const http = item('http', '12-09 12:00:00.003 [Info] AppLog: App->Cloud POST /commands/lock\n12-09 12:00:00.074 [Info] AppLog: Cloud->App 200 (71 ms)');
  const legacy = item('legacy', 'session.ready');
  const failure = item('failure', '12-09 12:00:00.003 [Error] AppLog: App->Cloud push.disconnected', 'error');
  const repeat = (id: string, time: number, vin: string) => ({
    ...item(id, '12-09 12:00:00.003 [Debug] AppLog: App->Cloud push.renew vin=' + vin, 'debug'), timestamp: time,
  });
  const logs = [http, legacy, repeat('one', timestamp + 1, 'ONE'), repeat('two', timestamp + 2, 'TWO'), failure, repeat('three', timestamp + 3, 'ONE')];
  expect(selectChannelLogs(logs, 'info', null, true)).toEqual([http]);
  expect(selectChannelLogs(logs, 'error', null, true)).toEqual([failure]);
  const folded = channelRows(logs, true, true);
  expect(folded.map(row => row.count)).toEqual([1, 1, 1, 1, 1, 1]);
  expect(folded.find(row => row.entry.id === 'http')?.preview).toBe('App->Cloud POST /commands/lock');
  expect(channelTime(timestamp)).toBe('12:00:00.003');
  expect(channelRows(logs, false, true)).toHaveLength(6);
});

test('vehicle toolbar defaults to Info + Error selected and shows Fold when Debug is enabled', () => {
  const error = { ...entries[1]!, level: 'error' as const, category: 'BLE' };
  const feature = { ...channel, name: 'channel.vehicle' };
  const renderControls = (levels?: readonly string[]) => {
    let slot = 0;
    jest.mocked(useState).mockImplementation((initial?: unknown) => [slot++ === 0 && levels ? levels : initial, jest.fn()]);
    const controls = descendants(LogChannelTab({ snapshot: [error], feature }));
    expect(controls.some(node => node.type === CopyButton || node.type === 'TextInput')).toBe(false);
    expect(controls.some(node => node.type === 'ScrollView')).toBe(false);
    return controls.filter(node => node.type === 'TouchableOpacity');
  };
  const labelsOf = (buttons: ReturnType<typeof renderControls>) =>
    buttons.flatMap(node => descendants(node.props.children as ReactNode).map(child => child.props.children));

  const defaultButtons = renderControls();
  expect(labelsOf(defaultButtons)).toEqual(['All', 'Info', 'Error (1)', 'Debug', 'ALL', '4G', 'BLE', 'ECU']);
  expect(defaultButtons.slice(0, 4).map(node => (node.props.accessibilityState as { selected?: boolean })?.selected))
    .toEqual([false, true, true, false]);

  const debugButtons = renderControls(['info', 'error', 'debug']);
  expect(labelsOf(debugButtons)).toEqual(['All', 'Info', 'Error (1)', 'Debug', 'Fold ×N', 'ALL', '4G', 'BLE', 'ECU']);
  expect(debugButtons.slice(0, 4).map(node => (node.props.accessibilityState as { selected?: boolean })?.selected))
    .toEqual([true, true, true, true]);
});

const httpMessage = [
  '12-09 12:00:00.003 [Info] AppLog: App->Cloud POST https://example.test/app/vehicles/VIN/commands/lock',
  '12-09 12:00:00.003 [Info] AppLog:  Headers',
  '12-09 12:00:00.003 [Info] AppLog:   content-type: application/json',
  '12-09 12:00:00.003 [Info] AppLog:  Body {"lock":true}',
  '12-09 12:00:00.009 [Info] AppLog: Cloud->App 200 (6ms)',
  '12-09 12:00:00.009 [Info] AppLog:  Response Headers',
  '12-09 12:00:00.009 [Info] AppLog:   content-type: application/json',
  '12-09 12:00:00.009 [Info] AppLog:  Response Body {"items":[1,2]}',
].join('\n');

test('HTTP detail shows URL, request headers and body, and response status and body', () => {
  expect(formatChannelDetail(httpMessage)).toBe([
    'URL\nPOST https://example.test/app/vehicles/VIN/commands/lock',
    'Headers\n  content-type: application/json',
    'Body\n{\n  "lock": true\n}',
    'Response\n200 (6ms)\n\n{\n  "items": [\n    1,\n    2\n  ]\n}',
  ].join('\n\n'));
  expect(channelPreview({ ...entries[1]!, message: httpMessage })).toBe('App->Cloud POST /commands/lock');
  expect(formatChannelDetail(httpMessage.replace('{"items":[1,2]}', '{"items":[')))
    .toMatch(/Response\n200 \(6ms\)\n\n\{"items":\[$/);
});

const bleEntry = (payload: string, direction = 'App->BT', type = 'Command'): LogChannelEntry => {
  const prefix = '12-09 12:00:00.003 [Info] AppBleLog: ';
  const opcode = direction === 'App->BT' ? '0x21' : '0x22';
  return {
    ...entries[1]!, category: 'BLE',
    message: [direction + ` data_fields=0x86 type=${type} opcode=${opcode} uuid=0`, ...payload.split('\n')]
      .map(line => prefix + line).join('\n'),
  };
};

test.each([
  ['{"command_id":"ABC","issued_at":"23","set_lock_state":"LOCK_STATE_UNLOCK"}', 'set_lock_state=UNLOCK(1)'],
  ['{"command_id":"ABC","find_vehicle":{}}', 'find_vehicle'],
  ['{\n  "command_id": "ABC",\n  "sync_time": {"timestamp": "12"}\n}', 'sync_time'],
  ['{"command_id":"ABC","set_power_on_pin":"[redacted len=4]"}', 'set_power_on_pin=[redacted len=4]'],
  ['{"set_power_on_pin":"1234"}', 'set_power_on_pin=[redacted len=4]'],
  ['{"realtime_mode_seconds":30}', 'realtime_mode_seconds=30'],
  ['{"command_id":', 'Command op=0x21'],
  ['{"command_id":"ABC"}', 'Command op=0x21'],
])('BLE command %s previews as %s', (payload, preview) => {
  expect(channelPreview(bleEntry(payload))).toBe('App->BT ' + preview);
});

test.each([
  ['{"status":"COMMAND_STATUS_SUCCEEDED"}', 'CommandResult', 'SUCCEEDED'],
  ['{"status":"SUCCEEDED(1)"}', 'CommandResult', 'SUCCEEDED'],
  ['{"status":"COMMAND_STATUS_FAILED","reason_code":"busy"}', 'CommandResult', 'FAILED (busy)'],
  ['{"status":"COMMAND_STATUS_REJECTED","reason_code":"denied"}', 'CommandResult', 'REJECTED (denied)'],
  ['{"status":', 'CommandResult', 'CommandResult op=0x22'],
  ['{"status":"COMMAND_STATUS_SUCCEEDED"}', 'Other', 'Other op=0x22'],
])('BLE reply %s (%s) previews as %s', (payload, type, preview) => {
  expect(channelPreview(bleEntry(payload, 'BT->App', type))).toBe('BT->App ' + preview);
});

test('BLE detail retains the protocol header and formats the complete protobuf JSON', () => {
  const header = 'App->BT data_fields=0x86 type=Command opcode=0x21 uuid=0';
  expect(formatChannelDetail(bleEntry('{"command_id":"ABC","sync_time":{"timestamp":"12"}}').message))
    .toBe(header + '\n\n{\n  "command_id": "ABC",\n  "sync_time": {\n    "timestamp": "12"\n  }\n}');
  expect(formatChannelDetail(bleEntry(' {"command_id":').message)).toBe(header + '\n {"command_id":');
});

function renderVehicleRow(entry: LogChannelEntry, level = 'info') {
  const feature = { ...channel, name: 'channel.vehicle' };
  let index = 0;
  const state: unknown[] = [level];
  jest.mocked(useState).mockImplementation((initial?: unknown) => {
    const slot = index++;
    if (!(slot in state)) {state[slot] = initial;}
    return [state[slot], (value: unknown) => {state[slot] = value;}];
  });
  return () => {
    index = 0;
    const tree = descendants(LogChannelTab({ snapshot: [entry], feature }));
    const list = tree.find(node => node.type === 'FlatList')!;
    const row = (list.props.renderItem as (input: { item: unknown }) => ReactNode)({ item: (list.props.data as unknown[])[0] });
    return descendants(row);
  };
}

test('BLE failed results are red and Copy retains the original protocol log', () => {
  const entry = bleEntry('{"status":"COMMAND_STATUS_FAILED","reason_code":"busy"}', 'BT->App', 'CommandResult');
  const render = renderVehicleRow(entry);
  const nodes = render();
  expect(StyleSheet.flatten(nodes.find(node => node.props.children === 'FAILED (busy)')?.props.style))
    .toEqual(expect.objectContaining({ color: Colors.error }));
  (nodes.find(node => node.type === 'TouchableOpacity')!.props.onPress as () => void)();
  expect(render().find(node => node.type === CopyButton)?.props.text).toBe(entry.message);
});

test.each([
  [409, '409', '409 · 175ms'],
  [302, '302', '302 · 175ms'],
  [undefined, 'ERR', 'ERR · 175ms'],
  [200, 'ERR', 'ERR · 175ms'],
] as const)('HTTP failure with status %s renders a red %s signal', (status, signal, text) => {
  const message = '12-09 12:00:00.003 [Error] AppLog: App->Cloud POST https://example.test/app/vehicles/VIN/commands/find-vehicle\n'
    + `12-09 12:00:00.178 [Error] AppLog: Cloud->App ${status ?? 'Error: Network request failed'} (175 ms)`;
  const nodes = renderVehicleRow({ ...entries[1]!, level: 'error', category: '4G', message, data: { status, durationMs: 175 } }, 'error')();
  expect(nodes.some(node => node.type === Text && textContent(node.props.children as ReactNode) === text)).toBe(true);
  expect(nodes.find(node => node.type === Text && node.props.children === signal)?.props.style)
    .toEqual(expect.objectContaining({ color: Colors.error }));
});

test('long previews and expanded details can wrap, Copy gets the original text, and tapping closes the detail', () => {
  const path = '/commands/lock?requestId=' + 'a'.repeat(80);
  const message = httpMessage.replace('/commands/lock', path);
  const entry = {
    ...entries[1]!, message, category: '4G',
    summary: `App->Cloud POST ${path}\nCloud->App 200 (6ms)`,
    attachments: [{ label: 'Raw details', value: 'secret attachment' }],
  };
  const render = renderVehicleRow(entry);
  const closed = render();
  const toggle = closed.find(node => node.type === 'TouchableOpacity')!;
  expect(toggle.props.accessibilityState).toEqual({ expanded: false });
  expect(textContent(toggle.props.children as ReactNode)).toContain('4G6ms');
  expect(textContent(toggle.props.children as ReactNode)).not.toContain('200');
  const preview = closed.find(node => node.type === Text && textContent(node.props.children as ReactNode)
    === `App->Cloud POST ${path}`)!;
  expect(preview.props.numberOfLines).toBeUndefined();
  expect(descendants(preview.props.children as ReactNode).find(node => node.props.children === 'POST ' + path)?.props.style)
    .toEqual(expect.objectContaining({ color: Colors.text, fontWeight: '600' }));
  (toggle.props.onPress as () => void)();

  const opened = render();
  expect(StyleSheet.flatten(opened[0]?.props.style)).toEqual(expect.objectContaining({
    backgroundColor: Colors.surface, borderLeftColor: Colors.primary,
  }));
  expect(opened.some(node => node.type === 'ScrollView')).toBe(false);
  const detail = opened.find(node => node.type === 'TouchableOpacity' && node.props.activeOpacity === 1)!;
  expect(detail.props.style).toEqual(expect.objectContaining({ width: '100%', flexShrink: 1, backgroundColor: Colors.codeBackground }));
  const [body, ...sections] = descendants(detail.props.children as ReactNode);
  expect(textContent(body!.props.children as ReactNode)).toBe(formatChannelDetail(message));
  expect(StyleSheet.flatten(body!.props.style)).toEqual(expect.objectContaining({ lineHeight: 18.6 }));
  expect(sections.map(node => node.props.children)).toEqual(['URL', 'Headers', 'Body', 'Response']);
  expect(sections.map(node => node.props.style)).toEqual(
    Array.from({ length: 4 }, () => expect.objectContaining({ color: Colors.textMuted })),
  );
  expect(body!.props.numberOfLines).toBeUndefined();
  expect(opened.filter(node => node.type === CopyButton).map(node => node.props.text)).toEqual([message]);
  expect(opened.map(node => node.props.children)).not.toContain('Raw details');
  expect(opened.find(node => node.type === 'TouchableOpacity')!.props.accessibilityState).toEqual({ expanded: true });

  (detail.props.onPress as () => void)();
  const collapsed = render();
  expect(collapsed.find(node => node.type === 'TouchableOpacity')!.props.accessibilityState).toEqual({ expanded: false });
  expect(collapsed.some(node => node.type === CopyButton)).toBe(false);
});

test('mobile list is newest first with numeric ID tie-breaks', () => {
  jest.mocked(useState).mockImplementation((initial?: unknown) => [initial, jest.fn()]);
  const snapshot = [
    { ...entries[1]!, id: '2', timestamp: 10 },
    { ...entries[1]!, id: '99', timestamp: 9 },
    { ...entries[1]!, id: '10', timestamp: 10 },
  ];
  const list = descendants(LogChannelTab({ snapshot, feature: channel })).find(node => node.type === 'FlatList')!;
  expect((list.props.data as ReturnType<typeof channelRows>).map(row => row.entry.id)).toEqual(['10', '2', '99']);
});

test('mobile fold preserves each push subscription and VIN', () => {
  const variants = [
    'push.subscribed channel=/vehicles/VIN/state',
    'push.subscribed channel=/locations/VIN',
    'push.subscribed channel=/locations/VIN',
    'push.renew vin=ONE',
    'push.renew vin=TWO',
    'push.renew vin=TWO',
  ];
  const snapshot: LogChannelEntry[] = variants.map((text, index) => ({
    ...entries[1]!, id: String(index), timestamp: index, category: '4G', level: 'debug',
    message: 'App->Cloud ' + text,
  }));
  expect(channelRows(snapshot, true, true).map(row => [row.entry.id, row.count, row.last])).toEqual([
    ['4', 2, 5], ['3', 1, 3], ['1', 2, 2], ['0', 1, 0],
  ]);
});
