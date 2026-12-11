import { AppState, type AppStateStatus, Platform } from 'react-native';
import type { FeatureDataProvider } from '../types';
import type { LogChannelDescriptor } from '../types/logChannel';
import type { ConsoleLogEntry } from '../types/logs';
import { utf8ByteLength } from './deviceReport';
import {
  acquireIgnoredEndpoints,
  matchesIgnoredEndpoint,
  normalizeIgnoredEndpoint,
} from './httpInterceptor';
import { HUB_DEFAULT_PORT, HUB_PROTOCOL_VERSION } from './HubEndpointResolver';
import { getNativeAppInfo } from './nativeBridge';

// ---- Protocol Constants ----

const PROTOCOL_VERSION = HUB_PROTOCOL_VERSION;
const API_PREFIX = '/api/v1';
const DEFAULT_PORT = HUB_DEFAULT_PORT;
const HEARTBEAT_INTERVAL_MS = 15 * 1000;
const MAX_BATCH_EVENTS = 200;
const MAX_BATCH_BYTES = 256 * 1024;
const MAX_BUFFER_EVENTS = 4096;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_EVENT_WIRE_BYTES = 60 * 1024;

export const HUB_PROTOCOL_CONSTANTS = Object.freeze({
  PROTOCOL_VERSION,
  API_PREFIX,
  DEFAULT_PORT,
  HEARTBEAT_INTERVAL_MS,
  MAX_BATCH_EVENTS,
  MAX_BATCH_BYTES,
  MAX_EVENT_WIRE_BYTES,
});
const FLUSH_INTERVAL_MS = 50;
const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_BASE_MS = 1000;
const MAX_RETRY_DELAY_MS = 30000;

const APP_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function isDevRuntime(): boolean {
  return typeof __DEV__ !== 'undefined' ? __DEV__ : false;
}

// ---- Types ----

export type HubConnectionState =
  | 'connecting'
  | 'connected'
  | 'paused'
  | 'retrying'
  | 'hub_unreachable'
  | 'hub_not_ready'
  | 'storage_full'
  | 'protocol_mismatch'
  | 'invalid_config'
  | 'session_error';

export interface HubConfig {
  appId: string;
  endpoint?: string | null;
}

export interface HubSessionInfo {
  sessionId: string;
  deviceId: string;
}

export interface HubStatus {
  state: HubConnectionState;
  session: HubSessionInfo | null;
  error?: string;
  queued: number;
  dropped: number;
  numbered: number;
}

type FetchLike = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: unknown;
}) => Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> }>;

type AbortControllerCtor = new () => { signal: unknown; abort: () => void };

// ---- Severity Helpers ----

const SEVERITIES = ['debug', 'info', 'warn', 'error', 'fatal'] as const;

function normalizeSeverity(value: string): string {
  const lower = value?.toLowerCase?.() || 'info';
  return (SEVERITIES as readonly string[]).includes(lower) ? lower : 'info';
}

function normalizeEventTimestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Date.now();
  }
  const timestamp = Math.trunc(value);
  return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : Date.now();
}

// ---- Endpoint Validation ----

export function normalizeHubEndpoint(value: string): string | null {
  if (!value || typeof value !== 'string') return null;
  let trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return null;

  if (!/^https?:\/\//i.test(trimmed)) {
    if (/^[\d.]+$/.test(trimmed) || /^[a-zA-Z][\w.-]*$/.test(trimmed)) {
      trimmed = `http://${trimmed}:${DEFAULT_PORT}`;
    } else if (/^[\d.]+:\d+$/.test(trimmed) || /^[a-zA-Z][\w.-]*:\d+$/.test(trimmed)) {
      trimmed = `http://${trimmed}`;
    } else {
      return null;
    }
  }

  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:') return null;
    if (!url.hostname) return null;
    if (url.username || url.password) return null;
    if (url.pathname !== '/' && url.pathname !== '') return null;
    if (url.search || url.hash) return null;
    const port = url.port || String(DEFAULT_PORT);
    return `http://${url.hostname}:${port}`;
  } catch {
    return null;
  }
}

