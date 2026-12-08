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
const filterEvents = (context) => vm.runInNewContext(
  html.slice(html.indexOf('function channelLevel('), html.indexOf('function renderLogEntry(')) + 'filteredEvents',
  {
    isFailed: () => false,
    isChannelType: (type) => type.startsWith('channel.'),
    summary: (event) => event.data?.summary || event.data?.message || '',
    stringify: JSON.stringify,
    ...context,
  },
);

test('Hub severity thresholds apply during search and explicit level beats legacy detail', () => {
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
  state.channelMinLevel = 'warn';
  expect(filter().map((e) => e.sequence)).toEqual([5, 4]);
  state.channelMinLevel = 'error';
  expect(filter().map((e) => e.sequence)).toEqual([5]);
  state.channelMinLevel = 'info';
  expect(filter().map((e) => e.sequence)).toEqual([2, 5, 4]);
  expect(events).toHaveLength(5);
});
test('Hub category selection combines with channel, level, and search filters', () => {
  const state = {
    events: [
      { sequence: 1, type: 'channel.ble', data: { category: ' tx ', message: 'sent' } },
      { sequence: 2, type: 'channel.ble', data: { category: 'Tx', message: 'queued', detail: true } },
      { sequence: 3, type: 'channel.ble', data: { category: 'RX', message: 'queued' } },
      { sequence: 4, type: 'channel.vehicle', data: { category: 'TX' } },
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
    data: { category, attachments: [{ label: 'Frame', value: '00 ff' }] },
  };
}

function liveChannel(events) {
  const state = {
    events,
    selectedType: 'channel.ble',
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
  let rows = [];
  const mount = {
    set innerHTML(markup) {
      rows = [...markup.matchAll(/<article\b[^>]*id="(entry-\d+)"[^>]*>([\s\S]*?)<\/article>/g)].map(([, id, content]) => {
        const details = [...content.matchAll(/<details\b/g)].map(() => ({ open: false }));
        return {
          ...element(), id,
          querySelector: selector => selector === '.log-row' ? element() : null,
          querySelectorAll: selector => selector === 'details' ? details : [],
        };
      });
    },
    querySelectorAll: selector => selector === '.log-entry.expanded'
      ? rows.filter(row => row.classList.contains('expanded'))
      : rows,
  };
  const elements = { '#logMount': mount, '#channelCategories': categories, '#liveUpdateButton': {} };
  const renderers = html.slice(html.indexOf('function stringify('), html.indexOf('function showToast('));
  const liveList = html.slice(html.indexOf('function countsByType('), html.indexOf('function renderDetail('));
  const actions = vm.runInNewContext(
    renderers + liveList + '({ updateChannelCategories, refreshLogList, appendLiveEvent })',
    {
      state,
      PAGE_SIZE: 200,
      LOCALE: 'en',
      DICTIONARIES: { en: {} },
      esc: String,
      t: key => key,
      $: selector => elements[selector] || rows.find(row => '#' + row.id === selector),
      app: { querySelectorAll: () => [] },
      document: { createElement: element },
    },
  );
  actions.updateChannelCategories();
  categories.children.find(button => button.dataset.category === 'TX').click();
  return { state, categories, updateChannelCategories: actions.updateChannelCategories, get rows() { return rows; }, refreshLogList: actions.refreshLogList, appendLiveEvent: actions.appendLiveEvent };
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
  retained.classList.add('expanded');
  retained.querySelectorAll('details')[0].open = true;
  retained.querySelectorAll('details')[3].open = true;
  view.appendLiveEvent(channelEvent(1001, 'RX'));

  expect(view.rows.map(row => row.id)).toEqual(['entry-11']);
  expect(view.rows[0].classList.contains('expanded')).toBe(true);
  expect(view.rows[0].querySelectorAll('details').map(detail => detail.open)).toEqual([true, false, false, true]);
  expect(view.state.events).toHaveLength(1000);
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

test('channel payload renderer preserves raw message and full hex and escapes untrusted content', () => {
  const render = fn('renderChannelData', 'renderEventData', {
    renderSection: (title, body, copy) => title + body + copy,
    copyButton: (kind, sequence) => kind + ':' + sequence,
    renderValue: JSON.stringify,
    renderCollapsedSection: (title, body) => title + body,
    esc: (x) => String(x).replace(/</g, '&lt;'),
    t: (key) => key,
  });
  const output = render({
    message: '<raw>',
    summary: '发送确认',
    attachments: [{ label: '明文', value: '00 01 ff' }],
    data: { requestId: 2 },
  }, { sequence: 7 });
  expect(output).toContain('channel-message:7');
  expect(output).toContain('&lt;raw>');
  expect(output).toContain('00 01 ff');
  expect(output).toContain('requestId');
});

test('channel attachment titles are escaped exactly once', () => {
  const escape = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const render = fn('renderChannelData', 'renderEventData', {
    renderSection: (title, body, copy) => title + body + copy,
    copyButton: (kind, sequence) => kind + ':' + sequence,
    renderValue: JSON.stringify,
    renderCollapsedSection: (title, body) => '<summary>' + escape(title) + '</summary>' + body,
    esc: escape,
    t: (key) => key,
  });
  const output = render({ message: 'raw', attachments: [{ label: 'A&B <x>', value: 'payload' }] }, { sequence: 7 });
  expect(output).toContain('A&amp;B &lt;x&gt;');
  expect(output).not.toContain('A&amp;amp;B');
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

test('opening a channel session reads every server page and resumes streaming after the loaded sequence', async () => {
  const state = {
    appId: 'app',
    sessions: [{ sessionId: 'session', ackThrough: 450 }],
    events: [],
    maxSequence: 0,
    selectedCategory: 'TX',
  };
  const events = Array.from({ length: 450 }, (_, i) => ({
    sequence: i + 1,
    type: 'channel.ble',
    timestamp: 1,
    data: { message: 'raw' },
  }));
  const api = jest.fn(async (path) => {
    const cursor = Number(
      new URL('http://test' + path).searchParams.get('sinceSequence') || 0,
    );
    const page = events.filter((e) => e.sequence > cursor).slice(0, 200);
    return {
      events: page,
      nextSequence: page.at(-1)?.sequence,
      hasMore: cursor + page.length < 450,
    };
  });
  const start = html.indexOf('async function openSession('),
    end = html.indexOf('function startStream(', start);
  const stream = jest.fn();
  const open = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state,
    api,
    app: { innerHTML: '' },
    closeStream() {},
    stopListPolling() {},
    writeHash() {},
    esc: String,
    t: (key) => key,
    renderDetail() {},
    startStream: stream,
  });
  await open('session');
  expect(state.selectedCategory).toBe('');
  expect(state.events).toHaveLength(450);
  expect(state.maxSequence).toBe(450);
  expect(api).toHaveBeenCalledTimes(3);
  expect(stream).toHaveBeenCalled();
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
test('export includes live arrivals beyond the stale session-list acknowledgement', async () => {
  const state = {
    appId: 'app',
    sessionId: 'session',
    selectedType: 'channel.ble',
    selectedCategory: 'TX',
    session: { ackThrough: 10 },
    maxSequence: 20,
  };
  let exported;
  const start = html.indexOf('async function exportChannelLogs('),
    end = html.indexOf('async function openSession(', start);
  const run = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state,
    $: () => ({ disabled: false }),
    isChannelType: (t) => t.startsWith('channel.'),
    api: async () => ({
      events: Array.from({ length: 20 }, (_, i) => ({
        sequence: i + 1,
        type: 'channel.ble',
        data: { message: 'raw', category: i % 2 ? 'RX' : 'TX' },
      })),
      hasMore: false,
      nextSequence: 20,
    }),
    downloadChannelLogs(content, extension) {
      expect(extension).toBe('json');
      exported = JSON.parse(content);
    },
    t: (key) => key,
  });
  await run();
  expect(exported.throughSequence).toBe(20);
  expect(exported.events).toHaveLength(20);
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
  expect(downloadChannelLogs).toHaveBeenCalledWith('first\nline two\nsecond\nlast', 'log', '', 'session');
});

test('copying the channel message preserves its exact contents when structured data is present', () => {
  const copy = fn('copyPayload', 'copyButton', { isRecord: (value) => value && typeof value === 'object' });
  expect(copy({ data: { message: 'first\nlast', data: { error: 1 } } }, 'channel-message')).toBe('first\nlast');
});
