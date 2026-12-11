import type { ComponentType } from 'react';
import type {
  DebugFeature,
  DebugFeatureListener,
  DebugFeatureRenderProps,
  FeatureContext,
  FeatureSummary,
} from '../types/feature';
import type { EventChannel } from './createEventChannel';
import { createObservableStore, type ObservableStore } from './createObservableStore';
import {
  createPersistedObservableStore,
  type PersistedObservableStore,
} from './createPersistedObservableStore';
import { sanitizeDebugLogEntry } from './deviceReport';
import type { StorageAdapter } from './StorageAdapter';

const DEFAULT_MAX_LOGS = 200;

export interface ChannelFeaturePersistConfig<TEntry> {
  storage: StorageAdapter;
  storageKey: string;
  maxPersist: number;
  debounceMs?: number;
  serialize?: (entry: TEntry) => unknown;
  isActive?: () => boolean;
}

/**
 * Generic factory for features that subscribe to an event channel.
 */
export function createChannelFeature<TPayload, TEntry extends { id?: string }>(
  getChannel: () => EventChannel<TPayload>,
  toEntry: (payload: TPayload, id: string) => TEntry,
  options: {
    name: string;
    label: string;
    renderContent?: ComponentType<DebugFeatureRenderProps<TEntry[]>>;
    getSummary?: (snapshot: TEntry[]) => FeatureSummary;
    filterSnapshot?: (snapshot: TEntry[], query: string, onlyErrors: boolean) => TEntry[];
    maxLogs?: number;
    persist?: ChannelFeaturePersistConfig<TEntry>;
    /** Return null to skip, or the (possibly modified) payload to proceed. */
    beforePush?: (payload: TPayload) => TPayload | null;
    onAppend?: (entry: TEntry) => void;
    /** Called after channel subscription in start. Return a cleanup function. */
    onSetup?: () => (() => void) | void;
  },
): DebugFeature<TEntry[]> {
  const maxLogs = options.maxLogs ?? DEFAULT_MAX_LOGS;
  let nextId = 0;
  let logStore: ObservableStore<TEntry>;
  let persistedStore: PersistedObservableStore<TEntry> | null = null;
  let getId: () => string;

  if (options.persist) {
    const persisted = createPersistedObservableStore<TEntry>({
      storage: options.persist.storage,
      storageKey: options.persist.storageKey,
      maxPersist: options.persist.maxPersist,
      debounceMs: options.persist.debounceMs,
      serialize: options.persist.serialize,
      isActive: options.persist.isActive,
      maxEntries: maxLogs,
    });
    persistedStore = persisted;
    logStore = persisted;
    getId = () => persisted.nextId();
  } else {
    logStore = createObservableStore<TEntry>();
    getId = () => String(nextId++);
  }

  let initialized = false;
  let context: FeatureContext | undefined;
  let unsubscribe: (() => void) | null = null;
  let customCleanup: (() => void) | null = null;

  const isCurrent = () =>
    initialized &&
    options.persist?.isActive?.() !== false &&
    (!context || (context.isCurrent() && !context.signal.aborted));

  const publishStatus = () => {
    if (isCurrent()) {
      context?.setStatus({
        phase: logStore.getData().length ? 'ready' : 'empty',
        issues: [],
      });
    }
  };

  const dispose = () => {
    context?.signal.removeEventListener('abort', dispose);
    context = undefined;
    customCleanup?.();
    customCleanup = null;
    unsubscribe?.();
    unsubscribe = null;
    if (persistedStore) {
      persistedStore.dispose();
    } else {
      logStore.clear();
    }
    initialized = false;
  };

  return {
    name: options.name,
    label: options.label,
    status: { phase: 'initializing', issues: [] },
    renderContent: options.renderContent,
    ...(options.getSummary ? { getSummary: options.getSummary } : {}),
    ...(options.filterSnapshot ? { filterSnapshot: options.filterSnapshot } : {}),
    start: (ctx: FeatureContext) => {
      if (
        initialized ||
        ctx.signal.aborted ||
        !ctx.isCurrent() ||
        options.persist?.isActive?.() === false
      ) {
        return;
      }
      context = ctx;
      ctx.signal.addEventListener('abort', dispose, { once: true });
      unsubscribe = getChannel().subscribe((payload) => {
        if (!isCurrent()) return;
        const snapshot = sanitizeDebugLogEntry(payload) as TPayload;
        const filtered = options.beforePush ? options.beforePush(snapshot) : snapshot;
        if (filtered == null) {
          return;
        }
        const entry = toEntry(filtered, getId());
        logStore.push(entry, maxLogs);
        options.onAppend?.(entry);
        publishStatus();
      });
      const cleanup = options.onSetup?.();
      if (cleanup) {
        customCleanup = cleanup;
      }
      initialized = true;
      if (persistedStore) {
        return persistedStore.ready.then(() => {
          publishStatus();
        });
      }
      publishStatus();
      return undefined;
    },
    dispose,
    getSnapshot: () => logStore.getData(),
    clear: () => {
      if (persistedStore) {
        persistedStore.clearPersisted();
      } else {
        logStore.clear();
      }
      publishStatus();
    },
    subscribe: (listener: DebugFeatureListener) => logStore.subscribe(listener),
  };
}
