import { NativeModules } from 'react-native';
import type { AnyDebugFeature, FeatureDataProvider } from '../types/feature';
import type { DebugQuickAction } from '../types/config';
import type { DebugActions, DebugReport, FeatureStatus, ReadyResult, SessionMeta } from '../types/debug';
import type { ToolkitRuntime, RuntimeDependencies } from './runtimeTypes';
import type { FeatureKey } from './featureCatalog';
import { FEATURE_LABELS, isChannelKey, isLogKey } from './featureCatalog';
import { normalizeConfig } from './config';
import { createToolkitRuntime } from './runtime';
import { createFeatureDrivers, type FeatureDriverBinding } from './createFeatureDrivers';
import { nativeIsDebugBuild } from '../features/devConnect/nativeDevConnect';
import { createLogRuntime, type LogRuntimeContext } from '../utils/logRuntime';
import { createDefaultLogStorage } from '../utils/StorageAdapter';
import { bindPreferenceStorage } from '../utils/debugPreferences';
import { configureLocale } from '../i18n';
import { copyToComputer } from '../utils/copyToComputer';
import { sanitizeDebugLogEntry } from '../utils/deviceReport';

const originalConsoleError = console.error.bind(console);

export interface ToolkitHostSnapshot {
  features: AnyDebugFeature[];
  panelOpen: boolean;
  panelTarget?: FeatureKey;
  panelRequest?: number;
  quickActions: readonly DebugQuickAction[];
}
export interface ToolkitHost extends ToolkitRuntime, FeatureDataProvider {
  readonly actions: DebugActions;
  getSnapshot(): ToolkitHostSnapshot;
  clearPanelTarget(): void;
}

