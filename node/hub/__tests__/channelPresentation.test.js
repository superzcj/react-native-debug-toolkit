'use strict';
const fs = require('fs'),
  path = require('path'),
  vm = require('vm');
const { validateDeviceMetadata } = require('../src/protocol/validation');
const html = fs.readFileSync(
  path.join(__dirname, '../src/console/console.html'),
  'utf8',
);
function fn(name, end, context = {}) {
  const start = html.indexOf(`function ${name}(`);
  if (start < 0) {throw Error(`missing ${name}`);}
  return vm.runInNewContext(
    '(' +
      html.slice(html.slice(start - 6, start) === 'async ' ? start - 6 : start, html.indexOf(`function ${end}(`, start)).replace(/\s*async\s*$/, '').trim() +
      ')',
    context,
  );
}
test('metadata admits channel labels for empty tabs but rejects malformed or unbounded descriptors', () => {
  expect(
    validateDeviceMetadata({
      platform: 'ios',
      logChannels: [{ id: 'channel.ble', title: '蓝牙' }],
    }),
  ).toBeNull();
  expect(
    validateDeviceMetadata({
      platform: 'ios',
      logChannels: [{ id: 'channel.bad/key', title: 'x' }],
    }),
  ).not.toBeNull();
  expect(
    validateDeviceMetadata({
      platform: 'ios',
      logChannels: [{ id: 'channel.ble', title: 'x'.repeat(1000) }],
    }),
  ).not.toBeNull();
});
const buckets = (events) => {
  const result = new Map();
  for (const event of events) {
    const key = event.type.startsWith('channel.') ? event.type : '';
    if (!result.has(key)) {
      result.set(key, []);
    }
    result.get(key).push(event);
  }
  return result;
};
const filterEvents = (context) => vm.runInNewContext(
  html.slice(html.indexOf('function windowEvents('), html.indexOf('function renderLogEntry(')) + 'filteredEvents',
  {
    isFailed: () => false,
    isChannelType: (type) => type.startsWith('channel.'),
    summary: (event) => event.data?.summary || event.data?.message || '',
    stringify: JSON.stringify,
    ...context,
    state: Object.defineProperty(context.state, 'eventBuckets', { get: () => buckets(context.state.events) }),
  },
);

test('Hub exact Info and Error filters apply during search and explicit level beats legacy detail', () => {
  const events = [
    {
      sequence: 1,
      timestamp: 1,
      type: 'channel.ble',
      data: { message: 'queued', detail: true },
    },
    {
      sequence: 2,
      timestamp: 2,
      type: 'channel.ble',
      data: {
        message: 'raw',
        summary: '已发送',
        attachments: [{ label: '明文', value: '00 ff' }],
      },
    },
  ];
  const state = {
    events,
    selectedType: 'channel.ble',
    channelMinLevel: 'info',
    failedOnly: false,
    search: '',
  };
  const filter = filterEvents({ state });
  expect(filter().map((e) => e.sequence)).toEqual([2]);
  state.search = 'queued';
  expect(filter()).toEqual([]);
  state.channelMinLevel = 'debug';
  expect(filter().map((e) => e.sequence)).toEqual([1]);
  events.push(
    { ...events[0], sequence: 3, data: { level: 'trace' } },
    { ...events[0], sequence: 4, data: { level: 'warn', detail: true } },
    { ...events[0], sequence: 5, data: { level: 'fatal' } },
  );
  state.search = '';
  state.channelMinLevel = 'error';
  expect(filter().map((e) => e.sequence)).toEqual([5]);
  state.channelMinLevel = 'info';
  expect(filter().map((e) => e.sequence)).toEqual([2]);
  expect(events).toHaveLength(5);
});
test('Hub category selection combines with channel, level, and search filters', () => {
  const state = {
    events: [
      { sequence: 1, type: 'channel.ble', data: { category: ' tx ', message: 'sent' } },
      { sequence: 2, type: 'channel.ble', data: { category: 'Tx', message: 'queued', detail: true } },
      { sequence: 3, type: 'channel.ble', data: { category: 'RX', message: 'queued' } },
      { sequence: 4, type: 'channel.fixture', data: { category: 'TX' } },
      { sequence: 5, type: 'channel.ble' },
      { sequence: 6, type: 'console', data: { category: 'RX' } },
    ],
    selectedType: 'channel.ble',
    selectedCategory: 'TX',
    channelMinLevel: 'info',
    failedOnly: false,
    search: '',
  };
  const filter = filterEvents({ state });
  expect(filter().map(event => event.sequence)).toEqual([1]);
  state.channelMinLevel = 'debug';
  expect(filter().map(event => event.sequence)).toEqual([2, 1]);
  state.channelMinLevel = 'info';
  state.search = 'queued';
  expect(filter()).toEqual([]);
  state.channelMinLevel = 'debug';
  expect(filter().map(event => event.sequence)).toEqual([2]);
  state.channelMinLevel = 'info';
  state.selectedType = '';
  state.search = '';
  expect(filter().map(event => event.sequence)).toEqual([6, 4, 1]);
  delete state.selectedCategory;
  state.selectedType = 'channel.ble';
  expect(filter().map(event => event.sequence)).toEqual([5, 3, 1]);
});

function channelEvent(sequence, category) {
  return {
    sequence, timestamp: sequence, type: 'channel.ble',
    data: { category, message: 'first\nsecond', attachments: [{ label: 'Frame', value: '00 ff' }] },
  };
}

