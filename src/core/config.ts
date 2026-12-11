import { FEATURE_KEYS, isChannelKey } from './featureCatalog';
import { normalizeEnvironment } from '../features/environment/environmentConfig';
import { utf8ByteLength } from '../utils/deviceReport';
import type { FeatureKey, BuiltinFeatureKey } from './featureCatalog';
import type { DebugQuickAction } from '../types/config';

export interface ConfigIssue { path: string; message: string }

// Keep provenance outside public configuration fields and preserve it when the
// host passes already-normalized descriptors through a feature's own parser.
const tabItemPaths = new WeakMap<object, string>();
export function getTabItemPath(item: object, index: number): string {
  return tabItemPaths.get(item) ?? `tabs.items[${index}]`;
}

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
  quickActions: {
    enabled: boolean;
    items: readonly DebugQuickAction[];
  };
}

const MAX_QUICK_ACTIONS = 5;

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
    'currentDetails', 'source', 'onSwitch', 'onRollback', 'onSuccess', 'onError', 'closeOnSuccess'],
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isSource(value: unknown): boolean {
  return isRecord(value) && typeof value.getSnapshot === 'function' && typeof value.subscribe === 'function';
}

function isNavigationRef(value: unknown): boolean {
  if (!isRecord(value)) {return false;}
  const ref = value.current;
  return ref === null || (isRecord(ref)
    && (ref.isReady === undefined || typeof ref.isReady === 'function')
    && typeof ref.getCurrentRoute === 'function'
    && typeof ref.getRootState === 'function'
    && typeof ref.addListener === 'function');
}

function isString(value: unknown): value is string { return typeof value === 'string'; }

function isList(value: unknown, validate: (item: unknown) => boolean): boolean {
  // Array.from also visits sparse slots, which must not bypass validation.
  return Array.isArray(value) && Array.from(value).every(validate);
}

function validField(key: BuiltinFeatureKey, field: string, value: unknown): boolean {
  switch (field) {
    case 'enabled':
    case 'isAuthenticated':
    case 'closeOnSuccess':
    case 'autoLive':
      return typeof value === 'boolean';
    case 'maxLogs':
    case 'maxSessions':
    case 'pollIntervalMs':
      return typeof value === 'number' && Number.isSafeInteger(value)
        && value >= (field === 'pollIntervalMs' ? 100 : 1);
    case 'excludeUrls':
      return isList(value, (item) => isString(item) || item instanceof RegExp);
    case 'includeTags':
    case 'excludeTags':
      return isList(value, isString);
    case 'minLevel':
      return isString(value) && ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'unknown'].includes(value);
    case 'adapters':
      return isList(value, (item) => isRecord(item) && isString(item.id) && isSource(item));
    case 'ref':
      return isNavigationRef(value);
    case 'source':
      return isSource(value);
    case 'currentId':
      return value === null || isString(value);
    case 'appId':
    case 'endpoint':
    case 'defaultId':
    case 'scopeKey':
    case 'contextLabel':
      return isString(value);
    case 'onChange':
    case 'onSwitch':
    case 'onRollback':
    case 'onSuccess':
    case 'onError':
      return typeof value === 'function';
    case 'currentDetails':
      return isList(value, (item) => isRecord(item) && isString(item.title) && isString(item.value));
    case 'items':
      // The feature parsers add URL, ID and lifecycle constraints in their own units.
      return isList(value, (item) => {
        if (!isRecord(item) || !isString(item.id) || !isString(item.title)) {return false;}
        if (key === 'environment') {return isRecord(item.urls) && Object.values(item.urls).every(isString);}
        if (key === 'accounts') {return (item.subtitle === undefined || isString(item.subtitle))
          && (item.note === undefined || isString(item.note));}
        return typeof item.component === 'function' || (isRecord(item.component) && typeof item.component.$$typeof === 'symbol');
      });
    default:
      return false;
  }
}

function snapshotValue(value: unknown): unknown {
  return Array.isArray(value) ? Object.freeze([...value]) : value;
}

function normalizeTabOrder(input: unknown, issues: ConfigIssue[]): readonly FeatureKey[] {
  const keys = new Set<FeatureKey>();
  if (Array.isArray(input)) {
    Array.from(input).forEach((key: unknown, index) => {
      const path = `tabOrder[${index}]`;
      const feature = typeof key === 'string' && isChannelKey(key) ? key : FEATURE_KEYS.find(builtin => builtin === key);
      if (!feature) {
        issues.push({ path, message: 'Expected a built-in feature or channel key.' });
      } else if (keys.has(feature)) {
        issues.push({ path, message: 'Tab order keys must be unique.' });
      } else {
        keys.add(feature);
      }
    });
  } else if (input !== undefined) {
    issues.push({ path: 'tabOrder', message: 'Expected an array of feature keys.' });
  }
  return Object.freeze([...keys]);
}

