import {
  acquireCollector,
  acquireIgnoredEndpoints,
  acquireRewriter,
  matchesIgnoredEndpoint,
  normalizeIgnoredEndpoint,
  resetInterceptors,
  startFetch,
} from '../../utils/httpInterceptor';

type FakeXhrHandler = (xhr: FakeXMLHttpRequest) => void;

class FakeXMLHttpRequest {
  static latest: FakeXMLHttpRequest | undefined;
  static handler: FakeXhrHandler | undefined;

  readonly UNSENT = 0;
  readonly OPENED = 1;
  readonly HEADERS_RECEIVED = 2;
  readonly LOADING = 3;
  readonly DONE = 4;

  readyState = this.UNSENT;
  status = 0;
  statusText = '';
  responseHeaders: Record<string, string> = {};
  responseType = '';
  response: unknown = '';
  responseText = '';
  responseURL = '';
  timeout = 0;

  onreadystatechange: (() => void) | null = null;
  onloadend: (() => void) | null = null;

  method = '';
  url = '';
  body: unknown;
  requestHeaders: Record<string, string> = {};

  private listeners: Record<string, Array<() => void>> = {};

  constructor() {
    FakeXMLHttpRequest.latest = this;
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
    this.readyState = this.OPENED;
  }

  setRequestHeader(header: string, value: string) {
    this.requestHeaders[header] = value;
  }

  send(body?: unknown) {
    this.body = body;
    FakeXMLHttpRequest.handler?.(this);
  }

  addEventListener(type: string, listener: () => void) {
    this.listeners[type] = this.listeners[type] ?? [];
    this.listeners[type]!.push(listener);
  }

  removeEventListener(type: string, listener: () => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((item) => item !== listener);
  }

  getAllResponseHeaders() {
    return Object.entries(this.responseHeaders)
      .map(([key, value]) => `${key}: ${value}`)
      .join('\r\n');
  }

  respond({
    status,
    statusText = 'OK',
    headers = {},
    body,
    responseType = '',
  }: {
    status: number;
    statusText?: string;
    headers?: Record<string, string>;
    body: unknown;
    responseType?: string;
  }) {
    this.status = status;
    this.statusText = statusText;
    this.responseHeaders = headers;
    this.responseType = responseType;
    this.responseURL = this.url;
    this.response = body;
    this.responseText = typeof body === 'string' ? body : '';
    this.readyState = this.DONE;
    this.onreadystatechange?.();
    this.listeners.loadend?.forEach((listener) => listener());
    this.onloadend?.();
  }
}