function liveChannel(events, selectedType = 'channel.ble') {
  const state = {
    eventBuckets: buckets(events),
    session: { device: { logChannels: [...buckets(events).keys()].filter(Boolean).map(id => ({ id })) } },
    selectedType,
    selectedCategory: '',
    search: '',
    page: 1,
    pendingLiveUpdates: 0,
  };
  function element() {
    const classes = new Set();
    return {
      dataset: {},
      classList: {
        add: value => classes.add(value),
        contains: value => classes.has(value),
        toggle: (value, force = !classes.has(value)) => force ? classes.add(value) : classes.delete(value),
      },
      addEventListener(type, handler) { this[type] = handler; },
      setAttribute() {},
    };
  }
  const categories = {
    children: [],
    replaceChildren(...children) { this.children = children; },
  };
  let rows = [], rendered = '';
  const mount = {
    set innerHTML(markup) {
      rendered = markup;
      rows = [...markup.matchAll(/<article\b[^>]*id="(entry-\d+)"[^>]*>([\s\S]*?)<\/article>/g)].map(([, id, content]) => {
        const details = [...content.matchAll(/<details\b/g)].map(() => ({ open: false }));
        const row = {
          ...element(), id,
          querySelector: selector => ['.log-row', '.log-expand'].includes(selector) ? element() : selector === 'details' ? details[0] : null,
          querySelectorAll: selector => selector === 'details' ? details : [],
        };
        for (const detail of details) {detail.closest = () => row;}
        return row;
      });
    },
    querySelectorAll: selector => selector === '.channel-details[open]'
      ? rows.flatMap(row => row.querySelectorAll('details').filter(detail => detail.open))
      : selector === '.channel-entry' ? rows : [],
    querySelector: () => rows.length > 0 ? {} : null,
  };
  const elements = { '#logMount': mount, '#channelCategories': categories, '#liveUpdateButton': {} };
  const renderers = html.slice(html.indexOf('function stringify('), html.indexOf('function showToast('));
  const liveList = html.slice(html.indexOf('function windowEvents('), html.indexOf('function renderDetail('));
  let frame;
  const actions = vm.runInNewContext(
    renderers + liveList + '({ updateChannelCategories, refreshLogList, appendLiveEvent })',
    {
      state,
      EVENT_WINDOW: 1000,
      VEHICLE_MODULES: { '4G': 'AppLog', BLE: 'AppBleLog', ECU: 'TFTLog' },
      PAGE_SIZE: 200,
      LOCALE: 'en',
      DICTIONARIES: { en: {} },
      esc: String,
      t: key => key,
      $: selector => elements[selector] || rows.find(row => '#' + row.id === selector),
      app: { querySelectorAll: () => [] },
      document: { createElement: element },
      window: { scrollY: 0 }, requestAnimationFrame(callback) { frame = callback; return 1; },
    },
  );
  actions.updateChannelCategories();
  const tx = categories.children.find(button => button.dataset.category === 'TX');
  if (tx) {tx.click();}
  else {actions.refreshLogList();}
  return { state, categories, get markup() { return rendered; }, updateChannelCategories: actions.updateChannelCategories, get rows() { return rows; }, refreshLogList: actions.refreshLogList, appendLiveEvent(event) {
    actions.appendLiveEvent(event);
    const render = frame; frame = undefined; render?.();
  } };
}

test('level switches admit diagnostic capsules and reset a capsule that becomes invisible', () => {
  const debug = channelEvent(3, 'CMD');
  debug.data.level = 'debug';
  const view = liveChannel([channelEvent(1, 'RX'), channelEvent(2, 'TX'), debug]);
  const options = () => view.categories.children.map(button => button.dataset.category);
  expect(options()).toEqual(['', 'RX', 'TX']);
  view.state.channelMinLevel = 'debug';
  view.updateChannelCategories();
  expect(options()).toEqual(['', 'RX', 'TX', 'CMD']);
  view.categories.children.at(-1).click();
  view.state.channelMinLevel = 'info';
  view.updateChannelCategories();
  view.refreshLogList();
  expect(view.state.selectedCategory).toBe('');
  expect(view.rows.map(row => row.id)).toEqual(['entry-2', 'entry-1']);
});

test('an incoming RX removes an evicted TX row without closing details in the retained TX row', () => {
  const view = liveChannel(Array.from({ length: 1000 }, (_, i) =>
    channelEvent(i + 1, i === 0 || i === 10 ? 'TX' : 'RX')));
  expect(view.rows.map(row => row.id)).toEqual(['entry-11', 'entry-1']);
  const retained = view.rows[0];
  retained.querySelectorAll('details')[0].open = true;
  view.appendLiveEvent(channelEvent(1001, 'RX'));

  expect(view.rows.map(row => row.id)).toEqual(['entry-11']);
  expect(view.rows[0].querySelectorAll('details').map(detail => detail.open)).toEqual([true]);
  expect(view.state.eventBuckets.get('channel.ble')).toHaveLength(1000);
  expect(view.state.pendingLiveUpdates).toBe(1);
});

