import { AppState, type AppStateStatus, Platform } from 'react-native';
import type { FeatureDataProvider } from '../types';
import type { ConsoleLogEntry } from '../types/logs';
import { addToBlacklist } from '../features/network';
import { safeStringify } from './safeStringify';
import { normalizeHubValue } from './hubCanonical';
import { getNativeAppInfo } from '../features/devConnect/nativeDevConnect';

// ---- Protocol Constants ----

const PROTOCOL_VERSION = 1;
const CANONICAL_VERSION = 1;
const API_PREFIX = '/api/v1';
const DEFAULT_PORT = 3800;
const HEARTBEAT_INTERVAL_MS = 15 * 1000;
const MAX_BATCH_EVENTS = 50;
const MAX_BATCH_BYTES = 512 * 1024;
const MAX_BUFFER_EVENTS = 500;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_WIRE_BYTES = 60 * 1024;
const FLUSH_INTERVAL_MS = 1000;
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
  | 'invalid_config';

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
}

type FetchLike = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: unknown;
}) => Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> }>;

type AbortControllerLike = { signal: unknown; abort: () => void };
type AbortControllerCtor = new () => AbortControllerLike;

// ---- Pending Event ----

interface EventDelivery {
  complete(result: 'delivered' | 'unavailable'): void;
  fail(message: string): void;
}

type FlushMode = 'live' | 'once' | 'copy';

interface PendingEvent {
  timestamp: number;
  type: string;
  severity: string;
  data: unknown;
  estimatedBytes: number;
  deliveries?: EventDelivery[];
}

interface InFlightEvent {
  sequence: number;
  timestamp: number;
  type: string;
  severity: string;
  data: unknown;
  wireBytes: number;
  deliveries?: EventDelivery[];
}

// ---- Severity Helpers ----

const SEVERITIES = ['debug', 'info', 'warn', 'error', 'fatal'] as const;

function normalizeSeverity(value: string): string {
  const lower = value?.toLowerCase?.() || 'info';
  return (SEVERITIES as readonly string[]).includes(lower) ? lower : 'info';
}

