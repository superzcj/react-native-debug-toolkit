import type { NetworkLogEntry } from '../types/logs';

export type NetworkLogPayload = Omit<NetworkLogEntry, 'id'>;

export interface XhrRecord {
  readonly url: string;
  readonly method: string;
  readonly status: number;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly requestBody?: unknown;
  readonly responseBody?: unknown;
  readonly requestHeaders?: Record<string, string>;
  readonly responseHeaders?: Record<string, string>;
  readonly statusText?: string;
  readonly error?: string;
}

interface XMLHttpRequestLike {
  readyState: number;
  DONE?: number;
  status: number;
  statusText?: string;
  responseHeaders?: Record<string, string> | null;
  responseType?: string;
  response?: unknown;
  responseText?: string;
  responseURL?: string;
  open(method: string, url: string, ...args: unknown[]): void;
  send(body?: unknown): void;
  setRequestHeader(header: string, value: string): void;
  getAllResponseHeaders?(): string | null;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

type XMLHttpRequestConstructorLike = new () => XMLHttpRequestLike;

type XhrCollector = { owner: symbol; emit: (record: XhrRecord) => void };
type Rewriter = { rewrite: (url: string) => string };
type FetchEmit = (entry: NetworkLogPayload) => void;
type FetchCollector = { emit: FetchEmit; excluded?: (url: string) => boolean };
type FetchCollectorSnapshot = readonly [symbol, FetchCollector];

type FetchRequest = {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: unknown;
};

type FetchDescription = {
  request: FetchRequest;
  requestBody?: Promise<string | undefined>;
};

type FetchCapture = {
  started: number;
  request: FetchRequest;
  requestBody?: Promise<string | undefined>;
  collectors: FetchCollectorSnapshot[];
  xhrRequest?: FetchRequest;
};

interface InvocationContext {
  readonly ignored?: boolean;
  readonly alreadyRewritten?: boolean;
  readonly capture?: FetchCapture;
}

const BODY_LIMIT = 100_000;
const SYMBOLICATE_RE = /\/symbolicate(?:\?|$)/;

const xhrCollectors = new Map<symbol, XhrCollector>();
const fetchCollectors = new Map<symbol, FetchCollector>();
const rewriters = new Map<symbol, Rewriter>();
const ignoredPredicates = new Map<symbol, (url: string) => boolean>();
const activeReleases = new Set<() => void>();

let uninstallXhr: (() => void) | undefined;
let patchedXhrOpen: XMLHttpRequestLike['open'] | undefined;
let restoreFetch: (() => void) | undefined;
let patchedFetchFn: typeof fetch | undefined;
let activeInvocationContext: InvocationContext | undefined;

function safeRead<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function clipText(text: string): string {
  return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text;
}

export function normalizeIgnoredEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    return `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return trimmed;
  }
}

export function matchesIgnoredEndpoint(url: string, normalizedEndpoint: string): boolean {
  if (!url || !normalizedEndpoint) return false;
  if (url === normalizedEndpoint) return true;
  if (!url.startsWith(normalizedEndpoint)) return false;
  const boundary = url[normalizedEndpoint.length];
  return boundary === '/' || boundary === '?' || boundary === '#';
}

export function acquireIgnoredEndpoints(
  owner: symbol,
  predicate: (url: string) => boolean,
): () => void {
  ignoredPredicates.set(owner, predicate);
  return () => {
    if (ignoredPredicates.get(owner) === predicate) {
      ignoredPredicates.delete(owner);
    }
  };
}

export function isHttpUrlIgnored(url: string): boolean {
  if (!url) return false;
  if (SYMBOLICATE_RE.test(url)) return true;
  for (const predicate of ignoredPredicates.values()) {
    if (safeRead(() => predicate(url)) === true) {
      return true;
    }
  }
  return false;
}

/**
 * Standard XHR-backed fetch polyfills (such as React Native's whatwg-fetch) invoke
 * `xhr.open` and `xhr.send` synchronously inside the Promise executor before returning.
 * Scoping context strictly to the synchronous invocation frame prevents unrelated
 * concurrent XHRs to the same URL on later ticks from being misattributed to fetch.
 */
function withInvocationContext<T>(context: InvocationContext, invoke: () => T): T {
  const previous = activeInvocationContext;
  activeInvocationContext = context;
  try {
    return invoke();
  } finally {
    activeInvocationContext = previous;
  }
}

function getActiveRewriter(): Rewriter | undefined {
  return rewriters.values().next().value;
}

function parseBody(body: unknown): unknown {
  if (typeof body !== 'string') return body;
  if (!body) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

function parseRawHeaders(rawHeaders: string | null | undefined): Record<string, string> | undefined {
  if (!rawHeaders) return undefined;
  const headers: Record<string, string> = {};
  rawHeaders
    .trim()
    .split(/[\r\n]+/)
    .forEach((line) => {
      const separatorIndex = line.indexOf(':');
      if (separatorIndex <= 0) return;
      const key = line.slice(0, separatorIndex).trim();
      const value = line.slice(separatorIndex + 1).trim();
      if (key) headers[key] = value;
    });
  return Object.keys(headers).length > 0 ? Object.freeze(headers) : undefined;
}

function getXhrResponseHeaders(xhr: XMLHttpRequestLike): Record<string, string> | undefined {
  const parsedHeaders = parseRawHeaders(safeRead(() => xhr.getAllResponseHeaders?.()));
  if (parsedHeaders) return parsedHeaders;
  const headers = xhr.responseHeaders;
  if (!headers) return undefined;
  return Object.keys(headers).length > 0 ? Object.freeze({ ...headers }) : undefined;
}

function ensureXhrInstalled(): void {
  if (xhrCollectors.size === 0 && rewriters.size === 0) return;
  const Xhr = (globalThis as { XMLHttpRequest?: XMLHttpRequestConstructorLike }).XMLHttpRequest;
  if (!Xhr) return;
  const prototype: XMLHttpRequestLike = Xhr.prototype;
  if (uninstallXhr && prototype.open === patchedXhrOpen) return;
  uninstallXhr?.();

  const originalOpen = prototype.open;
  const originalSend = prototype.send;
  const originalSetHeader = prototype.setRequestHeader;
  type RequestState = {
    url: string;
    method: string;
    headers: Record<string, string>;
    collectors: XhrCollector[];
    capture?: FetchCapture;
    dispose?: () => void;
  };
  const requests = new WeakMap<XMLHttpRequestLike, RequestState>();

  const openWrapper: XMLHttpRequestLike['open'] = function (method, url, ...args) {
    requests.get(this)?.dispose?.();
    requests.delete(this);
    const rawUrl = typeof url === 'string' ? url : String(url ?? '');

    // Step 1: Ignore bypass (skip both URL rewrite and network capture).
    if (activeInvocationContext?.ignored || isHttpUrlIgnored(rawUrl)) {
      return originalOpen.call(this, method, url, ...args);
    }

    // Step 2: Rewrite URL only when rewrittenUrl !== originalUrl.
    const rewriter = activeInvocationContext?.alreadyRewritten ? undefined : getActiveRewriter();
    const candidate = rewriter ? safeRead(() => rewriter.rewrite(rawUrl)) ?? rawUrl : rawUrl;
    const rewritten = candidate !== rawUrl;
    const effectiveUrl = rewritten ? candidate : rawUrl;

    // Step 3: Arm XHR network capture if collectors are active and rewritten URL is not ignored.
    if (xhrCollectors.size > 0 && !(rewritten && isHttpUrlIgnored(effectiveUrl))) {
      requests.set(this, {
        url: effectiveUrl,
        method: (method || 'GET').toUpperCase(),
        headers: {},
        collectors: [...xhrCollectors.values()],
        capture: activeInvocationContext?.capture,
      });
    }
    return originalOpen.call(this, method, rewritten ? effectiveUrl : url, ...args);
  };

  const setHeaderWrapper: XMLHttpRequestLike['setRequestHeader'] = function (header, value) {
    const state = requests.get(this);
    if (state) state.headers[header] = value;
    return originalSetHeader.call(this, header, value);
  };

  const sendWrapper: XMLHttpRequestLike['send'] = function (body) {
    const state = requests.get(this);
    if (!state || !state.collectors.some((item) => xhrCollectors.get(item.owner) === item)) {
      return originalSend.call(this, body);
    }
    const frozenRequestHeaders = Object.keys(state.headers).length
      ? Object.freeze({ ...state.headers })
      : undefined;
    if (state.capture) {
      state.capture.xhrRequest = {
        url: state.url,
        method: state.method,
        headers: frozenRequestHeaders,
        body,
      };
    }
    const startedAt = Date.now();
    let completed = false;
    let error: string | undefined;
    const onError = () => { error = 'Network Error'; };
    const onTimeout = () => { error = 'Timeout'; };
    const onAbort = () => { error = 'Aborted'; };
    const dispose = () => {
      this.removeEventListener('error', onError);
      this.removeEventListener('timeout', onTimeout);
      this.removeEventListener('abort', onAbort);
      this.removeEventListener('loadend', complete);
    };
    const complete = () => {
      if (completed) return;
      completed = true;
      dispose();
      requests.delete(this);
      const active = state.collectors.filter((item) => xhrCollectors.get(item.owner) === item);
      if (!active.length || (state.capture && hasActiveFetchCollector(state.capture))) {
        return;
      }
      const text = safeRead(() => this.responseText);
      const record: XhrRecord = Object.freeze({
        url: state.url,
        method: state.method,
        status: this.status,
        startedAt,
        durationMs: Date.now() - startedAt,
        requestBody: body,
        responseBody: typeof text === 'string' && text ? clipText(text) : safeRead(() => this.response),
        requestHeaders: frozenRequestHeaders,
        responseHeaders: getXhrResponseHeaders(this),
        statusText: this.statusText,
        error,
      });
      for (const item of active) {
        if (xhrCollectors.get(item.owner) !== item) continue;
        try {
          item.emit(record);
        } catch {
          /* Never interrupt transport. */
        }
      }
    };
    state.dispose = dispose;
    this.addEventListener('error', onError);
    this.addEventListener('timeout', onTimeout);
    this.addEventListener('abort', onAbort);
    this.addEventListener('loadend', complete);
    try {
      return originalSend.call(this, body);
    } catch (cause) {
      dispose();
      requests.delete(this);
      throw cause;
    }
  };

  prototype.open = openWrapper;
  prototype.setRequestHeader = setHeaderWrapper;
  prototype.send = sendWrapper;
  patchedXhrOpen = openWrapper;
  uninstallXhr = () => {
    if (prototype.open === openWrapper) prototype.open = originalOpen;
    if (prototype.setRequestHeader === setHeaderWrapper) prototype.setRequestHeader = originalSetHeader;
    if (prototype.send === sendWrapper) prototype.send = originalSend;
    patchedXhrOpen = undefined;
    uninstallXhr = undefined;
  };
}

function headersToRecord(headers: unknown): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const record: Record<string, string> = {};
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((value: string, key: string) => {
      record[key] = value;
    });
  } else if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) {
        record[String(pair[0])] = String(pair[1]);
      }
    }
  } else {
    for (const [key, value] of Object.entries(headers)) {
      if (value != null) record[key] = String(value);
    }
  }
  return Object.keys(record).length > 0 ? record : undefined;
}

function contentTypeFromHeaders(headers: Record<string, string> | undefined): string {
  if (!headers) return '';
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'content-type');
  return entry?.[1] ?? '';
}

function shouldReadBody(contentType: string): boolean {
  if (!contentType) return true;
  if (
    contentType.includes('event-stream') ||
    contentType.includes('octet-stream') ||
    contentType.startsWith('image/') ||
    contentType.includes('multipart/')
  ) {
    return false;
  }
  return (
    contentType.includes('json') ||
    contentType.includes('text') ||
    contentType.includes('javascript') ||
    contentType.includes('xml')
  );
}

function getPolyfillBody(request: Request): BodyInit | undefined {
  const internal = request as unknown as { _bodyInit?: BodyInit; _bodyText?: string };
  return internal._bodyInit !== undefined ? internal._bodyInit : internal._bodyText;
}

function readRequestBody(
  request: Request,
  headers: Record<string, string> | undefined,
): Promise<string | undefined> | undefined {
  const polyfillBody = getPolyfillBody(request);
  if (
    request.bodyUsed ||
    (request.body == null && polyfillBody == null) ||
    !shouldReadBody(contentTypeFromHeaders(headers))
  ) {
    return undefined;
  }
  try {
    return request.clone().text().then((text) => text || undefined).catch(() => undefined);
  } catch {
    return typeof polyfillBody === 'string' && polyfillBody
      ? Promise.resolve(polyfillBody)
      : undefined;
  }
}

function describeFetch(url: string, request: Request | null, init?: RequestInit): FetchDescription {
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  const canCarryBody = method !== 'GET' && method !== 'HEAD';
  // Per WHATWG Fetch Request constructor, only non-null `init.body` replaces `request`'s body.
  const hasBodyOverride = init?.body != null;
  const headers = headersToRecord(init?.headers ?? request?.headers);
  const body = canCarryBody && hasBodyOverride && typeof init?.body === 'string' && init.body
    ? init.body
    : undefined;
  return {
    request: { url, method, headers, body },
    requestBody: canCarryBody && !hasBodyOverride && request ? readRequestBody(request, headers) : undefined,
  };
}

function rewriteFetchRequest(
  request: Request,
  rewrittenUrl: string,
  init?: RequestInit,
): Request | null {
  if (request.bodyUsed) return null;
  try {
    const method = init?.method ?? request.method ?? 'GET';
    const upperMethod = method.toUpperCase();
    const canCarryBody = upperMethod !== 'GET' && upperMethod !== 'HEAD';
    const hasInitBodyOverride = init?.body != null;
    const hasStreamBody = request.body != null;
    const body = !canCarryBody || hasInitBodyOverride
      ? undefined
      : hasStreamBody
        ? request.clone().body
        : getPolyfillBody(request);
    const nextInit: RequestInit & { duplex?: 'half' } = {
      method,
      headers: request.headers,
      ...(request.credentials ? { credentials: request.credentials } : {}),
      ...(request.mode && request.mode !== 'navigate' ? { mode: request.mode } : {}),
      ...(request.cache ? { cache: request.cache } : {}),
      ...(request.redirect ? { redirect: request.redirect } : {}),
      ...(request.referrer ? { referrer: request.referrer } : {}),
      ...(request.referrerPolicy ? { referrerPolicy: request.referrerPolicy } : {}),
      ...(request.integrity ? { integrity: request.integrity } : {}),
      ...(typeof request.keepalive === 'boolean' ? { keepalive: request.keepalive } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(hasStreamBody && body !== undefined ? { duplex: 'half' } : {}),
    };
    return new Request(rewrittenUrl, nextInit);
  } catch {
    return null;
  }
}

async function readResponseData(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!shouldReadBody(contentType)) return undefined;
  const text = await response.clone().text();
  if (!text) return undefined;
  return parseBody(clipText(text));
}

function hasActiveFetchCollector(capture: FetchCapture): boolean {
  return capture.collectors.some(([owner, collector]) => fetchCollectors.get(owner) === collector);
}

function emitFetchEntry(capture: FetchCapture, entry: NetworkLogPayload): void {
  for (const [owner, collector] of capture.collectors) {
    if (fetchCollectors.get(owner) !== collector) continue;
    try {
      collector.emit(entry);
    } catch {
      /* Never interrupt transport or duplicate an entry after an observer error. */
    }
  }
}

function requestForFetch(capture: FetchCapture, body = capture.request.body): FetchRequest {
  return capture.xhrRequest ?? { ...capture.request, body };
}

function emitFetchResponse(capture: FetchCapture, response: Response, data?: unknown): void {
  const emit = (body = capture.request.body) => {
    emitFetchEntry(capture, {
      timestamp: capture.started,
      duration: Date.now() - capture.started,
      request: requestForFetch(capture, body),
      response: {
        status: response.status,
        statusText: response.statusText,
        headers: headersToRecord(response.headers),
        data,
        success: response.ok,
      },
    });
  };
  if (capture.xhrRequest || !capture.requestBody) {
    emit();
    return;
  }
  capture.requestBody.then(emit, () => emit(undefined));
}

function emitFetchError(capture: FetchCapture, message: string): void {
  const emit = (body = capture.request.body) => {
    emitFetchEntry(capture, {
      timestamp: capture.started,
      duration: Date.now() - capture.started,
      request: requestForFetch(capture, body),
      error: message,
    });
  };
  if (capture.xhrRequest || !capture.requestBody) {
    emit();
    return;
  }
  capture.requestBody.then(emit, () => emit(undefined));
}

function ensureFetchInstalled(): void {
  if ((fetchCollectors.size === 0 && rewriters.size === 0) || typeof globalThis.fetch !== 'function') {
    return;
  }
  if (restoreFetch && globalThis.fetch === patchedFetchFn) {
    return;
  }
  restoreFetch?.();

  const original = globalThis.fetch;
  const patched = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    const originalUrl = request?.url ?? String(input);

    // Step 1: Ignore bypass (skip both URL rewrite and network capture).
    if (isHttpUrlIgnored(originalUrl)) {
      return withInvocationContext({ ignored: true }, () =>
        Reflect.apply(original, globalThis, [input, init]),
      );
    }

    // Step 2: Safe URL rewrite (only when rewrittenUrl !== originalUrl; skip if Request.bodyUsed).
    let effectiveInput: RequestInfo | URL = input;
    let effectiveUrl = originalUrl;
    let alreadyRewritten = false;
    const rewriter = getActiveRewriter();
    if (rewriter) {
      const candidate = safeRead(() => rewriter.rewrite(originalUrl)) ?? originalUrl;
      if (candidate !== originalUrl) {
        if (request) {
          const rewrittenReq = rewriteFetchRequest(request, candidate, init);
          if (rewrittenReq) {
            effectiveInput = rewrittenReq;
            effectiveUrl = candidate;
            alreadyRewritten = true;
          }
        } else {
          effectiveInput = candidate;
          effectiveUrl = candidate;
          alreadyRewritten = true;
        }
      }
    }

    // Re-check ignore after rewrite in case a rewriter mapped onto an ignored endpoint.
    if (alreadyRewritten && isHttpUrlIgnored(effectiveUrl)) {
      return withInvocationContext({ ignored: true, alreadyRewritten: true }, () =>
        Reflect.apply(original, globalThis, [effectiveInput, init]),
      );
    }

    // Step 3: Network capture notification with XHR-polyfill deduplication.
    const collectors = [...fetchCollectors].filter(([, collector]) => !collector.excluded?.(effectiveUrl));
    if (!collectors.length) {
      return alreadyRewritten
        ? withInvocationContext({ alreadyRewritten: true }, () =>
            Reflect.apply(original, globalThis, [effectiveInput, init]),
          )
        : Reflect.apply(original, globalThis, [effectiveInput, init]);
    }

    const effectiveRequest = typeof Request !== 'undefined' && effectiveInput instanceof Request
      ? effectiveInput
      : request;
    const description = describeFetch(effectiveUrl, effectiveRequest, init);
    const capture: FetchCapture = {
      started: Date.now(),
      request: description.request,
      requestBody: description.requestBody,
      collectors,
    };
    try {
      const response = await withInvocationContext({ alreadyRewritten, capture }, () =>
        Reflect.apply(original, globalThis, [effectiveInput, init]),
      );
      readResponseData(response).then(
        (data) => emitFetchResponse(capture, response, data),
        () => emitFetchResponse(capture, response),
      );
      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Network Error';
      emitFetchError(capture, message);
      throw error;
    }
  }) as typeof fetch;

  globalThis.fetch = patched;
  patchedFetchFn = patched;
  restoreFetch = () => {
    if (globalThis.fetch === patched) {
      globalThis.fetch = original;
    }
    patchedFetchFn = undefined;
    restoreFetch = undefined;
  };
}

function releaseIfUnused(): void {
  if (xhrCollectors.size === 0 && rewriters.size === 0) {
    uninstallXhr?.();
  }
  if (fetchCollectors.size === 0 && rewriters.size === 0) {
    restoreFetch?.();
  }
}

export function acquireCollector(owner: symbol, emit: (record: XhrRecord) => void): () => void {
  const registration = { owner, emit };
  xhrCollectors.set(owner, registration);
  ensureXhrInstalled();
  return () => {
    if (xhrCollectors.get(owner) === registration) {
      xhrCollectors.delete(owner);
    }
    releaseIfUnused();
  };
}

export function acquireRewriter(owner: symbol, rewrite: (url: string) => string): () => void {
  if (rewriters.size && !rewriters.has(owner)) {
    throw new Error('An HTTP URL rewriter is already registered by another owner');
  }
  const registration = { rewrite };
  rewriters.set(owner, registration);
  ensureXhrInstalled();
  ensureFetchInstalled();
  return () => {
    if (rewriters.get(owner) === registration) {
      rewriters.delete(owner);
    }
    releaseIfUnused();
  };
}

export function startXMLHttpRequest(
  emit: (entry: NetworkLogPayload) => void,
  excluded?: (url: string) => boolean,
): () => void {
  const release = acquireCollector(Symbol('network-xhr'), (record) => {
    if (excluded?.(record.url) || isHttpUrlIgnored(record.url)) {
      return;
    }
    emit({
      timestamp: record.startedAt,
      duration: record.durationMs,
      request: {
        url: record.url,
        method: record.method,
        headers: record.requestHeaders,
        body: record.requestBody,
      },
      response: {
        status: record.status,
        statusText: record.statusText,
        headers: record.responseHeaders,
        data: parseBody(record.responseBody),
        success: record.status >= 200 && record.status < 300,
      },
      error: record.error,
    });
  });
  const stop = () => {
    release();
    activeReleases.delete(stop);
  };
  activeReleases.add(stop);
  return stop;
}

export function startFetch(emit: FetchEmit, excluded?: (url: string) => boolean): () => void {
  const owner = Symbol('network-fetch');
  const collector = { emit, excluded };
  fetchCollectors.set(owner, collector);
  ensureFetchInstalled();
  const stop = () => {
    if (fetchCollectors.get(owner) === collector) {
      fetchCollectors.delete(owner);
    }
    activeReleases.delete(stop);
    releaseIfUnused();
  };
  activeReleases.add(stop);
  return stop;
}

export function resetInterceptors(): void {
  [...activeReleases].forEach((release) => release());
}