test('evicting the only RX clears the category bar and keeps the reader on page two', () => {
  const view = liveChannel(Array.from({ length: 1000 }, (_, i) =>
    channelEvent(i + 1, i === 0 ? 'RX' : 'TX')));
  expect(view.categories.children.map(button => button.dataset.category)).toEqual(['', 'RX', 'TX']);
  expect(view.state.selectedCategory).toBe('TX');
  view.state.page = 2;
  view.refreshLogList();
  expect(view.rows[0].id).toBe('entry-800');

  view.appendLiveEvent(channelEvent(1001, 'TX'));

  expect(view.state.selectedCategory).toBe('');
  expect(view.categories.children).toHaveLength(0);
  expect(view.state.page).toBe(2);
  expect(view.rows[0].id).toBe('entry-801');
  expect(view.state.pendingLiveUpdates).toBe(1);
});

test('SSE eviction is local to the bucket receiving the entry', () => {
  const history = Array.from({ length: 1000 }, (_, i) => ({
    sequence: i + 3, timestamp: i + 3, type: 'network',
  }));
  const channel = [channelEvent(1, 'RX'), channelEvent(2, 'TX')];
  const view = liveChannel([...channel, ...history]);
  view.appendLiveEvent({ type: 'network', sequence: 1003 });
  expect(view.state.eventBuckets.get('channel.ble')).toEqual(channel);
  expect(view.state.eventBuckets.get('')).toHaveLength(1000);
  expect(view.state.eventBuckets.get('')[0].sequence).toBe(4);
});

test('collapsed channel rows defer raw markup and Copy until opened', () => {
  const start = html.indexOf('function channelLevel(');
  const end = html.indexOf('function renderLogEntry(', start);
  const render = vm.runInNewContext(html.slice(start, end) + 'renderChannelEntry', {
    esc: value => String(value).replace(/</g, '&lt;'), t: key => key,
    highlightSearch: value => String(value).replace(/</g, '&lt;'), eventIdentifiers: () => ({}),
  });
  const output = render({
    type: 'channel.vehicle', sequence: 7, timestamp: new Date(2026, 11, 9, 12, 1, 2, 3).getTime(),
    data: { message: '<raw>\nBody {}', category: 'BLE', level: 'error', attachments: [{ value: '00 01 ff' }], data: { requestId: 2 } },
  }, ['4G', 'BLE', 'ECU'], 90);
  expect(output).toContain('12:01:02.003<small>+90ms</small>');
  expect(output).toContain('grid-column:3');
  expect(output).toContain('<details class="channel-details"><summary>');
  expect(output).not.toContain('channel-body');
  const item = { sequence: 7, data: { message: '<raw>\nBody {}' } };
  const insertAdjacentHTML = jest.fn();
  const details = { open: false, insertAdjacentHTML, querySelector: () => null,
    addEventListener(_type, callback) { this.toggle = callback; } };
  const bind = fn('bindLogEntry', 'updateLiveUpdateButton', {
    windowEvents: () => [item], highlightSearch: value => String(value).replace(/</g, '&lt;'), t: key => key, esc: text => String(text).replace(/</g, '&lt;'),
  });
  bind({ id: 'entry-7', querySelector: name => name === '.channel-details' ? details : null, addEventListener() {} });
  details.toggle();
  expect(insertAdjacentHTML).not.toHaveBeenCalled();
  details.open = true;
  details.toggle();
  expect(insertAdjacentHTML).toHaveBeenCalledWith('beforeend', expect.stringContaining('<pre class="channel-body">&lt;raw>\nBody {}</pre>'));
  expect(insertAdjacentHTML.mock.calls[0][1]).toContain('data-copy-kind="channel-message"');
  expect(output).toContain('channel-error');
  expect(output).not.toMatch(/requestId|00 01 ff|log-detail|badge-/);
  expect(html).toContain('--channel-columns:104px repeat(var(--module-count),minmax(0,1fr))');
  expect(html).toContain('.channel-error .channel-preview,.channel-error-count{color:var(--red)}');
  expect(html).not.toContain('body:has(.channel-page)');
});

test('copyText reports unavailable when the Clipboard API is missing', () => {
  const messages = [];
  const copy = fn('copyText', 'stopListPolling', {
    navigator: {},
    showToast: (message) => messages.push(message),
    t: (key) => key,
  });
  copy('payload');
  expect(messages).toEqual(['web.copyUnavailable']);
});

test('list polling schedules once, skips hidden pages, and stops for an open session', async () => {
  const state = { sessionId: null, listPollTimer: null };
  const timers = [];
  const loadApps = jest.fn().mockResolvedValue(undefined);
  const document = { hidden: false };
  const start = html.indexOf('function stopListPolling(');
  const end = html.indexOf('async function loadApps(', start);
  const polling = vm.runInNewContext(
    '(function(){' + html.slice(start, end) + '; return { scheduleListPolling, stopListPolling }; })()',
    {
      state,
      LIST_POLL_MS: 3000,
      document,
      loadApps,
      setTimeout: (callback) => { timers.push(callback); return timers.length; },
      clearTimeout: jest.fn(),
    },
  );

  polling.scheduleListPolling();
  polling.scheduleListPolling();
  expect(timers).toHaveLength(1);
  await timers[0]();
  expect(loadApps).toHaveBeenCalledWith(true);
  expect(timers).toHaveLength(2);

  document.hidden = true;
  await timers[1]();
  expect(loadApps).toHaveBeenCalledTimes(1);
  expect(timers).toHaveLength(3);

  state.sessionId = 'session';
  polling.scheduleListPolling();
  expect(timers).toHaveLength(3);
});

