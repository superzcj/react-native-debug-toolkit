import type { DebugFeature } from '../../types/feature';
import type { FeatureContext } from '../../core/runtimeTypes';
import type { LogRuntimeContext } from '../../utils/logRuntime';
import {
  sanitizeDebugLogEntry,
  utf8ByteLength,
} from '../../utils/deviceReport';
import type {
  LogChannelConfig,
  LogChannelDescriptor,
  LogChannelInput,
  LogChannelEntry,
  LogRecordResult,
} from '../../types/logChannel';

const MAX_ENTRY_BYTES = 16384;
const MAX_SOURCES = 128;
const VALID_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'unknown'];
const bytes = (value: unknown) => utf8ByteLength(JSON.stringify(value));

function freezeEntry<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeEntry(child);
    Object.freeze(value);
  }
  return value;
}

function normalizeCategories(categories?: readonly string[]): readonly string[] | undefined {
  if (!Array.isArray(categories) || categories.length < 1 || categories.length > 8) return undefined;
  const out: string[] = [];
  for (const item of categories) {
    if (typeof item !== 'string') return undefined;
    const normalized = item.trim().toUpperCase();
    if (!normalized || utf8ByteLength(normalized) > 24 || out.includes(normalized)) return undefined;
    out.push(normalized);
  }
  return Object.freeze(out);
}

function isValidStatus(status: unknown): status is string | number {
  return (typeof status === 'string' && status.length <= 32)
    || (typeof status === 'number' && Number.isFinite(status));
}

function isValidDurationMs(durationMs: unknown): durationMs is number {
  return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0;
}

function isValidBaseFields(value: LogChannelInput | null | undefined): value is LogChannelInput {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.message !== 'string' || value.message === '[Accessor]') return false;
  if (value.timestamp !== undefined && !Number.isFinite(value.timestamp)) return false;
  if (value.detail !== undefined && typeof value.detail !== 'boolean') return false;
  if (value.summary !== undefined && typeof value.summary !== 'string') return false;
  if (value.category !== undefined && typeof value.category !== 'string') return false;
  if (value.level !== undefined && !VALID_LEVELS.includes(value.level)) return false;
  if (value.status !== undefined && !isValidStatus(value.status)) return false;
  if (value.durationMs !== undefined && !isValidDurationMs(value.durationMs)) return false;
  if (
    value.attachments !== undefined
    && (!Array.isArray(value.attachments)
      || value.attachments.some(item => !item || typeof item.label !== 'string' || typeof item.value !== 'string'))
  ) {
    return false;
  }
  return true;
}

export interface LogChannelFeature extends DebugFeature<LogChannelEntry[]> {
  readonly limits: { maxLogs: number; maxBytes: number };
  readonly channelDescriptor: LogChannelDescriptor;
  start(context: FeatureContext): Promise<void>;
  dispose(): void;
  record(input: LogChannelInput): LogRecordResult;
  clear(): void;
  subscribe(listener: () => void): () => void;
}

