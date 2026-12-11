import { SessionHistoryTab, type SessionHistoryState, type SelectedSession, type SessionHistoryFeature } from './SessionHistoryTab';
import type { FeatureContext, FeatureSummary } from '../../types/feature';
import { type LogRuntimeContext } from '../../utils/logRuntime';
import {
  createEmptyLogCounts,
  type LogCounts,
  type SessionLogStorageKey,
} from './sessionLogCatalog';
import { t } from '../../i18n';

function summarizeSessionHistory(snap: SessionHistoryState): FeatureSummary {
  const count = snap?.sessions?.length;
  return {
    capabilityText: t('summary.history'),
    count: count || undefined,
    latestLabel: snap?.currentSessionId,
    supportsBadFilter: false,
  };
}

export function createSessionHistoryFeature(
  runtime: LogRuntimeContext,
): SessionHistoryFeature {
  let listeners: Array<() => void> = [];
  let sessions = runtime.sessionManager.getCurrentSession() ? [runtime.sessionManager.getCurrentSession()] : [];
  let currentSessionId = runtime.sessionManager.getCurrentSession().id;
  let loading = false;
  let selected: SelectedSession | null = null;
  let initialized = false;
  let context: FeatureContext | undefined;
  let generation = 0;
  let unsubscribeCapabilities: (() => void) | undefined;
  let logCounts: Record<string, LogCounts> = {};

  const isCurrent = () =>
    initialized &&
    runtime.active &&
    (!context || (context.isCurrent() && !context.signal.aborted));

  const publishStatus = () => {
    if (!isCurrent()) return;
    const issues = runtime.getCapabilityIssues().filter(issue => issue.path === 'history');
    context?.setStatus({
      phase: issues.length ? 'unavailable' : 'ready',
      issues,
    });
  };

  function notify() {
    publishStatus();
    listeners.forEach((listener) => listener());
  }

  function getSnapshot(): SessionHistoryState {
    return {
      sessions,
      currentSessionId,
      loading,
      selectedSession: selected,
      storageType: runtime.historyAvailable ? 'MMKV' : 'Memory',
      logCounts,
      historyAvailable: runtime.historyAvailable,
      issues: runtime.getCapabilityIssues().filter(issue => issue.path === 'history'),
    };
  }

  async function loadLogCounts(sessionIds: string[]) {
    const counts: Record<string, LogCounts> = {};
    await Promise.all(
      sessionIds.map(async (id) => {
        const c = createEmptyLogCounts();
        await Promise.all(
          (await runtime.sessionManager.getSessionLogKeys(id)).map(async (key) => {
            c[key] = await runtime.sessionManager.getSessionLogCount(id, key);
          }),
        );
        counts[id] = c;
      }),
    );
    return counts;
  }

  async function loadSession(sessionId: string | null) {
    if (sessionId === null) {
      selected = null;
      notify();
      return;
    }

    const epoch = ++generation;
    loading = true;
    selected = null;
    notify();

    const logs: Record<SessionLogStorageKey, unknown[]> = {} as Record<SessionLogStorageKey, unknown[]>;
    await Promise.all(
      (await runtime.sessionManager.getSessionLogKeys(sessionId)).map(async (key) => {
        logs[key] = await runtime.sessionManager.loadSessionLogs(sessionId, key);
      }),
    );

    if (!isCurrent() || epoch !== generation) { return; }
    loading = false;
    selected = { sessionId, logs };
    notify();
  }

  const dispose = () => {
    context?.signal.removeEventListener('abort', dispose);
    context = undefined;
    initialized = false;
    generation += 1;
    unsubscribeCapabilities?.();
    unsubscribeCapabilities = undefined;
    selected = null;
  };

  const feature: SessionHistoryFeature = {
    name: 'history',
    label: 'History',
    status: { phase: 'initializing', issues: [] },
    getSnapshot,
    renderContent: SessionHistoryTab,
    getSummary: summarizeSessionHistory,
    start: async (ctx: FeatureContext) => {
      if (initialized || !runtime.active || ctx.signal.aborted || !ctx.isCurrent()) return;
      context = ctx;
      ctx.signal.addEventListener('abort', dispose, { once: true });
      initialized = true;
      const epoch = ++generation;
      unsubscribeCapabilities = runtime.subscribeCapabilities(notify);
      loading = true;
      notify();
      try {
        const loaded = await runtime.sessionManager.getSessionHistory();
        if (!isCurrent() || epoch !== generation) { return; }
        sessions = loaded;
        currentSessionId = runtime.sessionManager.getCurrentSession().id;
        const counts = await loadLogCounts(sessions.map((s) => s.id));
        if (!isCurrent() || epoch !== generation) { return; }
        logCounts = counts;
      } catch (e) {
        console.warn('[SessionHistory] start error:', e);
      }
      if (!isCurrent() || epoch !== generation) { return; }
      loading = false;
      notify();
    },
    dispose,
    subscribe: (listener) => {
      listeners.push(listener);
      return () => {
        listeners = listeners.filter((l) => l !== listener);
      };
    },
    loadSession,
  };

  return feature;
}