describe('httpInterceptor XHR and fetch owner leases', () => {
  const originalXhr = globalThis.XMLHttpRequest;
  const originalFetch = globalThis.fetch;
  const originalRequest = globalThis.Request;
  const originalOpen = FakeXMLHttpRequest.prototype.open;
  const originalSend = FakeXMLHttpRequest.prototype.send;
  const releases: Array<() => void> = [];

  beforeEach(() => {
    globalThis.XMLHttpRequest = FakeXMLHttpRequest as unknown as typeof XMLHttpRequest;
    FakeXMLHttpRequest.handler = undefined;
  });

  afterEach(() => {
    resetInterceptors();
    releases.splice(0).forEach((release) => release());
    globalThis.XMLHttpRequest = originalXhr;
    globalThis.fetch = originalFetch;
    globalThis.Request = originalRequest;
    jest.restoreAllMocks();
  });

  function request(url = 'https://prod.test/items') {
    const xhr = new FakeXMLHttpRequest();
    xhr.open('GET', url);
    xhr.send();
    return xhr;
  }

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])('collector=%s rewriter=%s work independently', (collect, rewrite) => {
    const emit = jest.fn();
    if (collect) {
      releases.push(acquireCollector(Symbol(), emit));
    }
    if (rewrite) {
      releases.push(acquireRewriter(Symbol(), (url) => url.replace('prod', 'dev')));
    }
    const now = jest.spyOn(Date, 'now');
    const xhr = request();
    const readResponse = jest.spyOn(xhr, 'getAllResponseHeaders');
    xhr.respond({ status: 200, body: 'ok' });
    expect(xhr.url).toBe(rewrite ? 'https://dev.test/items' : 'https://prod.test/items');
    expect(emit).toHaveBeenCalledTimes(collect ? 1 : 0);
    if (!collect) {
      expect(now).not.toHaveBeenCalled();
      expect(readResponse).not.toHaveBeenCalled();
    } else {
      expect(emit.mock.calls[0][0]).toMatchObject({
        url: xhr.url,
        method: 'GET',
        status: 200,
        responseBody: 'ok',
      });
    }
  });

  it('keeps a new rewriter when an old release runs again', () => {
    const owner = Symbol();
    const releaseOld = acquireRewriter(owner, (url) => url);
    releaseOld();
    releases.push(acquireRewriter(Symbol('new'), (url) => url.replace('prod', 'new')));
    releaseOld();
    expect(request().url).toBe('https://new.test/items');
  });

  it('replaces a registration by identity and rejects conflicting rewrite owners', () => {
    const owner = Symbol();
    const releaseOld = acquireRewriter(owner, (url) => url);
    releases.push(releaseOld);
    releases.push(acquireRewriter(owner, (url) => url.replace('prod', 'new')));
    releaseOld();
    expect(() => acquireRewriter(Symbol(), (url) => url)).toThrow();
    expect(request().url).toBe('https://new.test/items');
  });

  it('only notifies active collectors and isolates a throwing collector', () => {
    const removed = jest.fn();
    const emit = jest.fn();
    const stop = acquireCollector(Symbol(), removed);
    releases.push(
      stop,
      acquireCollector(Symbol(), () => {
        throw new Error('consumer');
      }),
      acquireCollector(Symbol(), emit),
    );
    const xhr = request();
    stop();
    expect(() => xhr.respond({ status: 201, body: 'done' })).not.toThrow();
    expect(removed).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(Object.isFrozen(emit.mock.calls[0][0])).toBe(true);
  });

  it('copies response headers into an immutable completion snapshot', () => {
    const emit = jest.fn();
    releases.push(acquireCollector(Symbol(), emit));
    const xhr = request();
    xhr.respond({
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: 'ok',
    });
    const record = emit.mock.calls[0][0];
    expect(Object.isFrozen(record.responseHeaders)).toBe(true);
    xhr.responseHeaders['content-type'] = 'application/json';
    expect(record.responseHeaders).toEqual({ 'content-type': 'text/plain' });
  });

  it('does not notify replacement collectors about requests from a previous registration', () => {
    const owner = Symbol();
    const oldEmit = jest.fn();
    const newEmit = jest.fn();
    const stop = acquireCollector(owner, oldEmit);
    releases.push(stop);
    const xhr = request();
    releases.push(acquireCollector(owner, newEmit));
    stop();
    xhr.respond({ status: 200, body: 'old' });
    expect(oldEmit).not.toHaveBeenCalled();
    expect(newEmit).not.toHaveBeenCalled();
    request().respond({ status: 200, body: 'new' });
    expect(newEmit).toHaveBeenCalledTimes(1);
  });

  it('keeps collecting when rewriting stops and supports repeated mount cycles', () => {
    for (let cycle = 0; cycle < 3; cycle++) {
      const emit = jest.fn();
      const stopCollect = acquireCollector(Symbol(), emit);
      const stopRewrite = acquireRewriter(Symbol(), (url) => url.replace('prod', 'dev'));
      releases.push(stopCollect, stopRewrite);
      stopRewrite();
      const xhr = request();
      xhr.respond({ status: 200, body: 'ok' });
      expect(xhr.url).toBe('https://prod.test/items');
      expect(emit).toHaveBeenCalledTimes(1);
      stopCollect();
      expect(FakeXMLHttpRequest.prototype.open).toBe(originalOpen);
      expect(FakeXMLHttpRequest.prototype.send).toBe(originalSend);
    }
  });

  it('releases during a request and restores hooks after the last lease', () => {
    const emit = jest.fn();
    const stopCollect = acquireCollector(Symbol(), emit);
    const stopRewrite = acquireRewriter(Symbol(), (url) => url.replace('prod', 'dev'));
    releases.push(stopCollect, stopRewrite);
    const xhr = request();
    stopCollect();
    expect(request().url).toBe('https://dev.test/items');
    stopRewrite();
    expect(FakeXMLHttpRequest.prototype.open).toBe(originalOpen);
    expect(FakeXMLHttpRequest.prototype.send).toBe(originalSend);
    xhr.respond({ status: 200, body: 'late' });
    expect(emit).not.toHaveBeenCalled();
    releases.push(acquireCollector(Symbol(), emit));
    request().respond({ status: 200, body: 'next' });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('sends a keepalive POST only to the rewritten origin, preserving its payload and RequestInit', async () => {
    const sent: Array<[string, string, boolean, string | null, string]> = [];
    globalThis.fetch = (async (input, init) => {
      const req = new Request(input instanceof URL ? input.toString() : input, init);
      sent.push([req.url, req.method, req.keepalive, req.headers.get('x-env'), await req.text()]);
      return new Response(null);
    }) as typeof fetch;
    releases.push(acquireRewriter(Symbol(), url => url.replace('prod.test', 'dev.test')));
    const req = new Request('https://prod.test/events', { method: 'POST', body: 'event', keepalive: true });
    await fetch(req, { headers: { 'x-env': 'dev' } });
    expect(sent).toEqual([['https://dev.test/events', 'POST', true, 'dev', 'event']]);
    expect(req.bodyUsed).toBe(true);
  });

  it('rejects an invalid Request override without dispatching to either origin', async () => {
    const transport = jest.fn(async () => new Response(null));
    globalThis.fetch = transport;
    releases.push(acquireRewriter(Symbol(), url => url.replace('prod.test', 'dev.test')));
    const req = new Request('https://prod.test/events', { method: 'POST', body: 'event' });
    await expect(fetch(req, { method: 'GET' })).rejects.toMatchObject({ name: 'TypeError', message: expect.stringMatching(/body/i) });
    expect(transport).not.toHaveBeenCalled();
  });

  it('rewrites native fetch string, URL, and unconsumed Request while skipping consumed Request.bodyUsed and ignored endpoints', async () => {
    const calls: Array<{ url: string; method: string; body: string; header: string | null }> = [];
    const transport = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input instanceof Request) {
        const merged = new Request(input, init);
        calls.push({
          url: merged.url,
          method: merged.method,
          body: merged.bodyUsed ? '[consumed]' : await merged.text(),
          header: merged.headers.get('x-client-tag'),
        });
      } else {
        calls.push({
          url: String(input),
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? init.body : '',
          header: null,
        });
      }
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    globalThis.fetch = transport as unknown as typeof fetch;

    const hubOrigin = normalizeIgnoredEndpoint('http://hub.example.test:3800/');
    releases.push(
      acquireIgnoredEndpoints(Symbol('hub'), (url) => matchesIgnoredEndpoint(url, hubOrigin)),
      acquireRewriter(
        Symbol('env'),
        (url) => url
          .replace('http://hub.example.test:3800', 'https://wrong.test')
          .replace('https://prod.test', 'https://dev.test'),
      ),
    );
    let captureComplete!: () => void;
    const completed = new Promise<void>(resolve => { captureComplete = resolve; });
    const captured = jest.fn(() => { if (captured.mock.calls.length === 3) captureComplete(); });
    releases.push(startFetch(captured));

    // 1. Ignored Hub endpoint bypasses BOTH URL rewrite and network capture
    await fetch('http://hub.example.test:3800/api/v1/apps/demo/sessions');
    const hubXhr = request('http://hub.example.test:3800/ready');
    hubXhr.respond({ status: 200, body: '{"ok":true}' });
    expect(hubXhr.url).toBe('http://hub.example.test:3800/ready');
    expect(calls[0]?.url).toBe('http://hub.example.test:3800/api/v1/apps/demo/sessions');

    // 2. Native fetch(string) and fetch(URL) rewrite to dev.test
    await fetch('https://prod.test/v1/users');
    await fetch(new URL('https://prod.test/v1/orders'));

    // 3. Native fetch(Request) with unconsumed body rewrites URL while preserving body & headers
    const unconsumedReq = new Request('https://prod.test/v1/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client-tag': 'tag-1' },
      body: '{"item":42}',
    });
    await fetch(unconsumedReq);
    expect(unconsumedReq.bodyUsed).toBe(true);
    await completed;

    // 4. Consumed Request (bodyUsed === true) safely skips URL rewrite instead of crashing
    const consumedReq = new Request('https://prod.test/v1/consumed', {
      method: 'POST',
      body: 'already-read',
    });
    await consumedReq.text();
    expect(consumedReq.bodyUsed).toBe(true);
    const passthroughTransport = jest.fn(async (input: RequestInfo | URL) => {
      expect(input).toBe(consumedReq);
      return new Response('ok');
    });
    releases.splice(0).forEach(r => r());
    globalThis.fetch = passthroughTransport as unknown as typeof fetch;
    releases.push(acquireRewriter(Symbol('env2'), (url) => url.replace('https://prod.test', 'https://dev.test')));
    await expect(fetch(consumedReq)).resolves.toBeDefined();
    expect(passthroughTransport).toHaveBeenCalledTimes(1);

    expect(calls.map(c => [c.url, c.method, c.body, c.header])).toEqual([
      ['http://hub.example.test:3800/api/v1/apps/demo/sessions', 'GET', '', null],
      ['https://dev.test/v1/users', 'GET', '', null],
      ['https://dev.test/v1/orders', 'GET', '', null],
      ['https://dev.test/v1/create', 'POST', '{"item":42}', 'tag-1'],
    ]);
    expect(captured).toHaveBeenCalledTimes(3);
  });

  it('preserves React Native whatwg-fetch _bodyInit on Request rewrite and clips oversized XHR responseText', async () => {
    // Use the same Request implementation that ships with React Native.
    const polyfill = require(require.resolve('whatwg-fetch', { paths: [require.resolve('react-native/package.json')] }));
    globalThis.Request = polyfill.Request;
    const rnReq = new Request('https://prod.test/v1/rn-post', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"rn":true}',
    });

    let rewrittenBody = '';
    let rewrittenUrl = '';
    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      rewrittenUrl = req.url;
      rewrittenBody = await req.text();
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    let finishCapture!: () => void;
    const captureDone = new Promise<void>(resolve => { finishCapture = resolve; });
    const capturedFetch = jest.fn((_entry: { request: { body?: unknown } }) => finishCapture());
    const capturedXhr = jest.fn();
    releases.push(
      acquireRewriter(Symbol('env-rn'), (url) => url.replace('https://prod.test', 'https://dev.test')),
      startFetch(entry => capturedFetch(entry)),
      acquireCollector(Symbol('xhr-limit'), capturedXhr),
    );

    await fetch(rnReq);
    await captureDone;
    expect(rewrittenUrl).toBe('https://dev.test/v1/rn-post');
    expect(rewrittenBody).toBe('{"rn":true}');
    expect(capturedFetch.mock.calls[0]![0].request.body).toBe('{"rn":true}');

    const huge = 'x'.repeat(100_050);
    const xhr = request('https://prod.test/v1/huge');
    xhr.respond({ status: 200, body: huge });
    const clipped = capturedXhr.mock.calls[0][0].responseBody as string;
    expect(clipped.length).toBe(100_001);
    expect(clipped.endsWith('…')).toBe(true);
  });
});
