import { AppState } from 'react-native';
import { DevConnectTab } from './DevConnectTab';
import { extractIpv4SubnetPrefix } from './hubAddressRecommendations';
import { isHubForeground, normalizeHubEndpoint, type HubClient } from '../../utils/HubClient';
import { getPreference, KEYS } from '../../utils/debugPreferences';
import { getHubActivation } from '../../utils/hubActivation';
import { getDeviceLocalIp, getNativeAppInfo, nativeIsDebugBuild, resolveAppId } from '../../utils/nativeBridge';
import { resolveAndApplyHubEndpoint } from './resolveAndApplyHubEndpoint';
import type { DebugFeature, DebugFeatureListener, FeatureSummary } from '../../types/feature';
import type { FeatureContext, FeatureDriver } from '../../core/runtimeTypes';
import type { DevConnectConfig, DevConnectState } from './types';
import { Colors } from '../../ui/theme/colors';
import { t } from '../../i18n';

export type { DevConnectConfig, DevConnectState } from './types';
export { nativeIsDebugBuild } from '../../utils/nativeBridge';
export { resolveAndApplyHubEndpoint } from './resolveAndApplyHubEndpoint';

const owners = new WeakMap<HubClient, symbol>();
export interface DevConnectFeature extends DebugFeature<DevConnectState>, FeatureDriver {}

function summarizeDevConnect(snap: DevConnectState): FeatureSummary {
  const endpoint = snap?.canonicalEndpoint?.trim() || undefined;
  return {
    capabilityText: t('summary.connect'),
    latestLabel: endpoint,
    statusLabel: endpoint ? t('summary.hubConfigured') : t('summary.hubNotConfigured'),
    statusColor: endpoint ? Colors.success : undefined,
    supportsBadFilter: false,
  };
}