function normalizeQuickActions(input: unknown, issues: ConfigIssue[]): {
  enabled: boolean;
  items: readonly DebugQuickAction[];
} {
  if (input === undefined) return { enabled: true, items: [] };
  if (!isConfigObject(input)) {
    issues.push({ path: 'quickActions', message: 'Expected a quick actions configuration object.' });
    return { enabled: true, items: [] };
  }

  let enabled = true;
  if (input.enabled !== undefined) {
    if (typeof input.enabled === 'boolean') enabled = input.enabled;
    else issues.push({ path: 'quickActions.enabled', message: 'Expected a boolean.' });
  }
  for (const field of Object.keys(input)) {
    if (field !== 'enabled' && field !== 'items') {
      issues.push({ path: `quickActions.${field}`, message: 'Unknown configuration field.' });
    }
  }
  if (!Array.isArray(input.items)) {
    issues.push({ path: 'quickActions.items', message: 'Expected an array of actions.' });
    return { enabled, items: [] };
  }

  const ids = new Set<string>();
  const items: DebugQuickAction[] = [];
  Array.from(input.items).forEach((value: unknown, index: number) => {
    const path = `quickActions.items[${index}]`;
    if (index >= MAX_QUICK_ACTIONS) {
      issues.push({ path, message: `At most ${MAX_QUICK_ACTIONS} quick actions are supported.` });
      return;
    }
    if (!isConfigObject(value)) {
      issues.push({ path, message: 'Expected a quick action configuration object.' });
      return;
    }
    for (const field of Object.keys(value)) {
      if (!['id', 'title', 'icon', 'onPress', 'disabled', 'closeOnPress'].includes(field)) {
        issues.push({ path: `${path}.${field}`, message: 'Unknown quick action field.' });
      }
    }
    if (typeof value.id !== 'string' || !value.id.trim()) {
      issues.push({ path: `${path}.id`, message: 'Expected a non-empty string.' });
    } else if (ids.has(value.id)) {
      issues.push({ path: `${path}.id`, message: 'Quick action IDs must be unique.' });
    } else {
      ids.add(value.id);
    }
    if (typeof value.title !== 'string' || !value.title.trim()) {
      issues.push({ path: `${path}.title`, message: 'Expected a non-empty string.' });
    }
    if (typeof value.onPress !== 'function') {
      issues.push({ path: `${path}.onPress`, message: 'Expected a function.' });
    }
    if (value.disabled !== undefined && typeof value.disabled !== 'boolean') {
      issues.push({ path: `${path}.disabled`, message: 'Expected a boolean.' });
    }
    if (value.closeOnPress !== undefined && typeof value.closeOnPress !== 'boolean') {
      issues.push({ path: `${path}.closeOnPress`, message: 'Expected a boolean.' });
    }
    if (typeof value.id === 'string' && value.id.trim()
      && typeof value.title === 'string' && value.title.trim()
      && typeof value.onPress === 'function'
      && (value.disabled === undefined || typeof value.disabled === 'boolean')
      && (value.closeOnPress === undefined || typeof value.closeOnPress === 'boolean')
      && !items.some((item) => item.id === value.id)) {
      items.push(Object.freeze({
        ...value,
        id: value.id,
        title: value.title,
        onPress: value.onPress as DebugQuickAction['onPress'],
        closeOnPress: value.closeOnPress ?? true,
      }));
    }
  });

  return { enabled, items: Object.freeze(items) };
}

