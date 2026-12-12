import { FEATURE_KEYS, isChannelKey } from './featureCatalog';
import { normalizeEnvironment } from '../features/environment/environmentConfig';
import { utf8ByteLength } from '../utils/deviceReport';
import type { FeatureKey, BuiltinFeatureKey } from './featureCatalog';
import type { DebugQuickAction } from '../types/config';

export interface ConfigIssue { path: string; message: string }

export type NormalizedFeature = {
  key: FeatureKey;
  enabled: boolean;
  options: Readonly<Record<string, unknown>>;
  issues: readonly ConfigIssue[];
  action?: boolean;
};

export interface NormalizedConfig {
  enabled: boolean | undefined;
  locale: 'en' | 'zh-CN' | undefined;
  issues: readonly ConfigIssue[];
  features: Readonly<Record<FeatureKey, NormalizedFeature>>;
  tabOrder: readonly FeatureKey[];
  quickActions: { enabled: boolean; items: readonly DebugQuickAction[] };
}

const MAX_QUICK_ACTIONS = 5;
const TAB_ITEM_PATH = Symbol.for('react-native-debug-toolkit.tabItemPath');
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'unknown'];
const ACCOUNT_STATIC_FIELDS = ['items', 'currentId', 'scopeKey', 'contextLabel', 'isAuthenticated', 'currentDetails'];

export const FEATURE_FIELDS: Readonly<Record<BuiltinFeatureKey, readonly string[]>> = {
  network: ['maxLogs', 'excludeUrls'],
  console: ['maxLogs'],
  native: ['maxLogs', 'minLevel', 'includeTags', 'excludeTags', 'pollIntervalMs'],
  state: ['maxLogs', 'adapters'],
  navigation: ['maxLogs', 'ref'],
  track: ['maxLogs'],
  connect: ['appId', 'endpoint', 'autoLive'],
  clipboard: [],
  history: ['maxSessions'],
  environment: ['items', 'defaultId', 'onChange'],
  accounts: ['items', 'currentId', 'scopeKey', 'contextLabel', 'isAuthenticated',
    'currentDetails', 'source', 'onSwitch', 'onSuccess', 'onError', 'closeOnSuccess'],
  tabs: ['items'],
  viewInspector: [],
};

export const FEATURE_DEFAULTS: Readonly<Record<BuiltinFeatureKey, Readonly<Record<string, unknown>>>> = {
  network: { maxLogs: 200, excludeUrls: [] },
  console: { maxLogs: 200 },
  native: { maxLogs: 200, includeTags: [], excludeTags: [], pollIntervalMs: 500 },
  state: { maxLogs: 200, adapters: [] },
  navigation: { maxLogs: 200 },
  track: { maxLogs: 200 },
  connect: {},
  clipboard: {},
  history: { maxSessions: 5 },
  environment: { items: [], defaultId: null },
  accounts: { items: [], scopeKey: 'default', closeOnSuccess: true },
  tabs: { items: [] },
  viewInspector: { enabled: true },
};

const NON_COMPONENT_SYMBOLS = new Set([
  Symbol.for('react.element'),
  Symbol.for('react.transitional.element'),
  Symbol.for('react.portal'),
  Symbol.for('react.fragment'),
]);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isSource = (v: unknown): boolean => isRecord(v) && typeof v.getSnapshot === 'function' && typeof v.subscribe === 'function';
const isComponent = (v: unknown): boolean =>
  typeof v === 'function' || (isRecord(v) && typeof v.$$typeof === 'symbol' && !NON_COMPONENT_SYMBOLS.has(v.$$typeof));
const isList = (v: unknown, check: (item: unknown) => boolean): boolean => {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) if (!check(v[i])) return false;
  return true;
};

function validField(field: string, value: unknown): boolean {
  switch (field) {
    case 'enabled': case 'isAuthenticated': case 'closeOnSuccess': case 'autoLive':
      return typeof value === 'boolean';
    case 'maxLogs': case 'maxSessions': case 'pollIntervalMs':
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= (field === 'pollIntervalMs' ? 100 : 1);
    case 'excludeUrls':
      return isList(value, item => isString(item) || item instanceof RegExp);
    case 'includeTags': case 'excludeTags':
      return isList(value, isString);
    case 'minLevel':
      return isString(value) && LEVELS.includes(value);
    case 'adapters':
      return isList(value, item => isRecord(item) && isString(item.id) && isSource(item));
    case 'ref': {
      if (!isRecord(value)) return false;
      const ref = value.current;
      return ref === null || (isRecord(ref) && (ref.isReady === undefined || typeof ref.isReady === 'function')
        && typeof ref.getCurrentRoute === 'function' && typeof ref.getRootState === 'function' && typeof ref.addListener === 'function');
    }
    case 'source': return isSource(value);
    case 'currentId': return value === null || isString(value);
    case 'appId': case 'endpoint': case 'defaultId': case 'scopeKey': case 'contextLabel':
      return isString(value);
    case 'onChange': case 'onSwitch': case 'onSuccess': case 'onError':
      return typeof value === 'function';
    case 'currentDetails':
      return isList(value, item => isRecord(item) && isString(item.title) && isString(item.value));
    default:
      return false;
  }
}

