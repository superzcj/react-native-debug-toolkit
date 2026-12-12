import { sanitizeDebugLogEntry } from '../../utils/deviceReport';
import { ConsoleLogTab } from './ConsoleLogTab';
import type { ConsoleLogEntry, DebugFeature } from '../../types';
import type { FeatureContext, FeatureSummary } from '../../types/feature';
import { createPersistedObservableStore } from '../../utils/createPersistedObservableStore';
import { persistedLogLimit, type LogRuntimeContext } from '../../utils/logRuntime';
import { matchesSearchQuery } from '../../ui/panel/filterFeatureSnapshot';
import { t } from '../../i18n';

const LEVELS: ConsoleLogEntry['level'][] = ['log', 'info', 'warn', 'error'];

const consoleCapture = (() => {
  const originalMethods: Partial<Record<ConsoleLogEntry['level'], (...args: unknown[]) => void>> = {};
  const listeners = new Set<(entry: ConsoleLogEntry) => void>();
  const wrappers: Partial<Record<ConsoleLogEntry['level'], (...args: unknown[]) => void>> = {};
  function restore(): void {
    LEVELS.forEach(level => {
      if (console[level] === wrappers[level] && originalMethods[level]) { console[level] = originalMethods[level]!; }
      delete wrappers[level];
      delete originalMethods[level];
    });
  }
  return {
    start(emit: (entry: ConsoleLogEntry) => void) {
      if (listeners.size === 0) {
        LEVELS.forEach(level => {
          const original = console[level];
          originalMethods[level] = original;
          const wrapper = (...args: unknown[]) => {
            original.apply(console, args);
            if (level === 'log' && typeof args[0] === 'string' && args[0].startsWith('[DebugToolkit:Copy]')) { return; }
            const entry: ConsoleLogEntry = { id: '', timestamp: Date.now(), level, data: args };
            listeners.forEach(listener => listener(entry));
          };
          wrappers[level] = wrapper;
          console[level] = wrapper;
        });
      }
      listeners.add(emit);
      return () => { listeners.delete(emit); if (listeners.size === 0) { restore(); } };
    },
    reset() { listeners.clear(); restore(); },
  };
})();

function isBadConsoleLevel(level?: string): boolean {
  return level === 'warn' || level === 'error' || level === 'fatal';
}

function formatConsoleMessage(data: unknown[] | undefined): string | undefined {
  if (!data || data.length === 0) return undefined;
  const joined = data
    .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
    .join(' ')
    .slice(0, 60);
  return joined || undefined;
}

function summarizeConsole(items: ConsoleLogEntry[]): FeatureSummary {
  const count = items.length;
  let badCount = 0;
  let latestLabel: string | undefined;
  if (count > 0) {
    for (const item of items) {
      if (isBadConsoleLevel(item.level)) badCount++;
    }
    latestLabel = formatConsoleMessage(items[count - 1]?.data);
  }
  return {
    capabilityText: t('summary.console'),
    count,
    badCount: badCount > 0 ? badCount : undefined,
    latestLabel,
    supportsBadFilter: count > 0,
  };
}

const DEFAULT_MAX_LOGS = 200;

export interface ConsoleFeatureConfig {
  /** Maximum number of console logs to keep (default: 200) */
  maxLogs?: number;
  levels?: readonly ConsoleLogEntry['level'][];
}

export interface ConsoleFeature extends DebugFeature<ConsoleLogEntry[]> {
  record(text: string, label?: string): ConsoleLogEntry | undefined;
}

export const createConsoleLogFeature = (
  config: ConsoleFeatureConfig | undefined,
  runtime: LogRuntimeContext,
  onAppend?: (entry: ConsoleLogEntry) => void,
): ConsoleFeature => {
  const maxLogs = config?.maxLogs ?? DEFAULT_MAX_LOGS;
  const logStore = createPersistedObservableStore<ConsoleLogEntry>({
    storage: runtime.logStorage,
    storageKey: runtime.sessionManager.getLogStorageKey('console_logs'),
    maxPersist: persistedLogLimit('console', config?.maxLogs ?? 200),
    isActive: () => runtime.active,
  });
  let initialized = false;
  let context: FeatureContext | undefined;
  let stopCapture: (() => void) | null = null;

  const isCurrent = () =>
    initialized &&
    runtime.active &&
    (!context || (context.isCurrent() && !context.signal.aborted));

  const publishStatus = () => {
    if (isCurrent()) {
      context?.setStatus({
        phase: logStore.getData().length ? 'ready' : 'empty',
        issues: [],
      });
    }
  };

  // Console calls can occur during React render; publish host status after that call stack.
  let statusQueued = false;
  const scheduleStatus = () => {
    if (statusQueued) { return; }
    statusQueued = true;
    queueMicrotask(() => {
      statusQueued = false;
      publishStatus();
    });
  };

  const dispose = () => {
    context?.signal.removeEventListener('abort', dispose);
    context = undefined;
    if (!initialized) {
      return;
    }
    stopCapture?.();
    stopCapture = null;
    logStore.dispose();
    initialized = false;
  };

  return {
    name: 'console',
    label: 'Console',
    status: { phase: 'initializing', issues: [] },
    renderContent: ConsoleLogTab,
    getSummary: summarizeConsole,
    filterSnapshot: (entries, query, onlyErrors) =>
      entries.filter((item) => (!onlyErrors || isBadConsoleLevel(item.level)) && matchesSearchQuery(item, query)),
    start: (ctx: FeatureContext) => {
      if (initialized || !runtime.active || ctx.signal.aborted || !ctx.isCurrent()) {
        return;
      }
      context = ctx;
      ctx.signal.addEventListener('abort', dispose, { once: true });
      stopCapture = consoleCapture.start((entry) => {
        if (!isCurrent()) return;
        if (config?.levels && !config.levels.includes(entry.level)) { return; }
        const snapshot = sanitizeDebugLogEntry({ ...entry, id: logStore.nextId() }) as ConsoleLogEntry;
        logStore.push(snapshot, maxLogs);
        onAppend?.(snapshot);
        scheduleStatus();
      });
      initialized = true;
      return logStore.ready.then(() => {
        publishStatus();
      });
    },
    dispose,
    record(text, label) {
      if (!isCurrent()) { return; }
      const entry: ConsoleLogEntry = { id: logStore.nextId(), timestamp: Date.now(), level: 'log', data: label ? [label, text] : [text] };
      logStore.push(entry, maxLogs);
      scheduleStatus();
      return entry;
    },
    getSnapshot: () => logStore.getData(),
    clear: () => {
      logStore.clearPersisted();
      publishStatus();
    },
    subscribe: (listener) => {
      let active = true;
      let queued = false;
      const unsubscribe = logStore.subscribe(() => {
        if (!active || queued) { return; }
        queued = true;
        // Console calls can occur during React render; notify observers after that call stack.
        queueMicrotask(() => {
          queued = false;
          if (active && isCurrent()) { listener(); }
        });
      });
      return () => { active = false; unsubscribe(); };
    },
  };
};

/** Reset module-level state for testing */
export function _resetConsoleForTesting(): void {
  consoleCapture.reset();
}
