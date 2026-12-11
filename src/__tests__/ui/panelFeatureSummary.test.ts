import { buildFeatureSummary } from '../../ui/panel/buildFeatureSummary';
import { filterFeatureSnapshot } from '../../ui/panel/filterFeatureSnapshot';
import { Colors } from '../../ui/theme/colors';
import { createNetworkFeature } from '../../features/network';
import { createConsoleLogFeature } from '../../features/console';
import { createNavigationLogFeature } from '../../features/navigation';
import { createStateFeature } from '../../features/state';
import { createTrackFeature } from '../../features/track';
import { createEnvironmentFeature } from '../../features/environment';
import { createQuickAccountsFeature } from '../../features/quickAccounts/createQuickAccountsFeature';
import { createDevConnectFeature } from '../../features/devConnect';
import { createSessionHistoryFeature } from '../../features/sessionHistory';
import { createNativeLogsFeature } from '../../features/nativeLogs';
import { createLogRuntime } from '../../utils/logRuntime';
import { MemoryStorageAdapter } from '../../utils/StorageAdapter';
import { HubClient } from '../../utils/HubClient';
import type { AnyDebugFeature } from '../../types';

function makeRuntime() {
  return createLogRuntime({
    history: { enabled: false, maxSessions: 1 },
    logDisk: new MemoryStorageAdapter(),
    preferenceDisk: new MemoryStorageAdapter(),
  });
}

function mockFeature(name: string): AnyDebugFeature {
  return {
    name,
    label: name,
    status: { phase: 'ready', issues: [] },
    start() {},
    getSnapshot: () => null,
    dispose() {},
  };
}

function builtInFeature(name: string): AnyDebugFeature {
  const runtime = makeRuntime();
  switch (name) {
    case 'network':
      return createNetworkFeature(undefined, runtime);
    case 'console':
      return createConsoleLogFeature(undefined, runtime);
    case 'navigation':
      return createNavigationLogFeature(undefined);
    case 'state':
      return createStateFeature(undefined);
    case 'track':
      return createTrackFeature(undefined, runtime);
    case 'environment':
      return createEnvironmentFeature(undefined, runtime);
    case 'accounts':
      return createQuickAccountsFeature(undefined, {
        preferenceStorage: runtime.preferenceStorage,
        active: true,
      });
    case 'connect':
      return createDevConnectFeature({}, {
        client: new HubClient({ featureProvider: { features: [] } }),
      });
    case 'history':
      return createSessionHistoryFeature(runtime);
    case 'native':
      return createNativeLogsFeature(undefined, runtime);
    default:
      return mockFeature(name);
  }
}

// ─── buildFeatureSummary ───────────────────────────────