function normalizeFeature(key: BuiltinFeatureKey, input: unknown): NormalizedFeature {
  if (key === 'viewInspector' && typeof input === 'boolean') input = { enabled: input };
  if (key === 'environment') {
    const parsed = normalizeEnvironment(input);
    return {
      key, enabled: isConfigObject(input) && input.enabled === false ? false : true,
      options: Object.freeze({ items: parsed.items, defaultId: parsed.defaultId,
        ...(isConfigObject(input) && typeof input.onChange === 'function' ? { onChange: input.onChange } : {}) }),
      issues: parsed.issues,
    };
  }
  const issues: ConfigIssue[] = [];
  const { enabled: defaultEnabled, ...defaults } = FEATURE_DEFAULTS[key];
  const options: Record<string, unknown> = Object.fromEntries(
    Object.entries(defaults).map(([field, value]) => [field, snapshotValue(value)]),
  );
  let enabled = input !== undefined || defaultEnabled !== false;
  if (input !== undefined) {
    if (!isConfigObject(input)) {
      issues.push({ path: key, message: key === 'viewInspector'
        ? 'Expected a boolean or feature configuration object.'
        : 'Expected a feature configuration object.' });
    } else {
      for (const [field, value] of Object.entries(input)) {
        const path = `${key}.${field}`;
        if (field !== 'enabled' && !FEATURE_FIELDS[key].includes(field)) {
          issues.push({ path, message: 'Unknown configuration field.' });
        } else if (value !== undefined) {
          if (key === 'tabs' && field === 'items' && Array.isArray(value)) {
            const ids = new Set<string>(FEATURE_KEYS);
            const items: unknown[] = [];
            Array.from(value).forEach((item: unknown, index: number) => {
              const itemPath = isRecord(item) ? getTabItemPath(item, index) : `tabs.items[${index}]`;
              if (isRecord(item) && item.enabled === false) { return; }
              if (!isConfigObject(item)) {
                issues.push({ path: itemPath, message: 'Expected a custom page configuration object.' }); return;
              }
              const allowed = ['id', 'title', 'enabled', 'component', 'source', 'onActivate', 'onDeactivate', 'onClear', 'badge'];
              for (const name of Object.keys(item)) {
                if (!allowed.includes(name)) { issues.push({ path: `${itemPath}.${name}`, message: 'Unknown custom page field.' }); }
              }
              for (const name of ['id', 'title']) {
                if (typeof item[name] !== 'string' || !(item[name] as string).trim()) {
                  issues.push({ path: `${itemPath}.${name}`, message: 'Expected a non-empty string.' });
                }
              }
              if (typeof item.id === 'string') {
                if (ids.has(item.id)) { issues.push({ path: `${itemPath}.id`, message: 'Custom page IDs must be unique and cannot use built-in IDs.' }); }
                ids.add(item.id);
              }
              if (!(typeof item.component === 'function' || (isRecord(item.component) && typeof item.component.$$typeof === 'symbol'))) {
                issues.push({ path: `${itemPath}.component`, message: 'Expected a React component.' });
              }
              for (const name of ['onActivate', 'onDeactivate', 'onClear', 'badge']) {
                if (item[name] !== undefined && typeof item[name] !== 'function') {
                  issues.push({ path: `${itemPath}.${name}`, message: 'Expected a function.' });
                }
              }
              if (item.source !== undefined && !isSource(item.source)) { issues.push({ path: `${itemPath}.source`, message: 'Expected a source.' }); }
              if (item.enabled !== undefined && typeof item.enabled !== 'boolean') { issues.push({ path: `${itemPath}.enabled`, message: 'Expected a boolean.' }); }
              const normalizedItem = Object.freeze({ ...item });
              tabItemPaths.set(normalizedItem, itemPath);
              items.push(normalizedItem);
            });
            options.items = Object.freeze(items);
          } else if (!validField(key, field, value)) {
            issues.push({ path, message: 'Invalid configuration value.' });
          } else if (field === 'enabled') {
            enabled = value === true;
          } else {
            options[field] = snapshotValue(value);
          }
        }
      }
      if (key === 'accounts' && input.source !== undefined) {
        const staticFields = ['items', 'currentId', 'scopeKey', 'contextLabel', 'isAuthenticated', 'currentDetails'];
        if (staticFields.some((field) => input[field] !== undefined)) {
          issues.push({ path: 'accounts.source', message: 'Source and static account data are mutually exclusive.' });
        }
        // Dynamic data must not acquire static defaults that violate its XOR.
        for (const field of staticFields) {
          if (input[field] === undefined) { delete options[field]; }
        }
      }
      if (key === 'accounts' && Array.isArray(input.items)) {
        const ids = new Set<string>();
        input.items.forEach((item: unknown, index: number) => {
          if (!isRecord(item)) { return; }
          for (const field of ['id', 'title']) {
            if (typeof item[field] !== 'string' || !(item[field] as string).trim()) {
              issues.push({ path: `accounts.items[${index}].${field}`, message: 'Expected a non-empty string.' });
            }
          }
          if (typeof item.id === 'string') {
            if (ids.has(item.id)) { issues.push({ path: `accounts.items[${index}].id`, message: 'Account IDs must be unique.' }); }
            ids.add(item.id);
          }
        });
      }
    }
  }
  return { key, enabled, options: Object.freeze(options), issues, ...(key === 'viewInspector' ? { action: true } : {}) };
}