function severityPriority(severity: string): number {
  const idx = SEVERITIES.indexOf(severity as typeof SEVERITIES[number]);
  return idx >= 0 ? idx : 1;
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
  return typeof value === 'string' && APP_ID_RE.test(value);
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
  private _state: HubConnectionState = 'invalid_config';
  private _lastError: string | undefined;
  private _syncPaused = false;

  // Send buffer
  private _pending: PendingEvent[] = [];
  private _replay: Array<Omit<PendingEvent, 'estimatedBytes'>> = [];
  private _inFlight: InFlightEvent[] = [];
  private _nextSequence = 1;
  private _ackThrough = 0;
  private _pendingBytes = 0;
  private _inFlightBytes = 0;
  private _overflowCount = 0;
  private _overflowByType: Record<string, number> = {};
  private _deliveries = new Set<EventDelivery>();

  // Timers
  private _flushTimer: ReturnType<typeof setTimeout> | null = null;
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _retryTimer: ReturnType<typeof setTimeout> | null = null;
  private _retryAttempt = 0;
  private _openSessionPromise: Promise<void> | null = null;

  // Flags
  private _sending = false;
  private _active = false;
  private _appStateSubscription: (() => void) | null = null;

  // Feature tracking
  private _featureProvider: FeatureDataProvider;
  private _featureUnsubscribes: Array<() => void> = [];
  private _lastFeatureIds: Map<string, Set<string | number>> = new Map();
  private _dirtyFeatures: Set<string> = new Set();

  // Listeners
  private _onStatusChange?: (status: HubStatus) => void;
  private _fetch: FetchLike | undefined;
  private _AbortController: AbortControllerCtor | undefined;

  constructor(options: HubClientOptions) {
    this._featureProvider = options.featureProvider;
    this._fetch = options.fetch;
    this._AbortController = options.AbortController;
  }

  // ---- Configuration ----

  setDebugBuild(value: boolean): void { this._debugBuild = value; }

  private _isDebugBuild(): boolean { return this._debugBuild ?? isDevRuntime(); }

  configure(config: HubConfig): void {
    this.disconnect();
    this._config = null;
    this._runtimeEndpoint = null;
    this._discoveredEndpoint = null;
    this._lastError = undefined;
    if (!isValidAppId(config.appId)) {
      this._state = 'invalid_config';
      this._emitStatus();
      return;
    }

    const hasEndpoint = typeof config.endpoint === 'string' && config.endpoint.trim().length > 0;
    const endpoint = hasEndpoint ? normalizeHubEndpoint(config.endpoint as string) : null;
    if (hasEndpoint && !endpoint) {
      this._state = 'invalid_config';
      this._emitStatus();
      return;
    }

    this._config = { appId: config.appId, endpoint };
    this._discoveredEndpoint = null;
    this._runtimeEndpoint = null;
    if (endpoint) {
      addToBlacklist(endpoint);
    }
    this._syncPaused = !this._isDebugBuild();
    this._state = this._syncPaused ? 'paused' : 'connecting';
    this._emitStatus();
  }

  setRuntimeEndpoint(value: string): void {
    const normalized = normalizeHubEndpoint(value);
    if (!normalized) return;

    const oldEndpoint = this.getEffectiveEndpoint();
    this._runtimeEndpoint = normalized;
    this._lastError = undefined;
    addToBlacklist(normalized);

    if (oldEndpoint && oldEndpoint !== normalized && this._active) {
      // Endpoint changed: flush old, create new session
      this._flushAndSwitchEndpoint();
    }
    this._endpointListeners.forEach(listener => listener());
    this._emitStatus();
  }

  clearRuntimeEndpoint(): void {
    const oldEndpoint = this.getEffectiveEndpoint();
    this._runtimeEndpoint = null;
    this._lastError = undefined;
    const newEndpoint = this.getEffectiveEndpoint();

    if (oldEndpoint && oldEndpoint !== newEndpoint && this._active) {
      this._flushAndSwitchEndpoint();
    }
    this._endpointListeners.forEach(listener => listener());
    this._emitStatus();
  }

  setDiscoveredEndpoint(value: string | null): void {
    const normalized = value ? normalizeHubEndpoint(value) : null;
    const oldEndpoint = this.getEffectiveEndpoint();
    this._discoveredEndpoint = normalized;
    if (normalized) {
      this._lastError = undefined;
      addToBlacklist(normalized);
    }

    if (this.getEffectiveEndpoint() !== oldEndpoint && this._active) {
      this._flushAndSwitchEndpoint();
    } else if (!normalized && oldEndpoint && !this._runtimeEndpoint && this._active) {
      // Discovery cleared while active: keep using previous session until reconnect.
    }
    this._emitStatus();
  }

  getRuntimeEndpoint(): string | null {
    return this._runtimeEndpoint;
  }

  getConfiguredEndpoint(): string | null {
    return this._config?.endpoint || null;
  }

  getEffectiveEndpoint(): string | null {
    return this._runtimeEndpoint || this._config?.endpoint || this._discoveredEndpoint || null;
  }

  subscribeStatus(listener: (status: HubStatus) => void): () => void {
    this._statusListeners.add(listener);
    return () => { this._statusListeners.delete(listener); };
  }

  subscribeEndpoint(listener: () => void): () => void {
    this._endpointListeners.add(listener);
    return () => { this._endpointListeners.delete(listener); };
  }

  markDiscoveryFailed(attempted: string[]): void {
    this._discoveredEndpoint = null;
    this._state = 'hub_unreachable';
    this._lastError = attempted.length > 0
      ? `No compatible Hub found. Tried: ${attempted.join(', ')}`
      : 'No Hub candidates available';
    this._emitStatus();
  }

  markDiscoverySucceeded(): void {
    this._lastError = undefined;
    this._emitStatus();
  }

  setOnStatusChange(fn: ((status: HubStatus) => void) | undefined): void {
    this._onStatusChange = fn;
  }

  // ---- Connection ----

  connect(options?: { live?: boolean }): void {
    if (this._active) {
      if (!this._session && !this._retryTimer) { this._openSession(); }
      return;
    }

    const endpoint = this.getEffectiveEndpoint();
    const appId = this._config?.appId;
    if (!endpoint || !appId) {
      this._state = 'invalid_config';
      this._emitStatus();
      return;
    }

    const live = options?.live ?? this._isDebugBuild();
    this._lastError = undefined;
    this._syncPaused = !live;

    this._active = true;
    this._generation++;
    this._sessionId = generateUUIDv4();
    this._nextSequence = 1;
    this._ackThrough = 0;
    this._pending = [];
    this._replay = [];
    this._inFlight = [];
    this._pendingBytes = 0;
    this._inFlightBytes = 0;
    this._overflowCount = 0;
    this._overflowByType = {};
    this._retryAttempt = 0;

    // Subscribe to features
    for (const feature of this._featureProvider.features) {
      if (!feature.subscribe) continue;
      const unsub = feature.subscribe(() => this._onFeatureChange(feature.name));
      this._featureUnsubscribes.push(unsub);
    }

    // App state
    this._appStateSubscription = AppState.addEventListener(
      'change',
      (state) => this._handleAppState(state),
    ).remove;

    this._state = 'connecting';
    this._emitStatus();
    this._openSession();
  }

  disconnect(): void {
    this._active = false;
    this._invalidateRequests();
    this._clearTimers();
    this._featureUnsubscribes.forEach(fn => fn());
    this._featureUnsubscribes = [];
    this._appStateSubscription?.();
    this._appStateSubscription = null;
    this._session = null;
    this._sessionId = null;
    this._pending = [];
    this._replay = [];
    this._inFlight = [];
    this._pendingBytes = 0;
    this._inFlightBytes = 0;
    this._lastFeatureIds.clear();
    this._dirtyFeatures.clear();
    this._state = 'invalid_config';
    this._emitStatus();
  }

  isActive(): boolean { return this._active; }

  getStatus(): HubStatus {
    return {
      state: this._state,
      session: this._session,
      error: this._lastError,
    };
  }

  // ---- Sync Controls ----

  pauseSync(): void {
    this._syncPaused = true;
    this._state = 'paused';
    this._emitStatus();
  }

  resumeSync(): void {
    if (!this._active) {
      this.connect({ live: true });
      return;
    }
    this._syncPaused = false;
    if (this._session) {
      this._state = 'connected';
      this._scheduleFlush();
    }
    this._emitStatus();
  }

  isSyncPaused(): boolean { return this._syncPaused; }

  /** Explicit copy uses the normal event sequence and waits for its actual ACK. */
  sendCopy(text: string, label?: string, consoleEntry?: ConsoleLogEntry): Promise<'delivered' | 'unavailable'> {
    if (!this._active || !this._session) { return Promise.resolve('unavailable'); }
    const entry = consoleEntry ?? {
      id: generateUUIDv4(), timestamp: Date.now(), level: 'log', data: label ? [label, text] : [text],
    };
    return new Promise((resolve, reject) => {
      const finish = (result: 'delivered' | 'unavailable', message?: string) => {
        if (!this._deliveries.delete(delivery)) { return; }
        clearTimeout(timeout);
        if (message) { reject(new Error(message)); } else { resolve(result); }
      };
      const delivery: EventDelivery = {
        complete: result => finish(result), fail: message => finish('unavailable', message),
      };
      const timeout = setTimeout(() => delivery.fail('Copy was not acknowledged by the Hub within 10 seconds.'), 10_000);
      this._deliveries.add(delivery);
      // Console subscription observers may already have queued this exact entry.
      const existing = [...this._pending, ...this._inFlight].find(event => event.type === 'console'
        && event.data !== null && typeof event.data === 'object' && 'id' in event.data && event.data.id === entry.id);
      if (existing) { (existing.deliveries ??= []).push(delivery); }
      else if (!this._enqueueEvent({ timestamp: entry.timestamp, type: 'console', severity: 'info', data: entry, deliveries: [delivery] })) {
        delivery.fail('Copy was not acknowledged because the Hub event buffer could not accept it.');
        return;
      }
      if (consoleEntry) {
        const seen = this._lastFeatureIds.get('console') ?? new Set<string | number>();
        seen.add(consoleEntry.id);
        this._lastFeatureIds.set('console', seen);
      }
      void this._doFlush('copy');
    });
  }

  async syncNow(): Promise<void> {
    const pauseAfterSync = !this._isDebugBuild() || this._syncPaused;
    if (!this._active) {
      this.connect({ live: !pauseAfterSync });
    } else if (pauseAfterSync) {
      this.pauseSync();
    }
    const generation = this._generation;
    await this._ensureSession();
    if (!this._current(generation) || !this._session) { return; }
    if (!this._replay.length) { this._snapshotFeatures(); }
    // A one-shot flush never changes the persistent live/paused mode. Session
    // failure and its background retry therefore cannot promote it to live.
    await this._doFlush('once');
    if (!this._current(generation)) { return; }
    if (pauseAfterSync && this._state === 'connected') {
      this.pauseSync();
    }
  }

  private async _ensureSession(): Promise<void> {
    if (this._openSessionPromise) {
      await this._openSessionPromise;
      return;
    }
    if (!this._session) {
      await this._openSession();
    }
  }

  // ---- Private: Session ----

  private _openSession(): Promise<void> {
    if (this._openSessionPromise) return this._openSessionPromise;

    const opening = this._openSessionInternal();
    this._openSessionPromise = opening;
    const clearOpening = () => {
      if (this._openSessionPromise === opening) {
        this._openSessionPromise = null;
      }
    };
    opening.then(clearOpening, clearOpening);
    return opening;
  }

  private async _openSessionInternal(): Promise<void> {
    const generation = this._generation;
    const endpoint = this.getEffectiveEndpoint();
    const appId = this._config?.appId;
    if (!this._active || !endpoint || !appId || !this._sessionId) return;

    const device = await this._getDeviceInfo();
    if (!this._current(generation)) { return; }
    const body = {
      protocolVersion: PROTOCOL_VERSION,
      canonicalVersion: CANONICAL_VERSION,
      sessionId: this._sessionId,
      startedAt: Date.now(),
      clientAckThrough: this._ackThrough,
      device: { ...device, logChannels: this._featureProvider.features.filter(feature => feature.name.startsWith('channel.')).map(feature => ({id:feature.name,title:feature.label})) },
    };

    try {
      const response = await this._post(
        `${endpoint}${API_PREFIX}/apps/${encodeURIComponent(appId)}/sessions`,
        body,
      );

      if (!this._current(generation)) { return; }

      if (!response) {
        this._state = 'hub_unreachable';
        this._emitStatus();
        this._scheduleRetry();
        return;
      }

      if (response.status === 426) {
        this._state = 'protocol_mismatch';
        this._emitStatus();
        return;
      }

      if (response.status === 507) {
        this._state = 'storage_full';
        this._emitStatus();
        this._scheduleRetry();
        return;
      }

      if (response.status === 503) {
        this._state = 'hub_not_ready';
        this._emitStatus();
        this._scheduleRetry();
        return;
      }

      if (response.status === 409) {
        this._rotateSession(true);
        this._scheduleRetry();
        return;
      }

      if (!response.ok) {
        this._state = 'hub_unreachable';
        this._emitStatus();
        this._scheduleRetry();
        return;
      }

      const data = await response.json?.() as Record<string, unknown> | undefined;
      if (!this._current(generation)) { return; }
      if (!data?.ok) {
        this._state = 'hub_unreachable';
        this._emitStatus();
        this._scheduleRetry();
        return;
      }

      this._session = {
        sessionId: data.sessionId as string,
        deviceId: data.deviceId as string,
      };
      // A reopened server may still expect an already assigned in-flight
      // sequence. Retain the allocation high-water mark while replaying it.
      this._nextSequence = Math.max(this._nextSequence, (data.expectedSequence as number) || 1);
      this._ackThrough = (data.ackThrough as number) || this._ackThrough;
      this._retryAttempt = 0;
      this._lastError = undefined;

      this._state = this._syncPaused ? 'paused' : 'connected';
      this._emitStatus();
      if (!this._current(generation)) { return; }

      this._startHeartbeat();
      if (!this._syncPaused) {
        if (!this._replay.length) { this._snapshotFeatures(); }
        this._scheduleFlush();
      } else if (this._hasPendingDelivery()) {
        this._scheduleFlush();
      }
    } catch {
      if (!this._current(generation)) { return; }
      this._state = 'hub_unreachable';
      this._emitStatus();
      this._scheduleRetry();
    }
  }

  // ---- Private: Events & Buffer ----

  private _enqueueEvent(event: Omit<PendingEvent, 'estimatedBytes'>): boolean {
    const serialized = safeStringify({ timestamp: event.timestamp, type: event.type, severity: event.severity, data: event.data, sequence: 0 });
    const estimatedBytes = typeof serialized === 'string' ? serialized.length : 200;

    if (estimatedBytes > MAX_EVENT_WIRE_BYTES) {
      this._overflowCount++;
      this._overflowByType[event.type] = (this._overflowByType[event.type] || 0) + 1;
      return false;
    }

    const totalEvents = this._pending.length + this._inFlight.length;
    const totalBytes = this._pendingBytes + this._inFlightBytes;

    if (totalEvents >= MAX_BUFFER_EVENTS || totalBytes + estimatedBytes > MAX_BUFFER_BYTES) {
      this._evictPending();
      if (this._pending.length + this._inFlight.length >= MAX_BUFFER_EVENTS ||
          this._pendingBytes + this._inFlightBytes + estimatedBytes > MAX_BUFFER_BYTES) {
        this._overflowCount++;
        this._overflowByType[event.type] = (this._overflowByType[event.type] || 0) + 1;
        return false;
      }
    }

    this._pending.push({ ...event, estimatedBytes });
    this._pendingBytes += estimatedBytes;

    if (!this._syncPaused && this._session) {
      this._scheduleFlush();
    }
    return true;
  }

  private _evictPending(): void {
    // Evict lowest priority pending events (debug/info, successful network)
    const sorted = [...this._pending].sort((a, b) => {
      const pa = severityPriority(a.severity);
      const pb = severityPriority(b.severity);
      if (pa !== pb) return pa - pb;
      return a.timestamp - b.timestamp;
    });

    while (sorted.length > 0 &&
           (sorted.length + this._inFlight.length > MAX_BUFFER_EVENTS * 0.8 ||
            this._pendingBytes + this._inFlightBytes > MAX_BUFFER_BYTES * 0.8)) {
      const evicted = sorted.shift()!;
      const idx = this._pending.indexOf(evicted);
      if (idx >= 0) {
        this._pending.splice(idx, 1);
        this._pendingBytes -= evicted.estimatedBytes;
        this._overflowCount++;
        this._overflowByType[evicted.type] = (this._overflowByType[evicted.type] || 0) + 1;
        evicted.deliveries?.forEach(delivery => delivery.fail('Copy was not acknowledged because its Hub event was evicted.'));
      }
    }
  }

  private _onFeatureChange(featureName: string): void {
    this._dirtyFeatures.add(featureName);
    if (!this._syncPaused && this._session && !this._flushTimer) {
      this._scheduleFlush();
    }
  }

  private _snapshotFeatures(enqueue: (event: Omit<PendingEvent, 'estimatedBytes'>) => void = event => { this._enqueueEvent(event); }): void {
    for (const feature of this._featureProvider.features) {
      if (!feature.getSnapshot) continue;
      try {
        const snapshot = feature.getSnapshot();
        if (!Array.isArray(snapshot)) continue;

        const prevIds = this._lastFeatureIds.get(feature.name) || new Set<string | number>();
        const newEntries = snapshot.filter((entry: unknown) => {
          if (!entry || typeof entry !== 'object') return false;
          const id = (entry as Record<string, unknown>).id;
          if (typeof id !== 'string' && typeof id !== 'number') return false;
          return !prevIds.has(id);
        });

        for (const entry of newEntries) {
          const e = entry as Record<string, unknown>;
          enqueue({
            timestamp: normalizeEventTimestamp(e.timestamp),
            type: feature.name === 'state' ? 'zustand' : feature.name,
            severity: normalizeSeverity(String(e.level || e.severity || 'info')),
            data: feature.name === 'state'
              ? { ...e, storeName: e.storeId, prevState: e.before, nextState: e.after }
              : e,
          });
        }

        const allIds = new Set<string | number>();
        for (const entry of snapshot) {
          if (entry && typeof entry === 'object') {
            const id = (entry as Record<string, unknown>).id;
            if (typeof id === 'string' || typeof id === 'number') allIds.add(id);
          }
        }
        this._lastFeatureIds.set(feature.name, allIds);
      } catch { /* skip */ }
    }
    this._dirtyFeatures.clear();
  }

  // ---- Private: Flush ----

  private _isPendingDelivery(event: PendingEvent | InFlightEvent): boolean {
    return event.deliveries?.some(delivery => this._deliveries.has(delivery)) ?? false;
  }

  private _hasPendingDelivery(): boolean {
    return [...this._pending, ...this._inFlight].some(event => this._isPendingDelivery(event));
  }

  private _scheduleFlush(): void {
    if (!this._active || this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this._doFlush(this._syncPaused && this._hasPendingDelivery() ? 'copy' : 'live');
    }, FLUSH_INTERVAL_MS);
  }

  private async _doFlush(mode: FlushMode = 'live'): Promise<void> {
    const generation = this._generation;
    if (this._sending || !this._active || !this._session) return;
    if (this._syncPaused && mode === 'live') return;
    const copyOnly = this._syncPaused && mode === 'copy';
    if (copyOnly && this._inFlight.some(event => !this._isPendingDelivery(event))) {
      // Existing numbered records cannot be skipped without breaking the Hub
      // sequence. Copy does not authorize retransmitting those paused logs.
      [...this._deliveries].forEach(delivery => delivery.fail('Copy is blocked by paused unacknowledged logs. Resume log sync before retrying.'));
      return;
    }

    // Snapshot dirty features first
    if (!copyOnly && this._replay.length) {
      // Drain snapshots in batches so a full channel doesn't overflow the send buffer.
      while (this._replay.length && this._pending.length + this._inFlight.length < MAX_BATCH_EVENTS &&
          this._pendingBytes + this._inFlightBytes + MAX_EVENT_WIRE_BYTES <= MAX_BUFFER_BYTES) {
        this._enqueueEvent(this._replay.pop()!);
      }
    } else if (!copyOnly && this._dirtyFeatures.size > 0) {
      this._snapshotFeatures();
    }

    if (!copyOnly) {
      for (const [type, dropped] of Object.entries(this._overflowByType)) {
        if (!type.startsWith('channel.') || !dropped || this._pending.length + this._inFlight.length >= MAX_BUFFER_EVENTS - 1
          || this._pendingBytes + this._inFlightBytes > MAX_BUFFER_BYTES - 2048) continue;
        const recorded = this._enqueueEvent({type, timestamp:Date.now(), severity:'warn', data:{
          message:'Hub buffer overflow', summary:`Hub delivery gap: ${dropped} events dropped`,
          channelTitle:this._featureProvider.features.find(feature => feature.name === type)?.label ?? type,
          category:'sys', level:'debug', gap:{dropped,stage:'hub-buffer'},
        }});
        if (recorded) { delete this._overflowByType[type]; this._overflowCount -= dropped; }
      }
    }

    if (this._pending.length === 0 && this._inFlight.length === 0) return;

    this._sending = true;
    try {
      const batch: InFlightEvent[] = [];
      let batchBytes = 0;
      // A failed/unknown request must be sent again before assigning new
      // sequence numbers. Otherwise the server observes an irreparable gap.
      const source = this._inFlight.length > 0 ? this._inFlight : null;
      if (source) {
        for (const event of source) {
          if (batch.length >= MAX_BATCH_EVENTS || batchBytes + event.wireBytes > MAX_BATCH_BYTES) break;
          batch.push(event);
          batchBytes += event.wireBytes;
        }
      } else {
        while (this._pending.length > 0 && batch.length < MAX_BATCH_EVENTS) {
          const index = copyOnly ? this._pending.findIndex(event => this._isPendingDelivery(event)) : 0;
          if (index < 0) { break; }
          const pending = this._pending[index]!;
          const severity = normalizeSeverity(pending.severity);
          // Hash exactly the JSON-compatible value that will cross the wire.
          // Native Blob and other host objects can expose a different toJSON()
          // representation than their enumerable in-memory shape.
          const data = normalizeHubValue(pending.data);
          const event: InFlightEvent = {
            sequence: this._nextSequence,
            timestamp: pending.timestamp,
            type: pending.type,
            severity,
            data,
            wireBytes: pending.estimatedBytes,
            deliveries: pending.deliveries,
          };

          if (batchBytes + event.wireBytes > MAX_BATCH_BYTES) break;

          this._pending.splice(index, 1);
          this._pendingBytes -= pending.estimatedBytes;
          this._inFlight.push(event);
          this._inFlightBytes += event.wireBytes;
          batch.push(event);
          batchBytes += event.wireBytes;
          this._nextSequence++;
        }
      }

      if (batch.length === 0) {
        this._sending = false;
        return;
      }

      const endpoint = this.getEffectiveEndpoint()!;
      const appId = this._config!.appId;

      const wireEvents = batch.map(e => ({
        sequence: e.sequence,
        timestamp: e.timestamp,
        type: e.type,
        severity: e.severity,
        data: e.data,
      }));

      const response = await this._post(
        `${endpoint}${API_PREFIX}/apps/${encodeURIComponent(appId)}/sessions/${encodeURIComponent(this._sessionId!)}/events`,
        {
          firstSequence: batch[0]!.sequence,
          events: wireEvents,
        },
      );

      if (!this._current(generation)) { return; }

      if (!response || !response.ok) {
        const status = response?.status;
        const error = (status === 400 || status === 409)
          ? await response?.json?.() as { error?: { code?: string; details?: { expectedSequence?: number } } } | undefined
          : undefined;
        if (!this._current(generation)) { return; }
        if (status === 404 || status === 410 || error?.error?.code === 'SEQUENCE_CONFLICT'
          || (status === 400 && Number.isSafeInteger(error?.error?.details?.expectedSequence))) {
          this._rotateSession(true);
          await this._openSession();
          return;
        }
        batch.forEach(event => event.deliveries?.forEach(delivery => delivery.fail('Copy was not acknowledged because the Hub event request failed.')));
        if (status === 409) {
          await this._openSession();
          if (!this._current(generation)) { return; }
        } else if (status === 507) {
          this._state = 'storage_full';
          this._emitStatus();
        }
        if (this._current(generation)) { this._scheduleRetry(); }
        return;
      }

      const data = await response.json?.() as Record<string, unknown> | undefined;
      if (!this._current(generation)) { return; }
      if (data?.ok && Number.isSafeInteger(data.ackThrough) && (data.ackThrough as number) >= 0 && (data.ackThrough as number) < this._nextSequence) {
        const ackThrough = data.ackThrough as number;
        this._ackThrough = Math.max(this._ackThrough, ackThrough);
        // Remove ACKed events from in-flight
        this._inFlight.filter(event => event.sequence <= ackThrough).forEach(event => event.deliveries?.forEach(delivery => delivery.complete('delivered')));
        this._inFlight = this._inFlight.filter(e => e.sequence > ackThrough);
        this._inFlightBytes = this._inFlight.reduce((sum, e) => sum + e.wireBytes, 0);
        this._retryAttempt = 0;

        if (this._state !== 'paused') {
          this._state = 'connected';
          this._emitStatus();
        }
      } else {
        batch.forEach(event => event.deliveries?.forEach(delivery => delivery.fail('Copy was not acknowledged by a valid Hub response.')));
      }
    } catch {
      if (this._current(generation)) { this._scheduleRetry(); }
    } finally {
      if (this._current(generation)) { this._sending = false; }
      if (this._current(generation) && (this._pending.length > 0 || this._inFlight.length > 0 || this._replay.length > 0 || this._dirtyFeatures.size > 0 || Object.keys(this._overflowByType).some(type => type.startsWith('channel.'))) &&
          (!this._syncPaused || this._hasPendingDelivery()) && !this._retryTimer) {
        this._scheduleFlush();
      }
    }
  }

  // ---- Private: Heartbeat ----

  private _startHeartbeat(): void {
    if (!this._active) { return; }
    this._stopHeartbeat();
    const jitter = Math.random() * 2000;
    this._heartbeatTimer = setInterval(() => this._sendHeartbeat(), HEARTBEAT_INTERVAL_MS + jitter);
  }

  private _stopHeartbeat(): void {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  private async _sendHeartbeat(): Promise<void> {
    const generation = this._generation;
    if (!this._active || !this._session) return;

    const endpoint = this.getEffectiveEndpoint();
    const appId = this._config?.appId;
    if (!endpoint || !appId || !this._sessionId) return;

    try {
      const response = await this._post(
        `${endpoint}${API_PREFIX}/apps/${encodeURIComponent(appId)}/sessions/${encodeURIComponent(this._sessionId)}/heartbeat`,
        {
          syncState: this._syncPaused ? 'paused' : 'live',
          clientTime: Date.now(),
          clientAckThrough: this._ackThrough,
        },
      );

      if (!this._current(generation)) { return; }
      if (response?.status === 404 || response?.status === 410) {
        this._rotateSession(true);
        await this._openSession();
      } else if (response?.status === 409) {
        await this._openSession();
      }
    } catch {
      // Heartbeat failure is non-fatal
    }
  }

  // ---- Private: Retry ----

  private _scheduleRetry(): void {
    if (!this._active || this._retryTimer) return;
    const generation = this._generation;
    const delay = Math.min(RETRY_BASE_MS * (2 ** this._retryAttempt), MAX_RETRY_DELAY_MS);
    const jitter = Math.random() * delay * 0.2;
    this._retryAttempt++;

    if (this._state !== 'paused' && this._state !== 'protocol_mismatch' && this._state !== 'storage_full') {
      this._state = 'retrying';
      this._emitStatus();
    }

    if (!this._current(generation)) { return; }
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      if (!this._active) return;
      if (!this._session) {
        this._openSession();
      } else {
        this._doFlush(this._syncPaused && this._hasPendingDelivery() ? 'copy' : 'live');
      }
    }, delay + jitter);
  }

  // ---- Private: Endpoint Switch ----

  private _flushAndSwitchEndpoint(): void {
    this._rotateSession(false);
    this._openSession();
  }

  private _rotateSession(keepPending: boolean): void {
    this._invalidateRequests(keepPending);
    this._clearTimers();
    if (keepPending) {
      this._pending.unshift(...this._inFlight.map(event => ({
        ...event, estimatedBytes: event.wireBytes,
      })));
      this._pendingBytes += this._inFlightBytes;
    } else {
      this._pending = [];
      this._pendingBytes = 0;
      this._overflowCount = 0;
      this._overflowByType = {};
      this._retryAttempt = 0;
    }
    this._inFlight = [];
    this._inFlightBytes = 0;
    this._session = null;
    this._sessionId = generateUUIDv4();
    this._nextSequence = 1;
    this._ackThrough = 0;

    const queuedIds = new Map<string, Set<unknown>>();
    const remember = (event: Omit<PendingEvent, 'estimatedBytes'>) => {
      if (event.data === null || typeof event.data !== 'object' || !('id' in event.data)) { return false; }
      const ids = queuedIds.get(event.type) ?? new Set();
      if (ids.has(event.data.id)) { return true; }
      ids.add(event.data.id);
      queuedIds.set(event.type, ids);
      return false;
    };
    this._pending.forEach(remember);
    const snapshot: typeof this._replay = [];
    this._lastFeatureIds.clear();
    this._snapshotFeatures(event => { if (!remember(event)) { snapshot.push(event); } });
    // Treat the replay array as a stack to avoid shifting the retained snapshot per event.
    this._replay = snapshot.reverse();
    this._state = this._syncPaused ? 'paused' : 'connecting';
    this._emitStatus();
  }

  // ---- Private: App State ----

  private _handleAppState(nextState: AppStateStatus): void {
    if (!this._active) return;
    if (nextState === 'background') {
      this._doFlush().catch(() => {});
      this._stopHeartbeat();
    } else if (nextState === 'active') {
      this._sendHeartbeat();
      this._startHeartbeat();
      if (!this._syncPaused) {
        if (!this._replay.length) { this._snapshotFeatures(); }
        this._scheduleFlush();
      }
    }
  }

  // ---- Private: HTTP ----

  private async _post(url: string, body: unknown): Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> } | null> {
    const fetchImpl = this._fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
    if (!fetchImpl) return null;

    const GlobalAbortController = (globalThis as unknown as {
      AbortController?: AbortControllerCtor;
    }).AbortController;
    const controller = this._AbortController
      ? new this._AbortController()
      : GlobalAbortController
        ? new GlobalAbortController()
        : undefined;

    let cancel!: () => void;
    const cancelled = new Promise<null>(resolve => { cancel = () => { controller?.abort(); clearTimeout(timeout); resolve(null); }; });
    const timeout = setTimeout(cancel, 10000);
    this._requests.add(cancel);

    try {
      return await Promise.race([cancelled, (async () => {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            // React Native on iOS may otherwise replay a cached POST response
            // after a Hub restart.
            'Cache-Control': 'no-store',
            Pragma: 'no-cache',
          },
          body: safeStringify(body) || '{}',
          signal: controller?.signal,
        });
        const data = await response.json?.().catch(error => {
          if (response.ok) { throw error; }
          // A proxy can return an empty or non-JSON error while the Hub is down.
          return undefined;
        });
        return { ok: response.ok, status: response.status, json: async () => data };
      })()]);
    } catch {
      return null;
    } finally {
      if (timeout) clearTimeout(timeout);
      this._requests.delete(cancel);
    }
  }

  // ---- Private: Device Info ----

  private async _getDeviceInfo(): Promise<Record<string, string>> {
    const fallback = {
      platform: Platform.OS,
      osVersion: String(Platform.Version || ''),
      manufacturer: '',
      model: '',
      appVersion: '',
      buildNumber: '',
      nativeApplicationId: '',
    };
    const native = await getNativeAppInfo();
    if (!native) return fallback;
    return {
      ...fallback,
      ...Object.fromEntries(
        Object.entries(native).filter(([, value]) => typeof value === 'string'),
      ),
    };
  }

  // ---- Private: Emit ----

  private _emitStatus(): void {
    try { this._onStatusChange?.(this.getStatus()); } catch { /* ignore */ }
    this._statusListeners.forEach(listener => { try { listener(this.getStatus()); } catch { /* isolated observer */ } });
  }

  private _current(generation: number): boolean { return this._active && generation === this._generation; }

  private _invalidateRequests(keepDeliveries = false): void {
    this._generation++;
    if (!keepDeliveries) {
      [...this._deliveries].forEach(delivery => delivery.complete('unavailable'));
    }
    this._requests.forEach(cancel => cancel());
    this._requests.clear();
    this._openSessionPromise = null;
    this._sending = false;
  }

  // ---- Private: Cleanup ----

  private _clearTimers(): void {
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
    if (this._heartbeatTimer) { clearInterval(this._heartbeatTimer); this._heartbeatTimer = null; }
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
  }

  // ---- Test Helpers ----

  _resetForTesting(): void {
    this.disconnect();
    this._config = null;
    this._runtimeEndpoint = null;
    this._discoveredEndpoint = null;
    this._lastError = undefined;
    this._debugBuild = undefined;
  }
}