describe('buildFeatureSummary', () => {
  it('network: counts requests, bad, and latest label', () => {
    const f = builtInFeature('network');
    const snap = [
      { request: { method: 'GET', url: 'https://api.test.com/users' }, response: { status: 200 } },
      { request: { method: 'POST', url: 'https://api.test.com/orders' }, response: { status: 500 } },
      { request: { method: 'GET', url: 'https://api.test.com/cart' }, error: 'Network Error' },
    ];
    const s = buildFeatureSummary(f, snap);
    expect(s.count).toBe(3);
    expect(s.badCount).toBe(2);
    expect(s.latestLabel).toContain('GET');
    expect(s.supportsBadFilter).toBe(true);
  });

  it('network: empty snapshot', () => {
    const f = builtInFeature('network');
    const s = buildFeatureSummary(f, []);
    expect(s.count).toBe(0);
    expect(s.badCount).toBeUndefined();
    expect(s.latestLabel).toBeUndefined();
  });

  it('console: counts logs, bad warn/error', () => {
    const f = builtInFeature('console');
    const snap = [
      { level: 'log', data: ['hello'] },
      { level: 'warn', data: ['careful'] },
      { level: 'error', data: ['oops'] },
    ];
    const s = buildFeatureSummary(f, snap);
    expect(s.count).toBe(3);
    expect(s.badCount).toBe(2);
    expect(s.latestLabel).toBe('oops');
  });

  it('console: handles fatal level', () => {
    const f = builtInFeature('console');
    const snap = [
      { level: 'fatal', data: ['crash'] },
    ];
    const s = buildFeatureSummary(f, snap);
    expect(s.badCount).toBe(1);
  });

  it('navigation: latest from → to', () => {
    const f = builtInFeature('navigation');
    const snap = [
      { from: 'Home', to: 'Cart' },
      { from: 'Cart', to: 'Checkout' },
    ];
    const s = buildFeatureSummary(f, snap);
    expect(s.count).toBe(2);
    expect(s.latestLabel).toBe('Cart → Checkout');
    expect(s.supportsBadFilter).toBe(false);
  });

  it('state: latest action and store', () => {
    const f = builtInFeature('state');
    const snap = [
      { action: 'increment', storeId: 'counterStore' },
      { action: 'addItem', storeId: 'cartStore' },
    ];
    const s = buildFeatureSummary(f, snap);
    expect(s.count).toBe(2);
    expect(s.latestLabel).toBe('addItem @ cartStore');
  });

  it('track: latest event name', () => {
    const f = builtInFeature('track');
    const snap = [
      { eventName: 'page_view' },
      { eventName: 'add_to_cart' },
    ];
    const s = buildFeatureSummary(f, snap);
    expect(s.count).toBe(2);
    expect(s.latestLabel).toBe('add_to_cart');
  });

  it('environment: shows current environment label', () => {
    const f = builtInFeature('environment');
    const snap = {
      environments: [
        { id: 'dev', title: 'Development', host: 'dev.api' },
        { id: 'prod', title: 'Production', host: 'api.prod' },
      ],
      currentEnvironmentId: 'dev',
    };
    const s = buildFeatureSummary(f, snap);
    expect(s.count).toBe(2);
    expect(s.latestLabel).toBe('Development');
    expect(s.statusLabel).toBe('Development');
    expect(s.supportsBadFilter).toBe(false);
  });

  it('environment: handles managed (object-form) snapshots', () => {
    const f = builtInFeature('environment');
    const snap = {
      environments: [
        { id: 'dev', title: 'Development', mode: 'managed', urls: { api: 'dev.api' } },
        { id: 'qa', title: 'QA', mode: 'managed', urls: { api: 'qa.api' } },
      ],
      currentEnvironmentId: 'qa',
      mode: 'managed',
      defaultEnvironmentId: 'dev',
    };
    const s = buildFeatureSummary(f, snap);
    expect(s.count).toBe(2);
    expect(s.latestLabel).toBe('QA');
    expect(s.statusLabel).toBe('QA');
  });

  it('quick accounts: summarizes only the safe count and operation state', () => {
    const f = builtInFeature('accounts');
    const s = buildFeatureSummary(f, {
      accountCount: 3,
      busy: true,
      suspended: false,
      lastResult: 'idle',
    });

    expect(s.count).toBe(3);
    expect(s.statusLabel).toBe('Switching');
    expect(s.capabilityText).toBe('Inspect and switch debug accounts');
    expect(s.supportsBadFilter).toBe(false);
  });

  it('sessionHistory & nativeLogs: delegate to feature getSummary', () => {
    const history = builtInFeature('history');
    expect(buildFeatureSummary(history, null).capabilityText).toBe('Browse logs from previous app sessions');

    const native = builtInFeature('native');
    const nativeSummary = buildFeatureSummary(native, [
      { id: '1', timestamp: 1, level: 'info', tag: 'App', message: 'boot' },
      { id: '2', timestamp: 2, level: 'error', tag: 'Crash', message: 'boom' },
    ]);
    expect(nativeSummary.count).toBe(2);
    expect(nativeSummary.badCount).toBe(1);
    expect(nativeSummary.supportsBadFilter).toBe(true);
  });

  it('devConnect: shows its configured Hub endpoint', () => {
    const f = builtInFeature('connect');
    const snap = { canonicalEndpoint: 'http://192.168.1.5:3800' };
    const s = buildFeatureSummary(f, snap);
    expect(s.latestLabel).toBe('http://192.168.1.5:3800');
    expect(s.statusLabel).toBe('Hub configured');
    expect(s.statusColor).toBe(Colors.success);
  });

  it('devConnect: shows when no Hub is configured', () => {
    const f = builtInFeature('connect');
    const snap = {};
    const s = buildFeatureSummary(f, snap);
    expect(s.statusLabel).toBe('Hub not configured');
    expect(s.statusColor).toBeUndefined();
  });

  it('unknown feature: generic fallback', () => {
    const f = mockFeature('customAnalytics');
    const snap = [{ a: 1 }, { b: 2 }];
    const s = buildFeatureSummary(f, snap);
    expect(s.count).toBe(2);
    expect(s.capabilityText).toContain('2 items');
    expect(s.supportsBadFilter).toBe(false);
  });
});