function normalizeAccountItems(list: unknown[], issues: ConfigIssue[]): readonly unknown[] {
  const ids = new Set<string>();
  const items: unknown[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i], itemPath = `accounts.items[${i}]`;
    if (!isRecord(item)) { issues.push({ path: itemPath, message: 'Expected an account object.' }); continue; }
    let ok = true;
    for (const f of ['id', 'title'] as const) {
      if (!isString(item[f]) || !(item[f] as string).trim()) {
        issues.push({ path: `${itemPath}.${f}`, message: 'Expected a non-empty string.' });
        ok = false;
      }
    }
    if (isString(item.id) && item.id.trim()) {
      if (ids.has(item.id)) { issues.push({ path: `${itemPath}.id`, message: 'Account IDs must be unique.' }); ok = false; }
      else ids.add(item.id);
    }
    for (const f of ['subtitle', 'note'] as const) {
      if (item[f] !== undefined && !isString(item[f])) {
        issues.push({ path: `${itemPath}.${f}`, message: 'Expected a string.' });
        ok = false;
      }
    }
    if (ok) items.push(item);
  }
  return Object.freeze(items);
}

function normalizeTabItems(list: unknown[], issues: ConfigIssue[]): readonly unknown[] {
  const ids = new Set<string>(FEATURE_KEYS);
  const items: unknown[] = [];
  const allowed = ['id', 'title', 'enabled', 'component', 'source', 'onActivate', 'onDeactivate', 'onClear', 'badge'];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const itemPath = (isRecord(item) && (item as Record<symbol, string>)[TAB_ITEM_PATH]) || `tabs.items[${i}]`;
    if (isRecord(item) && item.enabled === false) continue;
    if (!isRecord(item)) { issues.push({ path: itemPath, message: 'Expected a custom page configuration object.' }); continue; }
    for (const k of Object.keys(item)) if (!allowed.includes(k)) issues.push({ path: `${itemPath}.${k}`, message: 'Unknown custom page field.' });
    for (const k of ['id', 'title']) if (!isString(item[k]) || !(item[k] as string).trim()) issues.push({ path: `${itemPath}.${k}`, message: 'Expected a non-empty string.' });
    if (isString(item.id)) {
      if (ids.has(item.id)) issues.push({ path: `${itemPath}.id`, message: 'Custom page IDs must be unique and cannot use built-in IDs.' });
      ids.add(item.id);
    }
    if (!isComponent(item.component)) issues.push({ path: `${itemPath}.component`, message: 'Expected a React component.' });
    for (const k of ['onActivate', 'onDeactivate', 'onClear', 'badge']) {
      if (item[k] !== undefined && typeof item[k] !== 'function') issues.push({ path: `${itemPath}.${k}`, message: 'Expected a function.' });
    }
    if (item.source !== undefined && !isSource(item.source)) issues.push({ path: `${itemPath}.source`, message: 'Expected a source.' });
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') issues.push({ path: `${itemPath}.enabled`, message: 'Expected a boolean.' });
    const normalized = { ...item };
    Object.defineProperty(normalized, TAB_ITEM_PATH, { value: itemPath });
    items.push(Object.freeze(normalized));
  }
  return Object.freeze(items);
}

