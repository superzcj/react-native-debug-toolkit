import type { DebugFeature, FeatureDataProvider } from '../types/feature';
import type { DebugActions, FeatureStatus } from '../types/debug';
import type { FeatureContext, FeatureDriver, RuntimeDependencies } from './runtimeTypes';
import type { FeatureKey } from './featureCatalog';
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
import { copyToComputer, logToComputer, phoneCopyChannel } from '../utils/copyToComputer';
import type { ConsoleLogEntry } from '../types/logs';

export interface FeatureDriverBinding extends FeatureDriver {
  feature: DebugFeature<any>;
  actions: Partial<DebugActions>;
}

/** One registry per host. All captured instances use the supplied log runtime. */
export function createFeatureDrivers(services: {
  logs: LogRuntimeContext;
  debugBuild: boolean;
  connectEnabled?: boolean;
  panel: { open(): void; close(): void };
}): RuntimeDependencies['createDriver'] {
  const features = new Map<FeatureKey, DebugFeature<any>>();
  let consoleFeature: ReturnType<typeof createConsoleLogFeature> | undefined;
  const provider: FeatureDataProvider = {
    get features() { return [...features.values()]; },
    subscribe: () => () => {},
  };
  const hubClient = new HubClient({ featureProvider: provider });
  const pushHub = (type: string) => (entry: Parameters<HubClient['capture']>[1]) => {
    if (services.connectEnabled ?? features.has('connect')) hubClient.capture(type, entry);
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
    let feature: DebugFeature<any> & Partial<FeatureDriver>;
    const actions: Partial<DebugActions> = {};
    switch (config.key) {
      case 'network': feature = createNetworkFeature(options, services.logs, pushHub('network')); break;
      case 'console':
        consoleFeature = createConsoleLogFeature(options, services.logs, pushHub('console'));
        feature = consoleFeature; break;
      case 'native': feature = createNativeLogsFeature(options, services.logs, pushHub('native')); break;
      case 'state': {
        const state = createStateFeature(options, pushHub('state')); feature = state; actions.state = state.record; break;
      }
      case 'navigation': {
        const navigation = createNavigationLogFeature(options, pushHub('navigation')); feature = navigation; actions.navigation = navigation.record; break;
      }
      case 'track': {
        const track = createTrackFeature(options, services.logs, pushHub('track')); feature = track;
        actions.track = (name, data) => track.record({ eventName: name, ...(data === undefined ? {} : { data }) }); break;
      }
      case 'connect':
        feature = createDevConnectFeature(options, { client: hubClient, isDebugBuild: services.debugBuild });
        actions.setSessionMeta = meta => hubClient.setSessionMeta(meta);
        break;
      case 'clipboard': feature = createClipboardFeature({}, copy); actions.copyToComputer = copy; break;
      case 'history': feature = createSessionHistoryFeature(services.logs); break;
      case 'environment': {
        const environment = createEnvironmentFeature(options, services.logs);
        feature = environment;
        actions.environment = { switchTo: environment.switchEnvironment };
        break;
      }
      case 'accounts': {
        const accounts = createQuickAccountsFeature(options, { preferenceStorage: services.logs.preferenceStorage,
          get active() { return services.logs.active; }, closePanel: services.panel.close });
        feature = accounts; actions.accounts = accounts.actions; break;
      }
      case 'tabs': feature = createTabsFeature(options); break;
      case 'viewInspector': feature = createViewInspectorFeature(); break;
      default: {
        if (!isChannelKey(config.key)) throw new Error('Unknown feature');
        const channel = createLogChannelFeature(options as unknown as LogChannelConfig, services.logs, pushHub(config.key));
        feature = channel; feature.renderContent = LogChannelTab;
        actions.log = (_id, input) => channel.record(input);
      }
    }
    feature.name = config.key;
    Object.defineProperty(feature, 'label', { configurable: true, value: isChannelKey(config.key) ? String(options.title) : FEATURE_LABELS[config.key] });
    features.set(config.key, feature);
    let context: FeatureContext | undefined;
    let live = false;
    let releaseSnapshot: (() => void) | undefined;
    let releaseCapabilities: (() => void) | undefined;
    let status: FeatureStatus = { phase: 'initializing', issues: [] };
    Object.defineProperty(feature, 'status', { configurable: true, get: () => status });
    const current = () => live && services.logs.active && !!context?.isCurrent() && !context.signal.aborted;
    const publish = (next: FeatureStatus) => {
      if (!current() || (status.phase === next.phase && status.issues.length === next.issues.length
        && status.issues.every((issue, i) => issue.path === next.issues[i]?.path && issue.message === next.issues[i]?.message))) return;
      status = next; context!.setStatus(next);
    };
    const updateLegacyStatus = () => {
      if (!current()) { return; }
      const issues = services.logs.getCapabilityIssues().filter(issue => issue.path === config.key);
      if (issues.length) { publish({ phase: 'unavailable', issues }); return; }
      if (feature.start) { return; }
      const snapshot = feature.getSnapshot();
      publish({ phase: Array.isArray(snapshot) && !snapshot.length ? 'empty' : 'ready', issues: [] });
    };
    const binding: FeatureDriverBinding = {
      feature, actions,
      async start(ctx) {
        if (live || ctx.signal.aborted || !ctx.isCurrent()) { return; }
        context = ctx; live = true;
        releaseCapabilities = services.logs.subscribeCapabilities(updateLegacyStatus);
        releaseSnapshot = feature.subscribe?.(updateLegacyStatus);
        if (feature.start) { await feature.start({ ...ctx, setStatus: publish }); }
        else { await feature.setup(); }
        updateLegacyStatus();
      },
      dispose() {
        live = false;
        releaseSnapshot?.(); releaseCapabilities?.();
        releaseSnapshot = undefined; releaseCapabilities = undefined;
        if (feature.dispose) { feature.dispose(); } else { feature.cleanup(); }
      },
    };
    return binding;
  };
}