export function normalizeConfig(input?: unknown): NormalizedConfig {
  const issues: ConfigIssue[] = [];
  let enabled: boolean | undefined;
  let locale: 'en' | 'zh-CN' | undefined;
  let quickActions: unknown;
  let config: Record<string, unknown> = {};
  if (input !== undefined) {
    if (!isConfigObject(input)) {
      issues.push({ path: 'config', message: 'Expected a configuration object.' });
    } else {
      config = input;
      for (const [field, value] of Object.entries(config)) {
        if (field === 'enabled') {
          if (value === undefined || typeof value === 'boolean') {enabled = value;}
          else {issues.push({ path: field, message: 'Expected a boolean.' });}
        } else if (field === 'locale') {
          if (value === undefined || value === 'en' || value === 'zh-CN') {locale = value;}
          else {issues.push({ path: field, message: 'Expected en or zh-CN.' });}
        } else if (field === 'logChannels' || field === 'tabOrder') {
          // Validated below.
        } else if (field === 'quickActions') {
          quickActions = value;
        } else if (!FEATURE_KEYS.some((key) => key === field)) {
          issues.push({ path: field, message: 'Unknown configuration field.' });
        }
      }
    }
  }
  // The fixed catalog supplies every key, including invalid or disabled features.
  const features = Object.fromEntries(
    FEATURE_KEYS.filter(key => key !== 'viewInspector').map(key => [key, normalizeFeature(key, config[key])]),
  ) as Record<FeatureKey, NormalizedFeature>;
  if (config.logChannels !== undefined) {
    if (!Array.isArray(config.logChannels) || config.logChannels.length > 16) issues.push({ path: 'logChannels', message: 'Expected an array.' });
    else {
      const ids = new Set<string>();
      Array.from(config.logChannels).forEach((value: unknown, index) => {
        const path = `logChannels[${index}]`;
        if (!isConfigObject(value) || typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(value.id)
          || typeof value.title !== 'string' || !value.title.trim() || value.title.length > 80 || ids.has(value.id)) {
          issues.push({ path, message: 'Expected a unique channel ID and a non-empty title (max 80 characters).' }); return;
        }
        ids.add(value.id);
        const maxLogs = value.maxLogs ?? 1000, maxBytes = value.maxBytes ?? 2 * 1024 * 1024;
        if (!Number.isSafeInteger(maxLogs) || (maxLogs as number) < 1 || (maxLogs as number) > 10000
          || !Number.isSafeInteger(maxBytes) || (maxBytes as number) < 16384 || (maxBytes as number) > 16 * 1024 * 1024
          || value.enabled !== undefined && typeof value.enabled !== 'boolean') {
          issues.push({ path, message: 'Invalid channel limits or enabled flag.' }); return;
        }
        let categories: readonly string[] | undefined;
        if (value.categories !== undefined) {
          const seenCategories = new Set<string>();
          const list = Array.isArray(value.categories) ? Array.from(value.categories) : null;
          const normalized = list?.map(item => typeof item === 'string' ? item.trim().toUpperCase() : '');
          if (!normalized || normalized.length < 1 || normalized.length > 8
            || normalized.some(cat => !cat || utf8ByteLength(cat) > 24 || (seenCategories.has(cat) ? true : (seenCategories.add(cat), false)))) {
            issues.push({ path: `${path}.categories`, message: 'Expected 1 to 8 unique category labels (1..24 bytes each).' }); return;
          }
          categories = Object.freeze(normalized);
        }
        if (value.transform !== undefined && typeof value.transform !== 'function') {
          issues.push({ path: `${path}.transform`, message: 'Expected a function.' }); return;
        }
        for (const field of Object.keys(value)) {
          if (!['id', 'title', 'maxLogs', 'maxBytes', 'enabled', 'categories', 'transform'].includes(field)) {
            issues.push({ path: `${path}.${field}`, message: 'Unknown channel field.' });
          }
        }
        const key = `channel.${value.id}` as const;
        features[key] = {
          key,
          enabled: value.enabled !== false,
          options: Object.freeze({
            id: value.id,
            title: value.title,
            maxLogs,
            maxBytes,
            ...(categories ? { categories } : {}),
            ...(typeof value.transform === 'function' ? { transform: value.transform } : {}),
          }),
          issues: [],
        };
      });
    }
  }
  features.viewInspector = normalizeFeature('viewInspector', config.viewInspector);
  return {
    enabled, locale, issues, features,
    tabOrder: normalizeTabOrder(config.tabOrder, issues),
    quickActions: normalizeQuickActions(quickActions, issues),
  };
}