function normalizeFeature(key: BuiltinFeatureKey, input: unknown): NormalizedFeature {
  if (key === 'viewInspector' && typeof input === 'boolean') input = { enabled: input };
  if (key === 'environment') {
    const parsed = normalizeEnvironment(input);
    return {
      key, enabled: !(isRecord(input) && input.enabled === false),
      options: Object.freeze({ items: parsed.items, defaultId: parsed.defaultId,
        ...(isRecord(input) && typeof input.onChange === 'function' ? { onChange: input.onChange } : {}) }),
      issues: parsed.issues,
    };
  }
  const issues: ConfigIssue[] = [];
  const { enabled: defaultEnabled, ...defaults } = FEATURE_DEFAULTS[key];
  const options: Record<string, unknown> = Object.fromEntries(
    Object.entries(defaults).map(([k, v]) => [k, Array.isArray(v) ? Object.freeze([...v]) : v]),
  );
  let enabled = input !== undefined || defaultEnabled !== false;
  if (input !== undefined) {
    if (!isRecord(input)) {
      issues.push({ path: key, message: key === 'viewInspector'
        ? 'Expected a boolean or feature configuration object.' : 'Expected a feature configuration object.' });
    } else {
      for (const [field, value] of Object.entries(input)) {
        const path = `${key}.${field}`;
        if (field !== 'enabled' && !FEATURE_FIELDS[key].includes(field)) {
          issues.push({ path, message: 'Unknown configuration field.' });
        } else if (value !== undefined) {
          if (key === 'tabs' && field === 'items' && Array.isArray(value)) {
            options.items = normalizeTabItems(value, issues);
          } else if (key === 'accounts' && field === 'items' && Array.isArray(value)) {
            options.items = normalizeAccountItems(value, issues);
          } else if (!validField(field, value)) {
            issues.push({ path, message: 'Invalid configuration value.' });
          } else if (field === 'enabled') {
            enabled = value === true;
          } else {
            options[field] = Array.isArray(value) ? Object.freeze([...value]) : value;
          }
        }
      }
      if (key === 'accounts' && input.source !== undefined) {
        if (ACCOUNT_STATIC_FIELDS.some(f => input[f] !== undefined)) {
          issues.push({ path: 'accounts.source', message: 'Source and static account data are mutually exclusive.' });
        }
        for (const f of ACCOUNT_STATIC_FIELDS) if (input[f] === undefined) delete options[f];
      }
    }
  }
  return { key, enabled, options: Object.freeze(options), issues, ...(key === 'viewInspector' ? { action: true } : {}) };
}

function normalizeQuickActions(input: unknown, issues: ConfigIssue[]): NormalizedConfig['quickActions'] {
  if (input === undefined) return { enabled: true, items: [] };
  if (!isRecord(input)) { issues.push({ path: 'quickActions', message: 'Expected a quick actions configuration object.' }); return { enabled: true, items: [] }; }
  let enabled = true;
  if (input.enabled !== undefined) {
    if (typeof input.enabled === 'boolean') enabled = input.enabled;
    else issues.push({ path: 'quickActions.enabled', message: 'Expected a boolean.' });
  }
  for (const f of Object.keys(input)) if (f !== 'enabled' && f !== 'items') issues.push({ path: `quickActions.${f}`, message: 'Unknown configuration field.' });
  if (!Array.isArray(input.items)) { issues.push({ path: 'quickActions.items', message: 'Expected an array of actions.' }); return { enabled, items: [] }; }
  const ids = new Set<string>();
  const items: DebugQuickAction[] = [];
  for (let i = 0; i < input.items.length; i++) {
    const v = input.items[i], path = `quickActions.items[${i}]`;
    if (i >= MAX_QUICK_ACTIONS) { issues.push({ path, message: `At most ${MAX_QUICK_ACTIONS} quick actions are supported.` }); continue; }
    if (!isRecord(v)) { issues.push({ path, message: 'Expected a quick action configuration object.' }); continue; }
    for (const f of Object.keys(v)) if (!['id', 'title', 'icon', 'onPress', 'disabled', 'closeOnPress'].includes(f)) issues.push({ path: `${path}.${f}`, message: 'Unknown quick action field.' });
    const validId = isString(v.id) && v.id.trim().length > 0;
    const uniqueId = validId && !ids.has(v.id as string);
    if (!validId) issues.push({ path: `${path}.id`, message: 'Expected a non-empty string.' });
    else if (!uniqueId) issues.push({ path: `${path}.id`, message: 'Quick action IDs must be unique.' });
    else ids.add(v.id as string);
    const validTitle = isString(v.title) && v.title.trim().length > 0;
    if (!validTitle) issues.push({ path: `${path}.title`, message: 'Expected a non-empty string.' });
    if (typeof v.onPress !== 'function') issues.push({ path: `${path}.onPress`, message: 'Expected a function.' });
    if (v.disabled !== undefined && typeof v.disabled !== 'boolean') issues.push({ path: `${path}.disabled`, message: 'Expected a boolean.' });
    if (v.closeOnPress !== undefined && typeof v.closeOnPress !== 'boolean') issues.push({ path: `${path}.closeOnPress`, message: 'Expected a boolean.' });
    if (uniqueId && validTitle && typeof v.onPress === 'function'
      && (v.disabled === undefined || typeof v.disabled === 'boolean')
      && (v.closeOnPress === undefined || typeof v.closeOnPress === 'boolean')) {
      items.push(Object.freeze({ ...v, id: v.id as string, title: v.title as string, onPress: v.onPress as DebugQuickAction['onPress'], closeOnPress: (v.closeOnPress as boolean | undefined) ?? true }));
    }
  }
  return { enabled, items: Object.freeze(items) };
}

