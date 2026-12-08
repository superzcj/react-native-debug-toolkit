import { filterFeatureSnapshot } from '../../ui/panel/filterFeatureSnapshot';
import { FeatureStatusView } from '../../ui/panel/FeatureStatusView';
import { configureLocale, getLocale } from '../../i18n';
import type { DebugFeature } from '../../types/feature';
import {
  selectChannelLogs,
  channelPlainText,
  channelRawText,
  listChannelCategories,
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

test('category pills use the first occurrence of each normalized non-empty category', () => {
  expect(normalizeChannelCategory(' tX ')).toBe('TX');
  expect(normalizeChannelCategory(' ')).toBeNull();
  expect(listChannelCategories(categorized)).toEqual(['TX', 'RX']);
  expect(listChannelCategories(categorized, 'debug')).toEqual(['TX', 'RX', 'CMD']);
});

test('category filters combine with level and search filters while export uses all retained logs', () => {
  expect(selectChannelLogs(categorized, 'info', '', 'tx').map(entry => entry.id)).toEqual(['2']);
  expect(selectChannelLogs(categorized, 'debug', '', 'TX').map(entry => entry.id)).toEqual(['1', '2']);
  expect(selectChannelLogs(categorized, 'info', 'queued', 'TX')).toEqual([]);
  expect(selectChannelLogs(categorized, 'debug', 'queued', 'TX').map(entry => entry.id)).toEqual(['1']);
  expect(selectChannelLogs(categorized, 'info', 'queued', 'RX')).toEqual([]);
  expect(JSON.parse(channelRawText(categorized))).toEqual(categorized);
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

test('the default level applies during search and explicit levels take precedence over detail', () => {
  const levels = [
    ...entries,
    { ...entries[0]!, id: 'trace', level: 'trace' },
    { ...entries[0]!, id: 'info', level: 'info' },
    { ...entries[0]!, id: 'warn', level: 'warn' },
    { ...entries[0]!, id: 'fatal', level: 'fatal' },
  ] satisfies LogChannelEntry[];
  expect(selectChannelLogs(levels).map((e) => e.id)).toEqual(['2', 'info', 'warn', 'fatal']);
  expect(selectChannelLogs(entries, 'info', 'queued')).toEqual([]);
  expect(selectChannelLogs(levels, 'debug')).toEqual(levels);
  expect(selectChannelLogs(levels, 'warn').map((e) => e.id)).toEqual(['warn', 'fatal']);
  expect(selectChannelLogs(levels, 'error').map((e) => e.id)).toEqual(['fatal']);
});

test('plain text exports filtered message bodies in ascending time without mutating rows', () => {
  const entriesNewestFirst = [
    { ...entries[1]!, timestamp: 15, message: 'latest\nsecond line' },
    entries[0]!,
    entries[1]!,
  ];
  const visible = selectChannelLogs(entriesNewestFirst, 'info', '', 'TX');
  expect(channelPlainText(visible)).toBe('raw evidence\nlatest\nsecond line');
  expect(visible.map(e => e.timestamp)).toEqual([15, 3]);
});

test('raw export includes process records, original message and byte-exact hex, not just summaries', () => {
  expect(JSON.parse(channelRawText(entries))).toEqual(entries);
  expect(channelRawText(entries)).toContain('00 01 ff');
  expect(
    selectChannelLogs(entries, 'info', 'aa bb cc').map((e) => e.id),
  ).toEqual(['2']);
});

const channel: DebugFeature<LogChannelEntry[]> = {
  name: 'channel.ble', label: '蓝牙', status: { phase: 'ready', issues: [] },
  setup() {}, cleanup() {}, getSnapshot: () => entries,
};

test('panel search preserves the retained count and complete raw export for a channel', () => {
  const snapshot = filterFeatureSnapshot(channel, entries, 'raw evidence', 'all') as LogChannelEntry[];
  expect(snapshot).toHaveLength(2);
  expect(selectChannelLogs(snapshot, 'info', 'raw evidence').map(entry => entry.id)).toEqual(['2']);
  expect(JSON.parse(channelRawText(snapshot))).toHaveLength(2);
});

test('channel search owns whitespace normalization and raw JSON field matching', () => {
  for (const query of ['  queued  ', 'detail']) {
    const snapshot = filterFeatureSnapshot(channel, entries, query, 'all') as LogChannelEntry[];
    expect(selectChannelLogs(snapshot, 'debug', query).map(entry => entry.id)).toEqual(['1']);
  }
});

test('built-in console search and bad filtering continue to run in the panel', () => {
  const consoleFeature = { ...channel, name: 'console' };
  const logs = [{ level: 'info', message: 'good' }, { level: 'error', message: 'bad' }];
  expect(filterFeatureSnapshot(consoleFeature, logs, 'bad', 'bad')).toEqual([logs[1]]);
});
