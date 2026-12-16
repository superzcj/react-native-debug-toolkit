import { sanitizeDebugLogEntry } from '../../utils/deviceReport';
import { NativeLogTab } from './NativeLogTab';
import type { DebugFeature, DebugFeatureListener, NativeLogEntry } from '../../types';
import type { FeatureContext, FeatureSummary } from '../../types/feature';
import { createPersistedObservableStore } from '../../utils/createPersistedObservableStore';
import { persistedLogLimit, type LogRuntimeContext } from '../../utils/logRuntime';
import {
  acquireNativeLogCapture,
  drainNativeLogs,
  isNativeLogsAvailable,
  resetNativeCaptureOwners,
  stopNativeLogCapture,
} from './nativeLogsBridge';
import { matchesSearchQuery } from '../../ui/panel/filterFeatureSnapshot';
import { t } from '../../i18n';

const DEFAULT_MAX_LOGS = 200;
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_DRAIN_LIMIT = 100;

const LEVEL_RANK: Record<NativeLogEntry['level'], number> = {
  trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5, unknown: 0,
};

export interface NativeLogsFeatureConfig {
  maxLogs?: number;
  pollIntervalMs?: number;
  minLevel?: NativeLogEntry['level'];
  includeTags?: readonly (string | RegExp)[];
  excludeTags?: readonly (string | RegExp)[];
}

function isBadNativeLevel(level?: string): boolean {
  return level === 'warn' || level === 'error' || level === 'fatal';
}

function summarizeNative(items: NativeLogEntry[]): FeatureSummary {
  let badCount = 0;
  for (const item of items) {
    if (isBadNativeLevel(item.level)) badCount++;
  }
  return {
    capabilityText: t('summary.native'),
    count: items.length || undefined,
    badCount: badCount > 0 ? badCount : undefined,
    supportsBadFilter: items.length > 0,
  };
}

function matchesPattern(value: string | undefined, patterns: readonly (string | RegExp)[] | undefined): boolean {
  if (!value || !patterns?.length) return false;
  return patterns.some((p) => p instanceof RegExp ? new RegExp(p.source, p.flags).test(value) : value.includes(p));
}

function shouldKeepEntry(entry: Omit<NativeLogEntry, 'id'>, config?: NativeLogsFeatureConfig): boolean {
  if (config?.minLevel && LEVEL_RANK[entry.level] < LEVEL_RANK[config.minLevel]) return false;
  if (config?.includeTags?.length && !matchesPattern(entry.tag, config.includeTags)) return false;
  if (matchesPattern(entry.tag, config?.excludeTags)) return false;
  return true;
}

export const createNativeLogsFeature = (
  config: NativeLogsFeatureConfig | undefined,
  runtime: LogRuntimeContext,
  onAppend?: (entry: NativeLogEntry) => void,
): DebugFeature<NativeLogEntry[]> => {
  const maxLogs = config?.maxLogs ?? DEFAULT_MAX_LOGS;
  const pollIntervalMs = Math.max(100, Math.floor(config?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS));
  const logStore = createPersistedObservableStore<NativeLogEntry>({
    storage: runtime.logStorage,
    storageKey: runtime.sessionManager.getLogStorageKey('native_logs'),
    maxPersist: persistedLogLimit('native', maxLogs),
    isActive: () => runtime.active,
    maxEntries: maxLogs,
  });

  let initialized = false;
  let context: FeatureContext | undefined;
  let timer: ReturnType<typeof setInterval> | null = null;
  let draining = false;
  let generation = 0;
  let capture: ReturnType<typeof acquireNativeLogCapture> | null = null;
  let unavailable = false;

  const isCurrent = () =>
    initialized &&
    runtime.active &&
    (!context || (context.isCurrent() && !context.signal.aborted));

  const publishStatus = () => {
    if (!isCurrent() || unavailable) return;
    context?.setStatus({
      phase: logStore.getData().length ? 'ready' : 'empty',
      issues: [],
    });
  };

  async function drainOnce(): Promise<void> {
    if (draining || !isCurrent()) return;
    draining = true;
    try {
      const epoch = generation;
      const entries = await drainNativeLogs(DEFAULT_DRAIN_LIMIT);
      if (!isCurrent() || epoch !== generation) { return; }
      entries.filter((e) => shouldKeepEntry(e, config)).forEach((entry) => {
        const snapshot = sanitizeDebugLogEntry({ ...entry, id: logStore.nextId() }) as NativeLogEntry;
        logStore.push(snapshot, maxLogs);
        onAppend?.(snapshot);
      });
      publishStatus();
    } finally { draining = false; }
  }

  const dispose = () => {
    context?.signal.removeEventListener('abort', dispose);
    context = undefined;
    if (!initialized) return;
    generation += 1;
    if (timer) clearInterval(timer);
    timer = null;
    capture?.release();
    capture = null;
    logStore.dispose();
    initialized = false;
    draining = false;
    unavailable = false;
  };

  return {
    name: 'native',
    label: 'Native',
    status: { phase: 'initializing', issues: [] },
    renderContent: NativeLogTab,
    getSummary: summarizeNative,
    filterSnapshot: (entries, query, onlyErrors) =>
      entries.filter((item) => (!onlyErrors || isBadNativeLevel(item.level)) && matchesSearchQuery(item, query)),
    start: (ctx: FeatureContext) => {
      if (initialized || !runtime.active || ctx.signal.aborted || !ctx.isCurrent()) return;
      context = ctx;
      ctx.signal.addEventListener('abort', dispose, { once: true });
      if (!isNativeLogsAvailable()) {
        const issue = { path: 'native', message: 'Native log capture is unavailable.' };
        runtime.reportCapabilityIssue(issue);
        unavailable = true;
        ctx.setStatus({ phase: 'unavailable', issues: [issue] });
        return;
      }
      initialized = true;
      unavailable = false;
      const epoch = ++generation;
      const lease = acquireNativeLogCapture();
      capture = lease;
      return Promise.all([logStore.ready, lease.ready.then(started => {
        if (!isCurrent()) {
          lease.release();
          return;
        }
        if (epoch !== generation) { return; }
        if (!started) {
          const issue = { path: 'native', message: 'Native log capture could not start.' };
          runtime.reportCapabilityIssue(issue);
          unavailable = true;
          ctx.setStatus({ phase: 'unavailable', issues: [issue] });
          return;
        }
        timer = setInterval(() => { void drainOnce(); }, pollIntervalMs);
        publishStatus();
      })]).then(() => undefined);
    },
    dispose,
    getSnapshot: () => logStore.getData(),
    clear: () => {
      logStore.clearPersisted();
      publishStatus();
    },
    subscribe: (listener: DebugFeatureListener) => logStore.subscribe(listener),
  };
};

export function _resetNativeLogsForTesting(): void {
  resetNativeCaptureOwners();
  stopNativeLogCapture().catch(() => {});
}
