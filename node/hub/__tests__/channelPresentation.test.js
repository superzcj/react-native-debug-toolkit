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
      html.slice(start, html.indexOf(`function ${end}(`, start)).replace(/\s*async\s*$/, '').trim() +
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
const eventIdentifiers = fn('eventIdentifiers', 'copyPayload');
const shortSessionId = fn('shortSessionId', 'formatUrlParts');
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
    VEHICLE_MODULES: { '4G': 'App4GLog', BLE: 'AppBleLog', ECU: 'TFTLog' },
    isFailed: () => false,
    isChannelType: (type) => type.startsWith('channel.'),
    summary: (event) => event.data?.summary || event.data?.message || '',
    stringify: JSON.stringify,
    eventIdentifiers,
    ...context,
    state: Object.defineProperty(context.state, 'eventBuckets', { get: () => buckets(context.state.events) }),
  },
);

test('Hub multi-select Info, Error, and Debug filters apply during search and explicit level beats legacy detail', () => {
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
    channelLevels: ['info', 'error'],
    failedOnly: false,
    search: '',
  };
  const filter = filterEvents({ state });
  expect(filter().map((e) => e.sequence)).toEqual([2]);
  state.search = 'queued';
  expect(filter()).toEqual([]);
  state.channelLevels = ['info', 'error', 'debug'];
  expect(filter().map((e) => e.sequence)).toEqual([1]);
  events.push(
    { ...events[0], sequence: 3, data: { level: 'trace' } },
    { ...events[0], sequence: 4, data: { level: 'warn', detail: true } },
    { ...events[0], sequence: 5, data: { level: 'fatal' } },
  );
  state.search = '';
  state.channelLevels = ['error'];
  expect(filter().map((e) => e.sequence)).toEqual([5, 4]);
  state.channelLevels = ['info'];
  expect(filter().map((e) => e.sequence)).toEqual([2]);
  state.channelLevels = ['debug'];
  expect(filter().map((e) => e.sequence)).toEqual([3, 1]);
  state.channelLevels = ['info', 'error', 'debug'];
  expect(filter().map((e) => e.sequence)).toEqual([2, 5, 4, 3, 1]);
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
    channelLevels: ['info', 'error'],
    failedOnly: false,
    search: '',
  };
  const filter = filterEvents({ state });
  expect(filter().map(event => event.sequence)).toEqual([1]);
  state.channelLevels = ['info', 'error', 'debug'];
  expect(filter().map(event => event.sequence)).toEqual([2, 1]);
  state.channelLevels = ['info', 'error'];
  state.search = 'queued';
  expect(filter()).toEqual([]);
  state.channelLevels = ['info', 'error', 'debug'];
  expect(filter().map(event => event.sequence)).toEqual([2]);
  state.channelLevels = ['info', 'error'];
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
      VEHICLE_MODULES: { '4G': 'App4GLog', BLE: 'AppBleLog', ECU: 'TFTLog' },
      PAGE_SIZE: 200,
      LOCALE: 'en',
      DICTIONARIES: { en: {} },
      esc: String,
      t: key => key,
      $: selector => elements[selector] || rows.find(row => '#' + row.id === selector),
      app: { querySelectorAll: () => [] },
      document: { createElement: element },
      updateSearchNav() {},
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
  view.state.channelLevels = ['info', 'error', 'debug'];
  view.updateChannelCategories();
  expect(options()).toEqual(['', 'RX', 'TX', 'CMD']);
  view.categories.children.at(-1).click();
  view.state.channelLevels = ['info', 'error'];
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
    eventIdentifiers,
    esc: value => String(value).replace(/</g, '&lt;'), t: key => key,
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
    windowEvents: () => [item], t: key => key, esc: text => String(text).replace(/</g, '&lt;'),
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

