import type { LogChannelInput, LogRecordResult } from './logChannel';
import type { ConfigIssue } from '../core/config';
import type { FeatureKey, LogFeatureKey } from '../core/featureCatalog';
import type { EnvironmentSwitchResult } from './environment';
import type { NavigationEvent, StateEvent } from './logs';

export type { EnvironmentSwitchResult } from './environment';

export type AccountSwitchResult =
  | { readonly status: 'success' | 'superseded' | 'disabled' | 'busy' | 'not_configured' | 'not_found' }
  | { readonly status: 'error'; readonly error: unknown };

export interface AccountsActions {
  switchTo(id: string): Promise<AccountSwitchResult>;
}

export interface EnvironmentActions {
  switchTo(id: string): Promise<EnvironmentSwitchResult>;
}

export type FeaturePhase = 'initializing' | 'ready' | 'empty' | 'unavailable' | 'error';

export interface FeatureStatus {
  phase: FeaturePhase;
  issues: readonly ConfigIssue[];
}

export interface ReadyResult {
  status: 'ready' | 'partial' | 'disabled' | 'not_started' | 'cancelled' | 'initialization_timeout' | 'error';
  features: Partial<Record<FeatureKey, FeatureStatus>>;
  issues: readonly ConfigIssue[];
}
export type DeliveryStatus = 'success' | 'unavailable' | 'disabled' | 'error';
export interface CopyResult {
  status: 'completed' | 'disabled';
  phone: { status: DeliveryStatus; reason?: string };
  console: { status: DeliveryStatus; reason?: string };
  hub: { status: DeliveryStatus; reason?: string };
}
export type CopyAction = (text: string, options?: { label?: string }) => Promise<CopyResult>;

export interface DebugReport {
  status: ReadyResult['status'];
  features: Partial<Record<FeatureKey, FeatureStatus>>;
  logs: Partial<Record<LogFeatureKey, readonly unknown[]>>;
  appId?: string;
  sessionId?: string;
}

export interface SessionMetaAccount {
  id?: string;
  label?: string;
}

export interface SessionMetaItem {
  id: string;
  label?: string;
  detail?: string;
  active?: boolean;
}

export interface SessionMeta {
  account?: SessionMetaAccount;
  items?: readonly SessionMetaItem[];
  omittedItems?: number;
  tags?: Record<string, string>;
}

export interface DebugActions {
  ready(): Promise<ReadyResult>;
  open(feature?: FeatureKey): void;
  log(channelId: string, input: LogChannelInput): LogRecordResult;
  close(): void;
  clear(feature?: LogFeatureKey): void;
  track(name: string, data?: unknown): void;
  state(id: string, event: StateEvent): void;
  navigation(event: NavigationEvent): void;
  copyToComputer: CopyAction;
  setSessionMeta(meta: SessionMeta | null): void;
  getReport(): DebugReport;
  environment: EnvironmentActions;
  accounts: AccountsActions;
}
