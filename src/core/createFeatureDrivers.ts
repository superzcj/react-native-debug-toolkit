import type { AnyDebugFeature, DebugFeature, FeatureDataProvider } from '../types/feature';
import type { DebugActions, FeatureStatus } from '../types/debug';
import type { FeatureContext, FeatureDriver, RuntimeDependencies } from './runtimeTypes';
import type { FeatureKey } from './featureCatalog';
import type { ToolkitHubStatus } from './DebugToolkit';
import { createLogChannelFeature } from '../features/logChannels';
import { LogChannelTab } from '../features/logChannels/LogChannelTab';
import type { LogChannelConfig } from '../types/logChannel';
import { FEATURE_LABELS, isChannelKey } from './featureCatalog';
import type { LogRuntimeContext } from '../utils/logRuntime';
import { createNetworkFeature } from '../features/network';
import { createConsoleLogFeature } from '../features/console';
import { createNativeLogsFeature } from '../features/nativeLogs';
import { createStateFeature } from '../features/state';
import { createNavigationLogFeature } from '../features/navigation';
import { createTrackFeature } from '../features/track';
import { createDevConnectFeature } from '../features/devConnect';
import { createClipboardFeature } from '../features/clipboard';
import { createSessionHistoryFeature } from '../features/sessionHistory';
import { createEnvironmentFeature } from '../features/environment';
import { createQuickAccountsFeature } from '../features/quickAccounts/createQuickAccountsFeature';
import { createTabsFeature } from '../features/tabs';
import { createViewInspectorFeature } from '../features/viewInspector';
import { HubClient } from '../utils/HubClient';
import {
  acquireIgnoredEndpoints,
  matchesIgnoredEndpoint,
  normalizeIgnoredEndpoint,
} from '../utils/httpInterceptor';
import { copyToComputer, logToComputer, phoneCopyChannel } from '../utils/copyToComputer';
import type { ConsoleLogEntry } from '../types/logs';

export interface FeatureDriverBinding extends FeatureDriver {
  feature: DebugFeature<any>;
  actions: Partial<DebugActions>;
}

function wrapFeature(target: AnyDebugFeature, overrides: PropertyDescriptorMap): AnyDebugFeature {
  const descriptors = Object.getOwnPropertyDescriptors(target);
  for (const [key, desc] of Object.entries(descriptors)) {
    if (key !== 'renderContent' && typeof desc.value === 'function') {
      descriptors[key] = { ...desc, value: desc.value.bind(target) };
    }
  }
  return Object.create(Object.getPrototypeOf(target), { ...descriptors, ...overrides });
}