export function createDevConnectFeature(
  config: DevConnectConfig,
  dependencies: { client: HubClient; isDebugBuild?: boolean },
): DevConnectFeature {
  const client = dependencies.client;
  const activation = getHubActivation();
  const configuredEndpoint = config.endpoint ? normalizeHubEndpoint(config.endpoint) || config.endpoint : '';
  const autoLive = config.autoLive === true;
  const listeners = new Set<DebugFeatureListener>();
  let context: FeatureContext | undefined;
  let lifecycle: AbortController | undefined;
  let probe: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;
  let releases: Array<() => void> = [];
  let debugBuild = false;
  let owner: symbol | undefined;
  const current = () => !!owner && owners.get(client) === owner && !!context?.isCurrent()
    && !context.signal.aborted && !lifecycle?.signal.aborted;
  const state: DevConnectState = {
    appId: resolveAppId(config.appId, undefined),
    canonicalEndpoint: configuredEndpoint,
    configuredEndpoint,
    subnetPrefix: null,
    client,
    isCurrent: current,
  };
  const notify = () => {
    if (!current()) { return; }
    listeners.forEach(listener => { try { listener(); } catch { /* isolated observer */ } });
  };
  const cancelDiscovery = () => {
    probe?.abort(); probe = undefined;
    if (retry !== undefined) { clearTimeout(retry); retry = undefined; }
  };
  const resolveEndpoint = async (): Promise<string | null> => {
    if (!current() || !state.appId || !isHubForeground()) { return null; }
    cancelDiscovery();
    const request = new AbortController();
    probe = request;
    const resolved = await resolveAndApplyHubEndpoint(configuredEndpoint || null, {
      client, signal: request.signal, isDev: debugBuild, automaticPort: activation.port,
      isCurrent: () => current() && probe === request,
    });
    if (!current() || probe !== request || request.signal.aborted) { return null; }
    state.canonicalEndpoint = client.getEffectiveEndpoint() || resolved || configuredEndpoint;
    notify();
    return resolved;
  };
  state.resolveEndpoint = resolveEndpoint;
  const discover = async () => {
    if (!isHubForeground()) return;
    const signal = lifecycle?.signal;
    const pending = resolveEndpoint();
    const request = probe;
    const resolved = await pending;
    if (!current() || !isHubForeground() || lifecycle?.signal !== signal || probe !== request) { return; }
    if (resolved) {
      retryAttempt = 0;
      client.connect({ live: true });
    } else {
      retry = setTimeout(() => { retry = undefined; void discover(); }, Math.min(1000 * 2 ** retryAttempt++, 30000));
    }
  };
  const dispose = () => {
    lifecycle?.abort();
    context?.signal.removeEventListener('abort', dispose);
    context = undefined;
    cancelDiscovery();
    releases.forEach(release => release()); releases = [];
    if (owner && owners.get(client) === owner) { owners.delete(client); client.disconnect(); }
    owner = undefined;
  };
  const start = async (ctx: FeatureContext) => {
    if (current() || ctx.signal.aborted || !ctx.isCurrent()) { return; }
    if (owner) { dispose(); }
    context = ctx; owner = Symbol('connect'); owners.set(client, owner);
    lifecycle = new AbortController();
    const started = lifecycle;
    ctx.signal.addEventListener('abort', dispose, { once: true });
    const [saved, localIp, info, nativeDebug] = await Promise.all([
      getPreference(KEYS.hubEndpoint).catch(() => null), getDeviceLocalIp(), getNativeAppInfo(), nativeIsDebugBuild(),
    ]);
    if (!current() || lifecycle !== started) { return; }
    debugBuild = dependencies.isDebugBuild ?? nativeDebug ?? (typeof __DEV__ !== 'undefined' && __DEV__);
    state.appId = resolveAppId(config.appId, info?.nativeApplicationId);
    state.subnetPrefix = localIp ? extractIpv4SubnetPrefix(localIp) : null;
    if ((config.appId !== undefined && !state.appId) || (config.endpoint !== undefined && !normalizeHubEndpoint(config.endpoint))) {
      client.disconnect();
      const path = config.appId !== undefined && !state.appId ? 'connect.appId' : 'connect.endpoint';
      state.reason = `Invalid ${path}.`;
      ctx.setStatus({ phase: 'error', issues: [{ path, message: state.reason }] }); notify(); return;
    }
    if (!state.appId) {
      client.disconnect();
      state.reason = 'App identity unavailable. Set connect.appId.';
      ctx.setStatus({ phase: 'unavailable', issues: [{ path: 'connect.appId', message: state.reason }] }); notify(); return;
    }
    state.reason = undefined;
    const manual = saved ? normalizeHubEndpoint(saved) : null;
    client.setDebugBuild(debugBuild);
    client.configure({ appId: state.appId, endpoint: configuredEndpoint || null });
    if (debugBuild && !activation.enabled && !(autoLive && (manual || configuredEndpoint))) { client.pauseSync(); }
    if (!current()) { return; }
    if (manual) { client.setRuntimeEndpoint(manual); }
    if (!current()) { return; }
    state.canonicalEndpoint = manual || configuredEndpoint;
    const shouldAutoConnect = () => (debugBuild && activation.enabled)
      || (autoLive && !!(client.getEffectiveEndpoint() || configuredEndpoint));
    releases.push(client.subscribeStatus(notify));
    releases.push(client.subscribeEndpoint(() => {
      cancelDiscovery(); retryAttempt = 0;
      state.canonicalEndpoint = client.getEffectiveEndpoint() || configuredEndpoint;
      notify();
      if (shouldAutoConnect() && current()) { void discover(); }
    }));
    if ((debugBuild && activation.enabled) || autoLive) {
      const subscription = AppState.addEventListener('change', appState => {
        if (appState !== 'active') cancelDiscovery();
        else if (current() && !client.isActive() && shouldAutoConnect()) void discover();
      });
      releases.push(() => subscription.remove());
    }
    ctx.setStatus({ phase: 'ready', issues: [] }); notify();
    if (shouldAutoConnect() && current()) { void discover(); }
  };
  return {
    name: 'connect',
    label: 'Connect',
    status: { phase: 'initializing', issues: [] },
    renderContent: DevConnectTab,
    getSummary: summarizeDevConnect,
    start,
    dispose,
    getSnapshot: () => ({ ...state, canonicalEndpoint: current() ? client.getEffectiveEndpoint() || state.canonicalEndpoint : state.canonicalEndpoint }),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
