// @ts-expect-error __DEV__ is a React Native global
global.__DEV__ = true;

import { NativeModules } from 'react-native';
import { applyHubEndpointPreference, DevConnectTab } from '../../features/devConnect/DevConnectTab';
import { createDevConnectFeature as createFeature } from '../../features/devConnect';
import type { FeatureContext } from '../../types/feature';
import { HubClient } from '../../utils/HubClient';
import { bindPreferenceStorage } from '../../utils/debugPreferences';
import { createResilientStorage } from '../../utils/StorageAdapter';

const hubFetch = jest.fn(async () => ({
  ok: true,
  status: 201,
  json: async () => ({ ok: true, sessionId: 'test-session', deviceId: 'test-device', ackThrough: 0 }),
}));
const hubClient = new HubClient({ fetch: hubFetch, featureProvider: { features: [] } });
const createDevConnectFeature = (config: Parameters<typeof createFeature>[0] = {}) =>
  createFeature(config, { client: hubClient });

const testCtx = (setStatus = jest.fn()): FeatureContext => {
  const controller = new AbortController();
  return {
    owner: Symbol('connect-test'),
    signal: controller.signal,
    isCurrent: () => !controller.signal.aborted,
    setStatus,
  };
};

jest.mock('../../features/devConnect/resolveAndApplyHubEndpoint', () => ({
  resolveAndApplyHubEndpoint: jest.fn(async () => 'http://10.20.4.10:3800'),
}));

jest.mock('../../utils/hubActivation', () => ({
  getHubActivation: jest.fn(() => ({ enabled: true, port: 3800 })),
}), { virtual: true });

jest.mock('../../utils/debugPreferences', () => ({
  ...jest.requireActual('../../utils/debugPreferences'),
  getPreference: jest.fn(),
}));

jest.mock('../../utils/nativeBridge', () => ({
  ...jest.requireActual('../../utils/nativeBridge'),
  getDeviceLocalIp: jest.fn(),
}));

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve();
  }
}