test('list polling failure invalidates the loaded state so recovery renders the list', async () => {
  const state = {
    appId: 'app',
    loadedAppId: 'app',
    sessionsLoaded: true,
    sessions: [{ sessionId: 'session', ackThrough: 1 }],
    sessionId: null,
    didAutoOpen: true,
  };
  const renderList = jest.fn();
  const api = jest.fn()
    .mockRejectedValueOnce(new Error('temporary failure'))
    .mockResolvedValueOnce({ sessions: [{ sessionId: 'session', ackThrough: 1 }] });
  const start = html.indexOf('async function loadSessions(');
  const end = html.indexOf("  $('#appSelect').addEventListener", start);
  const loadSessions = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state,
    api,
    app: { innerHTML: '' },
    esc: String,
    t: (key) => key,
    readHash: () => ({ appId: 'app', sessionId: '' }),
    renderList,
    scheduleListPolling() {},
    openSession() {},
  });

  await loadSessions(true);
  expect(state.sessionsLoaded).toBe(false);
  await loadSessions(true);
  expect(renderList).toHaveBeenCalledTimes(1);
});

test('session heartbeats that only reorder the list do not redraw it', async () => {
  const sessions = [{ sessionId: 'first', appId: 'app' }, { sessionId: 'second', appId: 'app' }];
  const state = { appId: 'app', loadedAppId: 'app', sessionsLoaded: true, sessions, sessionId: null, didAutoOpen: true };
  const renderList = jest.fn(), scheduleListPolling = jest.fn(), start = html.indexOf('async function loadSessions(');
  const end = html.indexOf("  $('#appSelect').addEventListener", start);
  const loadSessions = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state, api: jest.fn().mockResolvedValue({ sessions: [sessions[1], sessions[0]] }), app: { innerHTML: '' }, esc: String,
    t: (key) => key, readHash: () => ({ appId: 'app', sessionId: '' }), renderList, scheduleListPolling, openSession() {},
  });

  await loadSessions(true);
  expect(renderList).not.toHaveBeenCalled();
  expect(scheduleListPolling).toHaveBeenCalledTimes(1);
});

test('loadSessions(true) does not auto-open a session', async () => {
  const state = {
    appId: 'app',
    loadedAppId: 'app',
    sessionsLoaded: false,
    sessions: [],
    sessionId: null,
    didAutoOpen: false,
  };
  const openSession = jest.fn();
  const start = html.indexOf('async function loadSessions(');
  const end = html.indexOf("  $('#appSelect').addEventListener", start);
  const loadSessions = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state,
    api: jest.fn().mockResolvedValue({ sessions: [{ sessionId: 'session', connectionState: 'active' }] }),
    app: { innerHTML: '' },
    esc: String,
    t: (key) => key,
    readHash: () => ({ appId: '', sessionId: '' }),
    renderList: jest.fn(),
    scheduleListPolling() {},
    openSession,
  });

  await loadSessions(true);
  expect(openSession).not.toHaveBeenCalled();
});

test('opening a session requests independent descending channel tails and an ordinary window', async () => {
  const channels = [{ id: 'channel.ble' }, { id: 'channel.cloud' }];
  const state = {
    appId: 'app',
    sessions: [{ sessionId: 'session', ackThrough: 440, device: { logChannels: channels } }],
    selectedCategory: 'TX',
  };
  const api = jest.fn(async (url) => {
    const params = new URL('http://test' + url).searchParams;
    const type = params.get('type') || 'network';
    const sequence = { 'channel.ble': 1, 'channel.cloud': 2, network: 450 }[type];
    return { events: [{ sequence, type }], ackThrough: 450 };
  });
  const start = html.indexOf('async function openSession(');
  const end = html.indexOf('function updateLiveButton(', start);
  const stream = jest.fn();
  const open = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state, api, app: { innerHTML: '' }, closeStream() {}, stopListPolling() {}, cancelLogRequest() {}, writeHash() {},
    channelDescriptors: () => channels,
    retainEvent(event) { state.eventBuckets.set(event.type, [event]); },
    esc: String, t: (key) => key, renderDetail() {}, startStream: stream,
  });

  await open('session');

  expect(state.selectedCategory).toBe('');
  expect(api.mock.calls.map(([url]) => url.split('?')[1])).toEqual([
    'window=ordinary&limit=1000',
    'type=channel.ble&order=desc&limit=1000&through=450',
    'type=channel.cloud&order=desc&limit=1000&through=450',
  ]);
  expect([...state.eventBuckets.keys()]).toEqual(['network', 'channel.ble', 'channel.cloud']);
  expect(state.maxSequence).toBe(450);
  expect(stream).toHaveBeenCalledTimes(1);
});

test('raw channel errors participate in Failed only even when their severity is warn', () => {
  const failed = fn('isFailed', 'networkStatusLabel', {
    isRecord: (x) => x !== null && typeof x === 'object',
    isChannelType: (t) => t.startsWith('channel.'),
  });
  expect(
    failed({
      type: 'channel.ble',
      severity: 'warn',
      data: {
        message: 'offline',
        data: { error: { code: 'NOT_READY', delivery: 'not-sent' } },
      },
    }),
  ).toBe(true);
  expect(
    failed({
      type: 'channel.ble',
      severity: 'debug',
      data: { message: 'raw', data: { frame: { plaintextPdu: [0] } } },
    }),
  ).toBe(false);
  for (const data of [{ status: '403' }, { status: 500 }, { outcome: 'failed' },
    { outcome: 'rejected' }, { outcome: 'timeout' }]) {
    expect(failed({ type: 'channel.vehicle', severity: 'warn', data: { data } })).toBe(true);
  }
  expect(failed({ type: 'channel.vehicle', severity: 'warn', data: { data: { status: 399, outcome: 'unavailable' } } })).toBe(false);
});

