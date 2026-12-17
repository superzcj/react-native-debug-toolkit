import React, { Component, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
} from 'react-native';
import type { AnyDebugFeature } from '../../types';
import type { DebugQuickAction } from '../../types/config';
import type { ToolkitHubStatus } from '../../core/DebugToolkit';
import { Colors } from '../theme/colors';
import { FontSize, Spacing } from '../theme/layout';
import { getPreference, persistPreference, KEYS } from '../../utils/debugPreferences';
import { FloatIcon } from '../floating/FloatIcon';
import { DebugPanel } from './DebugPanel';
import { FeatureRail } from './FeatureRail';
import type { RailItem } from './FeatureRail';
import { FeatureIntroCard } from './FeatureIntroCard';
import { FeatureStatusView } from './FeatureStatusView';
import { PanelOverlayHost } from './PanelOverlayContext';
import { buildFeatureSummary } from './buildFeatureSummary';
import { filterFeatureSnapshot } from './filterFeatureSnapshot';
import {
  INITIAL_PANEL_FILTER_STATE,
  changeTabWithFilterReset,
  clearAllWithFilterReset,
  panelFilterReducer,
  resolvePanelFoldDebug,
  resolvePanelFoldPoll,
  resolvePanelLevelFilter,
} from './panelFilterState';
import { resolveStoredTabIndex } from './tabPersistence';
import { t } from '../../i18n';
import { FEATURE_LABELS, FEATURE_LABEL_KEYS, type BuiltinFeatureKey } from '../../core/featureCatalog';

// ─── Error Boundary ────────────────────────────────────
interface ErrorBoundaryState {
  hasError: boolean;
  message?: string;
}

class DebugErrorBoundary extends Component<
  { children: React.ReactNode; onError?: () => void; name?: string },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error.message };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[DebugToolkit] Panel crashed:', error, info.componentStack);
    this.props.onError?.();
  }

  render() {
    if (this.state.hasError) return <FeatureStatusView name={this.props.name ?? 'panel'} status={{ phase: 'error', issues: [{ path: `${this.props.name ?? 'panel'}.render`, message: this.state.message ?? 'Render failed.' }] }} />;
    return this.props.children;
  }
}

// ─── Snapshot helpers ──────────────────────────────────

function snapshotCount(feature: AnyDebugFeature): number | undefined {
  try {
    const snap = feature.getSnapshot();
    if (Array.isArray(snap)) return snap.length;
    if (snap && typeof snap === 'object') {
      const obj = snap as Record<string, unknown>;
      if (Array.isArray(obj.items)) return obj.items.length;
      if (Array.isArray(obj.logs)) return obj.logs.length;
      if (Array.isArray(obj.entries)) return obj.entries.length;
      if (Array.isArray(obj.environments)) return obj.environments.length;
      if (typeof obj.accountCount === 'number') return obj.accountCount;
    }
  } catch { /* ignore */ }
  return undefined;
}

interface PanelConnectionStatus {
  label: string;
  color: string;
}

const DEFAULT_HUB_STATUS: ToolkitHubStatus = Object.freeze({ state: 'disabled', streaming: false });

function buildPanelConnectionStatus(hubStatus: ToolkitHubStatus): PanelConnectionStatus {
  const { state, streaming, endpoint } = hubStatus;
  if (state === 'disabled') {
    return { label: t('panel.sharedHubUnavailable'), color: Colors.textMuted };
  }
  if (streaming && state === 'connected') {
    return { label: t('connect.liveUploading'), color: Colors.success };
  }
  if (state === 'connecting') return { label: t('connect.connecting'), color: Colors.warning };
  if (state === 'retrying') return { label: t('connect.retrying'), color: Colors.warning };
  if (state === 'hub_not_ready') return { label: t('connect.hubStarting'), color: Colors.warning };
  if (state === 'hub_unreachable') return { label: t('connect.hubUnreachable'), color: Colors.error };
  if (state === 'storage_full') return { label: t('connect.storageFull'), color: Colors.error };
  if (state === 'protocol_mismatch') return { label: t('connect.versionMismatch'), color: Colors.error };
  if (state === 'session_error') return { label: t('connect.error'), color: Colors.error };
  if (state === 'paused' && endpoint?.trim()) {
    return { label: t('connect.paused'), color: Colors.textMuted };
  }
  return {
    label: endpoint?.trim() ? t('panel.sharedHubConfigured') : t('panel.sharedHubNotConfigured'),
    color: Colors.textMuted,
  };
}

