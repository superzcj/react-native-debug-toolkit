import { NetworkLogTab } from './NetworkLogTab';
import type { NetworkLogEntry } from '../../types';
import type { FeatureSummary } from '../../types/feature';
import { createChannelFeature } from '../../utils/createChannelFeature';
import { createEventChannel } from '../../utils/createEventChannel';
import { persistedLogLimit, type LogRuntimeContext } from '../../utils/logRuntime';
import {
  resetInterceptors,
  startFetch,
  startXMLHttpRequest,
  type NetworkLogPayload,
} from '../../utils/httpInterceptor';
import { matchesSearchQuery } from '../../ui/panel/filterFeatureSnapshot';
import { t } from '../../i18n';

function isUrlExcluded(url: string, patterns: readonly (string | RegExp)[]): boolean {
  if (!url) return false;
  return patterns.some((pattern) => {
    if (!(pattern instanceof RegExp)) {
      return url.includes(pattern);
    }
    // A RegExp can carry lastIndex across requests; matching must be stateless.
    return new RegExp(pattern.source, pattern.flags).test(url);
  });
}

function isFailedNetworkEntry(item: NetworkLogEntry): boolean {
  return Boolean(item.error || (item.response?.status ?? 0) >= 400);
}

function extractPath(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname + parsed.search;
  } catch {
    return url;
  }
}

function summarizeNetwork(items: NetworkLogEntry[]): FeatureSummary {
  const count = items.length;
  let badCount = 0;
  let latestLabel: string | undefined;

  if (count > 0) {
    for (const item of items) {
      if (isFailedNetworkEntry(item)) badCount++;
    }
    const last = items[count - 1]!;
    const method = last.request?.method?.toUpperCase() ?? '';
    const path = extractPath(last.request?.url ?? '');
    const status = last.response?.status;
    latestLabel = [method, path, status].filter(Boolean).join(' ');
  }

  return {
    capabilityText: t('summary.network'),
    count,
    badCount: badCount > 0 ? badCount : undefined,
    latestLabel,
    supportsBadFilter: count > 0,
  };
}

export interface NetworkFeatureConfig {
  excludeUrls?: readonly (string | RegExp)[];
  /** Maximum number of network logs to keep (default: 200) */
  maxLogs?: number;
}

export const createNetworkFeature = (
  config: NetworkFeatureConfig | undefined,
  runtime: LogRuntimeContext,
  onAppend?: (entry: NetworkLogEntry) => void,
) => {
  const networkChannel = createEventChannel<NetworkLogPayload>();
  const userExclusions = [...(config?.excludeUrls ?? [])];

  return createChannelFeature<NetworkLogPayload, NetworkLogEntry>(
    () => networkChannel,
    (payload, id) => ({ ...payload, id }),
    {
      name: 'network',
      label: 'Network',
      renderContent: NetworkLogTab,
      getSummary: summarizeNetwork,
      filterSnapshot: (entries, query, onlyErrors) =>
        entries.filter((item) => (!onlyErrors || isFailedNetworkEntry(item)) && matchesSearchQuery(item, query)),
      maxLogs: config?.maxLogs,
      persist: {
        storage: runtime.logStorage,
        storageKey: runtime.sessionManager.getLogStorageKey('network_logs'),
        maxPersist: persistedLogLimit('network', config?.maxLogs ?? 200),
        isActive: () => runtime.active,
      },
      onAppend,
      onSetup: () => {
        const emit = (entry: NetworkLogPayload) => networkChannel.emit(entry);
        const excluded = userExclusions.length
          ? (url: string) => isUrlExcluded(url, userExclusions)
          : undefined;
        const stopXhr = startXMLHttpRequest(emit, excluded);
        const stopFetch = startFetch(emit, excluded);
        return () => {
          stopXhr();
          stopFetch();
        };
      },
    },
  );
};

/** Reset module-level interceptor registrations for testing */
export function _resetNetworkForTesting(): void {
  resetInterceptors();
}