test('SSE reconnect uses the applied cursor and pauses during backoff', async () => {
  const state = { appId: 'app', sessionId: 'session', maxSequence: 1, stream: null, streamStatus: 'paused', streamGeneration: 0 };
  let scheduled;
  let onScheduled = new Promise(resolve => { scheduled = resolve; });
  const api = jest.fn(async () => ({ events: [] }));
  const streams = [];
  const later = jest.fn(() => { scheduled(); return 1; });
  const cancel = jest.fn();
  const end = html.indexOf('function copyText(');
  const start = html.indexOf('function startStream(');
  const { startStream, closeStream } = vm.runInNewContext(html.slice(start, end) + '({ startStream, closeStream })', {
    state, api, BASE: '', updateLiveButton() {},
    appendLiveEvent(event) { state.maxSequence = event.sequence; },
    showToast: jest.fn(), setTimeout: later, clearTimeout: cancel, AbortController, t: key => key,
    EventSource: class {
      constructor(url) { this.url = url; this.close = jest.fn(); streams.push(this); }
      addEventListener(type, listener) { expect(type).toBe('events'); this.receive = listener; }
    },
  });
  startStream();
  const first = streams[0];
  first.onopen();
  first.receive({ data: JSON.stringify([{ sequence: 2 }, { sequence: 4 }]) });
  await onScheduled;
  expect(first.close).toHaveBeenCalledTimes(1);
  expect(api.mock.calls[0][0]).toMatch(/\/events\?limit=1$/);
  expect(state.maxSequence).toBe(2);
  expect(state.streamStatus).toBe('reconnecting');
  later.mock.calls[0][0]();
  const second = streams[1];
  expect(second.url).toMatch(/\?sinceSequence=2$/);
  second.onopen();
  second.receive({ data: JSON.stringify([{ sequence: 3 }, { sequence: 4 }]) });
  expect(state.maxSequence).toBe(4);
  onScheduled = new Promise(resolve => { scheduled = resolve; });
  await second.onerror();
  await onScheduled;
  closeStream();
  expect(cancel).toHaveBeenCalledWith(1);
  later.mock.calls[1][0]();
  second.receive({ data: '[{"sequence":5}]' });
  expect(state.maxSequence).toBe(4);
  expect(state.streamStatus).toBe('paused');
  expect(streams).toHaveLength(2);
});

test('detail copy extracts IDs from channel fields and case-insensitive request headers', () => {
  const copy = vm.runInNewContext(
    html.slice(html.indexOf('function eventIdentifiers('), html.indexOf('function copyButton(')) + 'copyPayload',
    { isRecord: value => value && typeof value === 'object' },
  );
  const channel = { data: { data: { correlationId: 'cmd-http', commandId: 'command' } } };
  expect(copy(channel, 'correlationId')).toBe('cmd-http');
  expect(copy(channel, 'commandId')).toBe('command');
  expect(copy({ data: { request: { headers: { 'X-Correlation-ID': 'header-id' } } } }, 'correlationId')).toBe('header-id');
});
test('same-millisecond channel events use transport sequence as recency tie-break', () => {
  const state = {
    events: [
      { sequence: 21, timestamp: 10, type: 'channel.ble', data: {} },
      { sequence: 34, timestamp: 10, type: 'channel.ble', data: {} },
    ],
    search: '',
    selectedType: 'channel.ble',
    channelMinLevel: 'debug',
    failedOnly: false,
  };
  const filter = filterEvents({ state });
  expect(filter().map((e) => e.sequence)).toEqual([34, 21]);
});
test('export keeps declared channels and the first page watermark after switching sessions', async () => {
  const state = {
    appId: 'app', sessionId: 'session', selectedType: 'channel.ble',
    session: { ackThrough: 10, device: { logChannels: [{ id: 'channel.ble' }] } },
  };
  const events = Array.from({ length: 20 }, (_, i) => ({
    sequence: i + 1, type: 'channel.ble', data: { message: 'raw' },
  }));
  const api = jest.fn().mockImplementationOnce(async () => {
    state.sessionId = null;
    state.session = null;
    return { events: events.slice(0, 10), hasMore: true, ackThrough: 20, nextSequence: 10 };
  }).mockResolvedValueOnce({
    events: [...events.slice(10), { sequence: 20, type: 'channel.undeclared' }],
    hasMore: false, ackThrough: 30, nextSequence: 20,
  });
  const downloadChannelLogs = jest.fn();
  const showToast = jest.fn();
  const start = html.indexOf('async function exportChannelLogs(');
  const end = html.indexOf('async function openSession(', start);
  const run = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state, api, Blob, downloadChannelLogs, showToast,
    $: () => ({ disabled: false }),
    channelDescriptors: () => state.session?.device.logChannels ?? [],
  });

  await run();
  expect(showToast).not.toHaveBeenCalled();
  expect(api.mock.calls[1][0]).toBe('/api/v1/apps/app/sessions/session/events?limit=200&sinceSequence=10&type=channel.ble&through=20');
  const [parts, extension, type, sessionId] = downloadChannelLogs.mock.calls[0];
  expect([extension, type, sessionId]).toEqual(['json', 'channel.ble', 'session']);
  expect(JSON.parse(await new Blob(parts).text())).toMatchObject({ throughSequence: 20, events });
});

