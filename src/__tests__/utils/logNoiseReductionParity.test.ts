import fs from 'fs';
import path from 'path';
import vm from 'vm';
import React from 'react';
import type { ReactElement } from 'react';
import { summarizeStateDiff as tsSummarizeStateDiff } from '../../features/state/summarizeStateDiff';
import {
  extractConsoleTag,
  foldConsecutiveRows,
  formatFoldBadge,
  formatNavigationSingleLine,
  formatTimeMs,
  getNetworkPollFoldKey,
} from '../../utils/logPresentation';
import { matchesLogLevelFilter, normalizeLogSeverity } from '../../utils/logSeverity';
import { FeatureIntroCard } from '../../ui/panel/FeatureIntroCard';
import { filterFeatureSnapshot } from '../../ui/panel/filterFeatureSnapshot';
import { createConsoleLogFeature } from '../../features/console';
import { createNativeLogsFeature } from '../../features/nativeLogs';
import { createLogRuntime } from '../../utils/logRuntime';
import { MemoryStorageAdapter } from '../../utils/StorageAdapter';
import type { NetworkLogEntry } from '../../types/logs';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const hubProtocol = require('../../../node/hub/src/protocol/summarizeStateDiff') as {
  summarizeStateDiff: (before: unknown, after: unknown, action?: string) => string;
};