// ─── filterFeatureSnapshot ─────────────────────────────

describe('filterFeatureSnapshot', () => {
  it('network Bad: includes 500 and error entries', () => {
    const f = builtInFeature('network');
    const snap = [
      { request: { method: 'GET' }, response: { status: 200 } },
      { request: { method: 'POST' }, response: { status: 500 } },
      { request: { method: 'GET' }, error: 'timeout' },
    ];
    const result = filterFeatureSnapshot(f, snap, '', 'bad');
    expect(result).toHaveLength(2);
  });

  it('console Bad: includes warn/error/fatal', () => {
    const f = builtInFeature('console');
    const snap = [
      { level: 'log', data: ['ok'] },
      { level: 'warn', data: ['careful'] },
      { level: 'error', data: ['oops'] },
      { level: 'fatal', data: ['crash'] },
    ];
    const result = filterFeatureSnapshot(f, snap, '', 'bad');
    expect(result).toHaveLength(3);
  });

  it('query filter: searches URL, method, console message', () => {
    const f = builtInFeature('network');
    const snap = [
      { request: { method: 'GET', url: 'https://api.test.com/users' }, response: { status: 200 } },
      { request: { method: 'POST', url: 'https://api.test.com/orders' }, response: { status: 200 } },
    ];
    const result = filterFeatureSnapshot(f, snap, 'users', 'all');
    expect(result).toHaveLength(1);
  });

  it('query filter: searches console message data', () => {
    const f = builtInFeature('console');
    const snap = [
      { level: 'log', data: ['hello world'] },
      { level: 'log', data: ['goodbye'] },
    ];
    const result = filterFeatureSnapshot(f, snap, 'hello', 'all');
    expect(result).toHaveLength(1);
  });

  it('non-array snapshot returned unchanged', () => {
    const f = builtInFeature('connect');
    const snap = { canonicalEndpoint: 'http://192.168.1.5:3800' };
    const result = filterFeatureSnapshot(f, snap, 'anything', 'bad');
    expect(result).toBe(snap);
  });

  it('non-bad-filter feature ignores bad mode', () => {
    const f = builtInFeature('navigation');
    const snap = [
      { from: 'Home', to: 'Cart' },
      { from: 'Cart', to: 'Checkout' },
    ];
    const result = filterFeatureSnapshot(f, snap, '', 'bad');
    expect(result).toHaveLength(2);
  });

  it('combined bad + query', () => {
    const f = builtInFeature('network');
    const snap = [
      { request: { method: 'GET', url: '/users' }, response: { status: 500 } },
      { request: { method: 'POST', url: '/orders' }, response: { status: 500 } },
      { request: { method: 'GET', url: '/users' }, response: { status: 200 } },
    ];
    const result = filterFeatureSnapshot(f, snap, 'users', 'bad');
    expect(result).toHaveLength(1);
  });
});