describe('createDevConnectFeature', () => {
  beforeEach(() => {
    delete NativeModules.DebugToolkitDevConnect;
    hubClient._resetForTesting();
    jest.clearAllMocks();
    const { getPreference } = jest.requireMock('../../utils/debugPreferences');
    getPreference.mockResolvedValue(null);
    const { getDeviceLocalIp } = jest.requireMock('../../utils/nativeBridge');
    getDeviceLocalIp.mockResolvedValue(null);
    const { getHubActivation } = jest.requireMock('../../utils/hubActivation');
    getHubActivation.mockReturnValue({ enabled: true, port: 3800 });
  });

  afterEach(() => {
    jest.useRealTimers();
    // @ts-expect-error __DEV__ is a React Native global
    global.__DEV__ = true;
    const { AppState } = require('react-native');
    AppState.currentState = 'active';
    jest.restoreAllMocks();
    hubClient._resetForTesting();
  });

  it('resolves native app identity without config and reports missing identity as unavailable', async () => {
    const feature = createDevConnectFeature();
    const setStatus = jest.fn();
    await feature.start(testCtx(setStatus));
    expect(feature.getSnapshot().appId).toBeNull();
    expect(setStatus).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'unavailable',
      issues: [{ path: 'connect.appId', message: expect.stringContaining('connect.appId') }],
    }));
    feature.dispose();
    NativeModules.DebugToolkitDevConnect = { getAppInfo: async () => ({ nativeApplicationId: 'com.native.app' }) };
    const native = createDevConnectFeature();
    await native.start(testCtx(setStatus));
    expect(native.getSnapshot().appId).toBe('com.native.app');
    native.dispose();
  });

  it('does not wait for discovery in local start and cancels discovery/retries on disposal', async () => {
    jest.useFakeTimers();
    let finish!: (result: string | null) => void;
    const { resolveAndApplyHubEndpoint } = jest.requireMock('../../features/devConnect/resolveAndApplyHubEndpoint');
    resolveAndApplyHubEndpoint.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const connect = jest.spyOn(hubClient, 'connect');
    const feature = createDevConnectFeature({ appId: 'app' });
    await feature.start(testCtx());
    const options = resolveAndApplyHubEndpoint.mock.calls.at(-1)[1];
    feature.dispose();
    expect(options.signal.aborted).toBe(true);
    finish('http://late:3800');
    await flushPromises();
    expect(connect).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('retries a missing Hub in the background and clears the retry when disposed', async () => {
    jest.useFakeTimers();
    const { resolveAndApplyHubEndpoint } = jest.requireMock('../../features/devConnect/resolveAndApplyHubEndpoint');
    resolveAndApplyHubEndpoint.mockResolvedValue(null);
    const feature = createDevConnectFeature({ appId: 'app' });
    void feature.start(testCtx());
    await flushPromises();
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(resolveAndApplyHubEndpoint).toHaveBeenCalledTimes(2);
    feature.dispose();
    expect(jest.getTimerCount()).toBe(0);
    resolveAndApplyHubEndpoint.mockResolvedValue('http://10.20.4.10:3800');
  });

  it('honors a native Release build even when JS dev is true', async () => {
    NativeModules.DebugToolkitDevConnect = { isDebugBuild: async () => false };
    const connect = jest.spyOn(hubClient, 'connect');
    const { resolveAndApplyHubEndpoint } = jest.requireMock('../../features/devConnect/resolveAndApplyHubEndpoint');
    const feature = createDevConnectFeature({ appId: 'app', endpoint: 'http://configured:3800' });
    void feature.start(testCtx());
    await flushPromises();
    expect(resolveAndApplyHubEndpoint).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    feature.dispose();
  });

  it('reports invalid explicit config as an error before starting requests', async () => {
    const setStatus = jest.fn();
    const feature = createDevConnectFeature({ appId: 'app', endpoint: 'https://invalid/path' });
    await feature.start(testCtx(setStatus));
    expect(setStatus).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'error',
      issues: [expect.objectContaining({ path: 'connect.endpoint' })],
    }));
    expect(hubClient.isActive()).toBe(false);
    feature.dispose();
  });

  it('drops native info after owner release and does not disconnect a replacement owner', async () => {
    let finish!: (value: { nativeApplicationId: string }) => void;
    NativeModules.DebugToolkitDevConnect = { getAppInfo: () => new Promise(resolve => { finish = resolve; }) };
    const old = createDevConnectFeature();
    void old.start(testCtx());
    await flushPromises();
    old.dispose();
    finish({ nativeApplicationId: 'old-app' });
    await flushPromises();
    expect(old.getSnapshot().appId).toBeNull();
    delete NativeModules.DebugToolkitDevConnect;
    const replacement = createDevConnectFeature({ appId: 'new-app' });
    void replacement.start(testCtx());
    await flushPromises();
    const disconnect = jest.spyOn(hubClient, 'disconnect');
    old.dispose();
    expect(disconnect).not.toHaveBeenCalled();
    replacement.dispose();
  });

  it('uses appId and endpoint to configure and start the shared Hub during feature start', async () => {
    const configure = jest.spyOn(hubClient, 'configure').mockImplementation(() => undefined);
    const connect = jest.spyOn(hubClient, 'connect').mockImplementation(() => undefined);
    const { resolveAndApplyHubEndpoint } = jest.requireMock(
      '../../features/devConnect/resolveAndApplyHubEndpoint',
    );

    const feature = createDevConnectFeature({
      appId: 'com.example.audit',
      endpoint: 'http://10.20.4.10:3800',
    });

    expect(feature.renderContent).toBe(DevConnectTab);
    expect(feature.getSnapshot()).toMatchObject({
      appId: 'com.example.audit',
      canonicalEndpoint: 'http://10.20.4.10:3800',
    });

    void feature.start(testCtx());
    await flushPromises();

    expect(configure).toHaveBeenCalledWith({
      appId: 'com.example.audit',
      endpoint: 'http://10.20.4.10:3800',
    });
    expect(resolveAndApplyHubEndpoint).toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);
    feature.dispose();
  });

  it('allows Debug start without a configured endpoint', async () => {
    const configure = jest.spyOn(hubClient, 'configure').mockImplementation(() => undefined);
    const connect = jest.spyOn(hubClient, 'connect').mockImplementation(() => undefined);

    const feature = createDevConnectFeature({
      appId: 'com.example.audit',
    });

    void feature.start(testCtx());
    await flushPromises();

    expect(configure).toHaveBeenCalledWith({
      appId: 'com.example.audit',
      endpoint: null,
    });
    expect(connect).toHaveBeenCalledTimes(1);
    feature.dispose();
  });

  it('keeps endpoint changes and clears live when preference persistence rejects', async () => {
    const storageError = new Error('preference disk full');
    const storage = {
      getItem: jest.fn(() => null),
      setItem: jest.fn(() => { throw storageError; }),
      removeItem: jest.fn(() => { throw storageError; }),
    };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failure = jest.fn();
    const release = bindPreferenceStorage(createResilientStorage(storage, failure, true));
    hubClient.configure({ appId: 'com.example.audit', endpoint: 'http://configured:3800' });

    try {
      await expect(applyHubEndpointPreference(hubClient, 'http://manual:3800')).resolves.toBe(storageError);
      expect(hubClient.getEffectiveEndpoint()).toBe('http://manual:3800');

      await expect(applyHubEndpointPreference(hubClient, null)).resolves.toEqual(
        expect.objectContaining({ message: expect.stringContaining('Preference storage is unavailable') }),
      );
      expect(hubClient.getEffectiveEndpoint()).toBe('http://configured:3800');
      expect(warn).toHaveBeenCalledTimes(2);
      expect(failure).toHaveBeenCalledTimes(1);
    } finally {
      release();
      warn.mockRestore();
    }
  });

  it('uses a saved endpoint before the configured endpoint and exposes both recommendations', async () => {
    const configure = jest.spyOn(hubClient, 'configure');
    const setRuntimeEndpoint = jest.spyOn(hubClient, 'setRuntimeEndpoint');
    const connect = jest.spyOn(hubClient, 'connect').mockImplementation(() => undefined);
    const { getPreference } = jest.requireMock('../../utils/debugPreferences');
    getPreference.mockResolvedValue('http://192.168.1.123:3800');
    const { getDeviceLocalIp } = jest.requireMock('../../utils/nativeBridge');
    getDeviceLocalIp.mockResolvedValue('192.168.1.45');

    const feature = createDevConnectFeature({
      appId: 'com.example.audit',
      endpoint: 'http://192.168.1.203:3800',
    });

    void feature.start(testCtx());
    await flushPromises();

    expect(configure).toHaveBeenCalledWith({
      appId: 'com.example.audit',
      endpoint: 'http://192.168.1.203:3800',
    });
    expect(setRuntimeEndpoint).toHaveBeenCalledWith('http://192.168.1.123:3800');
    expect(feature.getSnapshot()).toMatchObject({
      canonicalEndpoint: 'http://192.168.1.123:3800',
      configuredEndpoint: 'http://192.168.1.203:3800',
      subnetPrefix: '192.168.1.',
    });
    expect(connect).toHaveBeenCalledTimes(1);
    feature.dispose();
  });

  it('does not configure or reconnect after dispose while preferences are loading', async () => {
    const configure = jest.spyOn(hubClient, 'configure').mockImplementation(() => undefined);
    const connect = jest.spyOn(hubClient, 'connect').mockImplementation(() => undefined);
    let resolvePreference!: (value: string | null) => void;
    const { getPreference } = jest.requireMock('../../utils/debugPreferences');
    getPreference.mockReturnValue(new Promise((resolve) => {
      resolvePreference = resolve;
    }));

    const feature = createDevConnectFeature({ appId: 'com.example.audit' });
    void feature.start(testCtx());
    feature.dispose();
    resolvePreference('http://192.168.1.123:3800');
    await flushPromises();

    expect(configure).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it('restores a saved endpoint in a release build without starting live logs', async () => {
    // @ts-expect-error __DEV__ is a React Native global
    global.__DEV__ = false;
    const configure = jest.spyOn(hubClient, 'configure').mockImplementation(() => undefined);
    const setRuntimeEndpoint = jest.spyOn(hubClient, 'setRuntimeEndpoint').mockImplementation(() => undefined);
    const connect = jest.spyOn(hubClient, 'connect').mockImplementation(() => undefined);
    const { resolveAndApplyHubEndpoint } = jest.requireMock(
      '../../features/devConnect/resolveAndApplyHubEndpoint',
    );
    const { getPreference } = jest.requireMock('../../utils/debugPreferences');
    getPreference.mockResolvedValue('http://192.168.1.123:3800');

    const feature = createDevConnectFeature({
      appId: 'com.example.audit',
      endpoint: 'http://192.168.1.203:3800',
    });
    void feature.start(testCtx());
    await flushPromises();

    expect(configure).toHaveBeenCalledWith({
      appId: 'com.example.audit',
      endpoint: 'http://192.168.1.203:3800',
    });
    expect(setRuntimeEndpoint).toHaveBeenCalledWith('http://192.168.1.123:3800');
    expect(resolveAndApplyHubEndpoint).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    feature.dispose();
  });

  it('auto-connects live logs in a release build when autoLive is true with an endpoint', async () => {
    // @ts-expect-error __DEV__ is a React Native global
    global.__DEV__ = false;
    NativeModules.DebugToolkitDevConnect = { isDebugBuild: async () => false };
    const { getHubActivation } = jest.requireMock('../../utils/hubActivation');
    getHubActivation.mockReturnValue({ enabled: false, port: 3800 });
    const connect = jest.spyOn(hubClient, 'connect');
    const { resolveAndApplyHubEndpoint } = jest.requireMock(
      '../../features/devConnect/resolveAndApplyHubEndpoint',
    );
    resolveAndApplyHubEndpoint.mockResolvedValueOnce('http://192.0.2.55:3800');

    const feature = createDevConnectFeature({
      appId: 'com.example.audit',
      endpoint: 'http://192.0.2.55:3800',
      autoLive: true,
    });
    void feature.start(testCtx());
    await flushPromises();

    expect(resolveAndApplyHubEndpoint).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith({ live: true });
    expect(hubClient.isActive()).toBe(true);
    expect(hubClient.isSyncPaused()).toBe(false);
    feature.dispose();
  });

  it('waits for an endpoint before autoLive discovery and respects manual pause across foreground changes', async () => {
    // @ts-expect-error __DEV__ is a React Native global
    global.__DEV__ = false;
    NativeModules.DebugToolkitDevConnect = { isDebugBuild: async () => false };
    const { getHubActivation } = jest.requireMock('../../utils/hubActivation');
    getHubActivation.mockReturnValue({ enabled: false, port: 3800 });
    const { AppState } = require('react-native');
    const listeners = new Set<(state: string) => void>();
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_event: unknown, listener: unknown) => {
      const fn = listener as (state: string) => void;
      listeners.add(fn);
      return { remove: jest.fn(() => { listeners.delete(fn); }) };
    });
    const setAppState = (next: string) => {
      AppState.currentState = next;
      [...listeners].forEach(fn => fn(next));
    };
    const connect = jest.spyOn(hubClient, 'connect');
    const { resolveAndApplyHubEndpoint } = jest.requireMock(
      '../../features/devConnect/resolveAndApplyHubEndpoint',
    );
    resolveAndApplyHubEndpoint.mockResolvedValueOnce('http://192.0.2.55:3800');

    const feature = createDevConnectFeature({
      appId: 'com.example.audit',
      autoLive: true,
    });
    void feature.start(testCtx());
    await flushPromises();
    expect(resolveAndApplyHubEndpoint).not.toHaveBeenCalled();
    expect(listeners.size).toBe(1);

    hubClient.setRuntimeEndpoint('http://192.0.2.55:3800');
    await flushPromises();
    expect(resolveAndApplyHubEndpoint).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith({ live: true });
    expect(listeners.size).toBe(2);

    hubClient.pauseSync();
    expect(hubClient.isSyncPaused()).toBe(true);

    setAppState('background');
    setAppState('active');
    await flushPromises();
    expect(resolveAndApplyHubEndpoint).toHaveBeenCalledTimes(1);
    expect(hubClient.isSyncPaused()).toBe(true);
    feature.dispose();
    expect(listeners.size).toBe(0);
  });

  it('cancels failed autoLive retry in background and resumes discovery on foreground return', async () => {
    jest.useFakeTimers();
    // @ts-expect-error __DEV__ is a React Native global
    global.__DEV__ = false;
    NativeModules.DebugToolkitDevConnect = { isDebugBuild: async () => false };
    const { getHubActivation } = jest.requireMock('../../utils/hubActivation');
    getHubActivation.mockReturnValue({ enabled: false, port: 3800 });
    const { AppState } = require('react-native');
    const listeners = new Set<(state: string) => void>();
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_event: unknown, listener: unknown) => {
      const fn = listener as (state: string) => void;
      listeners.add(fn);
      return { remove: jest.fn(() => { listeners.delete(fn); }) };
    });
    const setAppState = (next: string) => {
      AppState.currentState = next;
      [...listeners].forEach(fn => fn(next));
    };
    const { resolveAndApplyHubEndpoint } = jest.requireMock(
      '../../features/devConnect/resolveAndApplyHubEndpoint',
    );
    resolveAndApplyHubEndpoint.mockResolvedValueOnce(null);

    const feature = createDevConnectFeature({
      appId: 'com.example.audit',
      endpoint: 'http://192.0.2.55:3800',
      autoLive: true,
    });
    void feature.start(testCtx());
    await flushPromises();
    expect(resolveAndApplyHubEndpoint).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    setAppState('background');
    expect(jest.getTimerCount()).toBe(0);

    resolveAndApplyHubEndpoint.mockResolvedValueOnce('http://192.0.2.55:3800');
    setAppState('active');
    await flushPromises();
    expect(resolveAndApplyHubEndpoint).toHaveBeenCalledTimes(2);
    expect(hubClient.isActive()).toBe(true);
    expect(hubClient.isSyncPaused()).toBe(false);
    feature.dispose();
  });

  it('keeps Debug autoLive paused instead of stuck connecting when activation is off and no endpoint is set', async () => {
    const { getHubActivation } = jest.requireMock('../../utils/hubActivation');
    getHubActivation.mockReturnValue({ enabled: false, port: 3800 });
    const { resolveAndApplyHubEndpoint } = jest.requireMock(
      '../../features/devConnect/resolveAndApplyHubEndpoint',
    );

    const feature = createDevConnectFeature({
      appId: 'com.example.audit',
      autoLive: true,
    });
    void feature.start(testCtx());
    await flushPromises();

    expect(resolveAndApplyHubEndpoint).not.toHaveBeenCalled();
    expect(hubClient.getStatus().state).toBe('paused');
    expect(hubClient.isSyncPaused()).toBe(true);
    feature.dispose();
  });

  it('auto-connects in Release from a saved endpoint when autoLive is true and stops probing after clearing it', async () => {
    // @ts-expect-error __DEV__ is a React Native global
    global.__DEV__ = false;
    NativeModules.DebugToolkitDevConnect = { isDebugBuild: async () => false };
    const { getHubActivation } = jest.requireMock('../../utils/hubActivation');
    getHubActivation.mockReturnValue({ enabled: false, port: 3800 });
    const { getPreference } = jest.requireMock('../../utils/debugPreferences');
    getPreference.mockResolvedValue('http://192.0.2.55:3800');
    const { resolveAndApplyHubEndpoint } = jest.requireMock(
      '../../features/devConnect/resolveAndApplyHubEndpoint',
    );
    resolveAndApplyHubEndpoint.mockResolvedValueOnce('http://192.0.2.55:3800');

    const feature = createDevConnectFeature({
      appId: 'com.example.audit',
      autoLive: true,
    });
    void feature.start(testCtx());
    await flushPromises();

    expect(resolveAndApplyHubEndpoint).toHaveBeenCalledTimes(1);
    expect(hubClient.isActive()).toBe(true);
    expect(hubClient.isSyncPaused()).toBe(false);

    hubClient.clearRuntimeEndpoint();
    await flushPromises();
    expect(resolveAndApplyHubEndpoint).toHaveBeenCalledTimes(1);
    feature.dispose();
  });
});
