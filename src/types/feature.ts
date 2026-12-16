import type { ComponentType } from 'react';
import type { FeatureStatus } from './debug';

export type FeatureConfig<T extends object> = T & { enabled?: boolean };

export type DebugFeatureListener = () => void;

export interface FeatureContext {
  readonly owner: symbol;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  setStatus(status: FeatureStatus): void;
}

export interface FeatureSummary {
  capabilityText: string;
  count?: number;
  badCount?: number;
  latestLabel?: string;
  statusLabel?: string;
  statusColor?: string;
  supportsBadFilter: boolean;
}

export interface DebugFeatureRenderProps<TSnapshot = unknown> {
  snapshot: TSnapshot;
  searchQuery?: string;
  levelFilter?: 'info' | 'error' | 'debug';
  foldEnabled?: boolean;
  totalCount?: number;
  onShowAll?: () => void;
  feature: DebugFeature<TSnapshot>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyDebugFeature = DebugFeature<any>;

/** Provides active feature list to consumers (e.g., HubClient, deviceReport). */
export interface FeatureDataProvider {
  readonly features: AnyDebugFeature[];
}

export interface DebugFeature<TSnapshot = unknown> {
  readonly status: FeatureStatus;
  name: string;
  label: string;
  start: (context: FeatureContext) => void | Promise<void>;
  dispose: () => void;
  getSnapshot: () => TSnapshot;
  clear?: () => void;
  subscribe?: (listener: DebugFeatureListener) => () => void;
  renderContent?: ComponentType<DebugFeatureRenderProps<TSnapshot>>;
  getSummary?: (snapshot: TSnapshot) => FeatureSummary;
  filterSnapshot?: (snapshot: TSnapshot, query: string, onlyErrors: boolean) => TSnapshot;
  badge?: () => { label: string; color: string } | null;
  action?: boolean;
  onSelect?: () => void | Promise<void>;
}