/** One registry per host. All captured instances use the supplied log runtime. */
export function createFeatureDrivers(services: {
  logs: LogRuntimeContext;
  debugBuild: boolean;
  connectEnabled?: boolean;
  configuredEndpoint?: string;
  signal?: AbortSignal;
  getFeatureStatus?: (key: FeatureKey) => FeatureStatus | undefined;
  onHubStatusChange?: (hubStatus: ToolkitHubStatus) => void;
  panel: { open(): void; close(): void };
}): RuntimeDependencies['createDriver'] {
  const features = new Map<FeatureKey, DebugFeature<any>>();
  let consoleFeature: ReturnType<typeof createConsoleLogFeature> | undefined;
  const provider: FeatureDataProvider = {
    get features() { return [...features.values()]; },
  };
  const hubClient = new HubClient({ featureProvider: provider });
  const isConnectActive = () => services.connectEnabled ?? features.has('connect');
  const preconfiguredIgnore = services.connectEnabled !== false && services.configuredEndpoint
    ? normalizeIgnoredEndpoint(services.configuredEndpoint)
    : '';
  const releasePreconfiguredIgnore = preconfiguredIgnore
    ? acquireIgnoredEndpoints(Symbol('host-hub-endpoint'), (url) => matchesIgnoredEndpoint(url, preconfiguredIgnore))
    : undefined;

  const emitHubStatus = () => {
    if (!services.onHubStatusChange) return;
    if (!isConnectActive()) {
      services.onHubStatusChange({ state: 'disabled', streaming: false });
      return;
    }
    const hub = hubClient.getStatus();
    const paused = hubClient.isSyncPaused();
    const streaming = hubClient.isActive() && !paused && hub.state === 'connected';
    const state = paused && hub.state === 'connected' ? 'paused' : hub.state;
    const endpoint = hubClient.getEffectiveEndpoint() || services.configuredEndpoint || undefined;
    services.onHubStatusChange({
      state,
      streaming,
      ...(endpoint ? { endpoint } : {}),
    });
  };
  const unsubHubStatus = hubClient.subscribeStatus(emitHubStatus);
  const unsubHubEndpoint = hubClient.subscribeEndpoint(emitHubStatus);
  services.signal?.addEventListener('abort', () => {
    releasePreconfiguredIgnore?.();
    unsubHubStatus();
    unsubHubEndpoint();
    hubClient.dispose();
  }, { once: true });
  emitHubStatus();

  const pushHub = (type: string) => (entry: Parameters<HubClient['capture']>[1]) => {
    if (isConnectActive()) hubClient.capture(type, entry);
  };
  const copy: DebugActions['copyToComputer'] = (text, options) => {
    let entry: ConsoleLogEntry | undefined;
    return copyToComputer(text, {
      ...options, enabled: services.logs.active,
      channels: {
        copyPhone: services.logs.active ? phoneCopyChannel() : undefined,
        recordConsole: consoleFeature ? (content, label) => {
          entry = consoleFeature!.record(content, label);
          if (entry && services.debugBuild) { logToComputer(content, label); }
        } : undefined,
        sendHub: (content, label) => hubClient.sendCopy(content, label, entry),
      },
    });
  };
  return config => {
    const options = config.options;
    let rawFeature: AnyDebugFeature;
    const actions: Partial<DebugActions> = {};
    switch (config.key) {
      case 'network': rawFeature = createNetworkFeature(options, services.logs, pushHub('network')); break;
      case 'console':
        consoleFeature = createConsoleLogFeature(options, services.logs, pushHub('console'));
        rawFeature = consoleFeature; break;
      case 'native': rawFeature = createNativeLogsFeature(options, services.logs, pushHub('native')); break;
      case 'state': {
        const state = createStateFeature(options, pushHub('state')); rawFeature = state; actions.state = state.record; break;
      }
      case 'navigation': {
        const navigation = createNavigationLogFeature(options, pushHub('navigation')); rawFeature = navigation; actions.navigation = navigation.record; break;
      }
      case 'track': {
        const track = createTrackFeature(options, services.logs, pushHub('track')); rawFeature = track;
        actions.track = (name, data) => track.record({ eventName: name, ...(data === undefined ? {} : { data }) }); break;
      }
      case 'connect':
        rawFeature = createDevConnectFeature(options, { client: hubClient, isDebugBuild: services.debugBuild });
        actions.setSessionMeta = meta => hubClient.setSessionMeta(meta);
        break;
      case 'clipboard': rawFeature = createClipboardFeature({}, copy); actions.copyToComputer = copy; break;
      case 'history': rawFeature = createSessionHistoryFeature(services.logs); break;
      case 'environment': {
        const environment = createEnvironmentFeature(options, services.logs);
        rawFeature = environment;
        actions.environment = { switchTo: environment.switchEnvironment };
        break;
      }
      case 'accounts': {
        const accounts = createQuickAccountsFeature(options, { preferenceStorage: services.logs.preferenceStorage,
          get active() { return services.logs.active; }, closePanel: services.panel.close });
        rawFeature = accounts; actions.accounts = accounts.actions; break;
      }
      case 'tabs': rawFeature = createTabsFeature(options); break;
      case 'viewInspector': rawFeature = createViewInspectorFeature(); break;
      default: {
        if (!isChannelKey(config.key)) throw new Error('Unknown feature');
        const channel = createLogChannelFeature(options as unknown as LogChannelConfig, services.logs, pushHub(config.key));
        rawFeature = { ...channel, renderContent: LogChannelTab };
        actions.log = (_id, input) => channel.record(input);
      }
    }

    let context: FeatureContext | undefined;
    let live = false;
    let releaseCapabilities: (() => void) | undefined;
    let status: FeatureStatus = { phase: 'initializing', issues: [] };
    const hasDynamicLabel = Boolean(Object.getOwnPropertyDescriptor(rawFeature, 'label')?.get);
    const feature = wrapFeature(rawFeature, {
      name: { value: config.key, enumerable: true, configurable: true },
      ...(isChannelKey(config.key) || !hasDynamicLabel
        ? {
            label: {
              value: isChannelKey(config.key) ? String(options.title) : FEATURE_LABELS[config.key],
               enumerable: true,
              configurable: true,
            },
          }
        : {}),
      status: {
        get: () => services.getFeatureStatus?.(config.key) ?? status,
        enumerable: true,
        configurable: true,
      },
    });
    features.set(config.key, feature);
    if (config.key === 'connect') emitHubStatus();

    const current = () => live && services.logs.active && !!context?.isCurrent() && !context.signal.aborted;
    const publish = (next: FeatureStatus) => {
      if (!current() || (status.phase === next.phase && status.issues.length === next.issues.length
        && status.issues.every((issue, i) => issue.path === next.issues[i]?.path && issue.message === next.issues[i]?.message))) return;
      status = next; context!.setStatus(next);
    };
    const syncCapabilityIssues = () => {
      if (!current()) { return; }
      const issues = services.logs.getCapabilityIssues().filter(issue => issue.path === config.key);
      if (issues.length) { publish({ phase: 'unavailable', issues }); }
    };

    const binding: FeatureDriverBinding = {
      feature,
      actions,
      async start(ctx) {
        if (live || ctx.signal.aborted || !ctx.isCurrent()) { return; }
        context = ctx; live = true;
        releaseCapabilities = services.logs.subscribeCapabilities(syncCapabilityIssues);
        await rawFeature.start({ ...ctx, setStatus: publish });
        syncCapabilityIssues();
      },
      dispose() {
        live = false;
        releaseCapabilities?.();
        releaseCapabilities = undefined;
        if (features.get(config.key) === feature) {
          features.delete(config.key);
          if (config.key === 'connect') emitHubStatus();
        }
        rawFeature.dispose();
      },
    };
    return binding;
  };
}