/** Internal assembly entry. It allocates no storage, collectors or native work until start. */
export function createToolkitHost(input?: unknown): ToolkitHost {
  const config = normalizeConfig(input);
  const featureKeys = new Set(Object.keys(config.features) as FeatureKey[]);
  const panelOrder = [...new Set([...config.tabOrder.filter(key => featureKeys.has(key)), ...featureKeys])];
  const lifetime = new AbortController();
  const listeners = new Set<() => void>();
  const pages = new Map<FeatureKey, AnyDebugFeature>();
  const bindings = new Map<FeatureKey, FeatureDriverBinding>();
  let states: Partial<Record<FeatureKey, FeatureStatus>> = {};
  let snapshot: ToolkitHostSnapshot = { features: [], panelOpen: false, quickActions: [] };
  let result: ReadyResult = { status: 'not_started', features: {}, issues: [] };
  let started = false;
  let disposed = false;
  let logs: LogRuntimeContext | undefined;
  let nativeDetection: Promise<boolean | undefined> | undefined;
  let nativeDebug: boolean | undefined;
  let initialize: Promise<void> | undefined;
  let drivers: RuntimeDependencies['createDriver'] | undefined;
  let releasePreferences: (() => void) | undefined;
  let ready: Promise<ReadyResult> | undefined;
  let sessionMeta: SessionMeta | null | undefined;
  const fallbackDev = typeof __DEV__ === 'boolean' ? __DEV__ : undefined;
  const usable = () => !disposed && !lifetime.signal.aborted && (result.status === 'ready' || result.status === 'partial');
  const emit = () => { listeners.forEach(listener => { try { listener(); } catch { /* Observers cannot stop host cleanup. */ } }); };
  const detect = () => {
    nativeDetection ??= nativeIsDebugBuild().then(value => {
      if (!lifetime.signal.aborted) { nativeDebug = value ?? undefined; }
      return value ?? undefined;
    });
    return nativeDetection;
  };
  const releaseServices = () => {
    lifetime.abort(); logs?.dispose(); releasePreferences?.(); releasePreferences = undefined;
  };
  const panel = {
    open(target?: FeatureKey) {
      if (disposed || !snapshot.features.length) return;
      if (!target && snapshot.panelOpen && !snapshot.panelTarget) return;
      if (target && !snapshot.features.some(feature => feature.name === target)) return;
      snapshot = {
        ...snapshot,
        panelOpen: true,
        panelTarget: target,
        panelRequest: target ? (snapshot.panelRequest ?? 0) + 1 : snapshot.panelRequest,
      };
      emit();
    },
    close() {
      if (!snapshot.panelOpen) { return; }
      snapshot = { ...snapshot, panelOpen: false, panelTarget: undefined };
      emit();
    },
  };
  const startServices = () => {
    if (!initialize) {
      logs = createLogRuntime({
        channels: Object.values(config.features).filter(feature => isChannelKey(feature.key)).map(feature => ({id:String(feature.options.id),title:String(feature.options.title)})),
        history: { enabled: config.features.history.enabled && !config.features.history.issues.length,
          maxSessions: config.features.history.options.maxSessions as number },
        logDisk: createDefaultLogStorage(), preferenceDisk: createDefaultLogStorage(),
      });
      releasePreferences = bindPreferenceStorage(logs.preferenceStorage);
      initialize = Promise.all([detect(), logs.initialize(lifetime.signal)]).then(() => {
        if (disposed || lifetime.signal.aborted) { return; }
        configureLocale(config.locale);
        drivers = createFeatureDrivers({
          logs: logs!, debugBuild: nativeDebug ?? fallbackDev ?? false, panel,
          connectEnabled: config.features.connect.enabled && !config.features.connect.issues.length,
        });
      });
    }
    return initialize;
  };
  const runtime = createToolkitRuntime(config, {
    detectDebugBuild: () => detect(), fallbackDev,
    // iOS and Android register this module only in a native Debug build.
    get hasNativeViewInspector() {
      const inspector = NativeModules.DebugToolkitViewInspector as {
        show?: unknown;
        isAvailable?: unknown;
        getConstants?: () => Record<string, unknown> | undefined;
      } | undefined;
      if (typeof inspector?.show !== 'function') { return false; }
      const constants = typeof inspector.getConstants === 'function' ? inspector.getConstants() : undefined;
      const available = constants && 'isAvailable' in constants ? constants.isAvailable : inspector.isAvailable;
      return available !== false;
    },
    publish(next) {
      if (disposed) { return; }
      configureLocale(config.locale);
      states = next;
      snapshot = { ...snapshot, features: panelOrder.filter(key => !!states[key]).map(key => {
        let page = pages.get(key);
        if (!page) {
          page = {
            name: key, label: isChannelKey(key) ? String(config.features[key]!.options.title) : FEATURE_LABELS[key], get status() { return states[key]!; },
            setup() {}, cleanup() {}, getSnapshot: () => [],
            ...(config.features[key]!.action ? { action: true } : {}),
          };
          pages.set(key, page);
        }
        return page;
      }), quickActions: config.quickActions.enabled ? config.quickActions.items : [] };
      emit();
    },
    createDriver(feature) {
      let binding: FeatureDriverBinding | undefined;
      return {
        async start(context) {
          await startServices();
          if (disposed || !context.isCurrent() || context.signal.aborted || !drivers) { return; }
          binding = drivers(feature) as FeatureDriverBinding;
          if (!context.isCurrent() || context.signal.aborted) { binding.dispose(); return; }
          bindings.set(feature.key, binding);
          if (feature.key === 'connect' && sessionMeta !== undefined) {
            binding.actions.setSessionMeta?.(sessionMeta);
          }
          const page = binding.feature;
          Object.defineProperty(page, 'status', { configurable: true, get: () => states[feature.key]! });
          pages.set(feature.key, page);
          snapshot = { ...snapshot, features: snapshot.features.map(existing => existing.name === feature.key ? page : existing) };
          emit();
          if (!context.isCurrent() || context.signal.aborted) { return; }
          await binding.start(context);
        },
        dispose() { binding?.dispose(); },
      };
    },
  });
  const actions: DebugActions = {
    ready: () => host.ready,
    open: panel.open, close: panel.close,
    clear(key) {
      if (!usable()) { return; }
      for (const feature of [...bindings.keys()].filter(isLogKey)) {
        if (key === undefined || key === feature) { bindings.get(feature)?.feature.clear?.(); }
      }
    },
    log(id, input) {
      if (!usable()) return result.status === 'disabled' || disposed ? 'disabled' : 'not_ready';
      const key = `channel.${id}`;
      if (!isChannelKey(key)) return 'invalid';
      if (!config.features[key]) return 'invalid';
      return bindings.get(key)?.actions.log?.(id, input) ?? 'disabled';
    },
    track: (name, data) => { if (usable()) { bindings.get('track')?.actions.track?.(name, data); } },
    state: (id, event) => { if (usable()) { bindings.get('state')?.actions.state?.(id, event); } },
    navigation: event => { if (usable()) { bindings.get('navigation')?.actions.navigation?.(event); } },
    copyToComputer: (text, options) => usable() && bindings.get('clipboard')?.actions.copyToComputer
      ? bindings.get('clipboard')!.actions.copyToComputer!(text, options)
      : copyToComputer(text, { ...options, enabled: false, channels: {} }),
    setSessionMeta: meta => {
      if (disposed) { return; }
      sessionMeta = meta;
      bindings.get('connect')?.actions.setSessionMeta?.(meta);
    },
    environment: {
      switchTo: id => usable() ? bindings.get('environment')?.actions.environment?.switchTo(id) ?? Promise.resolve()
        : Promise.resolve(),
    },
    getReport() {
      const report: DebugReport = { status: result.status, features: {}, logs: {} };
      if (disposed || !snapshot.features.length) { return report; }
      report.features = Object.fromEntries(Object.entries(states).map(([key, status]) => [key, {
        phase: status!.phase, issues: status!.issues.map(issue => ({ ...issue })),
      }]));
      for (const key of [...bindings.keys()].filter(isLogKey)) {
        const feature = bindings.get(key)?.feature;
        if (feature) { report.logs[key] = (feature.getSnapshot() as unknown[]).map(entry => sanitizeDebugLogEntry(entry)); }
      }
      const connect = bindings.get('connect')?.feature.getSnapshot();
      if (connect?.appId) { report.appId = connect.appId; }
      if (logs) { report.sessionId = logs.sessionManager.getCurrentSession().id; }
      return report;
    },
    accounts: {
      switchTo: id => usable() ? bindings.get('accounts')?.actions.accounts?.switchTo(id) ?? Promise.resolve({ status: 'disabled' }) : Promise.resolve({ status: 'disabled' }),
      suspend: () => { if (usable()) { bindings.get('accounts')?.actions.accounts?.suspend(); } },
      resume: () => { if (usable()) { bindings.get('accounts')?.actions.accounts?.resume(); } },
      waitForIdle: () => bindings.get('accounts')?.actions.accounts?.waitForIdle() ?? Promise.resolve(),
    },
  };
  const host: ToolkitHost = {
    actions,
    get features() { return snapshot.features; },
    getSnapshot: () => snapshot,
    clearPanelTarget() {
      if (!snapshot.panelTarget) return;
      snapshot = { ...snapshot, panelTarget: undefined };
      emit();
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    get ready() { return ready ?? runtime.ready; },
    start() {
      if (started || disposed) { return; }
      started = true; runtime.start();
      ready = runtime.ready.then(next => {
        if (!disposed) { result = next; }
        if (next.status === 'error' && config.issues.length) {
          try { originalConsoleError('[DebugToolkit] Invalid configuration:', config.issues); } catch { /* Diagnostics cannot break the App. */ }
        }
        if (next.status === 'initialization_timeout' || next.status === 'error' || next.status === 'cancelled') { releaseServices(); }
        return next;
      });
    },
    dispose() {
      if (disposed) { return; }
      disposed = true; releaseServices(); runtime.dispose();
      result = { status: 'cancelled', features: {}, issues: [] };
      snapshot = { features: [], panelOpen: false, quickActions: [] }; emit(); listeners.clear();
    },
  };
  return host;
}
