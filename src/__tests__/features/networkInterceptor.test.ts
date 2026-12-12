import { createLogRuntime } from '../../utils/logRuntime';
import { MemoryStorageAdapter } from '../../utils/StorageAdapter';
import {
  resetInterceptors,
  startFetch,
  startXMLHttpRequest,
} from '../../utils/httpInterceptor';
import { _resetNetworkForTesting, createNetworkFeature } from '../../features/network';
import type { FeatureContext } from '../../types/feature';
import { setUrlRewriter } from '../../utils/urlRewriter';

const testCtx = (): FeatureContext => ({
  owner: Symbol('network-test'),
  signal: new AbortController().signal,
  isCurrent: () => true,
  setStatus() {},
});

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

async function flushNetworkLog() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('httpInterceptor XMLHttpRequest capture', () => {
  let originalXMLHttpRequest: typeof globalThis.XMLHttpRequest | undefined;
  let originalFetch: typeof globalThis.fetch | undefined;

  beforeEach(() => {
    originalXMLHttpRequest = globalThis.XMLHttpRequest;
    originalFetch = globalThis.fetch;
    FakeXMLHttpRequest.latest = undefined;
    FakeXMLHttpRequest.handler = undefined;
    globalThis.XMLHttpRequest = FakeXMLHttpRequest as unknown as typeof XMLHttpRequest;
  });

  afterEach(() => {
    resetInterceptors();
    setUrlRewriter(null);
    if (originalXMLHttpRequest) {
      globalThis.XMLHttpRequest = originalXMLHttpRequest;
    } else {
      delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    }
    if (originalFetch) {
      globalThis.fetch = originalFetch;
    } else {
      delete (globalThis as { fetch?: unknown }).fetch;
    }
  });

  it('captures XMLHttpRequest request and JSON response data', async () => {
    const emit = jest.fn();
    startXMLHttpRequest(emit);

    FakeXMLHttpRequest.handler = (xhr) => {
      xhr.respond({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: '{"ok":true}',
      });
    };

    const xhr = new XMLHttpRequest();
    xhr.open('POST', 'https://api.example.com/items');
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.send('{"name":"demo"}');

    await flushNetworkLog();

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({
      request: {
        url: 'https://api.example.com/items',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"name":"demo"}',
      },
      response: {
        status: 200,
        headers: { 'content-type': 'application/json' },
        data: { ok: true },
        success: true,
      },
    });
  });

  it('network dispose leaves the environment rewriter active', () => {
    setUrlRewriter((url) => url.replace('prod', 'dev'));
    const feature = createNetworkFeature(undefined, testRuntime());
    feature.start(testCtx());
    feature.dispose();
    const xhr = new FakeXMLHttpRequest();
    xhr.open('GET', 'https://prod.test/items');
    xhr.send();
    expect(xhr.url).toBe('https://dev.test/items');
  });

  it('excludes string and stateful RegExp URLs consistently on repeated requests', () => {
    const pattern = /health/g;
    pattern.lastIndex = 2;
    const feature = createNetworkFeature({
      excludeUrls: ['/private', pattern],
    }, testRuntime());
    feature.start(testCtx());
    FakeXMLHttpRequest.handler = (xhr) => xhr.respond({ status: 200, body: 'ok' });
    ['/health', '/health', '/private', '/public'].forEach((path) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', `https://api.test${path}`);
      xhr.send();
    });
    expect(feature.getSnapshot().map((entry) => entry.request.url)).toEqual([
      'https://api.test/public',
    ]);
    expect(pattern.lastIndex).toBe(2);
    feature.dispose();
  });

  it('delivers each request once to each mounted network feature', () => {
    const first = createNetworkFeature(undefined, testRuntime());
    const second = createNetworkFeature(undefined, testRuntime());
    first.start(testCtx());
    second.start(testCtx());
    FakeXMLHttpRequest.handler = (xhr) => xhr.respond({ status: 200, body: 'ok' });
    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'https://api.test/items');
    xhr.send();
    expect(first.getSnapshot()).toHaveLength(1);
    expect(second.getSnapshot()).toHaveLength(1);
    first.dispose();
    second.dispose();
  });

  it('uses XMLHttpRequest as the default network capture path', async () => {
    const feature = createNetworkFeature(undefined, testRuntime());
    const fetchMock = jest.fn();
    globalThis.fetch = fetchMock;

    feature.start(testCtx());

    FakeXMLHttpRequest.handler = (xhr) => {
      xhr.respond({
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: 'ok',
      });
    };

    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'https://api.example.com/default');
    xhr.send();

    await flushNetworkLog();

    expect(feature.getSnapshot()).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();

    feature.dispose();
  });
});

