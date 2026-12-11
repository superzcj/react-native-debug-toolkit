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

test('metadata admits channel labels and optional categories (1..8, <=24 bytes) while rejecting malformed descriptors', () => {
  expect(
    validateDeviceMetadata({
      platform: 'ios',
      logChannels: [
        { id: 'channel.ble', title: '蓝牙' },
        { id: 'channel.gateway', title: '网关', categories: ['HTTP', 'WS', 'PUSH'] },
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
      logChannels: [{ id: 'channel.ble', title: '蓝牙', categories: [] }],
    }),
  ).not.toBeNull();
  expect(
    validateDeviceMetadata({
      platform: 'ios',
      logChannels: [{ id: 'channel.ble', title: '蓝牙', categories: ['TX', 'tx'] }],
    }),
  ).not.toBeNull();
  expect(
    validateDeviceMetadata({
      platform: 'ios',
      logChannels: [{ id: 'channel.ble', title: '蓝牙', categories: ['x'.repeat(25)] }],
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
    channelDescriptors: () => context.state.session?.device?.logChannels ?? [],
    summary: (event) => event.data?.summary || event.data?.message || '',
    stringify: JSON.stringify,
    ...context,
    state: Object.defineProperty(context.state, 'eventBuckets', { get: () => buckets(context.state.events) }),
  },
);

test('Hub monotonic level thresholds include warn & error under default info threshold and apply during search', () => {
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
    { ...events[0], sequence: 3, timestamp: 3, data: { level: 'trace', message: 't' } },
    { ...events[0], sequence: 4, timestamp: 4, data: { level: 'warn', detail: true, message: 'w' } },
    { ...events[0], sequence: 5, timestamp: 5, data: { level: 'fatal', message: 'f' } },
  );
  state.search = '';
  state.channelMinLevel = 'error';
  expect(filter().map((e) => e.sequence)).toEqual([5]);
  state.channelMinLevel = 'warn';
  expect(filter().map((e) => e.sequence)).toEqual([5, 4]);
  state.channelMinLevel = 'info';
  expect(filter().map((e) => e.sequence)).toEqual([5, 4, 2]);
  // Global All view includes info, warn, and error while hiding debug/trace even if tab level was set to error
  state.channelMinLevel = 'error';
  state.selectedType = '';
  expect(filter().map((e) => e.sequence)).toEqual([5, 4, 2]);
});

test('Hub category selection combines with channel, level, and search filters', () => {
  const state = {
    events: [
      { sequence: 1, timestamp: 1, type: 'channel.ble', data: { category: ' tx ', message: 'sent' } },
      { sequence: 2, timestamp: 2, type: 'channel.ble', data: { category: 'Tx', message: 'queued', detail: true } },
      { sequence: 3, timestamp: 3, type: 'channel.ble', data: { category: 'RX', message: 'queued' } },
      { sequence: 4, timestamp: 4, type: 'channel.fixture', data: { category: 'TX' } },
      { sequence: 5, timestamp: 5, type: 'channel.ble' },
      { sequence: 6, timestamp: 6, type: 'console', data: { category: 'RX' } },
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
  expect(filter().map(event => event.sequence)).toEqual([6, 5, 4, 3, 1]);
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

function liveChannel(events, selectedType = 'channel.ble', declaredChannels = null) {
  const logChannels = declaredChannels ?? [...buckets(events).keys()].filter(Boolean).map(id => ({ id }));
  const state = {
    eventBuckets: buckets(events),
    session: { device: { logChannels } },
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
  const start = html.indexOf('const CHANNEL_LEVEL_RANK');
  const end = html.indexOf('function renderLogEntry(', start);
  const render = vm.runInNewContext(html.slice(start, end) + 'renderChannelEntry', {
    state: { channelMinLevel: 'info' },
    isChannelType: (type) => type.startsWith('channel.'),
    channelDescriptors: () => [],
    esc: value => String(value).replace(/</g, '&lt;'), t: key => key,
    highlightSearch: value => String(value).replace(/</g, '&lt;'), eventIdentifiers: () => ({}),
  });
  const output = render({
    type: 'channel.gateway', sequence: 7, timestamp: new Date(2026, 11, 9, 12, 1, 2, 3).getTime(),
    data: { message: '<raw>\nBody {}', category: 'WS', level: 'error', status: 503, durationMs: 90, attachments: [{ value: '00 01 ff' }], data: { requestId: 2 } },
  }, ['HTTP', 'WS', 'PUSH'], 90);
  expect(output).toContain('12:01:02.003<small>+90ms</small>');
  expect(output).toContain('grid-column:3');
  expect(output).toContain('503 · 90ms');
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
});

test('channels declaring 2..4 categories enable ALL (Aligned) swimlanes while >=5 categories stay single-column', () => {
  const events = [
    { sequence: 1, timestamp: 20, type: 'channel.gateway', data: { category: 'HTTP', level: 'debug', summary: 'hb A', message: 'hb 1' } },
    { sequence: 2, timestamp: 40, type: 'channel.gateway', data: { category: 'HTTP', level: 'debug', summary: 'hb B', message: 'hb 2' } },
    { sequence: 3, timestamp: 60, type: 'channel.gateway', data: { category: 'HTTP', level: 'debug', summary: 'hb B', message: 'hb 3' } },
    { sequence: 4, timestamp: 90, type: 'channel.gateway', data: { category: 'SYS', level: 'debug', message: 'unclassified' } },
  ];
  const threeLane = liveChannel(events, 'channel.gateway', [
    { id: 'channel.gateway', title: 'Gateway', categories: ['HTTP', 'WS', 'PUSH'] },
  ]);
  expect(threeLane.categories.children[0].textContent).toBe('ALL (Aligned)');
  expect(threeLane.categories.children.map(btn => btn.dataset.category)).toEqual(['', 'HTTP', 'WS', 'PUSH']);
  threeLane.state.channelMinLevel = 'debug';
  threeLane.updateChannelCategories();
  expect(threeLane.categories.children.map(btn => btn.dataset.category)).toEqual(['', 'HTTP', 'WS', 'PUSH', 'SYS']);
  expect(threeLane.categories.children[0].textContent).toBe('ALL (Aligned)');
  threeLane.refreshLogList();
  expect(threeLane.markup).toContain('--module-count:3');
  expect(threeLane.markup).toContain('grid-column:2 / -1');
  expect(threeLane.markup).toContain('SYS');
  expect(threeLane.rows.map(r => r.id)).toEqual(['entry-1', 'entry-2', 'entry-4']);
  expect(threeLane.markup.match(/×2/g)).toHaveLength(1);

  const fiveLane = liveChannel(events, 'channel.gateway', [
    { id: 'channel.gateway', title: 'Gateway', categories: ['C1', 'C2', 'C3', 'C4', 'C5'] },
  ]);
  expect(fiveLane.categories.children[0].textContent).toBe('common.all');
  fiveLane.state.channelMinLevel = 'debug';
  fiveLane.refreshLogList();
  expect(fiveLane.markup).not.toContain('channel-aligned');
});

test('isFailed recognizes error severity, status >= 400, and structured error payloads for any channel', () => {
  const failed = fn('isFailed', 'networkStatusLabel', {
    isRecord: (x) => x !== null && typeof x === 'object',
    isChannelType: (t) => t.startsWith('channel.'),
  });
  expect(failed({ type: 'channel.ble', severity: 'warn', data: { message: 'offline', data: { error: { code: 'NOT_READY' } } } })).toBe(true);
  expect(failed({ type: 'channel.gateway', severity: 'info', data: { status: 503, message: 'Unavailable' } })).toBe(true);
  expect(failed({ type: 'channel.gateway', severity: 'info', data: { status: '404', message: 'Not Found' } })).toBe(true);
  expect(failed({ type: 'channel.gateway', severity: 'info', data: { status: 200, message: 'OK' } })).toBe(false);
});

function historyFunctions(context) {
  const start = html.indexOf('function sessionPath(');
  const end = html.indexOf('async function exportChannelLogs(', start);
  return vm.runInNewContext(html.slice(start, end) +
    '({ presetWindow, loadHistory, exportChannelText, cancelLogRequest, queryEventPages })',
  { AbortController, URLSearchParams, TextEncoder, Blob, HISTORY_LIMIT: 5000, TXT_MAX_BYTES: 8 * 1024 * 1024, ...context });
}

test('universal server-paginated exportChannelText works for any channel.* with category, level, and size guards', async () => {
  const events = [
    { sequence: 2, timestamp: 20, type: 'channel.gateway', data: { message: 'last', category: 'HTTP', level: 'info' } },
    { sequence: 1, timestamp: 10, type: 'channel.gateway', data: { message: 'first\nline two', category: 'HTTP', level: 'warn' } },
    { sequence: 3, timestamp: 30, type: 'channel.gateway', data: { message: 'different', category: 'WS', level: 'info' } },
  ];
  const downloadChannelLogs = jest.fn();
  const api = jest.fn(async () => ({ ackThrough: 3, hasMore: false, events }));
  const { exportChannelText } = historyFunctions({
    state: { appId: 'app', selectedType: 'channel.gateway', selectedCategory: 'HTTP', channelMinLevel: 'info', sessionId: 'session', search: '' },
    $: () => ({ disabled: false }),
    api, downloadChannelLogs, eventTime: row => row.timestamp,
    channelCategory: data => String(data?.category || '').toUpperCase(),
    channelLevel: data => data?.level || 'info',
    matchesChannelLevel: () => true,
    eventIdentifiers: () => ({}),
    matchesText: () => true,
  });
  await exportChannelText();
  expect(api.mock.calls[0][0]).toContain('type=channel.gateway');
  expect(downloadChannelLogs).toHaveBeenCalledWith('first\nline two\nlast', 'txt', 'channel.gateway', 'session', 'gateway_HTTP.txt');
});

test.each(['abort', 'disjoint', 'oversize'])('paginated channel TXT export never downloads a partial file for %s', async reason => {
  const state = { appId: 'app', sessionId: 'session', selectedType: 'channel.gateway', selectedCategory: 'HTTP', search: '' };
  if (reason === 'disjoint') {state.history = { since: 10, until: 2, through: 0 };}
  const api = jest.fn(async () => {
    if (reason === 'abort') {state.logRequest.abort();}
    return { ackThrough: 1, events: [{ timestamp: 1, sequence: 1, data: { category: 'HTTP', message: '三' } }] };
  });
  const downloadChannelLogs = jest.fn(), showToast = jest.fn();
  const { exportChannelText } = historyFunctions({
    state, api, TXT_MAX_BYTES: 2, downloadChannelLogs, showToast, t: String,
    $: () => ({ disabled: false }),
    eventTime: row => row.timestamp,
    channelCategory: data => data.category,
    channelLevel: () => 'info',
    matchesChannelLevel: () => true,
    eventIdentifiers: () => ({}),
    matchesText: () => true,
  });
  await exportChannelText();
  expect(downloadChannelLogs).not.toHaveBeenCalled();
  if (reason === 'disjoint') {expect(api).not.toHaveBeenCalled();}
  if (reason === 'oversize') {expect(showToast).toHaveBeenCalledWith('web.exportLimit');}
  if (reason === 'abort') {expect(showToast).not.toHaveBeenCalled();}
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

test('exact ID uses the same field as Copy across channel and network, combines with channel filters, and failed count uses the same rows', () => {
  const events = [
    { sequence: 1, timestamp: 1, type: 'channel.gateway', severity: 'error', data: { category: 'HTTP', level: 'error', data: { correlationId: 'ABC' } } },
    { sequence: 2, timestamp: 2, type: 'network', data: { request: { headers: { 'X-Correlation-Id': 'ABC' } }, response: { status: 400 } } },
    { sequence: 3, timestamp: 3, type: 'network', data: { request: { headers: { 'X-Correlation-Id': 'ABC-2' } }, response: { status: 200 } } },
    { sequence: 4, timestamp: 4, type: 'channel.gateway', severity: 'debug', data: { category: 'WS', level: 'debug', data: { correlationId: 'ABC' } } },
  ];
  const view = liveChannel(events, '');
  const { state } = view;
  state.idFilter = { kind: 'correlationId', value: 'ABC' };
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-2', 'entry-1']);
  state.selectedType = 'channel.gateway';
  state.channelMinLevel = 'debug';
  state.selectedCategory = 'WS';
  view.refreshLogList();
  expect(view.rows.map(row => row.id)).toEqual(['entry-4']);
  state.selectedType = '';
  state.selectedCategory = '';
  state.channelMinLevel = 'info';
  view.refreshLogList();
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
