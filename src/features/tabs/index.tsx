import type { ComponentType } from 'react';
import type { ConfigIssue } from '../../core/config';
import { FEATURE_KEYS } from '../../core/featureCatalog';
import type { FeatureContext, FeatureDriver } from '../../core/runtimeTypes';
import type { DebugTab } from '../../types/config';
import type { FeatureStatus } from '../../types/debug';
import type { DebugFeature, FeatureConfig } from '../../types/feature';
import { observeSource } from '../../utils/observeSource';
import { TabsTab } from './TabsTab';
import { t } from '../../i18n';

const TAB_ITEM_PATH = Symbol.for('react-native-debug-toolkit.tabItemPath');
const NON_COMPONENT_SYMBOLS = new Set([
  Symbol.for('react.element'),
  Symbol.for('react.transitional.element'),
  Symbol.for('react.portal'),
  Symbol.for('react.fragment'),
]);
const ALLOWED_TAB_KEYS = ['id', 'title', 'enabled', 'component', 'source', 'onActivate', 'onDeactivate', 'onClear', 'badge'];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isComponent = (v: unknown): boolean =>
  typeof v === 'function' || (isRecord(v) && typeof v.$$typeof === 'symbol' && !NON_COMPONENT_SYMBOLS.has(v.$$typeof));
const isSource = (v: unknown): boolean =>
  isRecord(v) && typeof v.getSnapshot === 'function' && typeof v.subscribe === 'function';

export interface TabsItemState {
  id: string;
  title: string;
  component: ComponentType<{ snapshot?: unknown }>;
  hasSource: boolean;
  snapshot?: unknown;
  badge: { label: string; color: string } | null;
  canClear: boolean;
  error?: string;
}
export interface TabsSnapshot { items: readonly TabsItemState[]; error?: string }
export interface TabsFeature extends DebugFeature<TabsSnapshot>, FeatureDriver {
  actions: { clear(id: string): void };
}

function parseTabsConfig(config: unknown): {
  enabled: boolean;
  entries: Array<{ item: DebugTab<unknown>; path: string }>;
  issues: ConfigIssue[];
} {
  const issues: ConfigIssue[] = [];
  if (config === undefined) return { enabled: true, entries: [], issues };
  if (!isRecord(config)) {
    issues.push({ path: 'tabs', message: 'Expected a feature configuration object.' });
    return { enabled: true, entries: [], issues };
  }
  let enabled = true;
  if (config.enabled !== undefined) {
    if (typeof config.enabled === 'boolean') enabled = config.enabled;
    else issues.push({ path: 'tabs.enabled', message: 'Invalid configuration value.' });
  }
  for (const key of Object.keys(config)) {
    if (key !== 'enabled' && key !== 'items') issues.push({ path: `tabs.${key}`, message: 'Unknown configuration field.' });
  }
  if (config.items === undefined) return { enabled, entries: [], issues };
  if (!Array.isArray(config.items)) {
    issues.push({ path: 'tabs.items', message: 'Invalid configuration value.' });
    return { enabled, entries: [], issues };
  }
  const ids = new Set<string>(FEATURE_KEYS);
  const entries: Array<{ item: DebugTab<unknown>; path: string }> = [];
  for (let i = 0; i < config.items.length; i++) {
    const raw = config.items[i];
    const path = (isRecord(raw) && (raw as Record<symbol, string>)[TAB_ITEM_PATH]) || `tabs.items[${i}]`;
    if (isRecord(raw) && raw.enabled === false) continue;
    if (!isRecord(raw)) {
      issues.push({ path, message: 'Expected a custom page configuration object.' });
      continue;
    }
    let valid = true;
    for (const k of Object.keys(raw)) {
      if (!ALLOWED_TAB_KEYS.includes(k)) { issues.push({ path: `${path}.${k}`, message: 'Unknown custom page field.' }); valid = false; }
    }
    for (const k of ['id', 'title'] as const) {
      if (typeof raw[k] !== 'string' || !(raw[k] as string).trim()) {
        issues.push({ path: `${path}.${k}`, message: 'Expected a non-empty string.' });
        valid = false;
      }
    }
    if (typeof raw.id === 'string') {
      if (ids.has(raw.id)) { issues.push({ path: `${path}.id`, message: 'Custom page IDs must be unique and cannot use built-in IDs.' }); valid = false; }
      else ids.add(raw.id);
    }
    if (!isComponent(raw.component)) { issues.push({ path: `${path}.component`, message: 'Expected a React component.' }); valid = false; }
    for (const k of ['onActivate', 'onDeactivate', 'onClear', 'badge'] as const) {
      if (raw[k] !== undefined && typeof raw[k] !== 'function') { issues.push({ path: `${path}.${k}`, message: 'Expected a function.' }); valid = false; }
    }
    if (raw.source !== undefined && !isSource(raw.source)) { issues.push({ path: `${path}.source`, message: 'Expected a source.' }); valid = false; }
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') { issues.push({ path: `${path}.enabled`, message: 'Expected a boolean.' }); valid = false; }
    if (valid) entries.push({ item: raw as unknown as DebugTab<unknown>, path });
  }
  return { enabled, entries, issues };
}