describe('httpInterceptor global fetch capture', () => {
  let originalFetch: typeof globalThis.fetch | undefined;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    resetInterceptors();
    setUrlRewriter(null);
    if (originalFetch) {
      globalThis.fetch = originalFetch;
    }
  });

  it('captures fetch calls that never reach XMLHttpRequest', async () => {
    const emit = jest.fn();
    const original = jest.fn(async () =>
      new Response('{"ok":true}', {
        status: 201,
        statusText: 'Created',
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = original as unknown as typeof fetch;
    const stop = startFetch(emit);

    const response = await fetch('https://api.example.com/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"name":"demo"}',
    });

    expect(await response.json()).toEqual({ ok: true });
    await flushNetworkLog();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({
      request: {
        url: 'https://api.example.com/items',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"name":"demo"}',
      },
      response: {
        status: 201,
        statusText: 'Created',
        data: { ok: true },
        success: true,
      },
    });
    stop();
    expect(globalThis.fetch).toBe(original);
  });

  it('records a failed fetch and rethrows', async () => {
    const emit = jest.fn();
    globalThis.fetch = jest.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    startFetch(emit);

    await expect(fetch('https://api.example.com/down')).rejects.toThrow('offline');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({
      request: { url: 'https://api.example.com/down', method: 'GET' },
      error: 'offline',
    });
  });

  it('does not read event-stream bodies', async () => {
    const emit = jest.fn();
    globalThis.fetch = jest.fn(async () =>
      new Response('data: hi', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    ) as unknown as typeof fetch;
    startFetch(emit);

    await fetch('https://api.example.com/stream');
    await flushNetworkLog();

    expect(emit.mock.calls[0][0].response.data).toBeUndefined();
  });

  it('logs an XHR-backed fetch once', async () => {
    const previousXMLHttpRequest = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = FakeXMLHttpRequest as unknown as typeof XMLHttpRequest;
    const feature = createNetworkFeature(undefined, testRuntime());
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', String(input));
      xhr.send();
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    }) as typeof fetch;
    FakeXMLHttpRequest.handler = (xhr) => xhr.respond({ status: 200, body: 'ok' });
    feature.start(testCtx());

    const response = await fetch('https://api.example.com/via-xhr');
    expect(await response.text()).toBe('ok');
    await flushNetworkLog();

    expect(feature.getSnapshot()).toHaveLength(1);
    expect(feature.getSnapshot()[0]?.request.url).toBe('https://api.example.com/via-xhr');
    feature.dispose();
    globalThis.XMLHttpRequest = previousXMLHttpRequest;
  });

  it('keeps an unrelated same-URL XHR while a fetch is pending', async () => {
    const previousXMLHttpRequest = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = FakeXMLHttpRequest as unknown as typeof XMLHttpRequest;
    let finish!: (response: Response) => void;
    globalThis.fetch = (() => new Promise<Response>((resolve) => { finish = resolve; })) as typeof fetch;
    const emit = jest.fn();
    startXMLHttpRequest(emit);
    startFetch(emit);

    const pending = fetch('https://api.example.com/shared');
    const xhr = new XMLHttpRequest() as unknown as FakeXMLHttpRequest;
    xhr.open('GET', 'https://api.example.com/shared');
    xhr.send();
    xhr.respond({ status: 200, body: 'xhr' });

    expect(emit.mock.calls.map(([entry]) => entry.request.url)).toEqual([
      'https://api.example.com/shared',
    ]);
    finish(new Response('fetch'));
    await pending;
    await flushNetworkLog();
    expect(emit).toHaveBeenCalledTimes(2);
    globalThis.XMLHttpRequest = previousXMLHttpRequest;
  });

  it('captures a Request body without consuming the original Request', async () => {
    globalThis.fetch = (async () => new Response('ok')) as typeof fetch;
    const emit = jest.fn();
    startFetch(emit);
    const request = new Request('https://api.example.com/request', {
      method: 'POST',
      body: '{"hello":"world"}',
    });

    await fetch(request);
    expect(await request.text()).toBe('{"hello":"world"}');
    await flushNetworkLog();

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0].request.body).toBe('{"hello":"world"}');
  });

  it.each([
    [null, '{"hello":"world"}'],
    [undefined, '{"hello":"world"}'],
    ['', undefined],
    ['replacement', 'replacement'],
  ])('records the actual Request body with init body %s', async (body, expected) => {
    let transportedBody: string | undefined;
    globalThis.fetch = (async (input, init) => {
      transportedBody = await new Request(input instanceof Request ? input : String(input), init).text();
      return new Response('ok');
    }) as typeof fetch;
    let captured!: (entry: { request: { body?: unknown } }) => void;
    const entryPromise = new Promise<{ request: { body?: unknown } }>((resolve) => {
      captured = resolve;
    });
    startFetch(captured);
    const request = new Request('https://api.example.com/request', {
      method: 'POST',
      body: '{"hello":"world"}',
    });

    await fetch(request, { body });
    const entry = await entryPromise;

    expect(transportedBody).toBe(expected ?? '');
    expect(entry.request.body).toBe(expected);
  });

  it('records a rejected Request body while preserving the original error', async () => {
    const failure = new Error('offline');
    globalThis.fetch = (async () => { throw failure; }) as typeof fetch;
    let captured!: (entry: { request: { body?: unknown }; error?: string }) => void;
    const entryPromise = new Promise<{ request: { body?: unknown }; error?: string }>((resolve) => {
      captured = resolve;
    });
    startFetch(captured);
    const request = new Request('https://api.example.com/request', {
      method: 'POST',
      body: '{"hello":"world"}',
    });

    await expect(fetch(request)).rejects.toBe(failure);
    const entry = await entryPromise;

    expect(entry.request.body).toBe('{"hello":"world"}');
    expect(entry.error).toBe('offline');
  });

  it('does not send a late fetch result to a remounted collector', async () => {
    let finish!: (response: Response) => void;
    globalThis.fetch = (() => new Promise<Response>((resolve) => { finish = resolve; })) as typeof fetch;
    const first = jest.fn();
    const stopFirst = startFetch(first);
    const pending = fetch('https://api.example.com/old-session');
    stopFirst();
    const second = jest.fn();
    startFetch(second);

    finish(new Response('ok'));
    await pending;
    await flushNetworkLog();

    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
  });

  it('does not send a late fetch rejection to a remounted collector', async () => {
    let fail!: (error: Error) => void;
    globalThis.fetch = (() => new Promise<Response>((_, reject) => { fail = reject; })) as typeof fetch;
    const first = jest.fn();
    const stopFirst = startFetch(first);
    const pending = fetch('https://api.example.com/old-session');
    stopFirst();
    const second = jest.fn();
    startFetch(second);

    fail(new Error('late failure'));
    await expect(pending).rejects.toThrow('late failure');
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
  });

  it('keeps one fetch record with actual XHR metadata until the fetch response resolves', async () => {
    const previousXMLHttpRequest = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = FakeXMLHttpRequest as unknown as typeof XMLHttpRequest;
    let xhr!: FakeXMLHttpRequest;
    let finish!: (response: Response) => void;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      xhr = new XMLHttpRequest() as unknown as FakeXMLHttpRequest;
      xhr.open('GET', String(input));
      xhr.send();
      return new Promise<Response>((resolve) => { finish = resolve; });
    }) as typeof fetch;
    const emit = jest.fn();
    startXMLHttpRequest(emit);
    startFetch(emit);
    FakeXMLHttpRequest.handler = (request) => { xhr = request; };

    const pending = fetch('https://api.example.com/async-xhr');
    expect(emit).not.toHaveBeenCalled();
    xhr.respond({ status: 200, body: 'xhr body', responseType: 'blob' });
    expect(emit).not.toHaveBeenCalled();
    finish(new Response('fetch body', {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    }));
    await pending;
    await flushNetworkLog();

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({
      request: { url: 'https://api.example.com/async-xhr' },
      response: { data: 'fetch body' },
    });
    globalThis.XMLHttpRequest = previousXMLHttpRequest;
  });

  it('records an XHR-backed fetch rejection once and rethrows it', async () => {
    const previousXMLHttpRequest = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = FakeXMLHttpRequest as unknown as typeof XMLHttpRequest;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const xhr = new XMLHttpRequest() as unknown as FakeXMLHttpRequest;
      xhr.open('GET', String(input));
      xhr.send();
      return Promise.reject(new Error('offline'));
    }) as typeof fetch;
    const emit = jest.fn();
    startXMLHttpRequest(emit);
    startFetch(emit);

    await expect(fetch('https://api.example.com/xhr-error')).rejects.toThrow('offline');
    await flushNetworkLog();

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({
      request: { url: 'https://api.example.com/xhr-error' },
      error: 'offline',
    });
    globalThis.XMLHttpRequest = previousXMLHttpRequest;
  });

  it('uses the rewritten URL for an XHR-backed fetch without double-rewriting', async () => {
    const previousXMLHttpRequest = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = FakeXMLHttpRequest as unknown as typeof XMLHttpRequest;
    setUrlRewriter((url) => url.replace('prod.example.com', 'dev.example.com'));
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const xhr = new XMLHttpRequest() as unknown as FakeXMLHttpRequest;
      xhr.open('GET', String(input));
      xhr.send();
      xhr.respond({ status: 200, body: 'ok' });
      return new Response('ok');
    }) as typeof fetch;
    const emit = jest.fn();
    startXMLHttpRequest(emit);
    startFetch(emit);
    FakeXMLHttpRequest.handler = (xhr) => xhr.respond({ status: 200, body: 'ok' });

    await fetch('https://prod.example.com/items');
    await flushNetworkLog();

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0].request.url).toBe('https://dev.example.com/items');
    globalThis.XMLHttpRequest = previousXMLHttpRequest;
  });

  it('keeps symbolicate requests filtered when fetch uses XHR', async () => {
    const previousXMLHttpRequest = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = FakeXMLHttpRequest as unknown as typeof XMLHttpRequest;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const xhr = new XMLHttpRequest() as unknown as FakeXMLHttpRequest;
      xhr.open('POST', String(input));
      xhr.send('{}');
      xhr.respond({ status: 200, body: '{}' });
      return new Response('{}');
    }) as typeof fetch;
    const emit = jest.fn();
    startXMLHttpRequest(emit);
    startFetch(emit);

    await fetch('https://api.example.com/symbolicate');
    await flushNetworkLog();

    expect(emit).not.toHaveBeenCalled();
    globalThis.XMLHttpRequest = previousXMLHttpRequest;
  });

  it('isolates a throwing fetch collector from other collectors', async () => {
    globalThis.fetch = (async () => new Response('ok')) as typeof fetch;
    const good = jest.fn();
    startFetch(() => { throw new Error('consumer'); });
    startFetch(good);

    await fetch('https://api.example.com/items');
    await flushNetworkLog();

    expect(good).toHaveBeenCalledTimes(1);
  });
});

describe('NetworkFeature start and dispose', () => {
  afterEach(() => {
    _resetNetworkForTesting();
  });

  it('captures requests via XHR without axiosInstance', () => {
    const feature = createNetworkFeature(undefined, testRuntime());
    feature.start(testCtx());

    expect(feature.getSnapshot()).toHaveLength(0);

    feature.dispose();
  });
});

function testRuntime() {
  return createLogRuntime({
    history: { enabled: false, maxSessions: 5 },
    logDisk: new MemoryStorageAdapter(),
    preferenceDisk: new MemoryStorageAdapter(),
  });
}
