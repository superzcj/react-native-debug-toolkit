import React from 'react';
import { View, Text, Pressable, TextInput, StyleSheet } from 'react-native';
import { Colors } from '../theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../theme/layout';
import type { FeatureSummary } from './buildFeatureSummary';
import type { LogLevelFilter } from '../../utils/logSeverity';
import { t } from '../../i18n';

function hexWithAlpha(hex: string, alpha: string): string {
  if (/^#[0-9a-fA-F]{6}$/.test(hex)) return hex + alpha;
  return Colors.primaryGhost;
}

export type IntroFilterVariant = 'default' | 'severity' | 'network';

interface FeatureIntroCardProps {
  title: string;
  summary: FeatureSummary;
  filterBad: boolean;
  onFilterBad: (bad: boolean) => void;
  filterVariant?: IntroFilterVariant;
  levelFilter?: LogLevelFilter;
  onLevelFilterChange?: (level: LogLevelFilter) => void;
  foldEnabled?: boolean;
  onToggleFold?: () => void;
  searchQuery: string;
  onSearchChange: (text: string) => void;
  showSearch: boolean;
  searchExpanded: boolean;
  onSearchExpandedChange: (expanded: boolean) => void;
}

export function FeatureIntroCard({
  title,
  summary,
  filterBad,
  onFilterBad,
  filterVariant = 'default',
  levelFilter = 'info',
  onLevelFilterChange,
  foldEnabled = true,
  onToggleFold,
  searchQuery,
  onSearchChange,
  showSearch,
  searchExpanded,
  onSearchExpandedChange,
}: FeatureIntroCardProps) {
  const { statusLabel, statusColor, supportsBadFilter } = summary;
  const metrics = [
    summary.count != null ? t('panel.itemsCaptured', { count: summary.count }) : null,
    summary.badCount != null ? t('panel.badItems', { count: summary.badCount }) : null,
    summary.latestLabel ? t('panel.latest', { value: summary.latestLabel }) : null,
  ].filter((item): item is string => Boolean(item));

  const renderFilterControls = () => {
    if (!supportsBadFilter) {
      return null;
    }
    if (filterVariant === 'severity') {
      return (
        <>
          <View style={styles.filterRow}>
            <Pressable
              style={[styles.chip, styles.chipCompact, levelFilter === 'info' && styles.chipActive]}
              accessibilityRole="button"
              accessibilityState={{ selected: levelFilter === 'info' }}
              onPress={() => onLevelFilterChange?.('info')}
            >
              <Text style={[styles.chipText, levelFilter === 'info' && styles.chipTextActive]}>Info+</Text>
            </Pressable>
            <Pressable
              style={[styles.chip, styles.chipCompact, levelFilter === 'error' && styles.chipBadActive]}
              accessibilityRole="button"
              accessibilityState={{ selected: levelFilter === 'error' }}
              onPress={() => onLevelFilterChange?.('error')}
            >
              <Text style={[styles.chipText, levelFilter === 'error' && styles.chipTextBad]}>Error</Text>
            </Pressable>
            <Pressable
              style={[styles.chip, styles.chipCompact, levelFilter === 'debug' && styles.chipActive]}
              accessibilityRole="button"
              accessibilityState={{ selected: levelFilter === 'debug' }}
              onPress={() => onLevelFilterChange?.('debug')}
            >
              <Text style={[styles.chipText, levelFilter === 'debug' && styles.chipTextActive]}>Debug</Text>
            </Pressable>
          </View>
          {levelFilter === 'debug' && (
            <Pressable
              style={[styles.foldChip, foldEnabled && styles.foldChipActive]}
              accessibilityRole="button"
              accessibilityLabel="Fold ×N"
              accessibilityState={{ selected: foldEnabled }}
              onPress={() => onToggleFold?.()}
            >
              <Text style={[styles.chipText, foldEnabled && styles.foldChipTextActive]}>Fold ×N</Text>
            </Pressable>
          )}
        </>
      );
    }

    if (filterVariant === 'network') {
      return (
        <>
          <View style={styles.filterRow}>
            <Pressable
              style={[styles.chip, styles.chipCompact, !filterBad && styles.chipActive]}
              accessibilityRole="button"
              accessibilityState={{ selected: !filterBad }}
              onPress={() => onFilterBad(false)}
            >
              <Text style={[styles.chipText, !filterBad && styles.chipTextActive]}>{t('common.all')}</Text>
            </Pressable>
            <Pressable
              style={[styles.chip, styles.chipCompact, filterBad && styles.chipBadActive]}
              accessibilityRole="button"
              accessibilityState={{ selected: filterBad }}
              onPress={() => onFilterBad(true)}
            >
              <Text style={[styles.chipText, filterBad && styles.chipTextBad]}>{t('panel.failed')}</Text>
            </Pressable>
          </View>
          <Pressable
            style={[styles.foldChip, foldEnabled && styles.foldChipActive]}
            accessibilityRole="button"
            accessibilityLabel={t('panel.foldPoll')}
            accessibilityState={{ selected: foldEnabled }}
            onPress={() => onToggleFold?.()}
          >
            <Text style={[styles.chipText, foldEnabled && styles.foldChipTextActive]}>{t('panel.foldPoll')}</Text>
          </Pressable>
        </>
      );
    }

    return (
      <View style={styles.filterRow}>
        <Pressable style={[styles.chip, !filterBad && styles.chipActive]} onPress={() => onFilterBad(false)}>
          <Text style={[styles.chipText, !filterBad && styles.chipTextActive]}>{t('common.all')}</Text>
        </Pressable>
        <Pressable style={[styles.chip, filterBad && styles.chipBadActive]} onPress={() => onFilterBad(true)}>
          <Text style={[styles.chipText, filterBad && styles.chipTextBad]}>{t('common.bad')}</Text>
        </Pressable>
      </View>
    );
  };

  return (
    <View style={styles.bar}>
      {searchExpanded && showSearch ? (
        <View style={styles.searchRow}>
          <TextInput
            style={styles.searchInput}
            accessibilityLabel={t('panel.searchLogs')}
            placeholder={t('common.search')}
            placeholderTextColor={Colors.textMuted}
            value={searchQuery}
            onChangeText={onSearchChange}
            returnKeyType="search"
            autoFocus
          />
          <Pressable
            style={styles.searchDone}
            accessibilityRole="button"
            accessibilityLabel={t('panel.closeSearch')}
            onPress={() => onSearchExpandedChange(false)}
          >
            <Text style={styles.searchDoneText}>{t('common.done')}</Text>
          </Pressable>
        </View>
      ) : (
        <View style={styles.titleRow}>
          <View style={styles.titleBlock}>
            <Text style={styles.title} numberOfLines={1}>{title}</Text>
            {metrics.length > 0 && (
              <View style={styles.metricRow}>
                {metrics.map((metric, index) => (
                  <Text
                    key={`${metric}-${index}`}
                    style={[styles.metricText, index === metrics.length - 1 && styles.latestMetric]}
                    numberOfLines={1}
                  >
                    {metric}
                  </Text>
                ))}
              </View>
            )}
          </View>
          <View style={styles.actionBlock}>
            {statusLabel && (
              <View style={[styles.statusChip, statusColor && { backgroundColor: hexWithAlpha(statusColor, '18') }]}>
                <View style={[styles.statusDot, statusColor && { backgroundColor: statusColor }]} />
                <Text style={[styles.statusText, statusColor && { color: statusColor }]} numberOfLines={1}>
                  {statusLabel}
                </Text>
              </View>
            )}
            <View style={styles.actionRow}>
              {renderFilterControls()}
              {showSearch && (
                <Pressable
                  style={[styles.searchTrigger, !!searchQuery && styles.searchTriggerActive]}
                  accessibilityRole="button"
                  accessibilityLabel={t('panel.openSearch')}
                  accessibilityState={{ expanded: false, selected: !!searchQuery }}
                  onPress={() => onSearchExpandedChange(true)}
                >
                  <Text style={[styles.searchTriggerText, !!searchQuery && styles.searchTriggerTextActive]}>⌕</Text>
                </Pressable>
              )}
            </View>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    paddingHorizontal: Spacing.MD,
    paddingTop: Spacing.MD,
    paddingBottom: Spacing.SM,
    borderBottomWidth: 1,
    borderBottomColor: Colors.panelDivider,
    backgroundColor: Colors.surface,
  },
  titleRow: {
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.SM,
  },
  titleBlock: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: FontSize.MD,
    fontWeight: FontWeight.bold,
    color: Colors.text,
  },
  metricRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.SM,
    marginTop: Spacing.XS,
    minWidth: 0,
  },
  metricText: {
    fontSize: FontSize.XS,
    fontWeight: FontWeight.semibold,
    color: Colors.textMuted,
  },
  latestMetric: {
    flex: 1,
    minWidth: 0,
    color: Colors.textSecondary,
  },
  actionBlock: {
    alignItems: 'flex-end',
    gap: Spacing.XS,
    flexShrink: 0,
  },
  statusChip: {
    maxWidth: 174,
    minHeight: 22,
    paddingHorizontal: Spacing.SM,
    paddingVertical: 3,
    borderRadius: Radius.MD,
    backgroundColor: Colors.primaryGhost,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.XS,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: Colors.textMuted,
  },
  statusText: {
    fontSize: FontSize.XS,
    fontWeight: FontWeight.bold,
    color: Colors.textSecondary,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.XS,
  },
  filterRow: {
    flexDirection: 'row',
    borderRadius: Radius.MD,
    borderWidth: 1,
    borderColor: Colors.border,
    overflow: 'hidden',
  },
  chip: {
    height: 24,
    minWidth: 42,
    paddingHorizontal: Spacing.SM,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: Colors.surfaceInset,
  },
  chipCompact: {
    minWidth: 34,
    paddingHorizontal: Spacing.XS,
  },
  chipActive: {
    backgroundColor: Colors.primary,
  },
  chipBadActive: {
    backgroundColor: Colors.error,
  },
  chipText: {
    fontSize: FontSize.XS,
    fontWeight: FontWeight.bold,
    color: Colors.textSecondary,
  },
  chipTextActive: {
    color: Colors.textInverse,
  },
  chipTextBad: {
    color: Colors.textInverse,
  },
  foldChip: {
    height: 24,
    paddingHorizontal: Spacing.XS,
    borderRadius: Radius.MD,
    borderWidth: 1,
    borderColor: Colors.border,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: Colors.surfaceInset,
  },
  foldChipActive: {
    borderColor: Colors.primary,
    backgroundColor: Colors.primaryGhost,
  },
  foldChipTextActive: {
    color: Colors.primary,
  },
  searchRow: {
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.SM,
  },
  searchInput: {
    flex: 1,
    height: 36,
    borderWidth: 1,
    borderColor: Colors.borderFocus,
    borderRadius: Radius.MD,
    backgroundColor: Colors.surfaceInset,
    paddingHorizontal: Spacing.MD,
    fontSize: FontSize.MD,
    color: Colors.text,
  },
  searchTrigger: {
    width: 30,
    height: 24,
    borderRadius: Radius.MD,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Colors.surfaceInset,
  },
  searchTriggerActive: {
    borderColor: Colors.primary,
    backgroundColor: Colors.primaryGhost,
  },
  searchTriggerText: { fontSize: FontSize.LG, color: Colors.textSecondary },
  searchTriggerTextActive: { color: Colors.primary },
  searchDone: {
    height: 32,
    paddingHorizontal: Spacing.SM,
    justifyContent: 'center',
    borderRadius: Radius.MD,
  },
  searchDoneText: {
    color: Colors.primary,
    fontSize: FontSize.SM,
    fontWeight: FontWeight.semibold,
  },
});