test('filtered text exports original channel bodies across pages, oldest first', async () => {
  const events = [
    { sequence: 3, timestamp: 1, type: 'channel.ble', data: { message: 'second' } },
    { sequence: 1, timestamp: 2, type: 'channel.ble', data: { message: 'last', summary: 'different' } },
    { sequence: 2, timestamp: 1, type: 'channel.ble', data: { message: 'first\nline two' } },
    { sequence: 4, timestamp: 3, type: 'channel.ble', data: { message: 'diagnostic', level: 'debug' } },
    { sequence: 5, timestamp: 4, type: 'console', data: { message: 'console' } },
  ];
  const state = { events, sessionId: 'session', selectedType: '', search: '  ', page: 2 };
  const downloadChannelLogs = jest.fn();
  const run = fn('exportChannelText', 'exportChannelLogs', {
    state,
    filteredEvents: filterEvents({ state }),
    isChannelType: (type) => type.startsWith('channel.'),
    downloadChannelLogs, Blob, TXT_MAX_BYTES: 8 * 1024 * 1024,
  });
  await run();
  expect(downloadChannelLogs).toHaveBeenCalledWith('first\nline two\nsecond\nlast', 'txt', '', 'session', undefined);
});

test('copying the channel message preserves its exact contents when structured data is present', () => {
  const copy = fn('copyPayload', 'copyButton', { isRecord: (value) => value && typeof value === 'object' });
  expect(copy({ data: { message: 'first\nlast', data: { error: 1 } } }, 'channel-message')).toBe('first\nlast');
});

test('vehicle module levels and enable flags are independent, including an empty reserved ECU column', () => {
  const state = {
    selectedType: 'channel.vehicle', selectedCategory: '', search: '', channelMinLevel: 'info',
    moduleLevels: { BLE: 'error' }, disabledModules: ['ECU'],
    events: [
      { sequence: 1, type: 'channel.vehicle', data: { category: '4G', level: 'info', message: '12-09 12:00:00.000 [Info] AppLog: App->Cloud POST /lock' } },
      { sequence: 2, type: 'channel.vehicle', data: { category: 'BLE', level: 'error', message: 'session.failed' } },
      { sequence: 3, type: 'channel.vehicle', data: { category: 'ECU', level: 'info', message: '12-09 12:00:00.000 [Info] TFTLog: BT->VCU <0x542>' } },
      { sequence: 4, type: 'channel.vehicle', data: { category: '4G', level: 'info', message: 'push.subscribed' } },
    ].map(event => ({ ...event, timestamp: event.sequence })),
  };
  const filter = filterEvents({ state });
  expect(filter().map(event => event.sequence)).toEqual([2, 1]);
  state.moduleLevels = {};
  state.disabledModules = [];
  expect(filter().map(event => event.sequence)).toEqual([3, 1]);
  state.channelMinLevel = 'error';
  expect(filter().map(event => event.sequence)).toEqual([2]);
});

function vehicleEvent(sequence, text, level = 'debug', category = '4G', timestamp = sequence) {
  return { sequence, timestamp, type: 'channel.vehicle', data: { category, level, message: text } };
}

test('first-page vehicle Info ignores background Debug notifications and refreshes matching rows in place', () => {
  const info = '12-09 12:00:00.000 [Info] AppLog: App->Cloud POST /lock';
  const view = liveChannel([vehicleEvent(1, info, 'info')], 'channel.vehicle');
  const originalRow = view.rows[0];
  view.appendLiveEvent(vehicleEvent(2, 'App->Cloud push.renew vin=VIN'));
  expect(view.rows[0]).toBe(originalRow);
  view.appendLiveEvent({ sequence: 3, timestamp: 3, type: 'network' });
  view.appendLiveEvent(vehicleEvent(4, info, 'info'));
  expect(view.state.pendingLiveUpdates).toBe(0);
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-4']);
  expect(view.state.eventBuckets.get('channel.vehicle')).toHaveLength(3);
});

test('vehicle notifications count matching arrivals only when off the first page or paused', () => {
  const info = '12-09 12:00:00.000 [Info] AppLog: App->Cloud POST /lock';
  const view = liveChannel(Array.from({ length: 201 }, (_, index) => vehicleEvent(index + 1, info, 'info')), 'channel.vehicle');
  view.state.page = 2;
  view.appendLiveEvent(vehicleEvent(202, 'App->Cloud push.renew vin=VIN'));
  view.appendLiveEvent(vehicleEvent(203, info, 'info'));
  expect(view.state.pendingLiveUpdates).toBe(1);
  view.state.page = 1;
  view.state.streamStatus = 'paused';
  view.appendLiveEvent(vehicleEvent(204, 'App->Cloud push.renew vin=VIN'));
  view.appendLiveEvent(vehicleEvent(205, info, 'info'));
  expect(view.state.pendingLiveUpdates).toBe(2);
});

