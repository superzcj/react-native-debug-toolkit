import { sanitizeDebugLogEntry } from '../../utils/deviceReport';
import { TrackLogTab } from './TrackLogTab';
import type { DebugFeature, TrackLogEntry } from '../../types';
import type { FeatureSummary } from '../../types/feature';
import { createEventChannel } from '../../utils/createEventChannel';
import { createChannelFeature } from '../../utils/createChannelFeature';
import { persistedLogLimit, type LogRuntimeContext } from '../../utils/logRuntime';
import type { FeatureContext, FeatureDriver } from '../../core/runtimeTypes';
import { t } from '../../i18n';

export interface TrackEventData {
  eventName: string;
  [key: string]: unknown;
}

type TrackLogPayload = TrackEventData & { timestamp: number };

export interface TrackFeatureConfig {
  /** Maximum number of track events to keep (default: 200) */
  maxLogs?: number;
}

export interface TrackFeature extends DebugFeature<TrackLogEntry[]>, FeatureDriver {
  record(event: TrackEventData): void;
}

function summarizeTrack(items: TrackLogEntry[]): FeatureSummary {
  const count = items.length;
  return {
    capabilityText: t('summary.track'),
    count,
    latestLabel: count > 0 ? items[count - 1]?.eventName : undefined,
    supportsBadFilter: false,
  };
}

export const createTrackFeature = (
  config: TrackFeatureConfig | undefined,
  runtime: LogRuntimeContext,
  onAppend?: (entry: TrackLogEntry) => void,
): TrackFeature => {
  const channel = createEventChannel<TrackLogPayload>();
  let active = false;
  let context: FeatureContext | undefined;
  const current = () => active && runtime.active && (!context || (context.isCurrent() && !context.signal.aborted));
  const base = createChannelFeature(
    () => channel,
    (payload, id) => ({ ...payload, id }),
    {
      name: 'track',
      label: 'Track',
      renderContent: TrackLogTab,
      getSummary: summarizeTrack,
      maxLogs: config?.maxLogs,
      onAppend,
      beforePush: payload => current() ? payload : null,
      persist: {
        storage: runtime.logStorage,
        storageKey: runtime.sessionManager.getLogStorageKey('track_logs'),
        maxPersist: persistedLogLimit('track', config?.maxLogs ?? 200),
        isActive: () => runtime.active,
      },
    },
  );
  const status = () => {
    if (current()) { context?.setStatus({ phase: base.getSnapshot().length ? 'ready' : 'empty', issues: [] }); }
  };
  const record = (event: TrackEventData) => {
    if (!current()) { return; }
    const snapshot = sanitizeDebugLogEntry(event) as TrackEventData;
    channel.emit({ ...snapshot, timestamp: Date.now() });
    status();
  };
  const dispose = () => {
    active = false;
    context?.signal.removeEventListener('abort', dispose);
    context = undefined;
    base.dispose();
  };
  return {
    ...base,
    dispose,
    record,
    clear() { base.clear?.(); status(); },
    async start(ctx) {
      if (active || !runtime.active || ctx.signal.aborted || !ctx.isCurrent()) { return; }
      context = ctx;
      active = true;
      ctx.signal.addEventListener('abort', dispose, { once: true });
      await base.start({ ...ctx, setStatus() {} });
      status();
    },
  };
};
