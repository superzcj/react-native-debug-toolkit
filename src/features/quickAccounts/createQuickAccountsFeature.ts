import type { FeatureContext } from '../../core/runtimeTypes';
import type { AccountsOptions, AccountsSnapshot, DebugAccount } from '../../types/config';
import type { AccountsActions, AccountSwitchResult, FeatureStatus } from '../../types/debug';
import type { DebugFeatureListener, FeatureSummary } from '../../types/feature';
import { observeSource } from '../../utils/observeSource';
import { QuickAccountsTab } from './QuickAccountsTab';
import { Colors } from '../../ui/theme/colors';
import { t } from '../../i18n';
import { getQuickAccountsLastUsedStorageKey } from './storage';
import type {
  AccountsRuntimeContext, QuickAccountsCopy, QuickAccountsFeature,
  QuickAccountsLastResult, QuickAccountsSnapshot, QuickAccountsViewState,
} from './types';

export const DEFAULT_QUICK_ACCOUNTS_COPY: QuickAccountsCopy = {
  tabLabel: 'Accounts',
  title: 'Quick Accounts',
  description: 'Switch to a configured debug account.',
  emptyTitle: 'No Accounts',
  emptyDescription: 'Pass accounts to use quick switching.',
  unauthenticatedTitle: 'Not Signed In',
  unauthenticatedDescription: 'Choose an account to sign in.',
  currentLabel: 'Current',
  lastUsedLabel: 'Recent',
  switchLabel: 'Switch',
  switchingLabel: 'Switching…',
  successMessage: 'Account switched.',
  errorMessage: 'Could not switch account.',
};

function getDefaultQuickAccountsCopy(): QuickAccountsCopy {
  return {
    tabLabel: t('accounts.tab'),
    title: t('accounts.title'),
    description: t('accounts.description'),
    emptyTitle: t('accounts.emptyTitle'),
    emptyDescription: t('accounts.emptyDescription'),
    unauthenticatedTitle: t('accounts.unauthenticatedTitle'),
    unauthenticatedDescription: t('accounts.unauthenticatedDescription'),
    currentLabel: t('accounts.current'),
    lastUsedLabel: t('accounts.recent'),
    switchLabel: t('accounts.switch'),
    switchingLabel: t('accounts.switching'),
    successMessage: t('accounts.success'),
    errorMessage: t('accounts.error'),
  };
}