function loadWebConsoleSummarizeStateDiff() {
  const htmlPath = path.join(__dirname, '../../../node/hub/src/console/console.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const start = html.indexOf('const MAX_STATE_DIFF_FIELDS = 3;');
  const end = html.indexOf('const CONSOLE_TAG_PREFIX_RE =', start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return vm.runInNewContext(
    `${html.slice(start, end)}; summarizeStateDiff`,
    { Object, Array, Set, WeakSet, JSON, String },
  ) as (before: unknown, after: unknown, action?: string) => string;
}

describe('three-way summarizeStateDiff parity (SDK TS vs Hub Node vs Hub Web Console)', () => {
  const webSummarize = loadWebConsoleSummarizeStateDiff();

  it('produces identical output across all three runtimes on scalars, strings, objects, arrays, >3 fields, functions, cycles, and actions', () => {
    const shared = { nested: [1, 2] };
    const cycA: Record<string, unknown> = { count: 1 };
    cycA.self = cycA;
    const cycB: Record<string, unknown> = { count: 2 };
    cycB.self = cycB;

    const cases: Array<[unknown, unknown, string | undefined]> = [
      [{ locked: true, power: 'off' }, { locked: false, power: 'on' }, 'change'],
      [{ note: '' }, { note: 'hello\n  world   from   vehicle   telemetry!' }, 'change'],
      [{ items: [1], meta: { a: 1 } }, { items: [1, 2], meta: { a: 2 } }, 'update'],
      [
        { a: 1, b: 2, c: 3, d: 4, e: 5 },
        { a: 10, b: 20, c: 30, d: 40, e: 50 },
        'change',
      ],
      [
        { count: 1, shared, fn: () => {}, tag: '[Function]' },
        { count: 1, shared: { nested: [1, 2] }, fn: () => {}, tag: '[Function]' },
        'change',
      ],
      [
        { count: 1, shared },
        { count: 1, shared: { nested: [1, 2] } },
        'rehydrate',
      ],
      [null, { ready: true }, 'initStore'],
      [{ ready: true }, null, 'reset'],
      [[1, 2], [1, 2, 3], 'append'],
      [0, 1, 'increment'],
      [cycA, cycB, 'change'],
    ];

    for (const [before, after, action] of cases) {
      const tsOut = tsSummarizeStateDiff(before, after, action);
      const nodeOut = hubProtocol.summarizeStateDiff(before, after, action);
      const webOut = webSummarize(before, after, action);
      expect(nodeOut).toBe(tsOut);
      expect(webOut).toBe(tsOut);
    }
  });
});

describe('severity normalization, [Tag] extraction, network poll folding, and single-row top bar', () => {
  it('normalizes console.log and native trace/unknown to debug and filters Info+ / Error / Debug accurately', () => {
    expect(normalizeLogSeverity('console', 'log')).toBe('debug');
    expect(normalizeLogSeverity('console', 'debug')).toBe('debug');
    expect(normalizeLogSeverity('console', 'info')).toBe('info');
    expect(normalizeLogSeverity('console', 'warn')).toBe('warn');
    expect(normalizeLogSeverity('console', 'error')).toBe('error');
    expect(normalizeLogSeverity('native', 'trace')).toBe('debug');
    expect(normalizeLogSeverity('native', 'unknown')).toBe('debug');
    expect(normalizeLogSeverity('native', 'warn')).toBe('warn');

    expect(matchesLogLevelFilter('debug', 'info')).toBe(false);
    expect(matchesLogLevelFilter('info', 'info')).toBe(true);
    expect(matchesLogLevelFilter('warn', 'info')).toBe(true);
    expect(matchesLogLevelFilter('error', 'info')).toBe(true);
    expect(matchesLogLevelFilter('info', 'error')).toBe(false);
    expect(matchesLogLevelFilter('warn', 'error')).toBe(true);
    expect(matchesLogLevelFilter('error', 'error')).toBe(true);
    expect(matchesLogLevelFilter('debug', 'debug')).toBe(true);

    const runtime = createLogRuntime({
      history: { enabled: false, maxSessions: 1 },
      logDisk: new MemoryStorageAdapter(),
      preferenceDisk: new MemoryStorageAdapter(),
    });
    const consoleFeature = createConsoleLogFeature(undefined, runtime);
    const nativeFeature = createNativeLogsFeature(undefined, runtime);
    const consoleSnap = [
      { id: '1', timestamp: 1, level: 'log', data: ['[BLE] scan tick'] },
      { id: '2', timestamp: 2, level: 'info', data: ['[BLE] connected'] },
      { id: '3', timestamp: 3, level: 'warn', data: ['[BLE] rssi low'] },
      { id: '4', timestamp: 4, level: 'error', data: ['[BLE] disconnected'] },
    ];
    expect((filterFeatureSnapshot(consoleFeature, consoleSnap, '', 'info') as typeof consoleSnap).map(x => x.id))
      .toEqual(['2', '3', '4']);
    expect((filterFeatureSnapshot(consoleFeature, consoleSnap, '', 'error') as typeof consoleSnap).map(x => x.id))
      .toEqual(['3', '4']);
    expect((filterFeatureSnapshot(consoleFeature, consoleSnap, '', 'debug') as typeof consoleSnap).map(x => x.id))
      .toEqual(['1', '2', '3', '4']);

    const nativeSnap = [
      { id: 'n1', timestamp: 1, level: 'unknown', tag: 'AMap', message: 'tick' },
      { id: 'n2', timestamp: 2, level: 'trace', tag: 'AMap', message: 'frame' },
      { id: 'n3', timestamp: 3, level: 'info', tag: 'Ble', message: 'ready' },
    ];
    expect((filterFeatureSnapshot(nativeFeature, nativeSnap, '', 'info') as typeof nativeSnap).map(x => x.id))
      .toEqual(['n3']);
  });

  it('extracts leading [Tag] prefixes while rejecting numeric indices, timestamps, and [object Object]', () => {
    expect(extractConsoleTag(['[BLE] device connected', { rssi: -52 }])).toEqual({
      tag: 'BLE',
      message: 'device connected {"rssi":-52}',
      fullText: '[BLE] device connected {"rssi":-52}',
    });
    expect(extractConsoleTag(['[Navi.Cast-2] started'])).toEqual({
      tag: 'Navi.Cast-2',
      message: 'started',
      fullText: '[Navi.Cast-2] started',
    });
    expect(extractConsoleTag(['[0] first item']).tag).toBeNull();
    expect(extractConsoleTag(['[12:00] noon']).tag).toBeNull();
    expect(extractConsoleTag(['[object Object] nope']).tag).toBeNull();
  });

  it('folds consecutive fast (<1000ms) 2xx GET/HEAD polls onto the latest request and never folds writes, errors, or slow requests', () => {
    const mkReq = (id: string, ts: number, overrides: Partial<NetworkLogEntry> = {}): NetworkLogEntry => ({
      id,
      timestamp: ts,
      duration: 120,
      request: { method: 'GET', url: `https://api.lemon.test/v1/vehicle/status?ts=${ts}` },
      response: { status: 200 },
      ...overrides,
    });

    const entries: NetworkLogEntry[] = [
      mkReq('1', 1000, { duration: 150 }),
      mkReq('2', 2000, { duration: 110 }),
      mkReq('3', 3000, { duration: 85 }),
      mkReq('4', 4000, { request: { method: 'POST', url: 'https://api.lemon.test/v1/vehicle/status' } }),
      mkReq('5', 5000, { request: { method: 'POST', url: 'https://api.lemon.test/v1/vehicle/status' } }),
      mkReq('6', 6000, { duration: 1000 }),
      mkReq('7', 7000, { response: { status: 502 } }),
      mkReq('8', 8000, { error: 'Timeout' }),
    ];

    const folded = foldConsecutiveRows(entries, {
      enabled: true,
      getTimestamp: (e) => e.timestamp,
      getFoldKey: getNetworkPollFoldKey,
      preferLatestEntry: true,
    });

    expect(folded.map((r) => [r.entry.id, r.count, r.firstTimestamp, r.lastTimestamp])).toEqual([
      ['3', 3, 1000, 3000],
      ['4', 1, 4000, 4000],
      ['5', 1, 5000, 5000],
      ['6', 1, 6000, 6000],
      ['7', 1, 7000, 7000],
      ['8', 1, 8000, 8000],
    ]);
    expect(folded[0]!.entry.duration).toBe(85);
    expect(formatFoldBadge(3, 1000, 3000)).toBe(`×3 · ${formatTimeMs(1000)}–${formatTimeMs(3000)}`);
    expect(formatNavigationSingleLine({ action: 'change', from: 'A', to: 'B' })).toBe('A -> B');
  });

  it('renders single-row FeatureIntroCard chips for severity (Info+ / Error / Debug + Fold ×N) and network (All / Failed / Fold Poll)', () => {
    const collectTexts = (node: React.ReactNode): string[] => {
      if (typeof node === 'string' || typeof node === 'number') return [String(node)];
      if (!React.isValidElement(node)) return [];
      const el = node as ReactElement<{ children?: React.ReactNode }>;
      return React.Children.toArray(el.props.children).flatMap(collectTexts);
    };

    const severityDefault = FeatureIntroCard({
      title: 'Console',
      summary: { capabilityText: 'Console', count: 5, supportsBadFilter: true },
      filterBad: false,
      onFilterBad: jest.fn(),
      filterVariant: 'severity',
      levelFilter: 'info',
      foldEnabled: true,
      searchQuery: '',
      onSearchChange: jest.fn(),
      showSearch: true,
      searchExpanded: false,
      onSearchExpandedChange: jest.fn(),
    });
    expect(collectTexts(severityDefault)).toEqual(expect.arrayContaining(['Info+', 'Error', 'Debug']));
    expect(collectTexts(severityDefault)).not.toContain('Fold ×N');

    const severityDebug = FeatureIntroCard({
      title: 'Console',
      summary: { capabilityText: 'Console', count: 5, supportsBadFilter: true },
      filterBad: false,
      onFilterBad: jest.fn(),
      filterVariant: 'severity',
      levelFilter: 'debug',
      foldEnabled: true,
      searchQuery: '',
      onSearchChange: jest.fn(),
      showSearch: true,
      searchExpanded: false,
      onSearchExpandedChange: jest.fn(),
    });
    expect(collectTexts(severityDebug)).toContain('Fold ×N');

    const networkBar = FeatureIntroCard({
      title: 'Network',
      summary: { capabilityText: 'Network', count: 5, supportsBadFilter: true },
      filterBad: false,
      onFilterBad: jest.fn(),
      filterVariant: 'network',
      foldEnabled: true,
      searchQuery: '',
      onSearchChange: jest.fn(),
      showSearch: true,
      searchExpanded: false,
      onSearchExpandedChange: jest.fn(),
    });
    expect(collectTexts(networkBar)).toEqual(expect.arrayContaining(['All', 'Failed', 'Fold Poll']));
  });
});