test('unclassified aligned records span content columns even with all modules disabled', () => {
  const gap = vehicleEvent(1, 'Hub delivery gap', 'debug', 'SYS');
  const view = liveChannel([gap], 'channel.vehicle');
  view.state.channelMinLevel = 'debug';
  view.refreshLogList();
  expect(view.markup).toContain('grid-column:2 / -1');
  expect(view.markup).toContain('--module-count:3');
  view.state.disabledModules = ['4G', 'BLE', 'ECU'];
  view.refreshLogList();
  expect(view.markup).toContain('--module-count:1');
  expect(view.markup).toContain('grid-column:2 / -1');
  expect(view.markup).toContain('Hub delivery gap');
});

test('global All ignores hidden vehicle module and level filters', () => {
  const state = {
    selectedType: '', selectedCategory: '', search: '', channelMinLevel: 'error',
    moduleLevels: { '4G': 'info' }, disabledModules: ['4G'],
    events: [vehicleEvent(1, 'App->Cloud push.renew vin=VIN'), vehicleEvent(2, 'Gateway failed', 'error')],
  };
  expect(filterEvents({ state })().map(event => event.sequence)).toEqual([2, 1]);
});

test('aligned fold starts at the earlier timestamp and keeps different channels and VINs separate', () => {
  const logs = [
    vehicleEvent(1, 'App->Cloud push.renew vin=ONE', 'debug', '4G', 20),
    vehicleEvent(2, 'App->Cloud push.renew vin=TWO', 'debug', '4G', 40),
    vehicleEvent(3, 'App->Cloud push.renew vin=TWO', 'debug', '4G', 60),
    vehicleEvent(4, 'App->Cloud push.subscribed channel=/vehicles/VIN/state', 'debug', '4G', 90),
    vehicleEvent(5, 'App->Cloud push.subscribed channel=/locations/VIN', 'debug', '4G', 110),
    vehicleEvent(6, 'App->Cloud push.subscribed channel=/locations/VIN', 'debug', '4G', 120),
  ];
  const view = liveChannel(logs, 'channel.vehicle');
  view.state.channelMinLevel = 'debug';
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-2', 'entry-4', 'entry-5']);
  expect(view.markup).toMatch(/id="entry-4"[^]*?<small>\+50ms<\/small>/);
  expect(view.markup.match(/×2/g)).toHaveLength(2);
  view.state.foldChannels = false;
  view.refreshLogList();
  expect(view.rows).toHaveLength(6);
});

function historyFunctions(context) {
  const start = html.indexOf('function sessionPath(');
  const end = html.indexOf('async function exportChannelLogs(', start);
  return vm.runInNewContext(html.slice(start, end) +
    '({ presetWindow, loadHistory, exportChannelText, cancelLogRequest, queryEventPages })',
  { AbortController, URLSearchParams, TextEncoder, HISTORY_LIMIT: 5000, TXT_MAX_BYTES: 8 * 1024 * 1024, ...context });
}

test.each([['4G', 'AppLog'], ['BLE', 'AppBleLog'], ['ECU', 'TFTLog'], ['', 'All']])('exports %s as the selected daily PPT text', async (module, name) => {
  const day = '2026-12-09';
  const timestamp = new Date(2026, 11, 9, 12).getTime();
  const events = [
    { sequence: 2, timestamp, data: { message: 'last', category: module } },
    { sequence: 1, timestamp, data: { message: 'first\nline two', category: module } },
  ];
  if (module) {events.push({ sequence: 3, timestamp, data: { message: 'different', category: 'other' } });}
  const downloadChannelLogs = jest.fn();
  const api = jest.fn(async () => ({ ackThrough: 3, hasMore: false, events }));
  const { exportChannelText } = historyFunctions({
    state: { appId: 'app', selectedType: 'channel.vehicle', sessionId: 'session', search: '' },
    $: selector => ({ value: selector === '#channelExportDay' ? day : module }),
    api, downloadChannelLogs, eventTime: row => row.timestamp,
    channelCategory: data => data.category, channelLevel: () => 'info', matchesChannelLevel: () => true,
    VEHICLE_MODULES: { '4G': 'AppLog', BLE: 'AppBleLog', ECU: 'TFTLog' },
  });
  await exportChannelText();
  expect(api.mock.calls[0][0]).toContain('type=channel.vehicle');
  expect(downloadChannelLogs).toHaveBeenCalledWith('first\nline two\nlast', 'txt', 'channel.vehicle', 'session', name + '_20261209.txt');
});

test('history shortcuts set an exact duration and the next request reuses even a zero ACK', async () => {
  const api = jest.fn().mockResolvedValueOnce({ ackThrough: 0, events: [], hasMore: true, nextSequence: 1 })
    .mockResolvedValueOnce({ ackThrough: 200, events: [], hasMore: false });
  const { presetWindow, queryEventPages } = historyFunctions({ api });
  expect(['5m', '15m', '1h', '24h'].map(key => presetWindow(key, 86400000).since)).toEqual([86100000, 85500000, 82800000, 0]);
  const query = new URLSearchParams({ type: 'channel.vehicle' });
  for await (const page of queryEventPages('/test', query, new AbortController().signal)) {expect(page.events).toEqual([]);}
  expect(new URL('http://test' + api.mock.calls[0][0]).searchParams.has('through')).toBe(false);
  expect(new URL('http://test' + api.mock.calls[1][0]).searchParams.get('through')).toBe('0');
});

