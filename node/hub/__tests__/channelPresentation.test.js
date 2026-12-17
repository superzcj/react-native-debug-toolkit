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
test('metadata admits channel labels and optional categories but rejects malformed or unbounded descriptors', () => {
  expect(
    validateDeviceMetadata({
      platform: 'ios',
      logChannels: [
        { id: 'channel.ble', title: '蓝牙' },
        { id: 'channel.telemetry', title: 'Telemetry', categories: ['4G', 'BLE', 'ECU'] },
      ],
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
  expect(
    validateDeviceMetadata({
      platform: 'ios',
      logChannels: [{ id: 'channel.telemetry', title: 'Telemetry', categories: ['BLE', 'ble'] }],
    }),
  ).not.toBeNull();
});

test('session cards show the complete session id instead of a four-character suffix', () => {
  const sessionIdLabel = fn('sessionIdLabel', 'accountDisplayLabel');
  expect(sessionIdLabel('d8f7bf21-4c1a-4f82-893f-a51e40416984'))
    .toBe('#d8f7bf21-4c1a-4f82-893f-a51e40416984');
  expect(sessionIdLabel('')).toBe('');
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
    channelDescriptors: () => context.state.session?.device?.logChannels || [],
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
  const channelIds = [...new Set([...buckets(events).keys(), selectedType])].filter(Boolean);
  const state = {
    eventBuckets: buckets(events),
    session: {
      device: {
        logChannels: channelIds.map(id => (
          id === 'channel.telemetry' ? { id, categories: ['4G', 'BLE', 'ECU'] } : { id }
        )),
      },
    },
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
  const fold = { hidden: false, setAttribute: jest.fn() };
  const elements = { '#logMount': mount, '#channelCategories': categories, '#channelFold': fold, '#liveUpdateButton': {} };
  const renderers = html.slice(html.indexOf('function stringify('), html.indexOf('function showToast('));
  const liveList = html.slice(html.indexOf('function windowEvents('), html.indexOf('function renderDetail('));
  let frame;
  const actions = vm.runInNewContext(
    renderers + liveList + '({ updateChannelCategories, refreshLogList, appendLiveEvent, failedCountsByType, renderChannelControls })',
    {
      state,
      EVENT_WINDOW: 1000,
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
  return { state, categories, fold, get markup() { return rendered; }, updateChannelCategories: actions.updateChannelCategories, failedCountsByType: actions.failedCountsByType, renderChannelControls: actions.renderChannelControls, get rows() { return rows; }, refreshLogList: actions.refreshLogList, appendLiveEvent(event) {
    actions.appendLiveEvent(event);
    const render = frame; frame = undefined; render?.();
  } };
}

test('categories discovered from live logs remain available after selecting 4G', () => {
  const view = liveChannel([channelEvent(1, '4G')]);
  expect(view.categories.children).toHaveLength(0);
  expect(view.renderChannelControls()).toContain('id="channelExportFields" hidden');

  view.appendLiveEvent(channelEvent(2, 'BLE'));
  expect(view.categories.children.map(button => button.dataset.category)).toEqual(['', '4G', 'BLE']);
  view.categories.children.find(button => button.dataset.category === '4G').click();
  expect(view.categories.children.map(button => button.dataset.category)).toEqual(['', '4G', 'BLE']);
  expect(view.rows.map(row => row.id)).toEqual(['entry-1']);
  const controls = view.renderChannelControls();
  expect(controls).toContain('value="4G" selected');
  expect(controls).toContain('value="BLE"');
});

test('dynamic category and export options ignore hidden modules from another channel', () => {
  const view = liveChannel([channelEvent(1, '4G'), channelEvent(2, 'BLE')]);
  view.state.disabledModules = ['BLE'];
  view.updateChannelCategories();

  expect(view.categories.children.map(button => button.dataset.category)).toEqual(['', '4G', 'BLE']);
  expect(view.renderChannelControls()).toContain('value="BLE"');
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-2', 'entry-1']);
});

test('level switches keep discovered module pills, export fields, and Fold visible', () => {
  const debug = channelEvent(3, 'BLE');
  debug.data.level = 'debug';
  const view = liveChannel([channelEvent(1, '4G'), debug]);
  const options = () => view.categories.children.map(button => button.dataset.category);
  expect(options()).toEqual(['', '4G', 'BLE']);
  const defaultControls = view.renderChannelControls();
  expect(defaultControls).toContain('id="channelFold"');
  expect(defaultControls).not.toMatch(/id="channelFold"[^>]*hidden/);
  expect(defaultControls).not.toContain('id="channelExportFields" hidden');
  expect(view.fold.hidden).toBe(false);

  view.state.channelLevels = ['info', 'error', 'debug'];
  view.updateChannelCategories();
  view.refreshLogList();
  expect(options()).toEqual(['', '4G', 'BLE']);
  expect(view.fold.hidden).toBe(false);

  view.categories.children.at(-1).click();
  expect(view.state.selectedCategory).toBe('BLE');
  expect(view.rows.map(row => row.id)).toEqual(['entry-3']);

  view.state.channelLevels = ['info', 'error'];
  view.updateChannelCategories();
  view.refreshLogList();
  expect(options()).toEqual(['', '4G', 'BLE']);
  expect(view.state.selectedCategory).toBe('BLE');
  expect(view.rows).toHaveLength(0);
  expect(view.fold.hidden).toBe(false);
  expect(view.renderChannelControls()).not.toMatch(/id="channelFold"[^>]*hidden/);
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
  const start = html.indexOf('function declaredChannelCategories(');
  const end = html.indexOf('function renderLogEntry(', start);
  const render = vm.runInNewContext(html.slice(start, end) + 'renderChannelEntry', {
    esc: value => String(value).replace(/</g, '&lt;'), t: key => key,
    highlightSearch: value => String(value).replace(/</g, '&lt;'), eventIdentifiers: () => ({}),
  });
  const output = render({
    type: 'channel.telemetry', sequence: 7, timestamp: new Date(2026, 11, 9, 12, 1, 2, 3).getTime(),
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

test('empty Hub renders first-connection steps and copies the advertised address', () => {
  const state = {
    appId: '',
    advertiseUrl: 'http://192.168.1.20:3800',
    sessions: [],
    sessionId: null,
    session: null,
    eventBuckets: new Map(),
    searchTimer: null,
    pendingLiveUpdates: 0,
  };
  const app = { innerHTML: '' };
  const copyButton = { addEventListener: jest.fn() };
  const copyText = jest.fn();
  const start = html.indexOf('function renderList(');
  const end = html.indexOf('  function filterSessions(', start);
  const renderList = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state,
    app,
    closeStream() {},
    stopListPolling() {},
    cancelLogRequest() {},
    writeHash() {},
    scheduleListPolling() {},
    copyText,
    clearTimeout() {},
    $: selector => selector === '#copyHubAddressBtn' ? copyButton : null,
    esc: value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    t: key => ({
      'web.noApps': '尚未连接应用。',
      'web.firstConnectionHint': '首次连接手机端时，请按以下步骤操作：',
      'web.firstConnectionStep1': '打开手机端 Connect 页面',
      'web.firstConnectionStep2': '将下面的 Hub 地址填入 Hub 地址输入框',
      'web.firstConnectionStep3': '点击“开始实时日志”',
      'web.hubAddress': 'Hub 地址',
      'web.copyHubAddress': '复制地址',
    }[key] || key),
  });

  renderList();

  expect(app.innerHTML).toContain('首次连接手机端时，请按以下步骤操作：');
  expect(app.innerHTML).toContain('打开手机端 Connect 页面');
  expect(app.innerHTML).toContain('http://192.168.1.20:3800');
  expect(app.innerHTML).toContain('id="copyHubAddressBtn"');
  expect(copyButton.addEventListener).toHaveBeenCalledWith('click', expect.any(Function));
  copyButton.addEventListener.mock.calls[0][1]();
  expect(copyText).toHaveBeenCalledWith('http://192.168.1.20:3800', 'web.hubAddressCopied');
});

test('loadApps keeps the Hub advertised address for the empty state', async () => {
  const state = { appId: '', advertiseUrl: '', sessionId: null };
  const select = { options: [], value: '', innerHTML: '' };
  const elements = {
    '#hubVersion': { textContent: '' },
    '#storageText': { textContent: '' },
    '#pulseDot': { classList: { remove: jest.fn() } },
    '#appSelect': select,
  };
  const start = html.indexOf('async function loadApps(');
  const end = html.indexOf('  async function loadSessions(', start);
  const loadApps = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state,
    api: jest.fn().mockResolvedValue({ version: '1.0.0', apps: [], advertiseUrl: 'http://192.168.1.20:3800' }),
    $: selector => elements[selector],
    readHash: () => ({ appId: '' }),
    loadSessions: jest.fn(),
    formatBytes: value => String(value),
    esc: String,
    t: key => key,
  });

  await loadApps(false);

  expect(state.advertiseUrl).toBe('http://192.168.1.20:3800');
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
    expect(failed({ type: 'channel.telemetry', severity: 'warn', data: { data } })).toBe(true);
  }
  expect(failed({ type: 'channel.telemetry', severity: 'warn', data: { data: { status: 399, outcome: 'unavailable' } } })).toBe(false);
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

test('multi-module channel levels and enable flags are independent, including an empty reserved ECU column', () => {
  const state = {
    session: { device: { logChannels: [{ id: 'channel.telemetry', categories: ['4G', 'BLE', 'ECU'] }] } },
    selectedType: 'channel.telemetry', selectedCategory: '', search: '', channelMinLevel: 'info',
    moduleLevels: { BLE: 'error' }, disabledModules: ['ECU'],
    events: [
      { sequence: 1, type: 'channel.telemetry', data: { category: '4G', level: 'info', message: '12-09 12:00:00.000 [Info] NetLog: Client->Server POST /lock' } },
      { sequence: 2, type: 'channel.telemetry', data: { category: 'BLE', level: 'error', message: 'session.failed' } },
      { sequence: 3, type: 'channel.telemetry', data: { category: 'ECU', level: 'info', message: '12-09 12:00:00.000 [Info] BusLog: BT->NODE <0x542>' } },
      { sequence: 4, type: 'channel.telemetry', data: { category: '4G', level: 'debug', message: 'push.subscribed' } },
    ].map(event => ({ ...event, timestamp: event.sequence })),
  };
  const filter = filterEvents({ state });
  expect(filter().map(event => event.sequence)).toEqual([1, 2]);
  state.moduleLevels = {};
  state.disabledModules = [];
  expect(filter().map(event => event.sequence)).toEqual([1, 3]);
  state.channelMinLevel = 'error';
  expect(filter().map(event => event.sequence)).toEqual([2]);
});

function telemetryEvent(sequence, text, level = 'debug', category = '4G', timestamp = sequence) {
  return { sequence, timestamp, type: 'channel.telemetry', data: { category, level, message: text } };
}

test('first-page multi-module Info ignores background Debug notifications and refreshes matching rows in place', () => {
  const info = '12-09 12:00:00.000 [Info] NetLog: Client->Server POST /lock';
  const view = liveChannel([telemetryEvent(1, info, 'info')], 'channel.telemetry');
  const originalRow = view.rows[0];
  view.appendLiveEvent(telemetryEvent(2, 'Client->Server push.renew id=DEV1'));
  expect(view.rows[0]).toBe(originalRow);
  view.appendLiveEvent({ sequence: 3, timestamp: 3, type: 'network' });
  view.appendLiveEvent(telemetryEvent(4, info, 'info'));
  expect(view.state.pendingLiveUpdates).toBe(0);
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-4']);
  expect(view.state.eventBuckets.get('channel.telemetry')).toHaveLength(3);
});

test('multi-module notifications count matching arrivals only when off the newest page or paused', () => {
  const info = '12-09 12:00:00.000 [Info] NetLog: Client->Server POST /lock';
  const view = liveChannel(Array.from({ length: 201 }, (_, index) => telemetryEvent(index + 1, info, 'info')), 'channel.telemetry');
  // In continuous ascending order, page 1 holds older rows 1..200 and page 2 holds newest row 201.
  view.state.page = 1;
  view.appendLiveEvent(telemetryEvent(202, 'Client->Server push.renew id=DEV1'));
  view.appendLiveEvent(telemetryEvent(203, info, 'info'));
  expect(view.state.pendingLiveUpdates).toBe(1);
  view.state.page = 2;
  view.state.streamStatus = 'paused';
  view.appendLiveEvent(telemetryEvent(204, 'Client->Server push.renew id=DEV1'));
  view.appendLiveEvent(telemetryEvent(205, info, 'info'));
  expect(view.state.pendingLiveUpdates).toBe(2);
});

test('unclassified aligned records span content columns even with all modules disabled', () => {
  const gap = telemetryEvent(1, 'Hub delivery gap', 'debug', 'SYS');
  const view = liveChannel([gap], 'channel.telemetry');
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

test('global All ignores hidden multi-module channel and level filters', () => {
  const state = {
    session: { device: { logChannels: [{ id: 'channel.telemetry', categories: ['4G', 'BLE', 'ECU'] }] } },
    selectedType: '', selectedCategory: '', search: '', channelMinLevel: 'error',
    moduleLevels: { '4G': 'info' }, disabledModules: ['4G'],
    events: [telemetryEvent(1, 'Client->Server push.renew id=DEV1'), telemetryEvent(2, 'Gateway failed', 'error')],
  };
  expect(filterEvents({ state })().map(event => event.sequence)).toEqual([2, 1]);
});

test('aligned fold starts at the earlier timestamp and keeps distinct consecutive messages separate', () => {
  const logs = [
    telemetryEvent(1, 'Client->Server push.renew id=ONE', 'debug', '4G', 20),
    telemetryEvent(2, 'Client->Server push.renew id=TWO', 'debug', '4G', 40),
    telemetryEvent(3, 'Client->Server push.renew id=TWO', 'debug', '4G', 60),
    telemetryEvent(4, 'Client->Server push.subscribed topic=/devices/D1/state', 'debug', '4G', 90),
    telemetryEvent(5, 'Client->Server push.subscribed topic=/locations/D1', 'debug', '4G', 110),
    telemetryEvent(6, 'Client->Server push.subscribed topic=/locations/D1', 'debug', '4G', 120),
  ];
  const view = liveChannel(logs, 'channel.telemetry');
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

test.each([['4G', '4G'], ['BLE', 'BLE'], ['ECU', 'ECU'], ['', 'All']])('exports %s as the selected daily module text', async (module, name) => {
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
    state: { appId: 'app', selectedType: 'channel.telemetry', sessionId: 'session', search: '' },
    $: selector => ({ value: selector === '#channelExportDay' ? day : module }),
    api, downloadChannelLogs, eventTime: row => row.timestamp,
    channelCategory: data => data.category, channelLevel: () => 'info', matchesChannelLevel: () => true,
  });
  await exportChannelText();
  expect(api.mock.calls[0][0]).toContain('type=channel.telemetry');
  expect(downloadChannelLogs).toHaveBeenCalledWith('first\nline two\nlast', 'txt', 'channel.telemetry', 'session', name + '_20261209.txt');
});

test.each([['BLE', 'BLE row', 'BLE'], ['', '4G row\nBLE row', 'All']])(
  'daily TXT export uses module %s selected in the menu even when BLE is hidden in the view',
  async (module, expected, prefix) => {
    const day = '2026-12-09';
    const timestamp = new Date(2026, 11, 9, 12).getTime();
    const events = [
      { sequence: 1, timestamp, data: { category: '4G', message: '4G row' } },
      { sequence: 2, timestamp, data: { category: 'BLE', message: 'BLE row' } },
    ];
    const downloadChannelLogs = jest.fn();
    const { exportChannelText } = historyFunctions({
      state: { appId: 'app', selectedType: 'channel.telemetry', sessionId: 'session', search: '', disabledModules: ['BLE'], selectedCategory: '4G' },
      $: selector => ({ value: selector === '#channelExportDay' ? day : module }),
      api: jest.fn(async () => ({ ackThrough: 2, hasMore: false, events })),
      downloadChannelLogs, eventTime: row => row.timestamp,
      channelCategory: data => data.category, channelLevel: () => 'info', matchesChannelLevel: () => true,
    });
    await exportChannelText();
    expect(downloadChannelLogs).toHaveBeenCalledWith(expected, 'txt', 'channel.telemetry', 'session', prefix + '_20261209.txt');
  },
);

test('daily TXT export rejects future dates beyond today', async () => {
  const downloadChannelLogs = jest.fn();
  const showToast = jest.fn();
  const api = jest.fn();
  const { exportChannelText } = historyFunctions({
    state: { appId: 'app', selectedType: 'channel.telemetry', sessionId: 'session', search: '' },
    $: selector => (selector === '#channelExportDay' ? { value: '2099-01-01', max: '2026-12-11' } : { value: '' }),
    api,
    downloadChannelLogs,
    showToast,
    t: String,
    eventTime: row => row.timestamp,
    channelCategory: data => data.category,
    channelLevel: () => 'info',
    matchesChannelLevel: () => true,
  });
  await exportChannelText();
  expect(api).not.toHaveBeenCalled();
  expect(downloadChannelLogs).not.toHaveBeenCalled();
  expect(showToast).toHaveBeenCalledWith('web.invalidExportDate');
});

test('history shortcuts set an exact duration and the next request reuses even a zero ACK', async () => {
  const api = jest.fn().mockResolvedValueOnce({ ackThrough: 0, events: [], hasMore: true, nextSequence: 1 })
    .mockResolvedValueOnce({ ackThrough: 200, events: [], hasMore: false });
  const { presetWindow, queryEventPages } = historyFunctions({ api });
  expect(['5m', '15m', '1h', '24h'].map(key => presetWindow(key, 86400000).since)).toEqual([86100000, 85500000, 82800000, 0]);
  const query = new URLSearchParams({ type: 'channel.telemetry' });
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

test('switching history tabs queries the selected type over the original time range and snapshot', async () => {
  const network = { sequence: 2, type: 'network' };
  const events = [channelEvent(1, 'RX'), network];
  const state = { appId: 'app', sessionId: 'session', selectedType: 'channel.ble', search: 'timeout' };
  const api = jest.fn()
    .mockResolvedValueOnce({ ackThrough: 2, events: [events[0]] })
    .mockResolvedValueOnce({ ackThrough: 3, events })
    .mockResolvedValueOnce({ ackThrough: 4, events: [network] });
  const { loadHistory } = historyFunctions({ state, api, $: () => null, saveTab: jest.fn(), renderDetail: jest.fn(), t: String, typeLabel: String });
  await loadHistory(10, 100, '1h');

  const tabs = { addEventListener(name, callback) { this[name] = callback; } };
  const start = html.indexOf("$('.tabs').addEventListener('click'");
  const end = html.indexOf("$('#sortOrderBtn')", start);
  vm.runInNewContext(html.slice(start, end), { $: () => tabs, state, loadHistory });
  for (const [type, expected] of [['', events], ['network', [network]]]) {
    await tabs.click({ target: { closest: () => ({ dataset: { type } }) } });
    const query = new URL(api.mock.lastCall[0], 'http://test').searchParams;
    expect(query.get('type')).toBe(type || null);
    expect(query.get('through')).toBe('2');
    expect(query.get('since')).toBe(new Date(10).toISOString());
    expect(query.get('until')).toBe(new Date(100).toISOString());
    expect(state).toMatchObject({
      selectedType: type, search: 'timeout',
      history: { type, events: expected, since: 10, until: 100, through: 2, preset: '1h' },
    });
  }
});

test('cancelling a history request ignores a late response', async () => {
  let send;
  const api = jest.fn(() => new Promise(resolve => { send = resolve; }));
  const state = { appId: 'app', sessionId: 'a', selectedType: 'channel.telemetry' };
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

test('history time window replaces export day picker with active range display and exports that exact window', async () => {
  const since = new Date(2026, 11, 11, 23, 0, 0).getTime();
  const until = new Date(2026, 11, 12, 1, 0, 0).getTime();
  const view = liveChannel([channelEvent(1, '4G'), channelEvent(2, 'BLE')]);
  const liveControls = view.renderChannelControls();
  expect(liveControls).toContain('id="channelExportDayField">');
  expect(liveControls).toContain('id="channelExportRange" hidden');
  expect(liveControls).toContain('web.channelExportHintModules');

  view.state.history = { since, until, through: 9, events: [channelEvent(1, '4G'), channelEvent(2, 'BLE')] };
  const historyControls = view.renderChannelControls();
  expect(historyControls).toContain('id="channelExportDayField" hidden');
  expect(historyControls).toContain('id="channelExportRange">');
  expect(historyControls).toContain('2026-12-11 23:00:00 ～ 2026-12-12 01:00:00');
  expect(historyControls).toContain('web.channelExportHintHistoryModules');

  const downloadChannelLogs = jest.fn();
  const events = [
    { sequence: 1, timestamp: since + 1000, data: { category: 'BLE', message: 'cross-day row' } },
  ];
  const api = jest.fn(async () => ({ ackThrough: 9, hasMore: false, events }));
  const { exportChannelText } = historyFunctions({
    state: {
      appId: 'app',
      selectedType: 'channel.telemetry',
      sessionId: 'session',
      search: '',
      history: { since, until, through: 9 },
    },
    // Even if hidden day input holds an unrelated or future date, history mode uses history.since..until.
    $: selector => (selector === '#channelExportDay' ? { value: '2099-01-01', max: '2026-12-12' } : selector === '#channelExportModule' ? { value: 'BLE' } : {}),
    api,
    downloadChannelLogs,
    eventTime: row => row.timestamp,
    channelCategory: data => data.category,
    channelLevel: () => 'info',
    matchesChannelLevel: () => true,
  });
  await exportChannelText();
  const url = new URL('http://test' + api.mock.calls[0][0]);
  expect(url.searchParams.get('since')).toBe(new Date(since).toISOString());
  expect(url.searchParams.get('until')).toBe(new Date(until).toISOString());
  expect(url.searchParams.get('through')).toBe('9');
  expect(downloadChannelLogs).toHaveBeenCalledWith(
    'cross-day row',
    'txt',
    'channel.telemetry',
    'session',
    'BLE_20261211_230000-20261212_010000.txt',
  );

  // Same-day history range uses compact HHMMSS end suffix and compact display range.
  const sameDaySince = new Date(2026, 11, 12, 16, 0, 0).getTime();
  const sameDayUntil = new Date(2026, 11, 12, 16, 15, 0).getTime();
  view.state.history = { since: sameDaySince, until: sameDayUntil, through: 9, events: [channelEvent(1, '4G'), channelEvent(2, 'BLE')] };
  expect(view.renderChannelControls()).toContain('2026-12-12 16:00:00 ～ 16:15:00');
  const sameDayDownload = jest.fn();
  const sameDayExport = historyFunctions({
    state: {
      appId: 'app',
      selectedType: 'channel.telemetry',
      sessionId: 'session',
      search: '',
      history: { since: sameDaySince, until: sameDayUntil, through: 9 },
    },
    $: selector => (selector === '#channelExportModule' ? { value: '' } : {}),
    api: jest.fn(async () => ({ ackThrough: 9, hasMore: false, events: [{ sequence: 1, timestamp: sameDaySince + 1000, data: { category: '4G', message: 'same-day row' } }] })),
    downloadChannelLogs: sameDayDownload,
    eventTime: row => row.timestamp,
    channelCategory: data => data.category,
    channelLevel: () => 'info',
    matchesChannelLevel: () => true,
  });
  await sameDayExport.exportChannelText();
  expect(sameDayDownload).toHaveBeenCalledWith(
    'same-day row',
    'txt',
    'channel.telemetry',
    'session',
    'All_20261212_160000-161500.txt',
  );
});

test.each(['abort', 'invalidRange', 'oversize'])('daily TXT never downloads a partial file for %s', async reason => {
  const state = { appId: 'app', sessionId: 'session', selectedType: 'channel.telemetry', search: '' };
  if (reason === 'invalidRange') {state.history = { since: 2, until: 1, through: 0 };}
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
  if (reason === 'invalidRange') {expect(api).not.toHaveBeenCalled();}
  if (reason === 'oversize') {expect(showToast).toHaveBeenCalledWith('web.exportLimit');}
  if (reason === 'abort') {expect(showToast).not.toHaveBeenCalled();}
});

test('exact ID uses the same field as Copy across channel and network, and failed count uses the same rows', () => {
  const events = [
    { sequence: 1, timestamp: 1, type: 'channel.telemetry', severity: 'error', data: { data: { correlationId: 'ABC' } } },
    { sequence: 2, timestamp: 2, type: 'network', data: { request: { headers: { 'X-Correlation-Id': 'ABC' } }, response: { status: 400 } } },
    { sequence: 3, timestamp: 3, type: 'network', data: { request: { headers: { 'X-Correlation-Id': 'ABC-2' } }, response: { status: 200 } } },
    { sequence: 4, timestamp: 4, type: 'channel.telemetry', severity: 'warn', data: { message: 'BLE timeout', data: { outcome: 'timeout' } } },
  ];
  const view = liveChannel(events, '');
  const { state } = view;
  state.idFilter = { kind: 'correlationId', value: 'ABC' };
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-2', 'entry-1']);
  expect(view.failedCountsByType()['']).toBe(2);
  expect(view.markup).toContain('data-filter-id="correlationId"');
  const start = html.indexOf('function eventIdentifiers(');
  const end = html.indexOf('function copyButton(', start);
  const copy = vm.runInNewContext(html.slice(start, end) + 'copyPayload', { isRecord: value => value && typeof value === 'object' });
  expect(copy(events[0], 'correlationId')).toBe('ABC');
  expect(copy(events[1], 'correlationId')).toBe('ABC');
  state.idFilter = null;
  state.failedOnly = true;
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-4', 'entry-2', 'entry-1']);
  expect(view.failedCountsByType()).toEqual({ '': 3, network: 1, 'channel.telemetry': 2 });
  state.search = 'BLE timeout';
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-4']);
  expect(view.failedCountsByType()['']).toBe(1);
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

test('device search starts a historical lookup when the loaded page has no match', () => {
  const state = {
    sessions: [{ sessionId: 'current', note: 'other device' }],
    sessionFilter: { search: 'VIN-099', notedOnly: false, onlineOnly: false, account: '' },
    deviceSearchHistory: { term: 'VIN-099', results: [], loading: false, complete: false, error: '' },
  };
  const mount = { innerHTML: '' };
  const clearButton = { addEventListener: jest.fn() };
  const searchDeviceHistory = jest.fn();
  const start = html.indexOf('function renderDeviceCards(');
  const end = html.indexOf('  function resetDeviceSearchHistory(', start);
  const renderDeviceCards = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state,
    $: selector => selector === '#deviceGridMount' ? mount : selector === '#clearSessionFiltersBtn' ? clearButton : null,
    filterSessions: (sessions, search) => sessions.filter(session => String(session.note || '').toLowerCase().includes(String(search).toLowerCase())),
    searchDeviceHistory,
    esc: String,
    t: key => key,
  });

  renderDeviceCards();

  expect(searchDeviceHistory).toHaveBeenCalledWith('VIN-099');
});

test('historical device search follows session cursor pages and keeps matching sessions', async () => {
  const state = {
    appId: 'app',
    sessionId: null,
    sessionFilter: { search: 'VIN-099' },
    deviceSearchRequest: 4,
    deviceSearchHistory: { term: 'VIN-099', results: [], loading: false, complete: false, error: '' },
  };
  const oldSession = { sessionId: 'old-001', note: 'VIN-099' };
  const api = jest.fn()
    .mockResolvedValueOnce({ sessions: [{ sessionId: 'first-001', note: 'other' }], hasMore: true, nextCursor: 'cursor-1' })
    .mockResolvedValueOnce({ sessions: [oldSession], hasMore: false, nextCursor: null });
  const start = html.indexOf('async function searchDeviceHistory(');
  const end = html.indexOf('  function windowEvents(', start);
  const searchDeviceHistory = vm.runInNewContext('(' + html.slice(start, end).trim() + ')', {
    state,
    api,
    renderDeviceCards: jest.fn(),
    filterSessions: sessions => sessions.filter(session => session.note === 'VIN-099'),
    URLSearchParams,
    encodeURIComponent,
  });

  await searchDeviceHistory('VIN-099');

  expect(api).toHaveBeenNthCalledWith(1, '/api/v1/apps/app/sessions?limit=50&order=sessionId');
  expect(api).toHaveBeenNthCalledWith(2, '/api/v1/apps/app/sessions?limit=50&order=sessionId&cursor=cursor-1');
  expect(state.deviceSearchHistory).toMatchObject({ term: 'VIN-099', results: [oldSession], loading: false, complete: true });
});

test('search pre-renders details only for rows with detail matches and never highlights during exact ID filtering', () => {
  const events = [
    {
      sequence: 1,
      timestamp: 1000,
      type: 'network',
      data: {
        request: { method: 'GET', url: 'https://api.example.com/v1/vehicles/unlock' },
        response: { status: 200, data: { ok: true } },
      },
    },
    {
      sequence: 2,
      timestamp: 2000,
      type: 'network',
      data: {
        request: { method: 'POST', url: 'https://api.example.com/v1/commands' },
        response: { status: 200, data: { action: 'unlock', state: 'done' } },
      },
    },
    {
      sequence: 3,
      timestamp: 3000,
      type: 'channel.ble',
      data: {
        category: 'TX',
        message: 'line1\nunlock payload',
        data: { correlationId: 'corr-unlock-1' },
      },
    },
    {
      sequence: 4,
      timestamp: 4000,
      type: 'channel.ble',
      data: {
        category: 'TX',
        message: 'line1\nother body',
        attachments: [{ label: 'note', value: 'unlock' }],
      },
    },
  ];
  const view = liveChannel(events, '');
  view.state.search = 'unlock';
  view.refreshLogList();

  // Entry 1 matches only the URL path summary -> summary highlighted, detail stays lazy/empty
  expect(view.markup).toMatch(/id="entry-1"[\s\S]*?<mark class="search-hit">unlock<\/mark>[\s\S]*?<div class="log-detail-inner"><\/div>/);
  // Entry 2 matches inside response data -> detail pre-rendered with highlight
  expect(view.markup).toMatch(/id="entry-2"[\s\S]*?<div class="log-detail-inner"><div class="detail-sections">[\s\S]*?<mark class="search-hit">unlock<\/mark>/);
  // Entry 3 multiline channel matches inside message -> channel-raw pre-rendered with highlight
  expect(view.markup).toMatch(/id="entry-3"[\s\S]*?<div class="channel-raw">[\s\S]*?<mark class="search-hit">unlock<\/mark>/);
  // Entry 4 multiline channel matches only attachment (not message) -> channel-raw stays lazy
  expect(view.markup).toMatch(/id="entry-4"[\s\S]*?<\/summary><\/details>/);

  // Exact ID filter never triggers text highlight or pre-rendering even if search text is present
  view.state.idFilter = { kind: 'correlationId', value: 'corr-unlock-1' };
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-3']);
  expect(view.markup).not.toContain('mark class="search-hit"');
  expect(view.markup).not.toContain('channel-raw');
});

test('sortOrder toggles chronological order, delta sign, newestPage, and preserves oldest-first TXT export', async () => {
  const info = (n, ts) => telemetryEvent(n, `12-09 12:00:00.00${n} [Info] NetLog: Client->Server POST /step/${n}`, 'info', '4G', ts);
  const view = liveChannel([info(1, 100), info(2, 140), info(3, 190)], 'channel.telemetry');

  // Default aligned multi-module timeline is ascending (oldest -> newest)
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-2', 'entry-3']);
  expect(view.markup).toContain('<small>+40ms</small>');

  // Explicit desc flips aligned timeline and formats negative delta without +-
  view.state.sortOrder = 'desc';
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-3', 'entry-2', 'entry-1']);
  expect(view.markup).toContain('<small>-50ms</small>');
  expect(view.markup).not.toContain('+-');

  // Explicit asc on ordinary channel reverses default desc and puts newest on the last page
  const bleEvents = Array.from({ length: 201 }, (_, i) => channelEvent(i + 1, 'TX'));
  const bleView = liveChannel(bleEvents, 'channel.ble');
  bleView.state.sortOrder = 'asc';
  bleView.state.page = 1;
  bleView.refreshLogList();
  expect(bleView.rows[0].id).toBe('entry-1');
  bleView.appendLiveEvent(channelEvent(202, 'TX'));
  expect(bleView.state.pendingLiveUpdates).toBe(1);

  // Default aligned multi-module timeline is continuously ascending across pages (no backwards jump on page 2)
  const pagedEvents = Array.from({ length: 205 }, (_, i) => info(i + 1, 1000 + i));
  const pagedView = liveChannel(pagedEvents, 'channel.telemetry');
  pagedView.state.page = 1;
  pagedView.refreshLogList();
  expect(pagedView.rows[0].id).toBe('entry-1');
  expect(pagedView.rows[pagedView.rows.length - 1].id).toBe('entry-200');
  pagedView.state.page = 2;
  pagedView.refreshLogList();
  expect(pagedView.rows.map(row => row.id)).toEqual(['entry-201', 'entry-202', 'entry-203', 'entry-204', 'entry-205']);

  // Single-stream TXT export stays oldest-first even when sortOrder is asc
  const downloadChannelLogs = jest.fn();
  const exportState = {
    events: [
      { sequence: 1, timestamp: 10, type: 'channel.ble', data: { message: 'first' } },
      { sequence: 2, timestamp: 20, type: 'channel.ble', data: { message: 'second' } },
    ],
    sessionId: 'session',
    selectedType: 'channel.ble',
    search: '',
    sortOrder: 'asc',
  };
  const runExport = fn('exportChannelText', 'exportChannelLogs', {
    state: exportState,
    filteredEvents: filterEvents({ state: exportState }),
    isChannelType: type => type.startsWith('channel.'),
    downloadChannelLogs, Blob, TXT_MAX_BYTES: 8 * 1024 * 1024,
  });
  await runExport();
  expect(downloadChannelLogs).toHaveBeenCalledWith('first\nsecond', 'txt', 'channel.ble', 'session', undefined);
});

test('search hit navigation deduplicates summary/raw hits, opens ancestor details, and toggles expand-all', () => {
  const start = html.indexOf('function collectSearchHits(');
  const end = html.indexOf('function updateDetailNoteButton(', start);
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: name => set.add(name),
      contains: name => set.has(name),
      toggle: (name, force = !set.has(name)) => (force ? set.add(name) : set.delete(name)),
    };
  };
  const outerDetails = { tagName: 'DETAILS', open: false, closest: () => null, parentElement: null };
  const nestedDetails = { tagName: 'DETAILS', open: false, parentElement: outerDetails, closest: sel => sel === 'details' ? nestedDetails : null };
  const expandBtn = { setAttribute: jest.fn() };
  const logEntry = {
    tagName: 'ARTICLE',
    classList: makeClassList(['log-entry']),
    querySelector: sel => sel === '.log-expand' ? expandBtn : null,
    querySelectorAll: sel => sel === '.log-detail-inner mark.search-hit' ? [detailHit, rawHit] : [],
  };
  const makeMark = ({ inSummary, inRaw, inDetail, inChannelRaw, details, entry }) => ({
    classList: makeClassList(['search-hit']),
    scrollIntoView: jest.fn(),
    closest: sel => {
      if (sel === 'summary') { return inSummary ? { closest: inner => inner === '.channel-details' ? details : null } : null; }
      if (sel === '[data-raw-event]') { return inRaw ? { closest: inner => inner === '.log-entry' ? entry : null } : null; }
      if (sel === '.channel-raw') { return inChannelRaw ? {} : null; }
      if (sel === 'details.channel-details') { return inChannelRaw ? details : null; }
      if (sel === '.log-detail-inner') { return inDetail ? {} : null; }
      if (sel === '.log-entry') { return entry || null; }
      if (sel === 'details') { return details || null; }
      return null;
    },
  });
  const channelDetails = {
    tagName: 'DETAILS',
    open: false,
    parentElement: null,
    querySelector: sel => sel === '.channel-raw mark.search-hit' ? channelRawHit : null,
  };
  const channelSummaryHit = makeMark({ inSummary: true, details: channelDetails });
  const channelRawHit = makeMark({ inChannelRaw: true, details: channelDetails });
  const detailHit = makeMark({ inDetail: true, details: nestedDetails, entry: logEntry });
  const rawHit = makeMark({ inRaw: true, inDetail: true, details: nestedDetails, entry: logEntry });

  const state = { search: 'unlock', idFilter: null, activeHitIndex: -1 };
  const nav = { hidden: true };
  const count = { textContent: '' };
  const prev = { disabled: true };
  const next = { disabled: true };
  const expandHits = { hidden: true, textContent: '', classList: makeClassList() };
  const mount = {
    querySelectorAll: sel => sel === 'mark.search-hit' ? [channelSummaryHit, channelRawHit, detailHit, rawHit] : [],
  };
  const elements = { '#logMount': mount, '#searchNav': nav, '#searchHitCount': count, '#prevHitBtn': prev, '#nextHitBtn': next, '#expandHitsBtn': expandHits };
  const navFns = vm.runInNewContext(
    html.slice(start, end) + '({ collectSearchHits, stepSearchHit, toggleExpandSearchHits, updateSearchNav })',
    {
      state,
      activeSearchTerm: () => state.idFilter ? '' : state.search.trim().toLowerCase(),
      $: sel => elements[sel],
      t: key => key,
    },
  );

  // Deduplicates channel summary duplicate and raw-event duplicate
  expect(navFns.collectSearchHits()).toEqual([channelRawHit, detailHit]);

  navFns.stepSearchHit(1);
  expect(state.activeHitIndex).toBe(0);
  expect(channelDetails.open).toBe(true);
  expect(channelRawHit.scrollIntoView).toHaveBeenCalledTimes(1);
  expect(count.textContent).toBe('1 / 2');

  navFns.stepSearchHit(1);
  expect(state.activeHitIndex).toBe(1);
  expect(logEntry.classList.contains('expanded')).toBe(true);
  expect(nestedDetails.open).toBe(true);
  expect(expandBtn.setAttribute).toHaveBeenCalledWith('aria-expanded', 'true');
  expect(count.textContent).toBe('2 / 2');

  // Toggle collapse when all hit containers are open, then expand again
  navFns.toggleExpandSearchHits();
  expect(channelDetails.open).toBe(false);
  expect(logEntry.classList.contains('expanded')).toBe(false);
  expect(expandHits.innerHTML).toContain('data-arrow="expand"');
  navFns.toggleExpandSearchHits();
  expect(channelDetails.open).toBe(true);
  expect(logEntry.classList.contains('expanded')).toBe(true);
  expect(expandHits.innerHTML).toContain('data-arrow="collapse"');
});

test('compact toolbar markup retains step=1 precision, export popover, sort toggle, and note dialog', () => {
  expect(html).toContain('id="timeWindowSelect"');
  expect(html).toContain('id="customTimeBar"');
  expect(html).toContain('id="historyFrom" step="1"');
  expect(html).toContain('id="historyTo" step="1"');
  expect(html).toContain('id="dtPicker"');
  expect(html).toContain('id="dtConfirmBtn"');
  expect(html).toContain('id="applyTimeWindowBtn"');
  expect(html).toContain('id="historyBanner"');
  expect(html).toContain('id="detailNoteBtn"');
  expect(html).toContain('id="noteDialog"');
  expect(html).toContain('id="sortOrderBtn"');
  expect(html).toContain('id="channelReset"');
  expect(html).toContain('id="channelExportMenu"');
  expect(html).toContain('id="searchNav"');
  expect(html).toContain('id="newerSessionBanner"');
  expect(html).toContain('data-module-toggle=');
  expect(html).toContain('class="channel-col-level');
  expect(html).toContain('data-module-level=');
});

test('scheme 2 unifies multi-module toggles, keeps column dividers and tight per-column level selects with dynamic labels', () => {
  const logs = [
    telemetryEvent(1, '12-09 12:00:00.001 [Info] NetLog: Client->Server POST /lock', 'info', '4G', 100),
    telemetryEvent(2, '12-09 12:00:00.002 [Debug] BleLog: raw frame', 'debug', 'BLE', 200),
    telemetryEvent(3, '12-09 12:00:00.003 [Error] BleLog: ble error', 'error', 'BLE', 300),
    telemetryEvent(4, '12-09 12:00:00.004 [Error] NetLog: cloud error', 'error', '4G', 400),
  ];
  const view = liveChannel(logs, 'channel.telemetry');
  // Default: 3 modules enabled -> aligned timeline with tight per-column level selects next to each title
  expect(view.markup).toContain('channel-aligned');
  expect(view.markup).toContain('data-module-level="4G"');
  expect(view.markup).toContain('data-module-level="BLE"');
  expect(view.markup).toContain('data-module-level="ECU"');
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-3', 'entry-4']);

  // Independent per-column overrides: 4G only Info, BLE only Debug (matches global Debug semantics), highlighting overridden selects
  view.state.channelLevels = ['info', 'error'];
  view.state.moduleLevels = { '4G': 'info', BLE: 'debug' };
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-2']);
  expect(view.markup).toMatch(/class="channel-col-level is-override" data-module-level="4G"/);
  expect(view.markup).toMatch(/class="channel-col-level is-override" data-module-level="BLE"/);
  expect(view.markup).toMatch(/class="channel-col-level" data-module-level="ECU"/);

  // Per-column 'all' shows Info + Error + Debug for that column
  view.state.moduleLevels = { '4G': 'info', BLE: 'all' };
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-2', 'entry-3']);

  // Global multi-select Info + Debug (without Error) filters accordingly when no column overrides
  view.state.moduleLevels = {};
  view.state.channelLevels = ['info', 'debug'];
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-2']);

  // Disabling 2 modules leaves 1 active module -> auto-switches out of aligned timeline into single-column view
  view.state.disabledModules = ['4G', 'ECU'];
  view.state.channelLevels = ['info', 'error', 'debug'];
  view.refreshLogList();
  expect(view.markup).not.toContain('channel-aligned');
  expect(view.markup).not.toContain('channel-head');
  expect(view.rows.map(row => row.id)).toEqual(['entry-3', 'entry-2']);
});

test('findNewerDeviceSession detects only newer active sessions for the same deviceId', () => {
  const findNewer = fn('findNewerDeviceSession', 'updateNewerSessionBanner');
  const current = { sessionId: 's-1', deviceId: 'dev-a', startedAt: '2026-12-10T10:00:00.000Z', connectionState: 'stale' };
  const sessions = [
    current,
    { sessionId: 's-old', deviceId: 'dev-a', startedAt: '2026-12-10T09:59:00.000Z', connectionState: 'active' },
    { sessionId: 's-stale', deviceId: 'dev-a', startedAt: '2026-12-10T10:05:00.000Z', connectionState: 'stale' },
    { sessionId: 's-other', deviceId: 'dev-b', startedAt: '2026-12-10T10:06:00.000Z', connectionState: 'active' },
    { sessionId: 's-new-1', deviceId: 'dev-a', startedAt: '2026-12-10T10:01:00.000Z', connectionState: 'active' },
    { sessionId: 's-new-2', deviceId: 'dev-a', startedAt: '2026-12-10T10:03:00.000Z', connectionState: 'active' },
  ];
  expect(findNewer(current, sessions)?.sessionId).toBe('s-new-2');
  expect(findNewer({ ...current, deviceId: '' }, sessions)).toBeNull();
});

test('detail polling refreshes the status and last seen even when the session leaves the first page', async () => {
  const session = { sessionId: 's1', connectionState: 'active', syncState: 'live', lastSeenAt: '10:00' };
  const state = { appId: 'app', sessionId: session.sessionId, session };
  const paused = { ...session, syncState: 'paused', lastSeenAt: '10:01' };
  const offline = { ...session, connectionState: 'stale', lastSeenAt: '10:02' };
  const api = jest.fn().mockResolvedValueOnce({ sessions: [paused] })
    .mockResolvedValueOnce({ sessions: [] }).mockResolvedValueOnce({ session: offline });
  const elements = { '#detailSessionAge': {}, '#detailSessionStatus': {}, '#detailSessionMeta': {} };
  const updateDetailSessionMeta = fn('updateDetailSessionMeta', 'updateDetailNoteButton', {
    state, $: selector => elements[selector], formatAge: value => value, renderDetailSessionMetaHtml: () => '',
    sessionStatus: fn('sessionStatus', 'formatBytes', { t: key => key }),
  });
  let tick;
  const schedule = fn('scheduleSessionWatch', 'collectSearchHits', {
    state, api, SESSION_WATCH_MS: 5000, document: { hidden: false }, updateDetailSessionMeta,
    sessionPath: fn('sessionPath', 'localInputTime'), setTimeout(callback) { tick = callback; return 1; },
    updateDetailNoteButton() {}, findNewerDeviceSession: () => null, updateNewerSessionBanner() {},
  });
  schedule();
  await tick();
  expect(elements['#detailSessionStatus']).toMatchObject({ className: 'tag tag-paused', textContent: 'web.pausedStatus' });
  expect(elements['#detailSessionAge'].textContent).toBe('10:01');
  expect(api).toHaveBeenCalledTimes(1);
  await tick();
  expect(api).toHaveBeenLastCalledWith('/api/v1/apps/app/sessions/s1');
  expect(elements['#detailSessionStatus']).toMatchObject({ className: 'tag tag-offline', textContent: 'web.offline' });
  expect(elements['#detailSessionAge'].textContent).toBe('10:02');
});

test('tab ordering puts multi-module channel first and remembers the saved tab per app', () => {
  const storage = new Map();
  const localStorage = {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
  };
  const start = html.indexOf('const ORDINARY_TAB_ORDER');
  const end = html.indexOf('function channelLevel(', start);
  const tabs = vm.runInNewContext(
    html.slice(start, end) + '({ orderedTypes, saveTab, resolveInitialTab })',
    {
      state: {},
      isChannelType: type => type.startsWith('channel.'),
      channelDescriptors: () => [
        { id: 'channel.ble' },
        { id: 'channel.telemetry', categories: ['4G', 'BLE', 'ECU'] },
      ],
      localStorage,
    },
  );
  expect(tabs.orderedTypes({ track: 1, state: 1, console: 1, network: 1, 'channel.ble': 1, 'channel.telemetry': 1 })).toEqual([
    'channel.telemetry', 'channel.ble', 'network', 'console', 'state', 'track',
  ]);
  expect(tabs.resolveInitialTab('app1', { network: 1, 'channel.telemetry': 1 })).toBe('channel.telemetry');
  tabs.saveTab('app1', 'network');
  expect(tabs.resolveInitialTab('app1', { network: 1, 'channel.telemetry': 1 })).toBe('network');
  tabs.saveTab('app1', '');
  expect(tabs.resolveInitialTab('app1', { network: 1, 'channel.telemetry': 1 })).toBe('');
});

test('filterByIdentifier stays on current tab, unlocks hidden channel levels and modules, and preserves exact idFilter', () => {
  const state = {
    selectedType: 'channel.telemetry',
    selectedCategory: '4G',
    channelMinLevel: 'info',
    channelLevels: ['info', 'error'],
    moduleLevels: { BLE: 'error' },
    disabledModules: ['ECU'],
    failedOnly: true,
    search: 'old',
    idFilter: null,
    activeHitIndex: 2,
    page: 3,
  };
  const renderDetail = jest.fn();
  const showToast = jest.fn();
  const filterById = fn('filterByIdentifier', 'findNewerDeviceSession', {
    state,
    renderDetail,
    showToast,
    t: (key, params) => `${key}:${params?.key}`,
    window: { scrollTo: jest.fn() },
  });
  filterById('commandId', 'cmd-12345');
  expect(state).toMatchObject({
    idFilter: { kind: 'commandId', value: 'cmd-12345' },
    search: '',
    selectedType: 'channel.telemetry',
    selectedCategory: '',
    failedOnly: false,
    channelMinLevel: 'debug',
    channelLevels: ['info', 'error', 'debug'],
    moduleLevels: {},
    disabledModules: [],
    activeHitIndex: -1,
    page: 1,
  });
  expect(renderDetail).toHaveBeenCalledTimes(1);
  expect(showToast).toHaveBeenCalledWith('web.filteredByIdToast:commandId');

  // Top-level data.cmdId is also recognized by eventIdentifiers
  const getIds = fn('eventIdentifiers', 'copyPayload');
  expect(getIds({ data: { cmdId: 'top-cmd-9' } })).toMatchObject({ commandId: 'top-cmd-9' });
});

test('filterSessions supports short ID, notedOnly filter, and sorts active sessions first by recency', () => {
  const filter = fn('filterSessions', 'renderDeviceCards', { deviceLabel: session => session.device });
  const sessions = [
    { device: 'Old Online', sessionId: '11111111-aaaa', note: '', connectionState: 'active', lastSeenAt: '2026-12-10T10:00:00Z' },
    { device: 'Offline Noted', sessionId: '22222222-bbbb', note: 'Garage test', connectionState: 'stale', lastSeenAt: '2026-12-10T10:05:00Z' },
    { device: 'New Online', sessionId: '33333333-cccc', note: 'BLE ok', connectionState: 'active', lastSeenAt: '2026-12-10T10:02:00Z' },
  ];
  expect(filter(sessions, '', false, false).map(s => s.sessionId)).toEqual(['33333333-cccc', '11111111-aaaa', '22222222-bbbb']);
  expect(filter(sessions, '', false, true).map(s => s.sessionId)).toEqual(['33333333-cccc', '22222222-bbbb']);
  expect(filter(sessions, '#bbbb', false, false).map(s => s.sessionId)).toEqual(['22222222-bbbb']);
});

test('highlightJson escapes HTML safely without breaking tokens and state diff renders changed fields', () => {
  const esc = fn('esc', 'stringify');
  const highlightJson = fn('highlightJson', 'api', { esc });
  const highlighted = highlightJson('{"msg": "<img src=x onerror=1>", "ok": true, "n": 42}');
  expect(highlighted).toContain('<span class="json-key">&quot;msg&quot;:</span>');
  expect(highlighted).toContain('<span class="json-string">&quot;&lt;img src=x onerror=1&gt;&quot;</span>');
  expect(highlighted).toContain('<span class="json-boolean">true</span>');
  expect(highlighted).toContain('<span class="json-number">42</span>');
  expect(highlighted).not.toContain('<img');

  const start = html.indexOf('function findStateChanges(');
  const end = html.indexOf('function renderEventData(', start);
  const stateRenderer = vm.runInNewContext(
    html.slice(start, end) + '({ findStateChanges, renderStateData })',
    {
      isRecord: v => v !== null && typeof v === 'object' && !Array.isArray(v),
      esc,
      t: (key, params) => (params?.count !== undefined ? `${key}(${params.count})` : key),
      renderSection: (title, body) => `<section data-title="${title}">${body}</section>`,
      renderCollapsedSection: (title, body) => `<details data-title="${title}">${body}</details>`,
      renderRows: () => '<rows/>',
      renderValue: () => '<val/>',
    },
  );
  const markup = stateRenderer.renderStateData({
    storeId: 'auth',
    action: 'login',
    before: { authed: false, quota: 80 },
    after: { authed: true, quota: 80 },
  });
  expect(markup).toContain('data-title="web.changedFields(1)"');
  expect(markup).toContain('class="state-diff-key">authed</td>');
  expect(markup).toContain('class="state-diff-before">false</td>');
  expect(markup).toContain('class="state-diff-after">true</td>');
  expect(markup).not.toContain('>quota<');

  const unchanged = stateRenderer.renderStateData({ storeId: 'auth', before: { a: 1 }, after: { a: 1 } });
  expect(unchanged).not.toContain('state-diff-table');
});

test('multiline channel logs format HTTP and JSON frame payloads with formatted/raw toggle and search awareness', () => {
  const esc = fn('esc', 'stringify');
  const highlightJson = fn('highlightJson', 'api', { esc });
  const start = html.indexOf('function declaredChannelCategories(');
  const end = html.indexOf('function renderLogEntry(', start);
  const state = { search: '', idFilter: null, selectedType: 'channel.telemetry', channelLevels: ['info', 'error'] };
  const highlightSearch = value => {
    const term = state.search.trim();
    if (!term || state.idFilter) { return esc(value); }
    return esc(value).replace(new RegExp(term, 'gi'), m => `<mark class="search-hit">${m}</mark>`);
  };
  const ctx = vm.runInNewContext(
    html.slice(start, end) + '({ parseChannelDetail, renderChannelRaw })',
    {
      state,
      esc,
      highlightJson,
      highlightSearch,
      t: key => key,
      isChannelType: type => type.startsWith('channel.'),
      eventIdentifiers: () => ({}),
    },
  );

  // HTTP multiline message -> structured sections + formatted/raw switcher
  const httpMsg = [
    '12-10 19:10:01.120 [Error] NetLog: Client->Server POST https://api.example.com/commands/lock',
    '12-10 19:10:01.120 [Error] NetLog:  Headers',
    '12-10 19:10:01.120 [Error] NetLog:   x-trace-id: trace-99',
    '12-10 19:10:01.120 [Error] NetLog:  Body {"action":"lock"}',
    '12-10 19:10:02.420 [Error] NetLog: Server->Client 504 Gateway Timeout (1300ms)',
    '12-10 19:10:02.420 [Error] NetLog:  Response Body {"error":"timeout"}',
  ].join('\n');
  const httpRaw = ctx.renderChannelRaw({ sequence: 10, type: 'channel.telemetry', data: { message: httpMsg } });
  expect(httpRaw).toContain('data-raw-view="formatted"');
  expect(httpRaw).toContain('data-raw-view="raw"');
  expect(httpRaw).toContain('class="channel-fmt-status is-err">504</span>');
  expect(httpRaw).toContain('class="channel-fmt-timing slow">1300ms</span>');
  expect(httpRaw).toContain('<span class="json-key">&quot;action&quot;:</span>');
  expect(httpRaw).toContain('<details class="channel-fmt-collapse"><summary>Headers</summary>');
  expect(httpRaw).toContain('<pre class="channel-body" hidden>');

  // Searching inside collapsed Headers auto-opens Headers and highlights
  state.search = 'trace-99';
  const searchedHeaders = ctx.renderChannelRaw({ sequence: 10, type: 'channel.telemetry', data: { message: httpMsg } });
  expect(searchedHeaders).toContain('<details class="channel-fmt-collapse" open><summary>Headers</summary>');
  expect(searchedHeaders).toContain('<mark class="search-hit">trace-99</mark>');

  // Searching a prefix-only timestamp falls back to raw view so search navigation still finds it
  state.search = '19:10:02.420';
  const searchedPrefix = ctx.renderChannelRaw({ sequence: 10, type: 'channel.telemetry', data: { message: httpMsg } });
  expect(searchedPrefix).toContain('<div class="channel-fmt-wrap" hidden>');
  expect(searchedPrefix).toContain('<pre class="channel-body">');
  expect(searchedPrefix).toContain('<mark class="search-hit">19:10:02.420</mark>');

  // BLE multiline JSON frame -> formatted Payload card
  state.search = '';
  const bleMsg = '12-10 19:10:01.520 [Info] BleLog: App->BT Command opcode=0x10\n{"set_state":1}';
  const bleRaw = ctx.renderChannelRaw({ sequence: 11, type: 'channel.telemetry', data: { message: bleMsg } });
  expect(bleRaw).toContain('App→BT');
  expect(bleRaw).toContain('Payload');
  expect(bleRaw).toContain('<span class="json-key">&quot;set_state&quot;:</span>');

  // Unstructured multiline text stays plain pre without view toggle
  const plainRaw = ctx.renderChannelRaw({ sequence: 12, type: 'channel.telemetry', data: { message: 'line A\nline B' } });
  expect(plainRaw).not.toContain('data-raw-view=');
  expect(plainRaw).toContain('<pre class="channel-body">line A\nline B</pre>');
});

test('locateEventContext minimally widens filters, preserves module/Debug preferences, and supports restore', () => {
  const events = Array.from({ length: 205 }, (_, i) => ({
    sequence: i + 1,
    timestamp: i + 1,
    type: 'channel.telemetry',
    data: { category: '4G', level: i === 202 ? 'error' : 'info', message: 'msg ' + (i + 1) },
  }));
  const state = {
    selectedType: 'channel.telemetry',
    selectedCategory: '4G',
    channelMinLevel: 'error',
    channelLevels: ['error'],
    moduleLevels: { '4G': 'error', BLE: 'info' },
    disabledModules: ['ECU'],
    foldChannels: true,
    failedOnly: true,
    search: 'msg 203',
    idFilter: null,
    activeHitIndex: 0,
    page: 1,
    contextReturn: null,
  };
  const classes = new Set();
  const targetEl = {
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
    scrollIntoView: jest.fn(),
  };
  const renderDetail = jest.fn();
  const showToast = jest.fn();
  const start = html.indexOf('function locateEventContext(');
  const end = html.indexOf('function applyLayoutWidth(', start);
  const ctx = vm.runInNewContext(
    html.slice(start, end) + '({ locateEventContext, restoreContextFilter })',
    {
      state,
      PAGE_SIZE: 200,
      isChannelType: type => type.startsWith('channel.'),
      activeChannelLevels: () => state.channelLevels,
      filteredEvents: () => events,
      channelDisplayRows: rows => rows,
      renderDetail,
      showToast,
      $: sel => (sel === '#entry-203' ? targetEl : null),
      t: (key, params) => (params?.page != null ? `${key}:${params.page}` : key),
      setTimeout: jest.fn(),
    },
  );

  // Step 1: minimally widen (clear search/category/failedOnly, add info alongside error, keep disabledModules and non-error overrides, disable fold, do NOT force Debug)
  ctx.locateEventContext(203);
  expect(state).toMatchObject({
    search: '',
    idFilter: null,
    failedOnly: false,
    selectedCategory: '',
    channelMinLevel: 'info-error',
    moduleLevels: { BLE: 'info' },
    disabledModules: ['ECU'],
    foldChannels: false,
    page: 2,
  });
  expect(state.channelLevels).toEqual(expect.arrayContaining(['info', 'error']));
  expect(state.channelLevels).not.toContain('debug');
  expect(state.contextReturn).toMatchObject({
    sequence: 203,
    search: 'msg 203',
    channelLevels: ['error'],
    disabledModules: ['ECU'],
    page: 1,
  });
  expect(renderDetail).toHaveBeenCalledTimes(1);
  expect(targetEl.classList.contains('is-context-target')).toBe(true);
  expect(targetEl.scrollIntoView).toHaveBeenCalledTimes(1);
  expect(showToast).toHaveBeenCalledWith('web.locatedContextToast:2');

  // Step 2: restore brings back exact previous search, error-only level, overrides, disabledModules, fold, and page
  ctx.restoreContextFilter();
  expect(state).toMatchObject({
    search: 'msg 203',
    selectedCategory: '4G',
    failedOnly: true,
    channelMinLevel: 'error',
    channelLevels: ['error'],
    moduleLevels: { '4G': 'error', BLE: 'info' },
    disabledModules: ['ECU'],
    foldChannels: true,
    page: 1,
    contextReturn: null,
  });
  expect(showToast).toHaveBeenLastCalledWith('web.restoredFilterToast');
});

test('locateEventContext unlocks target row level/module when hidden after clearing idFilter and aborts cleanly if target is missing', () => {
  const debugBleEvent = {
    sequence: 77,
    timestamp: 77,
    type: 'channel.ble',
    data: { level: 'debug', message: 'frame', data: { correlationId: 'trace-1' } },
  };
  const infoNetEvent = {
    sequence: 76,
    timestamp: 76,
    type: 'network',
    data: { request: { method: 'GET', url: 'https://example.com' } },
  };
  const allEvents = [infoNetEvent, debugBleEvent];
  const state = {
    selectedType: '',
    selectedCategory: '',
    channelMinLevel: 'info-error',
    channelLevels: ['info', 'error'],
    moduleLevels: {},
    disabledModules: [],
    foldChannels: true,
    failedOnly: false,
    search: '',
    idFilter: { kind: 'correlationId', value: 'trace-1' },
    activeHitIndex: -1,
    page: 1,
    contextReturn: null,
  };
  const renderDetail = jest.fn();
  const showToast = jest.fn();
  const filterFns = html.slice(html.indexOf('function declaredChannelCategories('), html.indexOf('function renderLogEntry('));
  const locateFns = html.slice(html.indexOf('function locateEventContext('), html.indexOf('function applyLayoutWidth('));
  const ctx = vm.runInNewContext(
    filterFns + locateFns + '({ locateEventContext, restoreContextFilter, filteredEvents })',
    {
      state,
      PAGE_SIZE: 200,
      isChannelType: type => type.startsWith('channel.'),
      isFailed: () => false,
      eventIdentifiers: event => ({ correlationId: event.data?.data?.correlationId }),
      summary: event => event.data?.message || '',
      stringify: JSON.stringify,
      windowEvents: () => allEvents,
      renderDetail,
      showToast,
      $: () => null,
      t: (key, params) => (params?.page != null ? `${key}:${params.page}` : key),
      setTimeout: jest.fn(),
    },
  );

  // Target is a non-vehicle Debug channel event in the All tab matched via idFilter.
  ctx.locateEventContext(77);
  expect(state.idFilter).toBeNull();
  expect(state.channelLevels).toEqual(expect.arrayContaining(['info', 'error', 'debug']));
  expect(ctx.filteredEvents().map(e => e.sequence)).toContain(77);
  expect(renderDetail).toHaveBeenCalledTimes(1);
  expect(showToast).toHaveBeenCalledWith('web.locatedContextToast:1');

  // Restoring returns back to exact idFilter and original Info+Error levels.
  ctx.restoreContextFilter();
  expect(state.idFilter).toEqual({ kind: 'correlationId', value: 'trace-1' });
  expect(state.channelLevels).toEqual(['info', 'error']);

  // Evicted / missing target does not wipe filters or falsely claim success.
  renderDetail.mockClear();
  showToast.mockClear();
  ctx.locateEventContext(9999);
  expect(state.idFilter).toEqual({ kind: 'correlationId', value: 'trace-1' });
  expect(state.contextReturn).toBeNull();
  expect(renderDetail).not.toHaveBeenCalled();
  expect(showToast).toHaveBeenCalledWith('web.contextNotFound');
});

test('wide detail layout, sticky channel header, and floating scroll controls are wired in console.html', () => {
  expect(html).not.toContain('id="wideModeBtn"');
  expect(html).toContain('id="copyShareLinkBtn"');
  expect(html).toContain('id="scrollNav"');
  expect(html).toContain('id="scrollTopBtn"');
  expect(html).toContain('id="scrollBottomBtn"');
  expect(html).toContain('.container.is-wide');
  expect(html).toContain('.channel-aligned .channel-head{position:sticky;top:var(--channel-head-top');
});

test('URL hash serializes and restores active view filters, exact ID, column overrides, and history range', () => {
  const location = { hash: '' };
  const history = { replaceState: (_s, _t, next) => { location.hash = next; } };
  const readWriteStart = html.indexOf('function readHash(');
  const readWriteEnd = html.indexOf('function sessionStatus(', readWriteStart);
  const viewStart = html.indexOf('function serializeViewParams(');
  const viewEnd = html.indexOf('function buildDiagnosticSnippet(', viewStart);
  const state = {
    appId: 'com.demo.app',
    sessionId: 'sess-1234',
    selectedType: 'channel.telemetry',
    selectedCategory: '',
    search: '',
    idFilter: { kind: 'correlationId', value: 'corr-99' },
    failedOnly: false,
    channelLevels: ['info', 'error', 'debug'],
    disabledModules: ['ECU'],
    moduleLevels: { BLE: 'debug' },
    foldChannels: false,
    sortOrder: 'desc',
    history: { since: 1700000000000, until: 1700000600000 },
  };
  const ctx = vm.runInNewContext(
    html.slice(readWriteStart, readWriteEnd) + html.slice(viewStart, viewEnd) + '({ readHash, writeHash, serializeViewParams, syncViewHash, applyHashParams })',
    {
      state,
      location,
      history,
      URLSearchParams,
      alignedChannelModules: type => (type === 'channel.telemetry' ? ['4G', 'BLE', 'ECU'] : []),
      isChannelType: type => type.startsWith('channel.'),
      activeChannelLevels: () => state.channelLevels,
      orderedTypes: counts => Object.keys(counts),
    },
  );

  ctx.syncViewHash();
  expect(location.hash).toContain('#/com.demo.app/sess-1234?');
  expect(location.hash).toContain('tab=channel.telemetry');
  expect(location.hash).toContain('idKind=correlationId');
  expect(location.hash).toContain('id=corr-99');
  expect(location.hash).toContain('disabled=ECU');
  expect(location.hash).toContain('ml=BLE%3Adebug');
  expect(location.hash).toContain('sort=desc');

  // Restore into a clean state from the generated URL hash
  const parsed = ctx.readHash();
  expect(parsed.appId).toBe('com.demo.app');
  expect(parsed.sessionId).toBe('sess-1234');
  Object.assign(state, {
    selectedType: '',
    idFilter: null,
    search: '',
    channelLevels: ['info', 'error'],
    disabledModules: [],
    moduleLevels: {},
    foldChannels: true,
    sortOrder: null,
    history: null,
  });
  const pendingHistory = ctx.applyHashParams(parsed.params, { 'channel.telemetry': 1, network: 1 });
  expect(state).toMatchObject({
    selectedType: 'channel.telemetry',
    idFilter: { kind: 'correlationId', value: 'corr-99' },
    channelLevels: ['info', 'error', 'debug'],
    disabledModules: ['ECU'],
    moduleLevels: { BLE: 'debug' },
    foldChannels: false,
    sortOrder: 'desc',
  });
  expect(pendingHistory).toEqual({ since: 1700000000000, until: 1700000600000 });
});

test('URL hash preserves explicit All tab, restores historical tabs absent from live counts, and updates on same-session hashchange', () => {
  const location = { hash: '' };
  const history = { replaceState: (_s, _t, next) => { location.hash = next; } };
  const readWriteStart = html.indexOf('function readHash(');
  const readWriteEnd = html.indexOf('function sessionStatus(', readWriteStart);
  const viewStart = html.indexOf('function serializeViewParams(');
  const viewEnd = html.indexOf('function buildDiagnosticSnippet(', viewStart);
  const state = {
    appId: 'com.demo.app',
    sessionId: 'sess-1234',
    selectedType: '',
    selectedCategory: '',
    search: '',
    idFilter: null,
    failedOnly: false,
    channelMinLevel: 'info-error',
    channelLevels: ['info', 'error'],
    disabledModules: [],
    moduleLevels: {},
    foldChannels: true,
    sortOrder: null,
    history: null,
    timeWindowPreset: '',
    page: 1,
  };
  const renderDetail = jest.fn();
  const loadHistory = jest.fn();
  const cancelLogRequest = jest.fn();
  const ctx = vm.runInNewContext(
    html.slice(readWriteStart, readWriteEnd) + html.slice(viewStart, viewEnd)
      + '({ readHash, writeHash, serializeViewParams, syncViewHash, applyHashParams, applySameSessionHash })',
    {
      state,
      location,
      history,
      URLSearchParams,
      alignedChannelModules: type => (type === 'channel.telemetry' ? ['4G', 'BLE', 'ECU'] : []),
      ORDINARY_TAB_ORDER: ['network', 'console', 'native', 'state', 'navigation', 'track'],
      isChannelType: type => type.startsWith('channel.'),
      activeChannelLevels: () => state.channelLevels,
      orderedTypes: counts => Object.keys(counts),
      countsByType: () => ({ 'channel.telemetry': 1 }),
      resolveInitialTab: () => 'channel.telemetry',
      renderDetail,
      loadHistory,
      cancelLogRequest,
    },
  );

  // Issue 4: All tab with no other filters still serializes tab=__all__ so recipients do not fall back to default multi-module tab
  expect(ctx.serializeViewParams()).toBe('tab=__all__');
  ctx.syncViewHash();
  expect(location.hash).toBe('#/com.demo.app/sess-1234?tab=__all__');
  state.selectedType = 'channel.telemetry';
  ctx.applyHashParams(ctx.readHash().params, { 'channel.telemetry': 1 });
  expect(state.selectedType).toBe('');

  // Issue 5: Historical link for network tab stays on network even when live window only has channel.telemetry
  const histRange = ctx.applyHashParams(
    new URLSearchParams('tab=network&since=1700000000000&until=1700000600000'),
    { 'channel.telemetry': 1 },
  );
  expect(state.selectedType).toBe('network');
  expect(histRange).toEqual({ since: 1700000000000, until: 1700000600000 });

  // Issue 6: Same-session hashchange resets old filters and applies the incoming share link
  state.search = 'old-query';
  state.selectedType = 'channel.telemetry';
  state.failedOnly = false;
  ctx.applySameSessionHash(new URLSearchParams('tab=network&q=timeout&failed=1&since=1700000000000&until=1700000600000'));
  expect(cancelLogRequest).toHaveBeenCalledTimes(1);
  expect(state).toMatchObject({
    selectedType: 'network',
    search: 'timeout',
    failedOnly: true,
    page: 1,
  });
  expect(renderDetail).toHaveBeenCalledTimes(1);
  expect(loadHistory).toHaveBeenCalledWith(1700000000000, 1700000600000, 'custom');
});

test('copyText falls back to document.execCommand when Clipboard API is unavailable or rejected', async () => {
  const showToast = jest.fn();
  const focusPrev = jest.fn();
  let appended = null;
  const execCommand = jest.fn(() => true);
  const fakeDoc = {
    activeElement: { focus: focusPrev },
    body: {
      appendChild: node => { appended = node; },
    },
    createElement: () => ({
      value: '',
      style: {},
      setAttribute: jest.fn(),
      focus: jest.fn(),
      select: jest.fn(),
      setSelectionRange: jest.fn(),
      remove: jest.fn(),
    }),
    execCommand,
  };

  // Plain HTTP context: navigator.clipboard is undefined
  const copyHttp = fn('copyText', 'stopListPolling', {
    navigator: {},
    document: fakeDoc,
    showToast,
    t: key => key,
  });
  copyHttp('http://172.16.55.49:3800/#/app/sess?tab=channel.vehicle', 'web.linkCopied');
  expect(appended.value).toBe('http://172.16.55.49:3800/#/app/sess?tab=channel.vehicle');
  expect(execCommand).toHaveBeenCalledWith('copy');
  expect(focusPrev).toHaveBeenCalledTimes(1);
  expect(showToast).toHaveBeenCalledWith('web.linkCopied');

  // Clipboard API present but rejects -> still falls back to execCommand
  showToast.mockClear();
  execCommand.mockClear();
  const copyReject = fn('copyText', 'stopListPolling', {
    navigator: { clipboard: { writeText: () => Promise.reject(new Error('denied')) } },
    document: fakeDoc,
    showToast,
    t: key => key,
  });
  copyReject('summary text', 'web.snippetCopied');
  await Promise.resolve();
  await Promise.resolve();
  expect(execCommand).toHaveBeenCalledWith('copy');
  expect(showToast).toHaveBeenCalledWith('web.snippetCopied');
});

test('buildDiagnosticSnippet formats structured diagnostic summary with metadata, IDs, payload, and state diff', () => {
  const start = html.indexOf('function buildDiagnosticSnippet(');
  const end = html.indexOf('  loadApps(false);', start);
  const state = {
    session: {
      sessionId: '11111111-2222-4333-8444-55555555a1b2',
      note: 'Garage BLE test',
      device: {
        platform: 'ios',
        manufacturer: 'Apple',
        model: 'iPhone 15',
        osVersion: '18.2',
        appVersion: '2.4.0',
        logChannels: [{ id: 'channel.telemetry', title: 'Telemetry', categories: ['4G', 'BLE', 'ECU'] }],
      },
    },
  };
  const renderers = html.slice(html.indexOf('function stringify('), html.indexOf('function showToast('));
  const detailFns = html.slice(html.indexOf('function declaredChannelCategories('), html.indexOf('function renderLogEntry('));
  const snippetCtx = vm.runInNewContext(
    renderers + detailFns + html.slice(start, end) + '({ buildDiagnosticSnippet })',
    {
      state,
      LOCALE: 'en',
      DICTIONARIES: { en: {} },
      esc: String,
      t: key => key,
      isChannelType: type => type.startsWith('channel.'),
      channelDescriptors: () => [{ id: 'channel.telemetry', title: 'Telemetry', categories: ['4G', 'BLE', 'ECU'] }],
      windowEvents: () => [],
    },
  );

  const event = {
    sequence: 42,
    timestamp: Date.UTC(2026, 11, 10, 11, 10, 1, 120),
    type: 'channel.telemetry',
    severity: 'error',
    data: {
      category: '4G',
      level: 'error',
      message: [
        '12-10 19:10:01.120 [Error] NetLog: Client->Server POST https://api.example.com/commands/lock',
        '12-10 19:10:01.120 [Error] NetLog:  Headers',
        '12-10 19:10:01.120 [Error] NetLog:   x-correlation-id: corr-keep-123',
        '12-10 19:10:01.120 [Error] NetLog:  Body {"action":"lock","deviceId":"DEV001"}',
        '12-10 19:10:02.420 [Error] NetLog: Server->Client 504 Gateway Timeout (1300ms)',
        '12-10 19:10:02.420 [Error] NetLog:  Response Body {"error":"timeout","commandId":"cmd-keep-456"}',
      ].join('\n'),
      data: { correlationId: 'corr-keep-123', commandId: 'cmd-keep-456' },
    },
  };
  const snippet = snippetCtx.buildDiagnosticSnippet(event);
  expect(snippet).toContain('Telemetry · 4G · ERROR');
  expect(snippet).toContain('#11111111-2222-4333-8444-55555555a1b2');
  expect(snippet).toContain('corrId=corr-keep-123, cmdId=cmd-keep-456');
  expect(snippet).toContain('Garage BLE test');
  expect(snippet).toContain('POST https://api.example.com/commands/lock');
  expect(snippet).toContain('Response: 504 Gateway Timeout (1300ms)');
  expect(snippet).toContain('"deviceId": "DEV001"');
  expect(snippet).toContain('"commandId": "cmd-keep-456"');

  const stateSnippet = snippetCtx.buildDiagnosticSnippet({
    sequence: 43,
    timestamp: Date.UTC(2026, 11, 10, 11, 10, 5, 0),
    type: 'state',
    severity: 'info',
    data: {
      storeId: 'auth',
      action: 'switchAccount',
      before: { user: 'u1' },
      after: { user: 'u2' },
    },
  });
  expect(stateSnippet).toContain('State · INFO');
  expect(stateSnippet).toContain('auth · switchAccount');
  expect(stateSnippet).toContain('user: "u1" -> "u2"');
});

const accountDisplayLabel = fn('accountDisplayLabel', 'formatUrlParts');

test('filterSessions matches account, multi-vehicle items, tags, and filters by account key', () => {
  const filter = fn('filterSessions', 'renderDeviceCards', {
    accountDisplayLabel,
    deviceLabel: session => session.device,
  });
  const sessions = [
    {
      sessionId: '1111-aaaa',
      device: 'iPhone',
      connectionState: 'active',
      lastSeenAt: '2026-12-11T10:00:00.000Z',
      meta: {
        account: { id: 'acc-1', label: '138****0001' },
        items: [
          { id: 'MELON001', label: '灰石 250', detail: '车主', active: true },
          { id: 'MELON002', label: '黑旗 500', detail: '共享' },
        ],
        tags: { env: 'dev' },
      },
    },
    {
      sessionId: '2222-bbbb',
      device: 'iPhone',
      connectionState: 'stale',
      lastSeenAt: '2026-12-11T09:00:00.000Z',
      meta: {
        account: { id: 'acc-2', label: '车队二 · 139****0002' },
        items: [{ id: 'MELON003', label: '拿破仑 450', active: true }],
      },
    },
    {
      sessionId: '3333-cccc',
      device: 'iPhone',
      connectionState: 'stale',
      lastSeenAt: '2026-12-11T08:00:00.000Z',
      meta: null,
    },
  ];

  // Search by second vehicle VIN under account 1
  expect(filter(sessions, 'MELON002', false).map(s => s.sessionId)).toEqual(['1111-aaaa']);
  // Search by account label
  expect(filter(sessions, '车队二', false).map(s => s.sessionId)).toEqual(['2222-bbbb']);
  expect(filter(sessions, '139****0002', false)).toEqual([]);
  // Search by vehicle model / detail
  expect(filter(sessions, '拿破仑', false).map(s => s.sessionId)).toEqual(['2222-bbbb']);
  expect(filter(sessions, 'dev', false).map(s => s.sessionId)).toEqual(['1111-aaaa']);
  // Filter by specific account key
  expect(filter(sessions, '', false, false, 'acc-1').map(s => s.sessionId)).toEqual(['1111-aaaa']);
  // Filter by unassigned sessions
  expect(filter(sessions, '', false, false, '__unassigned__').map(s => s.sessionId)).toEqual(['3333-cccc']);
});

test('renderDetailSessionMetaHtml formats account and multi-vehicle active pill with tooltip', () => {
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const renderMeta = fn('renderDetailSessionMetaHtml', 'updateDetailSessionMeta', {
    accountDisplayLabel,
    esc,
    t: (_key, args) => `另有 ${args.count} 项未显示`,
  });
  const htmlOut = renderMeta({
    meta: {
      account: { id: 'acc-1', label: '138****0001' },
      items: [
        { id: 'MELON001', label: '灰石 250' },
        { id: 'MELON002', label: '黑旗 500', active: true },
      ],
      omittedItems: 8,
    },
  });
  expect(htmlOut).toContain('acc-1');
  expect(htmlOut).not.toContain('138****0001');
  expect(htmlOut).toContain('MELON002 · 黑旗 500 (+1)');
  expect(htmlOut).toContain('is-active');
  expect(htmlOut).toContain('另有 8 项未显示');
  expect(renderMeta({ meta: null })).toBe('');
});

test('keeps an account filter when that account leaves the loaded session page', () => {
  const state = {
    sessions: [{ sessionId: 'session-B', meta: { account: { id: 'B', label: '账号 B' } } }],
    sessionFilter: { search: '', notedOnly: false, onlineOnly: false, account: 'A', accountLabel: '账号 A' },
  };
  const accountSelect = { hidden: true, innerHTML: '', value: '', classList: { toggle: jest.fn() } };
  const mount = { innerHTML: '' };
  const clear = { addEventListener: jest.fn() };
  const nodes = { '#accountFilter': accountSelect, '#deviceGridMount': mount, '#clearSessionFiltersBtn': clear };
  const context = {
    state, $: selector => nodes[selector] || null,
    accountDisplayLabel,
    deviceLabel: () => '', esc: String,
    t: key => key,
  };
  const render = vm.runInNewContext(
    html.slice(html.indexOf('function filterSessions('), html.indexOf('function windowEvents(')) + '\nrenderDeviceCards',
    context,
  );
  render();
  expect(state.sessionFilter.account).toBe('A');
  expect(accountSelect.value).toBe('A');
  expect(accountSelect.hidden).toBe(false);
  expect(accountSelect.innerHTML).toContain('账号 A');
  expect(mount.innerHTML).toContain('web.accountOutsidePage');
});

test('operation view links only matching action, retry request IDs and command IDs across types', () => {
  const channel = (sequence, fields) => ({
    sequence, timestamp: sequence, type: 'channel.telemetry',
    data: { category: '4G', level: 'info', message: 'command', data: fields },
  });
  const events = [
    channel(1, { aid: 'op-1', correlationId: 'request-1' }),
    channel(2, { aid: 'op-1', correlationId: 'request-2', attempt: 2 }),
    { sequence: 3, timestamp: 3, type: 'network', data: { request: { headers: { 'X-Correlation-Id': 'request-2' } } } },
    channel(4, { commandId: 'ble-1' }),
    channel(5, { aid: 'op-1', commandId: 'ble-1', outcome: 'unconfirmed' }),
    { sequence: 6, timestamp: 5, type: 'state', data: { message: 'nearby state' } },
    channel(7, { aid: 'op-2', correlationId: 'request-2' }),
  ];
  const view = liveChannel(events, '');
  view.state.idFilter = { kind: 'aid', value: 'op-1' };
  view.state.sortOrder = 'asc';
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-2', 'entry-3', 'entry-4', 'entry-5']);
  expect(view.markup).toContain('data-filter-id="aid"');
  view.appendLiveEvent(channel(8, { aid: 'op-1', correlationId: 'request-3', attempt: 3 }));
  view.appendLiveEvent({ sequence: 9, timestamp: 9, type: 'network', data: { request: { headers: { 'x-correlation-id': 'request-3' } } } });
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-2', 'entry-3', 'entry-4', 'entry-5', 'entry-8', 'entry-9']);
});

test('operation links stay within the selected live or history window', () => {
  const operation = (sequence, commandId) => ({
    sequence, timestamp: sequence, type: 'channel.vehicle',
    data: { message: 'command.ble-frame', data: { aid: 'op-1', commandId } },
  });
  const frame = (sequence, cmdId) => ({
    sequence, timestamp: sequence, type: 'channel.vehicle',
    data: { message: 'frame.command', data: { cmdId } },
  });
  const view = liveChannel([operation(4, 'B2'), frame(5, 'B2'), frame(6, 'A1')], '');
  view.state.idFilter = { kind: 'aid', value: 'op-1' };
  view.state.sortOrder = 'asc';
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-4', 'entry-5']);

  view.state.history = { events: [frame(3, 'B2'), frame(2, 'A1'), operation(1, 'A1')] };
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-1', 'entry-2']);
  view.state.history = null;
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-4', 'entry-5']);
});

test('copy and shared links preserve the exact operation ID and chronological view', () => {
  const copy = fn('copyPayload', 'copyButton', {
    isRecord: value => value !== null && typeof value === 'object' && !Array.isArray(value),
    eventIdentifiers: fn('eventIdentifiers', 'copyPayload'),
  });
  const aid = 'Op-1234';
  expect(copy({ data: { data: { aid, correlationId: 'request-1' } } }, 'aid')).toBe(aid);
  const state = { selectedType: '', idFilter: { kind: 'aid', value: aid }, sortOrder: 'asc' };
  const serialize = fn('serializeViewParams', 'syncViewHash', { state, URLSearchParams, isChannelType: () => false });
  const params = new URLSearchParams(serialize());
  const restored = { selectedType: 'channel.vehicle', search: 'stale' };
  const apply = fn('applyHashParams', 'applySameSessionHash', { state: restored, orderedTypes: Object.keys });
  apply(params, { 'channel.vehicle': 1 });
  expect(restored).toMatchObject({ ...state, search: '' });
});

test('selecting an operation opens chronological all-type view and reloads a type-limited history', () => {
  const state = {
    selectedType: 'channel.telemetry', history: { type: 'channel.telemetry', since: 10, until: 20, preset: 'custom', through: 42 },
    search: '', page: 2,
  };
  const loadHistory = jest.fn();
  const filter = fn('filterByIdentifier', 'findNewerDeviceSession', {
    state, loadHistory, renderDetail: jest.fn(), showToast: jest.fn(), t: key => key, window: { scrollTo: jest.fn() },
  });
  filter('aid', 'op-1');
  expect(state).toMatchObject({ selectedType: '', sortOrder: 'asc', idFilter: { kind: 'aid', value: 'op-1' }, page: 1 });
  expect(loadHistory).toHaveBeenCalledWith(10, 20, 'custom', { type: '', through: 42 });
});

test('unconfirmed and timeout command outcomes do not count as confirmed failures', () => {
  const isFailed = fn('isFailed', 'networkStatusLabel', {
    isRecord: value => value !== null && typeof value === 'object' && !Array.isArray(value),
    isChannelType: type => type.startsWith('channel.'),
  });
  const event = outcome => ({ type: 'channel.vehicle', severity: 'error', data: { level: 'error', data: { aid: 'op-1', verb: 'lock', outcome } } });
  expect(isFailed(event('unconfirmed'))).toBe(false);
  expect(isFailed(event('timeout'))).toBe(false);
  expect(isFailed(event('failed'))).toBe(true);
  expect(isFailed(event('rejected'))).toBe(true);
});