function loadSessionList(context) {
  const start = html.indexOf('async function fetchSessions(');
  const end = html.indexOf("  $('#appSelect').addEventListener", start);
  return vm.runInNewContext(html.slice(start, end) + 'loadSessions', context);
}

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
  const loadSessions = loadSessionList({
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
  const renderList = jest.fn(), scheduleListPolling = jest.fn();
  const loadSessions = loadSessionList({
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
  const loadSessions = loadSessionList({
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

test('device list and shared links include sessions beyond the first fifty', async () => {
  const state = { appId: 'app', sessions: [] };
  const first = Array.from({ length: 50 }, (_, index) => ({ sessionId: String(index) }));
  const last = { sessionId: 'old-session', note: 'parked' };
  const api = jest.fn()
    .mockResolvedValueOnce({ sessions: first, nextCursor: 'page+2' })
    .mockResolvedValueOnce({ sessions: [last], nextCursor: null });
  const openSession = jest.fn();
  await loadSessionList({ state, api, openSession, readHash: () => ({ appId: 'app', sessionId: last.sessionId }) })(false);
  expect(api.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/apps/app/sessions?order=sessionId&limit=50',
    '/api/v1/apps/app/sessions?order=sessionId&limit=50&cursor=page%2B2',
  ]);
  expect(state.sessions).toEqual([...first, last]);
  expect(openSession).toHaveBeenCalledWith(last.sessionId);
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
    state, api, app: { innerHTML: '' }, closeStream() {}, stopListPolling() {}, writeHash() {},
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
    channelLevels: ['info', 'error', 'debug'],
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

test('filtered text exports original channel bodies across pages, oldest first', () => {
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
    downloadChannelLogs,
  });
  run();
  expect(downloadChannelLogs).toHaveBeenCalledWith('first\nline two\nsecond\nlast', 'txt', '', 'session', undefined);
});

test('copying the channel message preserves its exact contents when structured data is present', () => {
  const copy = fn('copyPayload', 'copyButton', { isRecord: (value) => value && typeof value === 'object' });
  expect(copy({ data: { message: 'first\nlast', data: { error: 1 } } }, 'channel-message')).toBe('first\nlast');
});

test('vehicle module toggles and multi-select levels filter cleanly without hiding errors by default', () => {
  const state = {
    selectedType: 'channel.vehicle', selectedCategory: '', search: '', channelLevels: ['info', 'error'],
    disabledModules: ['ECU'],
    events: [
      { sequence: 1, type: 'channel.vehicle', data: { category: '4G', level: 'info', message: '12-09 12:00:00.000 [Info] AppLog: App->Cloud POST /lock' } },
      { sequence: 2, type: 'channel.vehicle', data: { category: 'BLE', level: 'error', message: 'session.failed' } },
      { sequence: 3, type: 'channel.vehicle', data: { category: 'ECU', level: 'info', message: '12-09 12:00:00.000 [Info] TFTLog: BT->VCU <0x542>' } },
      { sequence: 4, type: 'channel.vehicle', data: { category: '4G', level: 'info', message: 'push.subscribed' } },
    ].map(event => ({ ...event, timestamp: event.sequence })),
  };
  const filter = filterEvents({ state });
  expect(filter().map(event => event.sequence)).toEqual([2, 1]);
  state.disabledModules = [];
  expect(filter().map(event => event.sequence)).toEqual([3, 2, 1]);
  state.channelLevels = ['error'];
  expect(filter().map(event => event.sequence)).toEqual([2]);
  state.disabledModules = ['BLE', 'ECU'];
  state.channelLevels = ['info', 'error', 'debug'];
  expect(filter().map(event => event.sequence)).toEqual([4, 1]);
});

test('single enabled vehicle module renders full-width single column while multiple modules align in columns', () => {
  const events = [
    vehicleEvent(1, '12-09 12:00:00.000 [Info] AppLog: App->Cloud POST /lock', 'info', '4G', 10),
    vehicleEvent(2, '12-09 12:00:00.050 [Info] AppBleLog: App->BT lock', 'info', 'BLE', 60),
    vehicleEvent(3, 'BLE failed', 'error', 'BLE', 80),
    vehicleEvent(4, 'BLE debug trace', 'debug', 'BLE', 90),
  ];
  const view = liveChannel(events, 'channel.vehicle');
  expect(view.markup).toContain('channel-aligned');
  expect(view.markup).toContain('--module-count:3');
  view.state.disabledModules = ['ECU'];
  view.refreshLogList();
  expect(view.markup).toContain('channel-aligned');
  expect(view.markup).toContain('--module-count:2');
  view.state.disabledModules = ['4G', 'ECU'];
  view.state.channelLevels = ['info', 'error', 'debug'];
  view.refreshLogList();
  expect(view.markup).not.toContain('channel-aligned');
  expect(view.rows.map(row => row.id)).toEqual(['entry-4', 'entry-3', 'entry-2']);
});

test('scheme A vehicle toolbar renders unified module and level toggles plus compact export menu', () => {
  const renderControls = vm.runInNewContext(
    html.slice(html.indexOf('function windowEvents('), html.indexOf('function renderDetail(')) + 'renderChannelControls',
    {
      state: { selectedType: 'channel.vehicle', channelLevels: ['info', 'error'], disabledModules: [], foldChannels: true },
      VEHICLE_MODULES: { '4G': 'App4GLog', BLE: 'AppBleLog', ECU: 'TFTLog' },
      isChannelType: type => type.startsWith('channel.'),
      esc: String,
      t: key => key,
    },
  );
  const markup = renderControls();
  expect(markup).toContain('data-module-toggle="all"');
  expect(markup).toContain('data-module-toggle="4G"');
  expect(markup).toContain('App4GLog');
  expect(markup).toContain('data-module-toggle="BLE"');
  expect(markup).toContain('data-module-toggle="ECU"');
  expect(markup).toContain('data-channel-level="all"');
  expect(markup).toContain('data-channel-level="info"');
  expect(markup).toContain('data-channel-level="error"');
  expect(markup).toContain('data-channel-level="debug"');
  expect(markup).toContain('id="channelReset" disabled');
  expect(markup).toContain('id="channelExportMenu"');
  expect(markup.indexOf('id="channelReset"')).toBeLessThan(markup.indexOf('id="channelExportMenu"'));
  expect(markup).not.toContain('data-module-enable');
  expect(markup).not.toContain('data-module-level');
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
  view.state.channelLevels = ['info', 'error', 'debug'];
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
    selectedType: '', selectedCategory: '', search: '', channelLevels: ['error'],
    disabledModules: ['4G'],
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
  view.state.channelLevels = ['info', 'error', 'debug'];
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-2', 'entry-4', 'entry-5']);
  expect(view.markup).toMatch(/id="entry-4"[^]*?<small>\+50ms<\/small>/);
  expect(view.markup.match(/×2/g)).toHaveLength(2);
  view.state.foldChannels = false;
  view.refreshLogList();
  expect(view.rows).toHaveLength(6);
});

test.each([['4G', 'App4GLog'], ['BLE', 'AppBleLog'], ['ECU', 'TFTLog'], ['', 'All']])('exports %s as the selected daily PPT text', (module, name) => {
  const day = '20261209';
  const event = {
    sequence: 1, type: 'channel.vehicle', timestamp: new Date(2026, 11, 9, 12).getTime(),
    data: { message: 'full\nPPT text' },
  };
  const downloadChannelLogs = jest.fn();
  const filteredEvents = jest.fn(() => [event, { ...event, timestamp: event.timestamp - 86400000 }]);
  const run = fn('exportChannelText', 'exportChannelLogs', {
    state: { selectedType: 'channel.vehicle', sessionId: 'session' },
    $: selector => ({ value: selector === '#channelExportDay' ? day : module }),
    isChannelType: type => type.startsWith('channel.'),
    channelDay: value => value === event.timestamp ? day : '20261208',
    eventTime: row => row.timestamp,
    VEHICLE_MODULES: { '4G': 'App4GLog', BLE: 'AppBleLog', ECU: 'TFTLog' },
    filteredEvents, downloadChannelLogs,
  });
  run();
  expect(filteredEvents).toHaveBeenCalledWith(module);
  expect(downloadChannelLogs).toHaveBeenCalledWith('full\nPPT text', 'txt', 'channel.vehicle', 'session', name + '_20261209.txt');
});

test('channel entries render clickable correlationId/commandId chips and filterByIdentifier jumps across tabs', () => {
  const start = html.indexOf('function channelLevel(');
  const end = html.indexOf('function renderLogEntry(', start);
  const { renderChannelEntry: render, renderChannelRaw } = vm.runInNewContext(
    html.slice(start, end) + '({ renderChannelEntry, renderChannelRaw })',
    {
      eventIdentifiers,
      esc: value => String(value).replace(/</g, '&lt;'), t: key => key,
    },
  );
  const multiLineEvent = {
    type: 'channel.vehicle', sequence: 11, timestamp: 1000,
    data: {
      category: '4G', level: 'info',
      message: '12-09 12:00:00.000 [Info] App4GLog: App->Cloud POST /seat\n12-09 12:00:00.050 [Info] App4GLog: Cloud->App 200',
      data: { correlationId: 'corr-seat-1', commandId: 'CMD1234567890ABCDEF' },
    },
  };
  const multiLine = render(multiLineEvent, ['4G', 'BLE', 'ECU'], null);
  expect(multiLine).not.toContain('channel-body');
  const multiLineRaw = renderChannelRaw(multiLineEvent);
  expect(multiLineRaw).toContain('data-filter-id="corr-seat-1"');
  expect(multiLineRaw).toContain('data-filter-id-kind="correlationId"');
  expect(multiLineRaw).toContain('data-filter-id="CMD1234567890ABCDEF"');
  expect(multiLineRaw).toContain('cmdId: CMD12345…CDEF ↗');

  const singleLineCmd = render({
    type: 'channel.vehicle', sequence: 12, timestamp: 1050,
    data: { category: 'CMD', level: 'debug', message: 'command.settled seat', data: { channel: 'ble', cmdId: 'BLE-CMD-9' } },
  }, ['4G', 'BLE', 'ECU'], 50);
  expect(singleLineCmd).toContain('channel-ids-inline');
  expect(singleLineCmd).toContain('data-filter-id="BLE-CMD-9"');

  const state = {
    selectedType: 'channel.vehicle', selectedCategory: '', search: '', failedOnly: true,
    channelLevels: ['info'], disabledModules: ['ECU'], page: 3,
    events: [
      { sequence: 1, timestamp: 10, type: 'channel.vehicle', data: { category: 'BLE', level: 'info', message: 'AppBleLog: App->BT seat', data: { commandId: 'CMD-42' } } },
      { sequence: 2, timestamp: 20, type: 'channel.vehicle', data: { category: 'CMD', level: 'debug', message: 'command.settled', data: { channel: 'ble', commandId: 'CMD-42', correlationId: 'CORR-42' } } },
      { sequence: 3, timestamp: 30, type: 'network', data: { request: { method: 'POST', url: '/seat', headers: { 'X-Correlation-Id': 'CORR-42' } } } },
      { sequence: 4, timestamp: 40, type: 'network', data: { request: { url: '/other/CORR-42' }, response: { data: { commandId: 'CMD-42' } } } },
      { sequence: 5, timestamp: 50, type: 'channel.vehicle', data: { correlationId: 'CORR-420' } },
      { sequence: 6, timestamp: 60, type: 'channel.vehicle', data: { cmdId: 42 } },
      { sequence: 7, timestamp: 70, type: 'console', data: { message: '42' } },
    ],
  };
  const renderDetail = jest.fn();
  const showToast = jest.fn();
  const jump = fn('filterByIdentifier', 'bindLogEntry', { state, renderDetail, showToast, t: key => key });
  jump('CORR-42', 'correlationId');
  expect(state.selectedType).toBe('');
  expect(state.search).toBe('CORR-42');
  expect(state.channelLevels).toEqual(['info', 'error', 'debug']);
  expect(state.disabledModules).toEqual([]);
  expect(state.failedOnly).toBe(false);
  expect(state.page).toBe(1);
  expect(renderDetail).toHaveBeenCalledTimes(1);
  expect(showToast).toHaveBeenCalledWith('web.filteredByIdToast');
  const filter = filterEvents({ state });
  expect(filter().map(event => event.sequence)).toEqual([3, 2]);
  jump('CMD-42', 'commandId');
  expect(filter().map(event => event.sequence)).toEqual([4, 2, 1]);
  jump('42', 'commandId');
  expect(filter().map(event => event.sequence)).toEqual([6]);
});

test('explicit sortOrder toggles oldest-first and newest-first on both list and aligned vehicle views', () => {
  const logs = [
    vehicleEvent(1, '12-09 12:00:00.000 [Info] App4GLog: App->Cloud POST /lock', 'info', '4G', 100),
    vehicleEvent(2, '12-09 12:00:00.050 [Info] AppBleLog: App->BT lock', 'info', 'BLE', 150),
    vehicleEvent(3, '12-09 12:00:00.090 [Info] AppBleLog: BT->App ok', 'info', 'BLE', 190),
  ];
  const view = liveChannel(logs, 'channel.vehicle');
  // Default aligned view is chronological (oldest -> newest) with +ms deltas.
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-2', 'entry-3']);
  expect(view.markup).toContain('<small>+50ms</small>');

  // Explicit desc flips aligned view to newest -> oldest with negative deltas.
  view.state.sortOrder = 'desc';
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-3', 'entry-2', 'entry-1']);
  expect(view.markup).toContain('<small>-40ms</small>');

  // Single module defaults to desc, explicit asc flips it to oldest -> newest.
  view.state.disabledModules = ['4G', 'ECU'];
  view.state.sortOrder = null;
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-3', 'entry-2']);
  view.state.sortOrder = 'asc';
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-2', 'entry-3']);
});

test.each(['channel.ble', 'channel.vehicle'])('new ascending %s rows appear on the last page and notify a reader on page one', type => {
  const event = sequence => type === 'channel.ble' ? channelEvent(sequence, 'TX')
    : vehicleEvent(sequence, '12-09 12:00:00.000 [Info] AppBleLog: App->BT lock', 'info', 'BLE');
  const view = liveChannel(Array.from({ length: 199 }, (_, index) => event(index + 1)), type);
  view.state.sortOrder = 'asc';
  view.appendLiveEvent(event(200));
  expect(view.rows.at(-1).id).toBe('entry-200');
  expect(view.state.pendingLiveUpdates).toBe(0);
  view.appendLiveEvent(event(201));
  expect(view.state.pendingLiveUpdates).toBe(1);
  view.state.page = 2;
  view.appendLiveEvent(event(202));
  expect(view.rows.map(row => row.id)).toEqual(['entry-201', 'entry-202']);
  expect(view.state.pendingLiveUpdates).toBe(1);
});

test('time window query fetches events beyond 1,000 live cap and keeps live buckets intact', async () => {
  const state = {
    appId: 'app', sessionId: 'session', selectedType: 'channel.vehicle',
    eventBuckets: buckets([vehicleEvent(1500, 'live', 'info', '4G', 1500)]),
    historyEvents: null, historyCapped: false, timeWindow: { preset: '', since: '', until: '' }, page: 1,
  };
  const api = jest.fn(async (url) => {
    const cursor = Number(new URL('http://test' + url).searchParams.get('sinceSequence') || '0');
    const startSeq = cursor + 1;
    const count = cursor < 1000 ? 200 : 50;
    const batch = Array.from({ length: count }, (_, i) => vehicleEvent(startSeq + i, 'old-' + (startSeq + i), 'info', '4G', startSeq + i));
    return { events: batch, hasMore: cursor + count < 1050, nextSequence: startSeq + count - 1, ackThrough: 1500 };
  });
  const renderDetail = jest.fn();
  const start = html.indexOf('async function fetchTimeWindowEvents(');
  const end = html.indexOf('function exportChannelText(', start);
  const load = vm.runInNewContext('(function(){' + html.slice(start, end) + '; return loadTimeWindow; })()', {
    state, api, MAX_HISTORY_QUERY: 5000, isChannelType: t => t.startsWith('channel.'),
    $: () => null, renderDetail, showToast: jest.fn(), t: key => key, URLSearchParams,
  });
  await load('15m', '2026-12-09T04:00:00.000Z', '2026-12-09T04:15:00.000Z');
  expect(state.historyEvents).toHaveLength(1050);
  expect(state.historyEvents[0].sequence).toBe(1);
  expect(state.historyEvents[1049].sequence).toBe(1050);
  expect(state.historyCapped).toBe(false);
  expect(state.eventBuckets.get('channel.vehicle')).toHaveLength(1);
  expect(renderDetail).toHaveBeenCalledTimes(1);
  expect(api.mock.calls[0][0]).toContain('timeBasis=event');
});

test('returning to live while a history request is pending keeps the live view', async () => {
  const state = { appId: 'app', sessionId: 'session', historyEvents: null };
  let select = {};
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const start = html.indexOf('async function loadTimeWindow(');
  const end = html.indexOf('function exportChannelText(', start);
  const renderDetail = jest.fn();
  const load = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state, $: selector => selector === '#timeWindowSelect' ? select : null,
    fetchTimeWindowEvents: () => pending, renderDetail,
  });
  const done = load('5m', '2026-12-09T04:00:00Z', '2026-12-09T04:05:00Z');
  select = {};
  finish({ events: [], capped: false });
  await done;
  expect(state.historyEvents).toBeNull();
  expect(renderDetail).not.toHaveBeenCalled();
});

test('connected exportChannelText paginates full day from Hub beyond 1,000 events, oldest first', async () => {
  const dayTs = new Date(2026, 11, 9, 12, 0, 0).getTime();
  const state = {
    appId: 'app', sessionId: 'session', selectedType: 'channel.vehicle',
    selectedCategory: '', channelLevels: ['info', 'error'], disabledModules: [], search: '',
    historyEvents: [], timeWindow: {
      preset: 'custom', since: new Date(dayTs).toISOString(), until: new Date(dayTs + 600_000).toISOString(),
    },
  };
  const api = jest.fn(async (url) => {
    const params = new URL('http://test' + url).searchParams;
    expect(params.get('since')).toBe(state.timeWindow.since);
    expect(params.get('until')).toBe(state.timeWindow.until);
    const cursor = Number(new URL('http://test' + url).searchParams.get('sinceSequence') || '0');
    const batch = Array.from({ length: 200 }, (_, i) => {
      const seq = cursor + i + 1;
      return vehicleEvent(seq, '12-09 12:00:00.000 [Info] App4GLog: App->Cloud #' + seq, 'info', '4G', dayTs + seq);
    });
    const endSeq = cursor + 200;
    if (cursor === 0) {
      state.selectedType = 'network';
      state.channelLevels = ['error'];
      state.disabledModules = ['4G'];
    }
    return { events: batch, hasMore: endSeq < 1200, nextSequence: endSeq, ackThrough: 1200 };
  });
  const downloadChannelLogs = jest.fn();
  const filterFns = vm.runInNewContext(
    html.slice(html.indexOf('function windowEvents('), html.indexOf('function renderLogEntry(')) + '({ activeChannelLevels, matchesEventFilters, channelDay, eventTime })',
    {
      state, VEHICLE_MODULES: { '4G': 'App4GLog', BLE: 'AppBleLog', ECU: 'TFTLog' },
      isFailed: () => false, isChannelType: t => t.startsWith('channel.'),
      summary: e => e.data?.message || '', stringify: JSON.stringify,
    },
  );
  const run = fn('exportChannelText', 'exportChannelLogs', {
    state, api, URLSearchParams, downloadChannelLogs, showToast: jest.fn(), t: key => key,
    $: selector => ({ value: selector === '#channelExportDay' ? '20261209' : '4G', disabled: false }),
    isChannelType: t => t.startsWith('channel.'),
    VEHICLE_MODULES: { '4G': 'App4GLog', BLE: 'AppBleLog', ECU: 'TFTLog' },
    ...filterFns,
  });
  await run();
  expect(api).toHaveBeenCalledTimes(6);
  expect(api.mock.calls[0][0]).toContain('type=channel.vehicle');
  expect(api.mock.calls[0][0]).toContain('timeBasis=event');
  expect(downloadChannelLogs).toHaveBeenCalledTimes(1);
  const [content, ext, type, sid, filename] = downloadChannelLogs.mock.calls[0];
  const lines = content.split('\n');
  expect(lines).toHaveLength(1200);
  expect(lines[0]).toContain('#1');
  expect(lines[1199]).toContain('#1200');
  expect([ext, type, sid, filename]).toEqual(['txt', 'channel.vehicle', 'session', 'App4GLog_20261209.txt']);
});

test('orderedTypes pins channel.vehicle first and resolveInitialTab persists last tab per app', () => {
  const storage = new Map();
  const state = { eventBuckets: new Map() };
  const helpers = vm.runInNewContext(
    html.slice(html.indexOf('function windowEvents('), html.indexOf('function channelLevel('))
      + '({ orderedTypes, saveTab, resolveInitialTab })',
    {
      state,
      isChannelType: t => t.startsWith('channel.'),
      isFailed: () => false,
      channelDescriptors: () => [{ id: 'channel.extra' }, { id: 'channel.vehicle' }],
      localStorage: {
        getItem: key => storage.has(key) ? storage.get(key) : null,
        setItem: (key, value) => storage.set(key, String(value)),
      },
    },
  );
  const counts = { track: 1, console: 2, network: 3, zustand: 1, 'channel.extra': 1, 'channel.vehicle': 4 };
  expect(helpers.orderedTypes(counts)).toEqual([
    'channel.vehicle', 'channel.extra', 'network', 'console', 'zustand', 'track',
  ]);
  expect(helpers.resolveInitialTab('com.lemon', counts)).toBe('channel.vehicle');
  helpers.saveTab('com.lemon', 'network');
  expect(helpers.resolveInitialTab('com.lemon', counts)).toBe('network');
  helpers.saveTab('com.lemon', '');
  expect(helpers.resolveInitialTab('com.lemon', counts)).toBe('');
  helpers.saveTab('com.lemon', 'channel.missing');
  expect(helpers.resolveInitialTab('com.lemon', counts)).toBe('');
});

test('findNewerDeviceSession detects only newer active sessions for the same device', () => {
  const start = html.indexOf('function findNewerDeviceSession(');
  const end = html.indexOf('function updateNewerSessionBanner(', start);
  const findNewer = vm.runInNewContext('(' + html.slice(start, end).trim() + ')');
  const current = { sessionId: 's1', deviceId: 'dev-a', startedAt: '2026-12-09T08:00:00.000Z', connectionState: 'offline' };
  const sessions = [
    current,
    { sessionId: 's0', deviceId: 'dev-a', startedAt: '2026-12-09T07:00:00.000Z', connectionState: 'active' },
    { sessionId: 's2', deviceId: 'dev-a', startedAt: '2026-12-09T08:05:00.000Z', connectionState: 'offline' },
    { sessionId: 's3', deviceId: 'dev-b', startedAt: '2026-12-09T08:06:00.000Z', connectionState: 'active' },
    { sessionId: 's4', deviceId: 'dev-a', startedAt: '2026-12-09T08:10:00.000Z', connectionState: 'active' },
    { sessionId: 's5', deviceId: 'dev-a', startedAt: '2026-12-09T08:15:00.000Z', connectionState: 'active' },
  ];
  expect(findNewer(current, sessions)?.sessionId).toBe('s5');
  expect(findNewer(current, [current, sessions[1], sessions[2], sessions[3]])).toBeNull();
});

test('quoted identifiers and search text round-trip as HTML attributes and JSON values', () => {
  const esc = fn('esc', 'stringify');
  const button = fn('filterIdButton', 'summary', { esc, t: () => 'Filter' });
  expect(button('commandId', 'part "A&B"')).toContain('data-filter-id="part &quot;A&amp;B&quot;"');
  const highlight = fn('highlightJson', 'api', { esc });
  expect(highlight('{"label":"A&B"}')).toContain('<span class="json-key">&quot;label&quot;:</span>');
  expect(highlight('{"label":"A&B"}')).toContain('<span class="json-string">&quot;A&amp;B&quot;</span>');
});

test('highlightSearch escapes HTML and wraps case-insensitive keyword hits in mark tags', () => {
  const start = html.indexOf('function highlightSearch(');
  const end = html.indexOf('function renderChannelEntry(', start);
  const highlight = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    esc: value => String(value).replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    state: { search: '' },
  });
  expect(highlight('<POST /lock>', '')).toBe('&lt;POST /lock&gt;');
  expect(highlight('<POST /lock?id=1>', 'lock')).toBe('&lt;POST /<mark class="search-hit">lock</mark>?id=1&gt;');
  expect(highlight('price [10.5]', '[10.5]')).toBe('price <mark class="search-hit">[10.5]</mark>');
});

test('failedCountsByType tallies ordinary failures per tab and totals them for All', () => {
  const events = [
    { sequence: 1, type: 'network', data: { response: { status: 500 } } },
    { sequence: 2, type: 'network', data: { response: { status: 200 } } },
    { sequence: 3, type: 'console', severity: 'error', data: { message: 'boom' } },
    { sequence: 4, type: 'channel.vehicle', severity: 'error', data: { category: '4G', level: 'error' } },
  ];
  const state = { eventBuckets: buckets(events) };
  const isFailed = fn('isFailed', 'networkStatusLabel', {
    isRecord: value => value !== null && typeof value === 'object' && !Array.isArray(value),
    isChannelType: t => t.startsWith('channel.'),
  });
  const failedCounts = vm.runInNewContext(
    html.slice(html.indexOf('function windowEvents('), html.indexOf('const ORDINARY_TAB_ORDER')) + 'failedCountsByType',
    { state, isFailed, isChannelType: t => t.startsWith('channel.') },
  );
  expect(failedCounts()).toEqual(expect.objectContaining({ '': 2, network: 1, console: 1 }));
  expect(failedCounts()['channel.vehicle']).toBeUndefined();
});

test('renderZustandData highlights changed state fields with before and after values', () => {
  const renderers = html.slice(html.indexOf('function stringify('), html.indexOf('function showToast('));
  const { findStateChanges, renderZustandData } = vm.runInNewContext(
    renderers + '({ findStateChanges, renderZustandData })',
    {
      state: { search: '' },
      highlightSearch: String,
      esc: value => String(value ?? '').replace(/</g, '&lt;'),
      t: (key, params) => params?.count != null ? `${key}:${params.count}` : key,
      copyButton: () => '',
      filterIdButton: () => '',
    },
  );
  const prevState = { locked: true, battery: 80, phase: 'idle' };
  const nextState = { locked: false, battery: 80, phase: 'ready' };
  expect(findStateChanges(prevState, nextState)).toEqual(['locked', 'phase']);
  const markup = renderZustandData({ storeName: 'vehicle', action: 'unlock', prevState, nextState });
  expect(markup).toContain('web.changedFields:2');
  expect(markup).toContain('state-diff-table');
  expect(markup).toContain('locked');
  expect(markup).toContain('phase');
  expect(markup).not.toContain('state-diff-key">battery');
  const unchanged = renderZustandData({ storeName: 'vehicle', action: 'noop', prevState, nextState: { ...prevState } });
  expect(unchanged).not.toContain('state-diff-table');
});

test('saveSessionNote patches the Hub session and updates both session list and detail state', async () => {
  const state = {
    appId: 'com.lemon',
    sessionId: 's1',
    session: { sessionId: 's1', note: null },
    sessions: [{ sessionId: 's1', note: null }, { sessionId: 's2', note: null }],
  };
  const api = jest.fn(async (_url, options) => ({
    ok: true, sessionId: 's1', note: options.body.note ? options.body.note.trim() : null,
  }));
  const detailBtn = { textContent: '', classList: { toggle: jest.fn() } };
  const closeNoteEditor = jest.fn();
  const showToast = jest.fn();
  const renderList = jest.fn();
  const start = html.indexOf('function updateDetailNoteButton(');
  const end = html.indexOf("  $('#noteInput')?.addEventListener", start);
  const { saveSessionNote } = vm.runInNewContext(
    '(function(){' + html.slice(start, end) + '; return { saveSessionNote }; })()',
    {
      state, api, showToast, renderList,
      t: key => key,
      $: selector => selector === '#detailNoteBtn' ? detailBtn : null,
      deviceLabel: () => 'iPhone 16',
    },
  );
  await saveSessionNote('s1', '地库 · 蓝牙开坐桶超时');
  expect(api).toHaveBeenCalledWith('/api/v1/apps/com.lemon/sessions/s1', {
    method: 'PATCH', body: { note: '地库 · 蓝牙开坐桶超时' },
  });
  expect(state.session.note).toBe('地库 · 蓝牙开坐桶超时');
  expect(state.sessions[0].note).toBe('地库 · 蓝牙开坐桶超时');
  expect(detailBtn.textContent).toBe('✎ 地库 · 蓝牙开坐桶超时');
  expect(showToast).toHaveBeenCalledWith('web.noteSaved');
  expect(closeNoteEditor).not.toHaveBeenCalled();

  state.sessionId = null;
  state.session = null;
  await saveSessionNote('s1', null);
  expect(state.sessions[0].note).toBeNull();
  expect(renderList).toHaveBeenCalledTimes(1);
  expect(showToast).toHaveBeenCalledWith('web.noteCleared');
});

test('filterSessions filters by note, model, IP, notedOnly, and onlineOnly', () => {
  const start = html.indexOf('function filterSessions(');
  const end = html.indexOf('function refreshSessionList(', start);
  const filterSessions = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state: { sessionFilter: { search: '', notedOnly: false, onlineOnly: false } },
    shortSessionId,
    deviceLabel: s => [s.device?.platform, s.device?.model].filter(Boolean).join(' '),
  });
  const sessions = [
    { sessionId: 'sess-alpha-9f2a', connectionState: 'active', lastSeenAt: '2026-12-09T08:00:00Z', device: { platform: 'ios', model: 'iPhone 16' }, sourceIp: '172.16.55.12', note: '地库 · 蓝牙开坐桶超时' },
    { sessionId: 'sess-beta-3c1b', connectionState: 'stale', lastSeenAt: '2026-12-09T08:10:00Z', device: { platform: 'android', model: 'Xiaomi 14' }, sourceIp: '172.16.55.28', note: '4G 锁车延迟' },
    { sessionId: 'sess-gamma-7d4e', connectionState: 'stale', lastSeenAt: '2026-12-09T08:20:00Z', device: { platform: 'ios', model: 'iPhone 15' }, sourceIp: '172.16.55.30', note: null },
  ];
  expect(filterSessions(sessions, { search: '', notedOnly: false, onlineOnly: false }).map(s => s.sessionId)).toEqual(['sess-alpha-9f2a', 'sess-gamma-7d4e', 'sess-beta-3c1b']);
  expect(filterSessions(sessions, { search: '开坐桶', notedOnly: false, onlineOnly: false }).map(s => s.sessionId)).toEqual(['sess-alpha-9f2a']);
  expect(filterSessions(sessions, { search: '#9f2a', notedOnly: false, onlineOnly: false }).map(s => s.sessionId)).toEqual(['sess-alpha-9f2a']);
  expect(filterSessions(sessions, { search: '', notedOnly: true, onlineOnly: false }).map(s => s.sessionId)).toEqual(['sess-alpha-9f2a', 'sess-beta-3c1b']);
  expect(filterSessions(sessions, { search: '', notedOnly: false, onlineOnly: true }).map(s => s.sessionId)).toEqual(['sess-alpha-9f2a']);
  expect(filterSessions(sessions, { search: '55.28', notedOnly: true, onlineOnly: false }).map(s => s.sessionId)).toEqual(['sess-beta-3c1b']);
});