export function normalizeConfig(input?: unknown): NormalizedConfig {
  const issues: ConfigIssue[] = [];
  let enabled: boolean | undefined;
  let locale: 'en' | 'zh-CN' | undefined;
  let config: Record<string, unknown> = {};
  if (input !== undefined) {
    if (!isRecord(input)) issues.push({ path: 'config', message: 'Expected a configuration object.' });
    else {
      config = input;
      for (const [f, v] of Object.entries(config)) {
        if (f === 'enabled') { if (v === undefined || typeof v === 'boolean') enabled = v; else issues.push({ path: f, message: 'Expected a boolean.' }); }
        else if (f === 'locale') { if (v === undefined || v === 'en' || v === 'zh-CN') locale = v; else issues.push({ path: f, message: 'Expected en or zh-CN.' }); }
        else if (!['logChannels', 'tabOrder', 'quickActions'].includes(f) && !FEATURE_KEYS.some(k => k === f)) {
          issues.push({ path: f, message: 'Unknown configuration field.' });
        }
      }
    }
  }
  const features = Object.fromEntries(
    FEATURE_KEYS.filter(k => k !== 'viewInspector').map(k => [k, normalizeFeature(k, config[k])]),
  ) as Record<FeatureKey, NormalizedFeature>;
  if (config.logChannels !== undefined) {
    if (!Array.isArray(config.logChannels) || config.logChannels.length > 16) issues.push({ path: 'logChannels', message: 'Expected an array.' });
    else {
      const ids = new Set<string>();
      for (let i = 0; i < config.logChannels.length; i++) {
        const v: unknown = config.logChannels[i], path = `logChannels[${i}]`;
        if (!isRecord(v) || !isString(v.id) || !/^[A-Za-z0-9_-]{1,40}$/.test(v.id)
          || !isString(v.title) || !v.title.trim() || v.title.length > 80 || ids.has(v.id)) {
          issues.push({ path, message: 'Expected a unique channel ID and a non-empty title (max 80 characters).' }); continue;
        }
        ids.add(v.id);
        const maxLogs = v.maxLogs ?? 1000, maxBytes = v.maxBytes ?? 2 * 1024 * 1024;
        if (!Number.isSafeInteger(maxLogs) || (maxLogs as number) < 1 || (maxLogs as number) > 10000
          || !Number.isSafeInteger(maxBytes) || (maxBytes as number) < 16384 || (maxBytes as number) > 16 * 1024 * 1024
          || (v.enabled !== undefined && typeof v.enabled !== 'boolean')) {
          issues.push({ path, message: 'Invalid channel limits or enabled flag.' }); continue;
        }
        let categories: readonly string[] | undefined;
        if (v.categories !== undefined) {
          const seen = new Set<string>();
          const norm = Array.isArray(v.categories) ? Array.from(v.categories, c => isString(c) ? c.trim().toUpperCase() : '') : null;
          if (!norm || norm.length < 1 || norm.length > 8 || norm.some(c => !c || utf8ByteLength(c) > 24 || (seen.has(c) ? true : (seen.add(c), false)))) {
            issues.push({ path: `${path}.categories`, message: 'Expected 1 to 8 unique category labels (1..24 bytes each).' }); continue;
          }
          categories = Object.freeze(norm);
        }
        if (v.transform !== undefined && typeof v.transform !== 'function') { issues.push({ path: `${path}.transform`, message: 'Expected a function.' }); continue; }
        for (const f of Object.keys(v)) if (!['id', 'title', 'maxLogs', 'maxBytes', 'enabled', 'categories', 'transform'].includes(f)) issues.push({ path: `${path}.${f}`, message: 'Unknown channel field.' });
        const key = `channel.${v.id}` as const;
        features[key] = { key, enabled: v.enabled !== false, options: Object.freeze({ id: v.id, title: v.title, maxLogs, maxBytes, ...(categories ? { categories } : {}), ...(typeof v.transform === 'function' ? { transform: v.transform } : {}) }), issues: [] };
      }
    }
  }
  features.viewInspector = normalizeFeature('viewInspector', config.viewInspector);
  const tabKeys = new Set<FeatureKey>();
  if (Array.isArray(config.tabOrder)) {
    for (let i = 0; i < config.tabOrder.length; i++) {
      const k = config.tabOrder[i], path = `tabOrder[${i}]`;
      const feature = isString(k) && isChannelKey(k) ? k : FEATURE_KEYS.find(b => b === k);
      if (!feature) issues.push({ path, message: 'Expected a built-in feature or channel key.' });
      else if (tabKeys.has(feature)) issues.push({ path, message: 'Tab order keys must be unique.' });
      else tabKeys.add(feature);
    }
  } else if (config.tabOrder !== undefined) issues.push({ path: 'tabOrder', message: 'Expected an array of feature keys.' });
  return { enabled, locale, issues, features, tabOrder: Object.freeze([...tabKeys]), quickActions: normalizeQuickActions(config.quickActions, issues) };
}
