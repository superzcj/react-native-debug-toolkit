'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { summarizeStateDiff: protocolSummarizeStateDiff } = require('../src/protocol/summarizeStateDiff');
const { extractStructuredSummary } = require('../src/protocol/eventSummary');

const html = fs.readFileSync(path.join(__dirname, '../src/console/console.html'), 'utf8');

function buildWebSandbox(stateOverrides = {}) {
  const state = {
    appId: 'com.example.vehicle',
    sessionId: 'sess-001',
    session: {
      sessionId: 'sess-001',
      device: {
        platform: 'android',
        model: 'Pixel 9',
        logChannels: [{ id: 'channel.vehicle', title: '车控日志', categories: ['4G', 'BLE'] }],
      },
    },
    eventBuckets: new Map(),
    history: null,
    selectedType: '',
    selectedCategory: '',
    failedOnly: false,
    channelMinLevel: 'info-error',
    channelLevels: ['info', 'error'],
    moduleLevels: {},
    disabledModules: [],
    foldChannels: true,
    foldNetworkPoll: true,
    sortOrder: null,
    search: '',
    idFilter: null,
    activeHitIndex: -1,
    page: 1,
    ...stateOverrides,
  };

  const downloads = [];
  const toasts = [];
  const elements = new Map();

  const helpersSlice = html.slice(
    html.indexOf('function esc('),
    html.indexOf('function showToast('),
  );
  const filterAndRenderSlice = html.slice(
    html.indexOf('function windowEvents('),
    html.indexOf('function updateLiveUpdateButton('),
  );
  const controlsSlice = html.slice(
    html.indexOf('function formatExportTimeRange('),
    html.indexOf('function renderDetail('),
  );
  const timelineExportSlice = html.slice(
    html.indexOf('const CHANNEL_TIMELINE_PREFIX_RE ='),
    html.indexOf('function sessionPath('),
  );

  const context = {
    LOCALE: 'zh-CN',
    DICTIONARIES: { 'zh-CN': {}, en: {} },
    PAGE_SIZE: 200,
    TXT_MAX_BYTES: 8 * 1024 * 1024,
    state,
    t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key),
    $: (sel) => elements.get(sel) || null,
    app: {
      querySelectorAll: () => [],
    },
    showToast: (msg) => toasts.push(msg),
    downloadChannelLogs: (content, extension, type, sessionId, filename) => {
      downloads.push({ content, extension, type, sessionId, filename });
    },
    exportRangeSuffix: (s, u) => `${s}-${u}`,
    localInputTime: (ms) => new Date(ms).toISOString().slice(0, 19),
    copyText: jest.fn(),
    Blob,
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakSet,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    JSON,
  };

  const api = vm.runInNewContext(
    `${helpersSlice}\n${filterAndRenderSlice}\n${controlsSlice}\n${timelineExportSlice}\n({
      summarizeStateDiff,
      formatTimeMs,
      extractConsoleTagParts,
      summary,
      eventSeverityLevel,
      networkPollFoldKey,
      filteredEvents,
      channelDisplayRows,
      renderLogEntry,
      bindLogEntry,
      renderChannelControls,
      buildAllCompactTimelineText,
      exportAllCompactTimeline,
    })`,
    context,
  );

  const setEvents = (events) => {
    const map = new Map();
    for (const ev of events) {
      const key = ev.type.startsWith('channel.') ? ev.type : '';
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(ev);
    }
    state.eventBuckets = map;
  };

  return { state, api, setEvents, downloads, toasts, elements };
}