const DATA_FIELDS = ['items', 'currentId', 'scopeKey', 'contextLabel', 'isAuthenticated', 'currentDetails'];
const OPTION_FIELDS = [...DATA_FIELDS, 'enabled', 'source', 'onSwitch', 'onSuccess', 'onError', 'closeOnSuccess'];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function readState<A extends DebugAccount>(input: unknown, dynamic = false): AccountsSnapshot<A> {
  const prefix = dynamic ? 'accounts.source' : 'accounts';
  if (!isRecord(input)) {
    throw new Error(`${prefix}: Expected an accounts object.`);
  }
  const allowed = dynamic ? DATA_FIELDS : OPTION_FIELDS;
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw new Error(`${prefix}.${key}: Unknown field.`);
    }
  }
  if (!dynamic && input.source !== undefined && DATA_FIELDS.some(f => input[f] !== undefined)) {
    throw new Error('accounts.source: Source and static account data are mutually exclusive.');
  }
  if (dynamic && !Array.isArray(input.items)) {
    throw new Error('accounts.source.items: Expected an account array.');
  }
  if (input.items !== undefined && !Array.isArray(input.items)) {
    throw new Error(`${prefix}.items: Expected an account array.`);
  }
  const rawItems = (input.items ?? []) as unknown[];
  const ids = new Set<string>();
  const items: A[] = [];
  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || typeof item.title !== 'string' || !item.title.trim()) {
      throw new Error(`${prefix}.items[${i}]: Expected non-empty id and title.`);
    }
    if ((item.subtitle !== undefined && typeof item.subtitle !== 'string') || (item.note !== undefined && typeof item.note !== 'string')) {
      throw new Error(`${prefix}.items[${i}]: Invalid subtitle or note.`);
    }
    if (ids.has(item.id)) {
      throw new Error(`${prefix}.items[${i}].id: Account IDs must be unique.`);
    }
    ids.add(item.id);
    items.push(item as A);
  }
  if (input.scopeKey !== undefined && typeof input.scopeKey !== 'string') throw new Error(`${prefix}.scopeKey: Expected string.`);
  if (input.currentId !== undefined && input.currentId !== null && typeof input.currentId !== 'string') throw new Error(`${prefix}.currentId: Expected string or null.`);
  if (input.contextLabel !== undefined && typeof input.contextLabel !== 'string') throw new Error(`${prefix}.contextLabel: Expected string.`);
  if (input.isAuthenticated !== undefined && typeof input.isAuthenticated !== 'boolean') throw new Error(`${prefix}.isAuthenticated: Expected boolean.`);
  let currentDetails: AccountsSnapshot<A>['currentDetails'];
  if (input.currentDetails !== undefined) {
    if (!Array.isArray(input.currentDetails)) throw new Error(`${prefix}.currentDetails: Expected array.`);
    const details: Array<{ title: string; value: string }> = [];
    for (let i = 0; i < input.currentDetails.length; i++) {
      const d = input.currentDetails[i];
      if (!isRecord(d) || typeof d.title !== 'string' || typeof d.value !== 'string') {
        throw new Error(`${prefix}.currentDetails[${i}]: Expected title and value strings.`);
      }
      details.push({ title: d.title, value: d.value });
    }
    currentDetails = details;
  }
  return {
    items,
    scopeKey: (input.scopeKey as string | undefined) ?? 'default',
    currentId: input.currentId as string | null | undefined,
    contextLabel: input.contextLabel as string | undefined,
    isAuthenticated: input.isAuthenticated as boolean | undefined,
    currentDetails,
  };
}