/** Keep the entries and source watermarks in one persisted envelope. */
export function createLogChannelFeature(
  config: LogChannelConfig,
  runtime: LogRuntimeContext,
  onAppend?: (entry: LogChannelEntry) => void,
): LogChannelFeature {
  const key = `channel.${config.id}` as const;
  const maxLogs = Math.max(1, config.maxLogs ?? 1000),
    maxBytes = Math.max(MAX_ENTRY_BYTES, config.maxBytes ?? 2 * 1024 * 1024);
  const categories = normalizeCategories(config.categories);
  const channelDescriptor: LogChannelDescriptor = Object.freeze({
    id: key,
    title: config.title,
    ...(categories ? { categories } : {}),
  });
  const sources = new Map<string, number>();
  let nextId = 0,
    ready = false,
    disposed = false,
    context: FeatureContext | undefined;
  const listeners = new Set<() => void>();
  const current = () =>
    !disposed &&
    runtime.active &&
    (!context || (context.isCurrent() && !context.signal.aborted));
  const storageKey = runtime.sessionManager.getLogStorageKey(key);
  let entries: Array<{ entry: LogChannelEntry; size: number } | undefined> = [];
  let head = 0;
  let entryBytes = 0;
  let sourceBytes = 0;
  let writeTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWait: ReturnType<typeof setTimeout> | undefined;
  let pendingWrite: Promise<void> | undefined;
  const size = () => entries.length - head;
  const snapshot = () => entries.slice(head).map(row => row!.entry);
  const setSource = (id: string, sequence: number) => {
    const previous = sources.get(id);
    if (previous !== undefined) sourceBytes -= bytes([id, previous]) + 1;
    sources.delete(id);
    sources.set(id, sequence);
    sourceBytes += bytes([id, sequence]) + 1;
  };
  const trim = () => {
    // Separators are charged incrementally, so the retained envelope never exceeds the configured bytes.
    const overhead = bytes({ entries: [], sources: [], nextId });
    while (sources.size && (sources.size > MAX_SOURCES || overhead + sourceBytes > maxBytes ||
      (size() && overhead + sourceBytes + entries.at(-1)!.size - 2 > maxBytes))) {
      const id = sources.keys().next().value!;
      sourceBytes -= bytes([id, sources.get(id)]) + 1;
      sources.delete(id);
    }
    while (size() && (size() > maxLogs || overhead + sourceBytes + entryBytes - 1 - Number(sources.size > 0) > maxBytes)) {
      entryBytes -= entries[head]!.size;
      entries[head++] = undefined;
    }
    if (head >= 256 && head * 2 >= entries.length) {
      entries = entries.slice(head);
      head = 0;
    }
  };
  const restore = Promise.resolve().then(async () => {
    const raw = await runtime.logStorage.getItem(storageKey);
    if (!current() || !raw) return;
    const saved = JSON.parse(raw);
    if (Array.isArray(saved.sources)) {
      for (const pair of saved.sources.slice(-MAX_SOURCES)) {
        if (!Array.isArray(pair)) continue;
        const [id, sequence] = pair;
        if (typeof id === 'string' && id.length <= 160 && Number.isSafeInteger(sequence) && sequence >= 0) setSource(id, sequence);
      }
    }
    nextId = Number.isSafeInteger(saved.nextId) && saved.nextId >= 0 ? saved.nextId : 0;
    if (Array.isArray(saved.entries)) {
      for (const entry of saved.entries.slice(-maxLogs)) {
        if (!entry || typeof entry.id !== 'string' || typeof entry.message !== 'string') continue;
        nextId = Math.max(nextId, Number(entry.id) || 0);
        const size = bytes(entry) + 1;
        entryBytes += size;
        entries.push({ entry: freezeEntry(entry), size });
      }
    }
    trim();
  }).catch(() => runtime.reportCapabilityIssue({ path: 'history', message: 'Could not restore ' + key + ' logs.' }));

  function cancelTimers() {
    clearTimeout(writeTimer);
    clearTimeout(maxWait);
    writeTimer = maxWait = undefined;
  }

  function flush() {
    cancelTimers();
    if (!current()) return;
    const json = JSON.stringify({ entries: snapshot(), sources: [...sources], nextId });
    const write = () => current() ? runtime.logStorage.setItem(storageKey, json) : undefined;
    if (pendingWrite) {
      pendingWrite = pendingWrite.then(write);
    } else {
      try {
        const result = write();
        if (result) pendingWrite = Promise.resolve(result);
      } catch {
        runtime.reportCapabilityIssue({ path: 'history', message: 'Could not persist ' + key + ' logs.' });
      }
    }
    if (pendingWrite) {
      const pending = pendingWrite.catch(() => runtime.reportCapabilityIssue({ path: 'history', message: 'Could not persist ' + key + ' logs.' }));
      pendingWrite = pending;
      void pending.then(() => { if (pendingWrite === pending) pendingWrite = undefined; });
    }
  }

  function scheduleFlush() {
    clearTimeout(writeTimer);
    writeTimer = setTimeout(flush, 2000);
    if (maxWait === undefined) maxWait = setTimeout(flush, 10_000);
  }

  const publish = () => {
    if (!current()) {return;}
    context?.setStatus({
      phase: size() ? 'ready' : 'empty',
      issues: runtime
        .getCapabilityIssues()
        .filter((issue) => issue.path === 'history'),
    });
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        /* Log observers cannot affect producers. */
      }
    }
  };
  const dispose = () => {
    if (disposed) {return;}
    disposed = true;
    context?.signal.removeEventListener('abort', dispose);
    cancelTimers();
    entries = [];
    sources.clear();
    listeners.clear();
  };
  return {
    name: key,
    label: config.title,
    limits: { maxLogs, maxBytes },
    channelDescriptor,
    status: { phase: 'initializing', issues: [] },
    async setup() {
      await restore;
      if (current()) {ready = true;}
    },
    async start(ctx) {
      if (context || disposed || ctx.signal.aborted || !ctx.isCurrent()) {return;}
      context = ctx;
      ctx.signal.addEventListener('abort', dispose, { once: true });
      await restore;
      if (current()) {
        ready = true;
        publish();
      }
    },
    dispose,
    cleanup: dispose,
    getSnapshot: snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    clear() {
      if (!ready || !current()) return;
      entries = [];
      head = entryBytes = 0;
      flush();
      publish();
    },
    record(input) {
      if (!current()) {return 'disabled';}
      if (!ready) {return 'not_ready';}
      try {
        // Step 1 & 2: Snapshot descriptors without calling getters, validate base fields,
        // and check + advance source.sequence watermark BEFORE invoking external transform.
        const sanitized = sanitizeDebugLogEntry(
          input,
          Number.MAX_SAFE_INTEGER,
        ) as LogChannelInput;
        if (!isValidBaseFields(sanitized)) {return 'invalid';}
        const source = sanitized.source;
        if (
          source &&
          (typeof source.id !== 'string' ||
            !source.id ||
            source.id.length > 160 ||
            !Number.isSafeInteger(source.sequence) ||
            source.sequence < 0)
        ) {
          return 'invalid';
        }
        if (source && source.sequence <= (sources.get(source.id) ?? -1)) {
          return 'duplicate';
        }
        if (source) {
          setSource(source.id, source.sequence);
          trim();
        }

        // Step 3: Isolated transform execution (null drops record after watermark advance; thrown/invalid falls back).
        let value = sanitized;
        if (typeof config.transform === 'function') {
          let transformed: LogChannelInput | null | undefined;
          let failed = false;
          try {
            transformed = config.transform(freezeEntry(sanitized));
          } catch {
            failed = true;
          }
          if (!failed) {
            if (transformed === null) {
              if (source) scheduleFlush();
              return 'recorded';
            }
            const safeTransformed = sanitizeDebugLogEntry(
              transformed,
              Number.MAX_SAFE_INTEGER,
            ) as LogChannelInput;
            if (isValidBaseFields(safeTransformed)) {
              value = safeTransformed;
            }
          }
        }

        // Step 4: Entry construction & MAX_ENTRY_BYTES (16KB) budget truncation.
        const receivedAt = Date.now();
        let entry: LogChannelEntry = {
          message: value.message,
          ...(value.summary === undefined ? {} : { summary: value.summary }),
          ...(value.detail === undefined ? {} : { detail: value.detail }),
          ...(value.category === undefined ? {} : { category: value.category }),
          ...(value.level === undefined ? {} : { level: value.level }),
          ...(value.status === undefined ? {} : { status: value.status }),
          ...(value.durationMs === undefined ? {} : { durationMs: value.durationMs }),
          ...(source ? { source } : {}),
          ...(value.data === undefined ? {} : { data: value.data }),
          ...(value.attachments ? { attachments: value.attachments } : {}),
          id: String(nextId + 1),
          timestamp: value.timestamp ?? sanitized.timestamp ?? receivedAt,
          receivedAt,
          channelTitle: config.title,
        };
        const originalBytes = bytes(entry);
        const entryBudget = Math.min(MAX_ENTRY_BYTES, maxBytes - bytes({
          entries: [], sources: source ? [[source.id, source.sequence]] : [], nextId: nextId + 1,
        }));
        let size = originalBytes;
        if (size > entryBudget) {
          entry = {
            ...entry,
            truncated: true,
            originalBytes,
            ...(value.data === undefined
              ? {}
              : { data: { preview: JSON.stringify(value.data).slice(0, 500) } }),
          };
          delete entry.attachments;
          entry.message = entry.message.slice(0, 1000);
          entry.summary = entry.summary?.slice(0, 500);
          entry.category = entry.category?.slice(0, 80);
          if (typeof entry.status === 'string') entry.status = entry.status.slice(0, 32);
          size = bytes(entry);
          if (size > entryBudget) {
            delete entry.data;
            delete entry.summary;
            delete entry.category;
            delete entry.status;
            delete entry.durationMs;
            entry.message = entry.message.slice(0, 256);
            size = bytes(entry);
          }
          if (size > entryBudget) {
            if (source) scheduleFlush();
            return 'invalid';
          }
        }

        // Step 5: Persist and push to Hub.
        nextId++;
        entries.push({ entry: freezeEntry(entry), size: size + 1 });
        entryBytes += size + 1;
        trim();
        scheduleFlush();
        onAppend?.(entry);
        publish();
        return 'recorded';
      } catch {
        return 'invalid';
      }
    },
  };
}