test('history reads one channel, retains its snapshot and leaves incoming SSE in the live bucket', async () => {
  const view = liveChannel([channelEvent(1, 'RX')]);
  const { state } = view;
  const historic = channelEvent(4, 'TX');
  const api = jest.fn().mockResolvedValueOnce({ ackThrough: 10, events: [historic], hasMore: true, nextSequence: 4 })
    .mockResolvedValueOnce({ ackThrough: 99, events: [channelEvent(5, 'TX')], hasMore: false });
  const renderDetail = jest.fn();
  const { loadHistory } = historyFunctions({ state, api, HISTORY_LIMIT: 1, $: () => ({}), renderDetail, t: String, typeLabel: String });
  await loadHistory(10, 100);
  expect(api).toHaveBeenCalledTimes(1);
  expect(api.mock.calls[0][0]).toContain('type=channel.ble');
  expect(state.history).toMatchObject({ through: 10, events: [historic], capped: true });
  view.appendLiveEvent(channelEvent(11, 'RX'));
  expect(state.maxSequence).toBe(11);
  expect(state.pendingLiveUpdates).toBe(0);
  expect(state.eventBuckets.get('channel.ble').map(row => row.sequence)).toEqual([1, 11]);
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-4']);
});

test('cancelling a history request ignores a late response', async () => {
  let send;
  const api = jest.fn(() => new Promise(resolve => { send = resolve; }));
  const state = { appId: 'app', sessionId: 'a', selectedType: 'channel.vehicle' };
  const renderDetail = jest.fn();
  const { loadHistory, cancelLogRequest } = historyFunctions({ state, api, renderDetail, $: () => ({}), t: String });
  const reading = loadHistory(10, 100);
  cancelLogRequest();
  state.sessionId = 'b';
  send({ ackThrough: 9, events: [channelEvent(3, 'RX')] });
  await reading;
  expect(api.mock.calls[0][1].signal.aborted).toBe(true);
  expect(state.history).toBeUndefined();
  expect(renderDetail).not.toHaveBeenCalled();
});

test.each(['abort', 'disjoint', 'oversize'])('vehicle TXT never downloads a partial file for %s', async reason => {
  const state = { appId: 'app', sessionId: 'session', selectedType: 'channel.vehicle', search: '' };
  if (reason === 'disjoint') {state.history = { since: 1, until: 2, through: 0 };}
  const api = jest.fn(async () => {
    if (reason === 'abort') {state.logRequest.abort();}
    return { ackThrough: 1, events: [{ timestamp: 1, sequence: 1, data: { category: 'BLE', message: '三' } }] };
  });
  const downloadChannelLogs = jest.fn(), showToast = jest.fn();
  const { exportChannelText } = historyFunctions({
    state, api, TXT_MAX_BYTES: 2, downloadChannelLogs, showToast, t: String,
    $: selector => ({ value: selector === '#channelExportDay' ? '2026-12-09' : 'BLE' }),
    channelCategory: data => data.category, channelLevel: () => 'info', matchesChannelLevel: () => true,
  });
  await exportChannelText();
  expect(downloadChannelLogs).not.toHaveBeenCalled();
  if (reason === 'disjoint') {expect(api).not.toHaveBeenCalled();}
  if (reason === 'oversize') {expect(showToast).toHaveBeenCalledWith('web.exportLimit');}
  if (reason === 'abort') {expect(showToast).not.toHaveBeenCalled();}
});

test('exact ID uses the same field as Copy across vehicle and network, and failed count uses the same rows', () => {
  const events = [
    { sequence: 1, timestamp: 1, type: 'channel.vehicle', severity: 'error', data: { data: { correlationId: 'ABC' } } },
    { sequence: 2, timestamp: 2, type: 'network', data: { request: { headers: { 'X-Correlation-Id': 'ABC' } }, response: { status: 400 } } },
    { sequence: 3, timestamp: 3, type: 'network', data: { request: { headers: { 'X-Correlation-Id': 'ABC-2' } }, response: { status: 200 } } },
  ];
  const view = liveChannel(events, '');
  const { state } = view;
  state.idFilter = { kind: 'correlationId', value: 'ABC' };
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-2', 'entry-1']);
  expect(view.markup).toContain('data-filter-id="correlationId"');
  const start = html.indexOf('function eventIdentifiers(');
  const end = html.indexOf('function copyButton(', start);
  const copy = vm.runInNewContext(html.slice(start, end) + 'copyPayload', { isRecord: value => value && typeof value === 'object' });
  expect(copy(events[0], 'correlationId')).toBe('ABC');
  expect(copy(events[1], 'correlationId')).toBe('ABC');
  state.idFilter = null;
  state.failedOnly = true;
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-2', 'entry-1']);
});

test('device search combines note and ID matching with the online filter', () => {
  const filter = fn('filterSessions', 'renderDeviceCards', { deviceLabel: session => session.device });
  const sessions = [
    { device: 'Tablet', sessionId: 'first-001', note: 'BLE timeout', connectionState: 'active' },
    { device: 'Phone', sessionId: 'second-002', note: 'ble offline', connectionState: 'stale' },
  ];
  expect(filter(sessions, 'BLE', true)).toEqual([sessions[0]]);
  expect(filter(sessions, '002', false)).toEqual([sessions[1]]);
  expect(filter(sessions, 'phone', true)).toEqual([]);
});