test('refreshSessionList renders 4-char short session ID on device cards with full ID title', () => {
  const mount = { innerHTML: '', querySelectorAll: () => [] };
  const state = {
    sessions: [
      { sessionId: 'sess-alpha-9f2a', connectionState: 'active', lastSeenAt: '2026-12-09T08:00:00Z', ackThrough: 12, device: { platform: 'ios', model: 'iPhone 16' }, note: null },
    ],
    sessionFilter: { search: '9f2a', notedOnly: false, onlineOnly: false },
  };
  const esc = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const shortStart = html.indexOf('function shortSessionId(');
  const shortEnd = html.indexOf('function formatUrlParts(', shortStart);
  const hlStart = html.indexOf('function highlightSearch(');
  const hlEnd = html.indexOf('function renderChannelEntry(', hlStart);
  const listStart = html.indexOf('function filterSessions(');
  const listEnd = html.indexOf('function renderList(', listStart);
  const { refreshSessionList } = vm.runInNewContext(
    '(function(){' + html.slice(shortStart, shortEnd) + '\n' + html.slice(hlStart, hlEnd) + '\n' + html.slice(listStart, listEnd) + '; return { refreshSessionList }; })()',
    {
      state, esc,
      $: selector => selector === '#deviceGridMount' ? mount : null,
      deviceLabel: s => s.device?.model || '',
      sessionStatus: () => ({ label: 'Online', cls: 'live' }),
      formatAge: () => '1m ago',
      formatTime: () => '08:00',
      t: (key, params) => params?.count != null ? `${params.count} logs` : key,
      openSession: jest.fn(),
      openNoteEditor: jest.fn(),
    },
  );
  refreshSessionList();
  expect(mount.innerHTML).toContain('class="device-sid" title="sess-alpha-9f2a"');
  expect(mount.innerHTML).toContain('#<mark class="search-hit">9f2a</mark>');
});