export function isValidAppId(value: string): boolean {
  return typeof value === 'string' && value !== '.' && value !== '..' && APP_ID_RE.test(value);
}

// ---- UUID Generation ----

function generateUUIDv4(): string {
  try {
    return (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.() ?? fallbackUUID();
  } catch {
    return fallbackUUID();
  }
}

function fallbackUUID(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

// ---- HubClient ----


export interface HubClientOptions {
  fetch?: FetchLike;
  AbortController?: AbortControllerCtor;
  featureProvider: FeatureDataProvider;
}

interface PendingEvent {
  json: string;
  bytes: number;
  copy?: { finish(error?: string): void };
}

interface Batch {
  first: number;
  count: number;
  body: string;
  bytes: number;
  copy?: PendingEvent['copy'];
}

interface UploadOnce {
  promise: Promise<void>;
  remaining: number;
  gap: Map<string, number>;
}

export function isHubForeground(): boolean {
  return AppState.currentState === 'active';
}

export class HubClient {
  private _debugBuild: boolean | undefined;
  private _generation = 0;
  private _requests = new Set<() => void>();
  private _statusListeners = new Set<(status: HubStatus) => void>();
  private _endpointListeners = new Set<() => void>();
  private _config: HubConfig | null = null;
  private _runtimeEndpoint: string | null = null;
  private _discoveredEndpoint: string | null = null;
  private _sessionId: string | null = null;
  private _session: HubSessionInfo | null = null;
  private _device: Record<string, unknown> | null = null;
  private _state: HubConnectionState = 'invalid_config';
  private _lastError: string | undefined;
  private _syncPaused = false;
  private _accepting = true;
  private _hasConnected = false;
  private _foreground = false;
  private _active = false;

  private _pending: Array<PendingEvent | undefined> = [];
  private _head = 0;
  private _pendingBytes = 0;
  private _gap = new Map<string, number>();
  private _inFlight: Batch | null = null;
  private _ackThrough = 0;
  private _once: UploadOnce | null = null;

  private _statusTimer: ReturnType<typeof setTimeout> | undefined;
  private _flushTimer: ReturnType<typeof setTimeout> | undefined;
  private _heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private _retryTimer: ReturnType<typeof setTimeout> | undefined;
  private _retryAttempt = 0;
  private _opening: Promise<void> | null = null;
  private _sending: Promise<boolean> | null = null;
  private _appStateSubscription: (() => void) | undefined;
  private _onStatusChange?: (status: HubStatus) => void;
  private _published?: HubStatus;
  private readonly _ignoreOwner = Symbol('hub-client');
  private readonly _ignoredEndpoints = new Set<string>();
  private _releaseIgnored: (() => void) | undefined;

  constructor(private readonly options: HubClientOptions) {}

  private _syncIgnoredEndpoints(): void {
    this._ignoredEndpoints.clear();
    for (const candidate of [this._config?.endpoint, this._runtimeEndpoint, this._discoveredEndpoint]) {
      if (candidate) {
        const normalized = normalizeIgnoredEndpoint(candidate);
        if (normalized) this._ignoredEndpoints.add(normalized);
      }
    }
    if (this._ignoredEndpoints.size === 0) {
      this._releaseIgnored?.();
      this._releaseIgnored = undefined;
      return;
    }
    if (!this._releaseIgnored) {
      this._releaseIgnored = acquireIgnoredEndpoints(this._ignoreOwner, (url) => {
        for (const ep of this._ignoredEndpoints) {
          if (matchesIgnoredEndpoint(url, ep)) return true;
        }
        return false;
      });
    }
  }

  private _notifyEndpoint(): void {
    for (const listener of this._endpointListeners) {
      try { listener(); } catch { /* Isolated observer. */ }
    }
  }

  setDebugBuild(value: boolean): void { this._debugBuild = value; }

  configure(config: HubConfig): void {
    const oldEndpoint = this.getEffectiveEndpoint();
    if (this._config || this._hasConnected) this.disconnect();
    const endpoint = config.endpoint ? normalizeHubEndpoint(config.endpoint) : null;
    this._config = isValidAppId(config.appId) && (!config.endpoint || endpoint) ? { appId: config.appId, endpoint } : null;
    this._runtimeEndpoint = null;
    this._discoveredEndpoint = null;
    this._lastError = undefined;
    this._accepting = !!this._config;
    if (!this._accepting) this._clearPending();
    this._syncIgnoredEndpoints();
    this._syncPaused = !(this._debugBuild ?? isDevRuntime());
    this._state = !this._config ? 'invalid_config' : this._syncPaused ? 'paused' : 'connecting';
    this._emitStatus();
    if (oldEndpoint !== this.getEffectiveEndpoint()) this._notifyEndpoint();
  }

  setRuntimeEndpoint(value: string): void {
    const endpoint = normalizeHubEndpoint(value);
    if (!endpoint) return;
    const old = this.getEffectiveEndpoint();
    this._runtimeEndpoint = endpoint;
    this._syncIgnoredEndpoints();
    this._endpointChanged(old);
    this._notifyEndpoint();
  }

  clearRuntimeEndpoint(): void {
    const old = this.getEffectiveEndpoint();
    this._runtimeEndpoint = null;
    this._syncIgnoredEndpoints();
    this._endpointChanged(old);
    this._notifyEndpoint();
  }

  setDiscoveredEndpoint(value: string | null): void {
    const old = this.getEffectiveEndpoint();
    this._discoveredEndpoint = value ? normalizeHubEndpoint(value) : null;
    this._syncIgnoredEndpoints();
    this._endpointChanged(old);
    if (old !== this.getEffectiveEndpoint()) this._notifyEndpoint();
  }

  private _endpointChanged(old: string | null): void {
    const endpoint = this.getEffectiveEndpoint();
    if (old === endpoint && this._state !== 'protocol_mismatch') return;
    this._lastError = undefined;
    if (this._hasConnected && old !== endpoint) this._clearPending();
    if (this._active && endpoint) {
      this._newSession();
      return;
    }
    this._invalidateRequests();
    this._inFlight = this._session = this._sessionId = null;
    this._ackThrough = 0;
    this._state = !this._config ? 'invalid_config' : this._syncPaused ? 'paused' : 'hub_unreachable';
    this._emitStatus();
  }

  getRuntimeEndpoint(): string | null { return this._runtimeEndpoint; }
  getConfiguredEndpoint(): string | null { return this._config?.endpoint || null; }
  getEffectiveEndpoint(): string | null {
    return this._runtimeEndpoint || this._config?.endpoint || this._discoveredEndpoint;
  }

  subscribeStatus(listener: (status: HubStatus) => void): () => void {
    this._statusListeners.add(listener);
    return () => { this._statusListeners.delete(listener); };
  }

  subscribeEndpoint(listener: () => void): () => void {
    this._endpointListeners.add(listener);
    return () => { this._endpointListeners.delete(listener); };
  }

  markDiscoveryFailed(attempted: string[], incompatible?: string[]): void {
    if (this._state === 'session_error' || this._session) return;
    if (incompatible?.length) {
      this._state = 'protocol_mismatch';
      this._lastError = `Hub protocol mismatch at ${incompatible.join(', ')} (expected protocol v${PROTOCOL_VERSION}). Restart 'debug-toolkit hub dev'.`;
      this._emitStatus();
      return;
    }
    this._state = 'hub_unreachable';
    this._lastError = attempted.length
      ? 'No compatible Hub found. Tried: ' + attempted.join(', ')
      : 'No Hub candidates available';
    this._emitStatus();
  }

  markDiscoverySucceeded(): void {
    if (!this._session && (this._state === 'hub_unreachable' || this._state === 'protocol_mismatch')) {
      this._lastError = undefined;
      if (this._state === 'protocol_mismatch') {
        this._state = !this._config ? 'invalid_config' : this._syncPaused ? 'paused' : 'connecting';
        if (this._active && !this._syncPaused) {
          void this._openSession();
          return;
        }
      }
      this._emitStatus();
    }
  }

  setOnStatusChange(fn: ((status: HubStatus) => void) | undefined): void { this._onStatusChange = fn; }

  connect(options?: { live?: boolean }): void {
    if (this._active || !this._config || !this.getEffectiveEndpoint()) return;
    this._syncIgnoredEndpoints();
    this._syncPaused = !(options?.live ?? this._debugBuild ?? isDevRuntime());
    this._accepting = this._active = this._hasConnected = true;
    this._foreground = isHubForeground();
    const sub = AppState.addEventListener('change', this._handleAppState);
    this._appStateSubscription = () => sub.remove();
    this._newSession();
  }

  disconnect(): void {
    this._accepting = this._active = false;
    this._invalidateRequests();
    this._clearPending();
    this._appStateSubscription?.();
    this._appStateSubscription = undefined;
    this._syncIgnoredEndpoints();
    this._session = this._sessionId = null;
    this._inFlight = null;
    this._state = 'invalid_config';
    this._lastError = undefined;
    this._emitStatus();
  }

  dispose(): void {
    this._config = null;
    this._runtimeEndpoint = this._discoveredEndpoint = null;
    this.disconnect();
    this._ignoredEndpoints.clear();
    this._releaseIgnored?.();
    this._releaseIgnored = undefined;
  }

  isActive(): boolean { return this._active; }

  getStatus(): HubStatus {
    return { state: this._state, session: this._session, error: this._lastError,
      queued: this._count + (this._inFlight?.count ?? 0),
      dropped: [...this._gap.values(), ...this._once?.gap.values() ?? []].reduce((sum, n) => sum + n, 0),
      numbered: this._inFlight?.count ?? 0 };
  }

  private get _count(): number { return this._pending.length - this._head; }

  pauseSync(): void {
    this._syncPaused = true;
    clearTimeout(this._flushTimer);
    this._flushTimer = undefined;
    if (this._state !== 'session_error' && this._state !== 'storage_full' && this._state !== 'protocol_mismatch') {
      this._state = 'paused';
    }
    this._emitStatus();
  }

  resumeSync(): void {
    if (!this._active) { this.connect({ live: true }); return; }
    this._syncPaused = false;
    this._retryManually();
  }

  private _retryManually(): void {
    if (this._state === 'session_error') return;
    clearTimeout(this._retryTimer);
    this._retryTimer = undefined;
    this._lastError = undefined;
    this._state = this._session ? this._syncPaused ? 'paused' : 'connected' : 'connecting';
    this._emitStatus();
    if (!this._session) void this._openSession();
    else if (!this._syncPaused) this._scheduleFlush(0);
  }

  isSyncPaused(): boolean { return this._syncPaused; }

  restartSession(): void {
    if (!this._active) return;
    this._inFlight?.copy?.finish('Copy delivery is unknown because its session was restarted.');
    this._newSession();
  }

  private _newSession(): void {
    this._invalidateRequests();
    this._inFlight = null;
    this._session = null;
    this._sessionId = this._active ? generateUUIDv4() : null;
    this._device = null;
    this._ackThrough = 0;
    this._retryAttempt = 0;
    this._lastError = undefined;
    this._state = 'connecting';
    this._emitStatus();
    void this._openSession();
  }

  private _encode(type: string, entry: unknown, timestamp: number, severity: string): PendingEvent {
    const json = JSON.stringify({ timestamp, type, severity, data: entry });
    // Sequence is inserted only when the batch is frozen.
    return { json: json.slice(1), bytes: utf8ByteLength(json) + 28 };
  }

  capture(type: string, entry: object): void {
    if (!this._accepting) return;
    const { timestamp, level, severity } = entry as { timestamp?: number; level?: string; severity?: string };
    const encoded = this._encode(type, entry, normalizeEventTimestamp(timestamp),
      normalizeSeverity(level || severity || 'info'));
    if (!this._fits(encoded)) {
      this._gap.set(type, (this._gap.get(type) ?? 0) + 1);
    } else {
      this._pending.push(encoded);
      this._pendingBytes += encoded.bytes;
    }
    if (!this._syncPaused) this._scheduleFlush();
    else if (this._foreground && this._statusListeners.size && this._statusTimer === undefined) {
      this._statusTimer = setTimeout(() => { this._statusTimer = undefined; this._emitStatus(); }, 250);
    }
  }

  private _fits(entry: PendingEvent): boolean {
    return entry.bytes <= MAX_EVENT_WIRE_BYTES &&
      this._count + (this._inFlight?.count ?? 0) < MAX_BUFFER_EVENTS &&
      this._pendingBytes + (this._inFlight?.bytes ?? 0) + entry.bytes <= MAX_BUFFER_BYTES;
  }

  sendCopy(text: string, label?: string, consoleEntry?: ConsoleLogEntry): Promise<'delivered' | 'unavailable'> {
    this._syncIgnoredEndpoints();
    if (!this._canSend() || !this._session || this._terminal() || this._state === 'storage_full') {
      return Promise.resolve('unavailable');
    }
    if (this._once) return Promise.reject(new Error('Wait for Upload Once to finish before copying.'));
    if (this._inFlight && this._syncPaused && !this._inFlight.copy) {
      return Promise.reject(new Error('Copy is blocked by paused unacknowledged logs. Resume or use Upload Once.'));
    }
    if (this._pending[this._head]?.copy || this._inFlight?.copy) {
      return Promise.reject(new Error('A copy is still awaiting a Hub acknowledgement.'));
    }
    const entry = consoleEntry ?? {
      id: generateUUIDv4(), timestamp: Date.now(), level: 'log', data: label ? [label, text] : [text],
    };
    const event = this._encode('console', entry, entry.timestamp, 'info');
    if (!this._fits(event)) return Promise.reject(new Error('Hub copy exceeds the event limit or the upload queue is full.'));

    return new Promise((resolve, reject) => {
      const copy = {
        finish: (error?: string) => {
          clearTimeout(timer);
          if (error) reject(new Error(error));
          else resolve('delivered');
        },
      };
      const timer = setTimeout(() => {
        const queued = this._pending[this._head] === event;
        if (queued) { this._take(); if (this._once) this._once.remaining--; }
        copy.finish(queued ? 'Copy timed out before sending.' : 'Copy timed out. Hub delivery is unknown.');
        if (!this._syncPaused) this._scheduleFlush(0);
      }, REQUEST_TIMEOUT_MS);
      event.copy = copy;
      this._pending.splice(this._head, 0, event);
      this._pendingBytes += event.bytes;
      if (!this._sending && !this._retryTimer) {
        clearTimeout(this._flushTimer);
        this._flushTimer = undefined;
        void this._send();
      }
    });
  }

  syncNow(): Promise<void> {
    this._syncIgnoredEndpoints();
    if (this._once) return this._once.promise;
    if (!this._active) this.connect({ live: !this._syncPaused });
    const generation = this._generation;
    const gap = this._gap;
    this._gap = new Map();
    clearTimeout(this._flushTimer);
    clearTimeout(this._retryTimer);
    this._flushTimer = this._retryTimer = undefined;
    const once: UploadOnce = { remaining: this._count, gap, promise: Promise.resolve().then(async () => {
      if (generation !== this._generation) throw new Error('Hub connection changed during Upload Once.');
      this._retryManually();
      await this._openSession();
      while (this._current(generation) && this._session && !this._terminal()) {
        if (!this._sending && !this._inFlight && !once.remaining && !once.gap.size) return;
        if (!await this._send()) break;
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
      throw new Error(this._lastError || 'Upload Once stopped before the frozen queue was acknowledged.');
    }).finally(() => {
      if (this._once !== once) return;
      this._once = null;
      for (const [key, count] of once.gap) this._gap.set(key, (this._gap.get(key) ?? 0) + count);
      if (this._syncPaused) {
        if (this._state === 'retrying' || this._state === 'hub_not_ready') this._state = 'paused';
      } else {
        this._scheduleFlush(0);
      }
      this._emitStatus();
    }) };
    this._once = once;
    return once.promise;
  }

  private _take(): void {
    this._pendingBytes -= this._pending[this._head]!.bytes;
    this._pending[this._head++] = undefined;
    if (this._head >= 256 && this._head * 2 >= this._pending.length) {
      this._pending = this._pending.slice(this._head);
      this._head = 0;
    }
  }

  private _batch(): Batch | null {
    const first = this._ackThrough + 1;
    const prefix = '{"firstSequence":' + first + ',"events":[';
    const pieces: string[] = [];
    let bytes = prefix.length + 2;
    const once = this._once;
    const gap = once?.gap ?? this._gap;
    const copy = this._pending[this._head]?.copy;
    const canSendLogs = !!once || !this._syncPaused;
    const count = copy ? 1 : canSendLogs ? Math.min(once?.remaining ?? this._count, this._count, MAX_BATCH_EVENTS) : 0;

    const add = (event: PendingEvent) => {
      const sequence = String(first + pieces.length);
      const eventBytes = event.bytes - 16 + sequence.length;
      if (bytes + eventBytes + (pieces.length ? 1 : 0) > MAX_BATCH_BYTES) return false;
      bytes += eventBytes + (pieces.length ? 1 : 0);
      pieces.push('{"sequence":' + sequence + ',' + event.json);
      return true;
    };

    for (let i = 0; i < count; i++) {
      if (!add(this._pending[this._head]!)) break;
      this._take();
      if (once) once.remaining--;
    }
    if (!copy && canSendLogs && gap.size && pieces.length < MAX_BATCH_EVENTS) {
      const dropped = [...gap.values()].reduce((sum, count) => sum + count, 0);
      if (add(this._encode('gap', { dropped, byType: Object.fromEntries(gap), stage: 'hub-buffer' }, Date.now(), 'warn'))) gap.clear();
    }
    return pieces.length ? { first, count: pieces.length, body: prefix + pieces.join(',') + ']}', bytes, copy } : null;
  }

  private _scheduleFlush(delay = FLUSH_INTERVAL_MS): void {
    if (!this._canSend() || !this._session || this._terminal() || this._state === 'storage_full'
      || this._retryTimer || this._once) return;
    if (this._syncPaused && !(this._inFlight ? this._inFlight.copy : this._pending[this._head]?.copy)) return;
    if (!this._count && !this._gap.size && !this._inFlight) return;
    if (this._flushTimer !== undefined) {
      if (delay) return;
      clearTimeout(this._flushTimer);
    }
    this._flushTimer = setTimeout(() => {
      this._flushTimer = undefined;
      if (this._sending) return;
      void this._send();
    }, delay);
  }

  private _send(): Promise<boolean> {
    if (this._sending) return this._sending;
    const generation = this._generation;
    const sending = this._sendBatch(generation).finally(() => {
      if (!this._current(generation)) return;
      this._sending = null;
      if (this._count || this._gap.size || this._inFlight) this._scheduleFlush(0);
      this._emitStatus();
    });
    this._sending = sending;
    return sending;
  }

  private async _sendBatch(generation: number): Promise<boolean> {
    const url = this._sessionUrl();
    if (!url || !this._canSend() || !this._session || this._terminal()) return false;
    const batch = this._inFlight ?? this._batch();
    if (!batch || this._syncPaused && !this._once && !batch.copy) return false;
    this._inFlight = batch;
    const response = await this._post(url + '/events', batch.body);
    if (!this._current(generation)) return false;
    const last = batch.first + batch.count - 1;
    const ack = response?.data?.ackThrough;
    const rejected = response?.data?.rejected;
    if (response?.ok && response.data?.ok === true && ack === last &&
        Array.isArray(rejected) && rejected.every(item => item && Number.isSafeInteger(item.sequence)
          && item.sequence >= batch.first && item.sequence <= last && typeof item.reason === 'string')) {
      this._ackThrough = last;
      this._inFlight = null;
      this._retryAttempt = 0;
      this._lastError = undefined;
      this._state = this._syncPaused ? 'paused' : 'connected';
      batch.copy?.finish(rejected.length ? 'Hub rejected the copy: ' + rejected[0].reason : undefined);
      return true;
    }
    const message = 'Hub batch ' + (response?.status && !response.ok ? 'failed (HTTP ' + response.status + ').' : 'was not acknowledged.');
    this._handleFailure(response?.status, message);
    if (batch.copy && response && [400, 404, 409, 410, 413, 426, 507].includes(response.status)) {
      batch.copy.finish(message);
    }
    return false;
  }

  private _openSession(): Promise<void> {
    if (this._opening) return this._opening;
    if (this._session || !this._canSend() || !this._sessionUrl() || this._terminal() || this._state === 'storage_full') {
      return Promise.resolve();
    }
    const opening = this._openSessionInternal(this._generation).finally(() => {
      if (this._opening === opening) this._opening = null;
    });
    this._opening = opening;
    return opening;
  }

  private async _openSessionInternal(generation: number): Promise<void> {
    const url = this._sessionUrl()!;
    const device = this._device ?? {
      ...await this._getDeviceInfo(),
      logChannels: this.options.featureProvider.features.filter(feature => feature.name.startsWith('channel.'))
        .map(feature => (feature as { channelDescriptor?: LogChannelDescriptor }).channelDescriptor
          ?? { id: feature.name, title: feature.label }),
    };
    if (!this._current(generation) || !this._canSend()) return;
    this._device = device;
    const response = await this._post(url.slice(0, url.lastIndexOf('/')), JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      sessionId: this._sessionId, startedAt: Date.now(), clientAckThrough: this._ackThrough, device,
    }));
    if (!this._current(generation)) return;
    const data = response?.data;
    if (!response?.ok || !data?.ok || typeof data.sessionId !== 'string' || typeof data.deviceId !== 'string') {
      this._handleFailure(response?.status, 'Hub session could not be opened.');
      return;
    }
    const upper = this._inFlight ? this._inFlight.first + this._inFlight.count - 1 : this._ackThrough;
    if (typeof data.ackThrough !== 'number' || !Number.isSafeInteger(data.ackThrough)
      || data.ackThrough < this._ackThrough || data.ackThrough > upper) {
      this._handleFailure(409, 'Hub session acknowledgement does not match the phone. Start a new session.');
      return;
    }
    // The open response cannot confirm whether an in-flight copy was rejected.
    this._session = { sessionId: data.sessionId, deviceId: data.deviceId };
    this._retryAttempt = 0;
    this._lastError = undefined;
    this._state = this._syncPaused ? 'paused' : 'connected';
    this._emitStatus();
    this._startHeartbeat();
    this._scheduleFlush();
  }

  private _startHeartbeat(): void {
    if (!this._canSend() || !this._session || this._heartbeatTimer !== undefined) return;
    this._heartbeatTimer = setInterval(() => { void this._sendHeartbeat(); }, HEARTBEAT_INTERVAL_MS);
  }

  private async _sendHeartbeat(): Promise<void> {
    const generation = this._generation;
    const url = this._sessionUrl();
    if (!url || !this._session || !this._canSend() || this._terminal()) return;
    const response = await this._post(url + '/heartbeat', JSON.stringify({
      syncState: this._syncPaused ? 'paused' : 'live', clientAckThrough: this._ackThrough,
    }));
    if (this._current(generation) && (response?.status === 404 || response?.status === 410)) {
      this._handleFailure(response.status, 'Hub session no longer exists. Start a new session.');
    }
  }

  private _terminal(): boolean { return this._state === 'session_error' || this._state === 'protocol_mismatch'; }

  private _handleFailure(status: number | undefined, message: string): void {
    this._lastError = message;
    if (status === 426 || status && [400, 404, 409, 410, 413].includes(status)) {
      this._state = status === 426 ? 'protocol_mismatch' : 'session_error';
      this._invalidateRequests();
    } else if (status === 507) {
      this._state = 'storage_full';
    } else {
      this._state = status === 503 ? 'hub_not_ready' : 'retrying';
      if (!this._once && this._canSend() && this._retryTimer === undefined) {
        this._retryTimer = setTimeout(() => {
          this._retryTimer = undefined;
          if (!this._session) void this._openSession();
          else this._scheduleFlush(0);
        }, Math.min(RETRY_BASE_MS * 2 ** this._retryAttempt++, MAX_RETRY_DELAY_MS));
      }
    }
    this._emitStatus();
  }

  private _sessionUrl(): string | null {
    const endpoint = this.getEffectiveEndpoint();
    return endpoint && this._config && this._sessionId
      ? endpoint + API_PREFIX + '/apps/' + encodeURIComponent(this._config.appId) + '/sessions/' + this._sessionId : null;
  }

  private _handleAppState = (state: AppStateStatus): void => {
    this._foreground = state === 'active';
    if (!this._foreground) {
      this._invalidateRequests();
      return;
    }
    this._emitStatus();
    if (this._terminal() || this._state === 'storage_full') return;
    if (!this._session) void this._openSession();
    else {
      this._startHeartbeat();
      void this._sendHeartbeat();
      this._scheduleFlush(0);
    }
  };

  private _canSend(): boolean { return this._active && this._foreground && isHubForeground(); }
  private _current(generation: number): boolean { return this._canSend() && generation === this._generation; }

  private async _post(url: string, body: string): Promise<{ ok: boolean; status: number; data?: Record<string, unknown> } | null> {
    const fetchImpl = this.options.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
    if (!fetchImpl || !this._canSend()) return null;
    const Controller = this.options.AbortController ?? (globalThis as unknown as { AbortController?: AbortControllerCtor }).AbortController;
    const controller = Controller ? new Controller() : undefined;
    let cancel!: () => void;
    const cancelled = new Promise<null>(resolve => {
      cancel = () => { clearTimeout(timer); controller?.abort(); resolve(null); };
    });
    const timer = setTimeout(cancel, REQUEST_TIMEOUT_MS);
    this._requests.add(cancel);
    try {
      return await Promise.race([cancelled, (async () => {
        if (!this._canSend()) return null;
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache' },
          body, signal: controller?.signal,
        });
        const data = await response.json?.().catch(() => undefined) as Record<string, unknown> | undefined;
        return { ok: response.ok, status: response.status, data };
      })()]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      this._requests.delete(cancel);
    }
  }

  private async _getDeviceInfo(): Promise<Record<string, string>> {
    const native = await getNativeAppInfo();
    return {
      platform: Platform.OS, osVersion: String(Platform.Version || ''),
      manufacturer: '', model: '', appVersion: '', buildNumber: '', nativeApplicationId: '',
      ...Object.fromEntries(Object.entries(native ?? {}).filter(([, value]) => typeof value === 'string')),
    };
  }

  private _emitStatus(): void {
    const next = this.getStatus();
    const old = this._published;
    if (old && next.state === old.state && next.session === old.session && next.error === old.error
      && next.queued === old.queued && next.dropped === old.dropped && next.numbered === old.numbered) return;
    this._published = next;
    try { this._onStatusChange?.(next); } catch { /* Isolated observer. */ }
    for (const listener of this._statusListeners) {
      try { listener(next); } catch { /* Isolated observer. */ }
    }
  }

  private _invalidateRequests(): void {
    this._generation++;
    if (this._once) {
      for (const [key, count] of this._once.gap) this._gap.set(key, (this._gap.get(key) ?? 0) + count);
      this._once = null;
    }
    clearTimeout(this._statusTimer);
    this._statusTimer = undefined;
    clearTimeout(this._flushTimer);
    clearTimeout(this._retryTimer);
    clearInterval(this._heartbeatTimer);
    this._flushTimer = this._retryTimer = this._heartbeatTimer = undefined;
    this._requests.forEach(cancel => cancel());
    this._requests.clear();
    this._opening = this._sending = null;
  }

  private _clearPending(): void {
    this._pending[this._head]?.copy?.finish('Copy was cancelled before sending.');
    this._inFlight?.copy?.finish('Copy delivery is unknown because the connection changed.');
    this._pending = [];
    this._head = this._pendingBytes = 0;
    this._once?.gap.clear();
    this._gap = new Map();
  }

  _resetForTesting(): void {
    this.dispose();
    this._debugBuild = undefined;
    this._accepting = true;
    this._hasConnected = false;
  }
}
