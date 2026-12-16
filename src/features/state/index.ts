import type { DebugFeature, FeatureSummary } from '../../types/feature';
import type { StateEvent, StateLogEntry } from '../../types/logs';
import type { StateAdapter } from '../../types/source';
import type { FeatureContext, FeatureDriver } from '../../core/runtimeTypes';
import type { ConfigIssue } from '../../core/config';
import { createObservableStore } from '../../utils/createObservableStore';
import { sanitizeDebugLogEntry } from '../../utils/deviceReport';
import { observeSource } from '../../utils/observeSource';
import { StateLogTab } from './StateLogTab';
import { summarizeStateDiff } from './summarizeStateDiff';
import { t } from '../../i18n';

export interface StateFeatureConfig { maxLogs?: number; adapters?: readonly StateAdapter[] }
export interface StateFeature extends DebugFeature<StateLogEntry[]>, FeatureDriver {
  record(id: string, event: StateEvent): void;
}

function summarizeState(items: StateLogEntry[]): FeatureSummary {
  const count = items.length;
  const last = count > 0 ? items[count - 1] : undefined;
  const lastDetail = last ? (last.summary || (last.action !== 'change' ? last.action : '')) : '';
  const latestLabel = last ? [lastDetail, last.storeId].filter(Boolean).join(' @ ') || undefined : undefined;
  return {
    capabilityText: t('summary.state'),
    count,
    latestLabel,
    supportsBadFilter: false,
  };
}

export function createStateFeature(config: StateFeatureConfig = {}, onAppend?: (entry: StateLogEntry) => void): StateFeature {
  const store = createObservableStore<StateLogEntry>();
  const issues: ConfigIssue[] = [];
  let context: FeatureContext | undefined;
  let active = false;
  let nextId = 0;
  let cleanups: Array<() => void> = [];
  const current = () => active && !!context?.isCurrent() && !context.signal.aborted;
  const status = () => {
    if (current()) {
      context!.setStatus({
        phase: issues.length ? 'error' : store.getData().length ? 'ready' : 'empty',
        issues: [...issues],
      });
    }
  };
  const record = (storeId: string, event: StateEvent) => {
    if (!current()) { return; }
    const snapshot = sanitizeDebugLogEntry(event) as StateEvent;
    const explicitSummary = typeof snapshot.summary === 'string' ? snapshot.summary.trim() : '';
    const summary = explicitSummary || summarizeStateDiff(snapshot.before, snapshot.after, snapshot.action);
    const entry: StateLogEntry = {
      ...snapshot,
      ...(summary ? { summary } : {}),
      storeId,
      id: String(nextId++),
      timestamp: Date.now(),
    };
    store.push(entry, config.maxLogs ?? 200);
    onAppend?.(entry);
    status();
  };
  const dispose = () => {
    active = false;
    context?.signal.removeEventListener('abort', dispose);
    context = undefined;
    const releases = cleanups; cleanups = [];
    releases.forEach(release => release());
    store.clear();
  };
  return {
    name: 'state',
    label: 'State',
    status: { phase: 'initializing', issues: [] },
    renderContent: StateLogTab,
    getSummary: summarizeState,
    dispose,
    getSnapshot: store.getData,
    subscribe: store.subscribe,
    clear() { store.clear(); status(); },
    record,
    start(ctx) {
      if (active || ctx.signal.aborted || !ctx.isCurrent()) { return; }
      context = ctx; active = true; issues.length = 0;
      ctx.signal.addEventListener('abort', dispose, { once: true });
      config.adapters?.forEach((adapter, index) => {
        if (!current()) { return; }
        let initialized = false;
        let before: unknown;
        const release = observeSource(adapter, {
          signal: ctx.signal,
          onSnapshot(value) {
            if (!current()) { return; }
            const after = sanitizeDebugLogEntry(value);
            if (initialized) { record(adapter.id, { action: 'change', before, after }); }
            before = after;
            initialized = true;
          },
          onError(error) {
            issues.push({ path: `state.adapters[${index}]`, message: error instanceof Error ? error.message : String(error) });
            status();
          },
        });
        if (current()) { cleanups.push(release); }
        else { release(); }
      });
      status();
    },
  };
}