test('search hit navigation steps across marks, auto-expands collapsed details, and toggles expand-all', () => {
  const detailsA = { tagName: 'DETAILS', open: false };
  const detailsB = { tagName: 'DETAILS', open: false };
  const makeMark = details => {
    const classes = new Set();
    return {
      classList: { toggle: (name, force) => force ? classes.add(name) : classes.delete(name), contains: name => classes.has(name) },
      closest: selector => selector === 'details' ? details : null,
      scrollIntoView: jest.fn(),
    };
  };
  const mark1 = makeMark(detailsA);
  const mark2 = makeMark(detailsB);
  const state = { search: 'lock', activeHitIndex: -1 };
  const nav = { hidden: true };
  const count = { textContent: '' };
  const prev = { disabled: true };
  const next = { disabled: true };
  const expandBtn = { hidden: true, textContent: '', classList: { toggle: jest.fn() } };
  const mount = { querySelectorAll: () => [mark1, mark2] };
  const start = html.indexOf('function collectSearchHits(');
  const end = html.indexOf('function updateDetailNoteButton(', start);
  const helpers = vm.runInNewContext(
    '(function(){' + html.slice(start, end) + '; return { updateSearchNav, stepSearchHit, toggleExpandSearchHits }; })()',
    {
      state, t: key => key,
      $: selector => ({ '#logMount': mount, '#searchNav': nav, '#searchHitCount': count, '#prevHitBtn': prev, '#nextHitBtn': next, '#expandHitsBtn': expandBtn }[selector] || null),
    },
  );
  helpers.updateSearchNav();
  expect(nav.hidden).toBe(false);
  expect(count.textContent).toBe('0 / 2');

  helpers.stepSearchHit(1);
  expect(state.activeHitIndex).toBe(0);
  expect(detailsA.open).toBe(true);
  expect(mark1.classList.contains('active')).toBe(true);
  expect(count.textContent).toBe('1 / 2');

  helpers.stepSearchHit(1);
  expect(state.activeHitIndex).toBe(1);
  expect(detailsB.open).toBe(true);
  expect(mark2.classList.contains('active')).toBe(true);
  expect(count.textContent).toBe('2 / 2');

  helpers.toggleExpandSearchHits();
  expect(detailsA.open).toBe(false);
  expect(detailsB.open).toBe(false);
  helpers.toggleExpandSearchHits();
  expect(detailsA.open).toBe(true);
  expect(detailsB.open).toBe(true);
});