export function createTabsFeature<S extends readonly unknown[] = readonly never[]>(
  config: FeatureConfig<{ items?: { readonly [K in keyof S]: DebugTab<S[K]> } }> = {},
): TabsFeature {
  const parsed = parseTabsConfig(config);
  const entries = parsed.entries;
  const items = entries.map(entry => entry.item);
  const listeners = new Set<() => void>();
  let status: FeatureStatus = { phase: 'initializing', issues: [] };
  let snapshot: TabsSnapshot = {
    items: [],
    ...(parsed.issues.length ? { error: parsed.issues.map(issue => `${issue.path}: ${issue.message}`).join('\n') } : {}),
  };
  let active: { context: FeatureContext; controller: AbortController; cleanups: (() => void)[] } | undefined;
  const emit = () => { listeners.forEach(listener => { try { listener(); } catch { /* Subscriber isolation. */ } }); };
  const update = (id: string, patch: Partial<TabsItemState>) => {
    snapshot = { ...snapshot, items: snapshot.items.map(item => item.id === id ? { ...item, ...patch } : item) };
    emit();
  };
  const message = (error: unknown) => error instanceof Error ? error.message : 'Custom page failed.';
  const dispose = () => {
    const previous = active;
    if (!previous) { return; }
    active = undefined;
    previous.context.signal.removeEventListener('abort', dispose);
    previous.controller.abort();
    for (const cleanup of previous.cleanups.reverse()) {
      try { cleanup(); } catch { /* A failed deactivation must not skip remaining releases. */ }
    }
  };
  const feature: TabsFeature = {
    name: 'tabs', label: 'Custom', get status() { return status; }, renderContent: TabsTab,
    getSummary: () => ({ capabilityText: t('summary.tabs'), supportsBadFilter: false }),
    dispose,
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    actions: {
      clear(id) {
        const run = active;
        if (!run || !run.context.isCurrent() || run.controller.signal.aborted) { return; }
        const item = items.find(candidate => candidate.id === id);
        if (!item || snapshot.items.find(candidate => candidate.id === id)?.error) { return; }
        try { item.onClear?.(); } catch (error) { if (active === run) { update(id, { error: message(error) }); } }
      },
    },
    start(context) {
      if (active || context.signal.aborted || !context.isCurrent() || !parsed.enabled) { return; }
      if (parsed.issues.length) {
        status = { phase: 'error', issues: parsed.issues };
        context.setStatus(status);
        return;
      }
      const run = { context, controller: new AbortController(), cleanups: [] as (() => void)[] };
      const sourceIssues: ConfigIssue[] = [];
      status = { phase: 'initializing', issues: [] };
      active = run;
      context.signal.addEventListener('abort', dispose, { once: true });
      const current = () => active === run && context.isCurrent() && !run.controller.signal.aborted;
      const publishStatus = () => {
        if (!current()) { return; }
        status = { phase: sourceIssues.length ? 'error' : items.length ? 'ready' : 'empty', issues: [...sourceIssues] };
        context.setStatus(status);
      };
      snapshot = { items: items.map(item => ({ id: item.id, title: item.title,
        component: item.component as ComponentType<{ snapshot?: unknown }>, hasSource: !!item.source,
        badge: null, canClear: !!item.onClear })) };
      const badge = (item: DebugTab<unknown>, value?: unknown) => {
        try { return item.badge ? item.badge(value) : null; }
        catch (error) { if (current()) { update(item.id, { error: message(error) }); } return null; }
      };
      for (const { item, path } of entries) {
        if (!current()) { break; }
        if (item.onDeactivate) { run.cleanups.push(item.onDeactivate); }
        try { item.onActivate?.(); }
        catch (error) { if (current()) { update(item.id, { error: message(error) }); } continue; }
        if (!current()) { break; }
        if (item.source) {
          const stop = observeSource(item.source, { signal: run.controller.signal,
            onSnapshot(value) {
              if (!current()) { return; }
              const nextBadge = badge(item, value);
              if (current()) { update(item.id, { snapshot: value, badge: nextBadge }); }
            },
            onError(error) {
              if (!current()) { return; }
              const reason = message(error);
              sourceIssues.push({ path: `${path}.source`, message: reason });
              update(item.id, { error: reason });
              publishStatus();
            },
          });
          run.cleanups.push(stop);
        } else {
          const nextBadge = badge(item);
          if (current()) { update(item.id, { badge: nextBadge }); }
        }
      }
      if (current()) { emit(); }
      publishStatus();
    },
  };
  return feature;
}