export function createQuickAccountsFeature<A extends DebugAccount = DebugAccount>(
  options: AccountsOptions<A> = {},
  runtime: AccountsRuntimeContext,
): QuickAccountsFeature<A> {
  let state: AccountsSnapshot<A> = { items: [], scopeKey: 'default' };
  let configError: unknown;
  try {
    if (!isRecord(options)) throw new Error('accounts: Expected a feature configuration object.');
    for (const cb of ['onSwitch', 'onSuccess', 'onError'] as const) {
      if (options[cb] !== undefined && typeof options[cb] !== 'function') throw new Error(`accounts.${cb}: Expected a function.`);
    }
    if (options.closeOnSuccess !== undefined && typeof options.closeOnSuccess !== 'boolean') {
      throw new Error('accounts.closeOnSuccess: Expected a boolean.');
    }
    if (options.source !== undefined && (!isRecord(options.source) || typeof options.source.getSnapshot !== 'function' || typeof options.source.subscribe !== 'function')) {
      throw new Error('accounts.source: Expected a valid DebugSource.');
    }
    const validated = readState<A>(options);
    if (!options.source) { state = validated; }
  } catch (error) { configError = error; }

  const listeners = new Set<DebugFeatureListener>();
  let context: FeatureContext | undefined;
  let lifecycle: AbortController | undefined;
  let active = false;
  let failed = false;
  let status: FeatureStatus = { phase: 'empty', issues: [] };
  let release: (() => void) | undefined;
  let lastUsedAccountId: string | null = null;
  let lastResult: QuickAccountsLastResult = 'idle';
  let errorMessage: string | null = null;
  let storageGeneration = 0;
  let hydration: { done: Promise<void>; finish(): void } | undefined;
  let inFlight: {
    scope: string;
    target: A;
    lifecycle: AbortController | undefined;
    abort: AbortController;
  } | undefined;

  const current = () => active && runtime.active && !!context && context.isCurrent() && !context.signal.aborted;
  const isOpValid = (op: NonNullable<typeof inFlight>) =>
    current() && !failed && !op.abort.signal.aborted && inFlight === op
    && op.lifecycle === lifecycle && op.scope === state.scopeKey
    && state.items.find(item => item.id === op.target.id) === op.target;

  const notify = () => { listeners.forEach(listener => { try { listener(); } catch { /* Observer isolation. */ } }); };
  const publish = () => {
    if (current()) { context!.setStatus(status); }
    notify();
  };
  const showError = (error: unknown, path = 'accounts') => {
    const text = message(error);
    errorMessage = errorMessage ? errorMessage + '\n' + text : text;
    status = { phase: 'error', issues: [...status.issues, { path, message: text }] };
    publish();
  };
  const publishData = () => {
    if (!failed && !errorMessage) { status = { phase: state.items.length ? 'ready' : 'empty', issues: [] }; }
    publish();
  };
  const invalidateHydration = () => {
    storageGeneration += 1;
    const previous = hydration;
    hydration = undefined;
    previous?.finish();
  };
  const hydrate = () => {
    invalidateHydration();
    const token = storageGeneration;
    const scope = state.scopeKey!;
    lastUsedAccountId = null;
    if (!current() || !state.items.length) { return; }
    let finish!: () => void;
    const pending = { done: new Promise<void>(resolve => { finish = resolve; }), finish: () => finish() };
    hydration = pending;
    (async () => {
      try {
        const id = await runtime.preferenceStorage.getItem(getQuickAccountsLastUsedStorageKey(scope));
        if (token !== storageGeneration || !current()) { return; }
        lastUsedAccountId = state.items.some(account => account.id === id) ? id : null;
        notify();
      } catch (error) {
        if (token === storageGeneration && current()) { showError(error, 'accounts.preferences'); }
      } finally {
        if (hydration === pending) { hydration = undefined; }
        pending.finish();
      }
    })();
  };

  const invalidateInFlight = () => {
    inFlight?.abort.abort();
  };

  const fail = (error: unknown) => {
    failed = true;
    invalidateInFlight();
    release?.(); release = undefined;
    invalidateHydration();
    showError(error, 'accounts.source');
  };

  const update = (input: unknown, dynamic = false, initial = false) => {
    if (failed) { return; }
    try {
      const next = readState<A>(input, dynamic);
      const scopeChanged = state.scopeKey !== next.scopeKey;
      const previouslyEmpty = !state.items.length;
      if (scopeChanged || (inFlight && next.items.find(item => item.id === inFlight!.target.id) !== inFlight.target)) {
        invalidateInFlight();
      }
      state = next;
      if (scopeChanged) { errorMessage = null; lastResult = 'idle'; }
      if (!state.items.some(item => item.id === lastUsedAccountId)) { lastUsedAccountId = null; }
      if (initial || scopeChanged || (previouslyEmpty && state.items.length > 0) || !state.items.length) { hydrate(); }
      publishData();
    } catch (error) { fail(error); }
  };

  const switchTo = async (id: string): Promise<AccountSwitchResult> => {
    if (!current() || failed) { return { status: 'disabled' }; }
    if (inFlight) { return { status: 'busy' }; }
    const account = state.items.find(item => item.id === id);
    if (!account) { return { status: 'not_found' }; }
    if (!options.onSwitch) { return { status: 'not_configured' }; }

    const op = { scope: state.scopeKey!, target: account, lifecycle, abort: new AbortController() };
    inFlight = op;
    errorMessage = null;
    status = { phase: 'ready', issues: [] };
    lastResult = 'idle';
    notify();

    try {
      if (!isOpValid(op)) { return { status: 'superseded' }; }
      try {
        await options.onSwitch(account, { signal: op.abort.signal });
      } catch (error) {
        if (!isOpValid(op)) { return { status: 'superseded' }; }
        lastResult = 'error';
        showError(error, 'accounts.onSwitch');
        try { await options.onError?.(error, account); }
        catch (cbError) { if (isOpValid(op)) { showError(cbError, 'accounts.onError'); } }
        return { status: 'error', error };
      }

      if (!isOpValid(op)) { return { status: 'superseded' }; }
      lastUsedAccountId = account.id;
      lastResult = 'success';
      invalidateHydration();
      notify();

      if (!isOpValid(op)) { return { status: 'superseded' }; }
      try { await runtime.preferenceStorage.setItem(getQuickAccountsLastUsedStorageKey(op.scope), account.id); }
      catch (error) { if (isOpValid(op)) { showError(error, 'accounts.preferences'); } }
      if (!isOpValid(op)) { return { status: 'superseded' }; }
      try { await options.onSuccess?.(account); }
      catch (error) {
        if (isOpValid(op)) {
          showError(error, 'accounts.onSuccess');
          try { await options.onError?.(error, account); }
          catch (cbError) { if (isOpValid(op)) { showError(cbError, 'accounts.onError'); } }
        }
      }
      if (!isOpValid(op)) { return { status: 'superseded' }; }
      if (options.closeOnSuccess !== false) { runtime.closePanel?.(); }
      publish();
      return { status: 'success' };
    } finally {
      if (inFlight === op) {
        inFlight = undefined;
        notify();
      }
    }
  };

  const waitForStorage = async () => {
    const owner = lifecycle;
    while (owner === lifecycle && hydration) { await hydration.done; }
  };

  const actions: AccountsActions = { switchTo };

  const dispose = () => {
    active = false;
    invalidateInFlight();
    invalidateHydration();
    context?.signal.removeEventListener('abort', dispose);
    lifecycle?.abort();
    release?.(); release = undefined;
    notify();
  };

  const start = async (ctx: FeatureContext) => {
    if (active) { return; }
    context = ctx;
    if (ctx.signal.aborted || !ctx.isCurrent() || !runtime.active) { return; }
    active = true;
    lifecycle = new AbortController();
    ctx.signal.addEventListener('abort', dispose, { once: true });
    failed = false;
    errorMessage = null;
    status = { phase: 'initializing', issues: [] };
    if (configError) { fail(configError); return; }
    if (options.source) {
      let initial = true;
      release = observeSource(options.source, {
        signal: lifecycle.signal,
        onSnapshot: value => {
          readState<A>(value, true);
          update(value, true, initial);
          initial = false;
        },
        onError: fail,
      });
    } else { hydrate(); }
    publishData();
    const signal = lifecycle.signal;
    let done!: () => void;
    const cancelled = new Promise<void>(resolve => { done = resolve; signal.addEventListener('abort', done, { once: true }); });
    if (signal.aborted) { done(); }
    await Promise.race([waitForStorage(), cancelled]);
    signal.removeEventListener('abort', done);
  };

  const getViewState = (): QuickAccountsViewState => {
    const accounts = state.items.map(account => ({ id: account.id, title: account.title, subtitle: account.subtitle, note: account.note }));
    const recentIndex = accounts.findIndex(account => account.id === lastUsedAccountId);
    if (recentIndex > 0) { accounts.unshift(accounts.splice(recentIndex, 1)[0]!); }
    return {
      accounts, scopeKey: state.scopeKey!, contextLabel: state.contextLabel,
      isAuthenticated: state.isAuthenticated, currentAccountId: state.currentId ?? null,
      currentAccountDetails: (state.currentDetails ?? []).map(detail => ({ ...detail })),
      lastUsedAccountId, busy: !!inFlight,
      switchConfigured: !!options.onSwitch,
      lastResult, errorMessage, copy: getDefaultQuickAccountsCopy(),
    };
  };

  const summarizeAccounts = (snap: QuickAccountsSnapshot): FeatureSummary => {
    const statusLabel = snap?.busy
      ? t('accounts.switchingStatus')
      : snap?.lastResult === 'error'
        ? t('connect.error')
        : undefined;
    return {
      capabilityText: t('summary.accounts'),
      count: typeof snap?.accountCount === 'number' ? snap.accountCount : undefined,
      statusLabel,
      statusColor: snap?.lastResult === 'error' ? Colors.error : undefined,
      supportsBadFilter: false,
    };
  };

  return {
    name: 'accounts',
    get status() { return status; },
    get label() { return getDefaultQuickAccountsCopy().tabLabel; },
    renderContent: QuickAccountsTab,
    getSummary: summarizeAccounts,
    start,
    dispose,
    actions,
    update: input => update(input),
    switchAccount: switchTo,
    waitForStorage,
    getViewState, getStatus: () => status,
    getSnapshot: () => ({ accountCount: state.items.length, busy: !!inFlight, lastResult }),
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