// ─── Main Component ────────────────────────────────────

interface FloatPanelViewProps {
  features: AnyDebugFeature[];
  hubStatus?: ToolkitHubStatus;
  panelOpen: boolean;
  panelTarget?: string;
  panelRequest?: number;
  onClearPanelTarget?: () => void;
  quickActions?: readonly DebugQuickAction[];
  onOpenPanel: () => void;
  onClosePanel: () => void;
  onClearAll: () => void;
}

export function FloatPanelView({
  features,
  hubStatus = DEFAULT_HUB_STATUS,
  panelOpen,
  panelTarget,
  panelRequest,
  onClearPanelTarget,
  quickActions = [],
  onOpenPanel,
  onClosePanel,
  onClearAll,
}: FloatPanelViewProps) {
  const tabs = useMemo(() => features.filter((feature) => !feature.action
    || feature.status.phase === 'error' || feature.status.phase === 'unavailable'), [features]);
  const [activeTabName, setActiveTabName] = useState(() => tabs[0]?.name);
  const activeTabIndex = tabs.findIndex((tab) => tab.name === activeTabName);
  const activeFeature = tabs[Math.max(0, activeTabIndex)];
  const [filters, dispatchFilters] = useReducer(
    panelFilterReducer,
    INITIAL_PANEL_FILTER_STATE,
  );
  const { searchQuery, filterBad, searchExpanded } = filters;
  const tabLoaded = useRef(false);
  const handledPanelRequest = useRef<number | undefined>(undefined);
  const actionFrame = useRef<number | null>(null);
  const actionRunning = useRef(false);
  useLayoutEffect(() => () => {
    if (actionFrame.current !== null) {
      cancelAnimationFrame(actionFrame.current);
      actionFrame.current = null;
    }
  }, []);

  const runAction = useCallback((select: () => void | Promise<void>) => {
    if (actionFrame.current === null && !actionRunning.current) {
      actionFrame.current = requestAnimationFrame(async () => {
        actionFrame.current = null;
        actionRunning.current = true;
        try {
          await select();
        } finally {
          actionRunning.current = false;
        }
      });
    }
    onClosePanel();
  }, [onClosePanel]);

  useEffect(() => {
    if (activeTabIndex >= 0 || !activeFeature) {
      return;
    }
    changeTabWithFilterReset(dispatchFilters, setActiveTabName, activeFeature.name);
    if (tabLoaded.current) {
      void persistPreference(KEYS.lastTab, activeFeature.name);
    }
  }, [activeTabIndex, activeFeature]);

  // Restore last tab on mount
  useEffect(() => {
    if (tabLoaded.current || !activeFeature) return;
    let mounted = true;
    getPreference(KEYS.lastTab).then((val) => {
      if (!mounted || tabLoaded.current) return;
      const featureName = val ? tabs[resolveStoredTabIndex(tabs, val)]?.name : activeFeature.name;
      setActiveTabName(featureName);
      if (featureName && featureName !== val) {
        void persistPreference(KEYS.lastTab, featureName);
      }
      tabLoaded.current = true;
    });
    return () => { mounted = false; };
  }, [tabs, activeFeature]);

  useEffect(() => {
    if (!panelTarget || !panelOpen || panelRequest === handledPanelRequest.current) return;
    const feature = features.find(item => item.name === panelTarget);
    if (feature?.action && !tabs.includes(feature)) {
      if (!feature.onSelect || feature.status.phase === 'initializing') return;
      handledPanelRequest.current = panelRequest;
      runAction(feature.onSelect);
      return;
    }
    if (feature) {
      handledPanelRequest.current = panelRequest;
      tabLoaded.current = true;
      changeTabWithFilterReset(dispatchFilters, setActiveTabName, feature.name);
    }
  }, [panelTarget, panelRequest, panelOpen, features, tabs, runAction]);

  // Feature subscription → re-render on data changes
  const [, setTick] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        setTick((tick) => tick + 1);
      }, panelOpen ? 250 : 0);
    };
    const unsubs = features
      .filter(feature => panelOpen || feature.badge)
      .map((f) => f.subscribe?.(scheduleRefresh))
      .filter((u): u is () => void => typeof u === 'function');
    return () => {
      unsubs.forEach((u) => u());
      clearTimeout(timer);
    };
  }, [features, panelOpen]);

  // Badge (first feature that returns one)
  const envBadge = features.map((f) => f.badge?.()).find((b) => b != null) ?? null;

  // Rail items with counts
  const featureLabel = (feature: AnyDebugFeature): string => {
    const name = feature.name as BuiltinFeatureKey;
    const key = FEATURE_LABEL_KEYS[name];
    return key && feature.label === FEATURE_LABELS[name]
      ? t(key)
      : feature.label;
  };

  const { streaming } = hubStatus;

  const railItems: RailItem[] = panelOpen ? features.map((f) => {
    const b = f.badge?.();
    return {
      id: f.name,
      label: featureLabel(f),
      dotColor: b?.color ?? (f.name === 'connect' && streaming ? Colors.success : null),
      count: snapshotCount(f),
      disabled: !!f.action && !tabs.includes(f) && (!f.onSelect || f.status.phase === 'initializing'),
    };
  }) : [];

  const panelConnectionStatus = panelOpen ? buildPanelConnectionStatus(hubStatus) : undefined;

  const handleClearAll = useCallback(() => {
    clearAllWithFilterReset(dispatchFilters, onClearAll);
  }, [onClearAll]);

  // Active feature + summary
  let activeSnapshot: unknown;
  let snapshotIssue: { path: string; message: string } | undefined;
  try { if (panelOpen) activeSnapshot = activeFeature?.getSnapshot(); }
  catch (error) {
    snapshotIssue = { path: `${activeFeature?.name}.snapshot`, message: error instanceof Error ? error.message : String(error) };
  }
  const activeSummary = panelOpen && activeFeature && !activeFeature.action && !snapshotIssue ? buildFeatureSummary(activeFeature, activeSnapshot) : null;

  const levelFilter = resolvePanelLevelFilter(filters);
  const foldDebug = resolvePanelFoldDebug(filters);
  const foldPoll = resolvePanelFoldPoll(filters);
  const isSeverityTab = activeFeature?.name === 'console' || activeFeature?.name === 'native';
  const isNetworkTab = activeFeature?.name === 'network';
  const filterVariant = isSeverityTab ? 'severity' : isNetworkTab ? 'network' : 'default';
  const activeFoldEnabled = isSeverityTab
    ? (levelFilter === 'debug' && foldDebug)
    : isNetworkTab
      ? foldPoll
      : true;
  const snapshotFilterMode = isSeverityTab ? levelFilter : (filterBad ? 'bad' : 'all');

  // Filtered snapshot — reuse activeSnapshot to avoid double getSnapshot()
  const filteredSnapshot = panelOpen && activeFeature && !snapshotIssue
    ? filterFeatureSnapshot(activeFeature, activeSnapshot, searchQuery, snapshotFilterMode)
    : null;

  const totalCount = Array.isArray(activeSnapshot) ? activeSnapshot.length : undefined;
  const handleShowAll = isSeverityTab
    ? () => {
        dispatchFilters({ type: 'set-query', query: '' });
        dispatchFilters({ type: 'set-level', level: 'debug' });
      }
    : undefined;

  // Render active feature content
  const renderFeatureContent = () => {
    if (tabs.length === 0) {
      return <Text style={styles.emptyText}>{t(features.length ? 'panel.selectAction' : 'panel.noFeatures')}</Text>;
    }
    const feature = activeFeature;
    if (!feature) return <Text style={styles.emptyText}>{t('panel.featureNotFound')}</Text>;
    if (feature.action) { return null; }
    const snapshot = filteredSnapshot;
    const TabComponent = feature.renderContent;
    if (TabComponent) {
      return (
        <TabComponent
          snapshot={snapshot}
          feature={feature}
          searchQuery={searchQuery}
          levelFilter={levelFilter}
          foldEnabled={activeFoldEnabled}
          totalCount={totalCount}
          onShowAll={handleShowAll}
        />
      );
    }
    return (
      <View style={styles.genericContent}>
        <Text style={styles.jsonContent}>{JSON.stringify(snapshot, null, 2)}</Text>
      </View>
    );
  };

  const showSearch = Array.isArray(activeSnapshot) && activeSnapshot.length > 0;

  return (
    <DebugErrorBoundary onError={onClosePanel}>
      <View style={styles.container} pointerEvents="box-none">
        <FloatIcon visible={!panelOpen} onPress={onOpenPanel} badge={envBadge} streaming={streaming} quickActions={quickActions} />
        {panelOpen && (
          <DebugPanel
            onDismissStart={onClearPanelTarget}
            onClose={onClosePanel}
            onClearAll={handleClearAll}
            syncLabel={panelConnectionStatus?.label}
            syncColor={panelConnectionStatus?.color}
          >
            <PanelOverlayHost>
              <View style={styles.body}>
              <FeatureRail items={railItems} activeIndex={activeFeature ? features.indexOf(activeFeature) : -1} onSelectTab={(index) => {
                const feature = features[index];
                if (!feature) return;
                if (feature.action && !tabs.includes(feature)) {
                  if (!feature.onSelect || feature.status.phase === 'initializing') return;
                  runAction(feature.onSelect);
                } else {
                  onClearPanelTarget?.();
                  if (feature === activeFeature) {
                    return;
                  }
                  tabLoaded.current = true;
                  changeTabWithFilterReset(dispatchFilters, setActiveTabName, feature.name);
                  void persistPreference(KEYS.lastTab, feature.name);
                }
              }} />
              <View style={styles.contentColumn}>
                {activeFeature && activeSummary && !activeFeature.name.startsWith('channel.') && (
                  <FeatureIntroCard
                    title={featureLabel(activeFeature)}
                    summary={activeSummary}
                    filterBad={filterBad}
                    onFilterBad={(bad) => dispatchFilters({ type: 'set-bad', bad })}
                    filterVariant={filterVariant}
                    levelFilter={levelFilter}
                    onLevelFilterChange={(level) => dispatchFilters({ type: 'set-level', level })}
                    foldEnabled={isSeverityTab ? foldDebug : foldPoll}
                    onToggleFold={() => (
                      dispatchFilters(
                        isSeverityTab
                          ? { type: 'set-fold-debug', fold: !foldDebug }
                          : { type: 'set-fold-poll', fold: !foldPoll },
                      )
                    )}
                    searchQuery={searchQuery}
                    onSearchChange={(query) => dispatchFilters({ type: 'set-query', query })}
                    showSearch={showSearch}
                    searchExpanded={searchExpanded}
                    onSearchExpandedChange={(expanded) => (
                      dispatchFilters({ type: 'set-search-expanded', expanded })
                    )}
                  />
                )}
                <View testID={activeFeature ? `debug-page-${activeFeature.name}` : undefined} style={styles.contentContainer}>
                  {activeFeature ? (
                    <DebugErrorBoundary key={activeFeature.name} name={activeFeature.name}>
                      <FeatureStatusView name={activeFeature.name} status={snapshotIssue
                        ? { phase: 'error', issues: [snapshotIssue] } : activeFeature.status} />
                      {!snapshotIssue && renderFeatureContent()}
                    </DebugErrorBoundary>
                  ) : renderFeatureContent()}
                </View>
              </View>
            </View>
            </PanelOverlayHost>
          </DebugPanel>
        )}
      </View>
    </DebugErrorBoundary>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 999,
  },
  body: {
    flex: 1,
    flexDirection: 'row',
    backgroundColor: Colors.background,
  },
  contentColumn: {
    flex: 1,
    backgroundColor: Colors.background,
  },
  contentContainer: {
    flex: 1,
    backgroundColor: Colors.background,
  },
  emptyText: {
    padding: Spacing.XL,
    textAlign: 'center',
    color: Colors.textMuted,
    fontSize: FontSize.SM,
  },
  genericContent: { padding: Spacing.LG, flex: 1 },
  jsonContent: { fontFamily: 'monospace', fontSize: FontSize.SM, color: Colors.text },
});