describe('Hub Web Console PR2 noise reduction, readability, and timeline export', () => {
  test('inline summarizeStateDiff matches protocol summarizeStateDiff', () => {
    const { api } = buildWebSandbox();
    const cases = [
      [{ locked: true, soc: 80 }, { locked: false, soc: 79 }, 'change'],
      [{ msg: 'hello' }, { msg: '123456789012345678901234567890' }, 'change'],
      [{ a: 1, b: 2, c: 3, d: 4 }, { a: 2, b: 3, c: 4, d: 5 }, 'change'],
      [{ a: 1, fn: '[Function]' }, { a: 1, fn: '[Function]' }, 'hydrate'],
      [{ list: [1] }, { list: [1, 2] }, 'change'],
    ];
    for (const [before, after, action] of cases) {
      expect(api.summarizeStateDiff(before, after, action))
        .toBe(protocolSummarizeStateDiff(before, after, action));
    }
  });

  test('console and native tabs filter strictly by event.severity (hiding console.log debug by default) and fold consecutive debug rows', () => {
    const base = new Date(2026, 11, 15, 14, 0, 0, 50).getTime();
    const events = [
      { sequence: 1, timestamp: base, type: 'console', severity: 'debug', data: { level: 'log', data: ['[BLE] heartbeat'] } },
      { sequence: 2, timestamp: base + 500, type: 'console', severity: 'debug', data: { level: 'log', data: ['[BLE] heartbeat'] } },
      { sequence: 3, timestamp: base + 1000, type: 'console', severity: 'info', data: { level: 'info', data: ['[BLE] connected'] } },
      { sequence: 4, timestamp: base + 1500, type: 'console', severity: 'warn', data: { level: 'warn', data: ['[BLE] rssi low'] } },
      { sequence: 5, timestamp: base + 2000, type: 'native', severity: 'debug', data: { level: 'unknown', tag: 'AMap', message: 'tick' } },
      { sequence: 6, timestamp: base + 2500, type: 'native', severity: 'debug', data: { level: 'unknown', tag: 'AMap', message: 'tick' } },
      { sequence: 7, timestamp: base + 3000, type: 'native', severity: 'error', data: { level: 'error', tag: 'Ble', message: 'gatt error 133' } },
    ];

    const { state, api, setEvents } = buildWebSandbox({ selectedType: 'console' });
    setEvents(events);

    expect(api.filteredEvents().map((e) => e.sequence)).toEqual([4, 3]);
    expect(api.renderChannelControls()).toContain('data-channel-level="debug"');
    expect(api.renderChannelControls()).toContain('id="channelFold"');

    // Selecting Error alone on console/native includes warn (matching mobile Error filter semantics)
    state.channelLevels = ['error'];
    expect(api.filteredEvents().map((e) => e.sequence)).toEqual([4]);
    state.channelLevels = ['info'];
    expect(api.filteredEvents().map((e) => e.sequence)).toEqual([3]);

    state.channelLevels = ['info', 'error', 'debug'];
    const consoleRows = api.channelDisplayRows(api.filteredEvents());
    expect(consoleRows.map((e) => [e.sequence, e.folded || 1])).toEqual([
      [4, 1],
      [3, 1],
      [2, 2],
    ]);
    const foldedHtml = api.renderLogEntry(consoleRows[2]);
    expect(foldedHtml).toContain('class="console-tag-chip" data-console-tag="BLE"');
    expect(foldedHtml).toContain('class="fold-badge">×2 · 14:00:00.050–14:00:00.550</span>');

    state.selectedType = 'native';
    events.push({ sequence: 8, timestamp: base + 3500, type: 'native', severity: 'warn', data: { level: 'warn', tag: 'Ble', message: 'retry warning' } });
    setEvents(events);
    state.channelLevels = ['info', 'error'];
    expect(api.filteredEvents().map((e) => e.sequence)).toEqual([8, 7]);
    state.channelLevels = ['error'];
    expect(api.filteredEvents().map((e) => e.sequence)).toEqual([8, 7]);
    state.channelLevels = ['info', 'error', 'debug'];
    const nativeRows = api.channelDisplayRows(api.filteredEvents());
    expect(nativeRows.map((e) => [e.sequence, e.folded || 1])).toEqual([
      [8, 1],
      [7, 1],
      [6, 2],
    ]);
  });

  test('clickable [Tag] chip toggles search filter without expanding the log row', () => {
    const base = new Date(2026, 11, 15, 14, 5, 0, 12).getTime();
    const { state, api, setEvents, elements } = buildWebSandbox({ selectedType: 'console' });
    const searchInput = { value: '', title: '' };
    const clearBtn = { hidden: true };
    elements.set('#searchInput', searchInput);
    elements.set('#clearSearchBtn', clearBtn);

    const ev = {
      sequence: 10,
      timestamp: base,
      type: 'console',
      severity: 'info',
      data: { level: 'info', data: ['[Navi.Cast] session ready'] },
    };
    setEvents([ev]);

    const markup = api.renderLogEntry(ev);
    expect(markup).toContain('data-console-tag="Navi.Cast"');
    expect(markup).toContain('14:05:00.012');

    let clickHandler;
    const entryEl = {
      id: 'entry-10',
      querySelector: () => null,
      addEventListener: (type, fn) => {
        if (type === 'click') clickHandler = fn;
      },
    };
    api.bindLogEntry(entryEl);
    const tagTarget = {
      dataset: { consoleTag: 'Navi.Cast' },
      closest: (sel) => (sel === '[data-console-tag]' ? tagTarget : null),
    };
    clickHandler({
      target: tagTarget,
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
    });
    expect(state.search).toBe('[Navi.Cast]');
    expect(searchInput.value).toBe('[Navi.Cast]');
    expect(clearBtn.hidden).toBe(false);

    clickHandler({
      target: tagTarget,
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
    });
    expect(state.search).toBe('');
    expect(searchInput.value).toBe('');
    expect(clearBtn.hidden).toBe(true);
  });

  test('Network Fold Poll collapses consecutive fast (<1000ms) 2xx GET/HEAD polls onto latest row and never folds writes, errors, or >=1000ms', () => {
    const t0 = new Date(2026, 11, 15, 15, 0, 1, 100).getTime();
    const pollBase = 'http://127.0.0.1:3800';
    const events = [
      {
        sequence: 1,
        timestamp: t0,
        type: 'network',
        severity: 'info',
        data: { request: { method: 'GET', url: `${pollBase}/v1/poll?t=1` }, response: { status: 200 }, duration: 140 },
      },
      {
        sequence: 2,
        timestamp: t0 + 1000,
        type: 'network',
        severity: 'info',
        data: { request: { method: 'GET', url: `${pollBase}/v1/poll?t=2` }, response: { status: 200 }, duration: 92 },
      },
      {
        sequence: 3,
        timestamp: t0 + 2000,
        type: 'network',
        severity: 'info',
        data: { request: { method: 'POST', url: `${pollBase}/v1/poll` }, response: { status: 200 }, duration: 80 },
      },
      {
        sequence: 4,
        timestamp: t0 + 3000,
        type: 'network',
        severity: 'info',
        data: { request: { method: 'POST', url: `${pollBase}/v1/poll` }, response: { status: 200 }, duration: 75 },
      },
      {
        sequence: 5,
        timestamp: t0 + 4000,
        type: 'network',
        severity: 'info',
        data: { request: { method: 'GET', url: `${pollBase}/v1/poll?t=5` }, response: { status: 200 }, duration: 1050 },
      },
      {
        sequence: 6,
        timestamp: t0 + 5000,
        type: 'network',
        severity: 'error',
        data: { request: { method: 'GET', url: `${pollBase}/v1/poll?t=6` }, response: { status: 500 }, duration: 60 },
      },
    ];

    const { state, api, setEvents } = buildWebSandbox({ selectedType: 'network' });
    setEvents(events);

    const rowsDesc = api.channelDisplayRows(api.filteredEvents());
    expect(rowsDesc.map((r) => [r.sequence, r.folded || 1])).toEqual([
      [6, 1],
      [5, 1],
      [4, 1],
      [3, 1],
      [2, 2],
    ]);
    const pollMarkup = api.renderLogEntry(rowsDesc[4]);
    expect(pollMarkup).toContain('92ms');
    expect(pollMarkup).toContain('127.0.0.1:3800 · 15:00:02.100');
    expect(pollMarkup).toContain('×2 · 15:00:01.100–15:00:02.100');

    state.foldNetworkPoll = false;
    expect(api.channelDisplayRows(api.filteredEvents())).toHaveLength(6);
  });

  test('State shows inline diff summary with folding and Navigation omits generic change action', () => {
    const t0 = new Date(2026, 11, 15, 16, 0, 0, 0).getTime();
    const { api, setEvents, state } = buildWebSandbox({ selectedType: 'state' });
    const stateEvents = [
      {
        sequence: 1,
        timestamp: t0,
        type: 'state',
        severity: 'info',
        data: { storeId: 'vehicle', action: 'change', before: { locked: true }, after: { locked: false } },
      },
      {
        sequence: 2,
        timestamp: t0 + 200,
        type: 'state',
        severity: 'info',
        data: { storeId: 'vehicle', action: 'change', before: { locked: true }, after: { locked: false } },
      },
      {
        sequence: 3,
        timestamp: t0 + 500,
        type: 'navigation',
        severity: 'info',
        data: { from: '/garage', to: '/control', action: 'change' },
      },
      {
        sequence: 4,
        timestamp: t0 + 800,
        type: 'navigation',
        severity: 'info',
        data: { from: '/control', to: '/navi', action: 'PUSH', duration: 24 },
      },
    ];
    setEvents(stateEvents);

    expect(api.summary(stateEvents[0])).toBe('vehicle: locked: true→false');
    const foldedState = api.channelDisplayRows(api.filteredEvents());
    expect(foldedState.map((r) => [r.sequence, r.folded || 1])).toEqual([[2, 2]]);

    state.selectedType = 'navigation';
    expect(api.summary(stateEvents[2])).toBe('/garage → /control');
    expect(api.summary(stateEvents[3])).toBe('PUSH: /control → /navi (24ms)');
  });

  test('All view exportAllCompactTimeline outputs single-line chronological timeline matching eventSummary (preserving 2-line vehicle receipts and stripping fallback prefixes)', () => {
    const t0 = new Date(2026, 11, 15, 16, 20, 23, 12).getTime();
    const twoLineVehicleSummary = [
      'App->BT data_fields=0x84 type=Command opcode=0x21 uuid=74219834-abcd-1234-ef56-000000000055 vin=MELONPOC000000055',
      'BT->App data_fields=0x84 type=Response opcode=0x21 status=0x00 ok=true rtt=118ms ack_seq=19283',
    ].join('\n');

    const events = [
      {
        sequence: 4,
        timestamp: t0 + 300,
        type: 'channel.vehicle',
        severity: 'info',
        data: {
          category: 'BLE',
          message: '12-15 16:20:23.312 [Info] AppBleLog: App->BT cmd=LOCK\n12-15 16:20:23.410 [Info] AppBleLog: BT->App ok=true rtt=98ms',
        },
      },
      {
        sequence: 1,
        timestamp: t0,
        type: 'navigation',
        severity: 'info',
        data: { from: '/home', to: '/vehicle', action: 'change' },
      },
      {
        sequence: 2,
        timestamp: t0 + 100,
        type: 'state',
        severity: 'info',
        data: { storeId: 'vehicle', action: 'change', before: { locked: true }, after: { locked: false } },
      },
      {
        sequence: 3,
        timestamp: t0 + 200,
        type: 'channel.vehicle',
        severity: 'info',
        data: { category: 'BLE', summary: twoLineVehicleSummary, message: 'raw multiline untouched for single-channel export' },
      },
    ];

    const { api, setEvents, downloads } = buildWebSandbox({ selectedType: '' });
    setEvents(events);
    api.exportAllCompactTimeline();

    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe('timeline-sess-001.txt');
    const lines = downloads[0].content.split('\n');
    expect(lines[0]).toMatch(/^session=sess-001 count=4 tz=[+-]\d{2}:\d{2} \(entryId=sess-001:<seq>\)$/);
    expect(lines[1]).toBe(`#1 16:20:23.012 [navigation/info] ${extractStructuredSummary(events[1])}`);
    expect(lines[2]).toBe(`#2 16:20:23.112 [state/info] ${extractStructuredSummary(events[2])}`);
    expect(lines[3]).toBe(`#3 16:20:23.212 [channel.vehicle/info] ${extractStructuredSummary(events[3])}`);
    expect(lines[3]).toContain('rtt=118ms ack_seq=19283');
    expect(lines[4]).toBe(`#4 16:20:23.312 [channel.vehicle/info] ${extractStructuredSummary(events[0])}`);
    expect(lines[4]).not.toContain('12-15 16:20:23.312');
  });
});
