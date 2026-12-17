import React, { useMemo } from 'react';
import { View, Text, StyleSheet, ScrollView } from 'react-native';
import { Colors } from '../../ui/theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../../ui/theme/layout';
import { CollapsibleSection } from '../../ui/shared/CollapsibleSection';
import { FormattedLogDetail } from '../../ui/shared/FormattedLogDetail';
import { JsonView } from '../../ui/shared/JsonView';
import { CopyButton } from '../../ui/shared/CopyButton';
import { LogListScreen } from '../../ui/shared/LogListScreen';
import { LogRow } from '../../ui/shared/LogRow';
import { formatLogTextForCopy, parseFormattedLog } from '../../utils/channelLogFormat';
import { fmt } from '../../utils/copyToComputer';
import {
  extractConsoleTag,
  foldConsecutiveRows,
  formatFoldBadge,
  formatTimeMs,
} from '../../utils/logPresentation';
import { normalizeLogSeverity } from '../../utils/logSeverity';
import { LEVEL_COLORS, LEVEL_ICONS } from '../../constants/logLevels';
import type { ConsoleLogEntry, DebugFeatureRenderProps } from '../../types';
import { t } from '../../i18n';

export interface LogRowFoldMeta {
  count: number;
  firstTimestamp: number;
  lastTimestamp: number;
}

interface ConsoleDisplayItem {
  id: string;
  entry: ConsoleLogEntry;
  foldMeta?: LogRowFoldMeta;
}

export function formatConsoleSingleLineSummary(item: ConsoleLogEntry): string {
  const parsed = extractConsoleTag(item.data);
  const singleLine = parsed.fullText.replace(/\s+/g, ' ').trim();
  return `${formatTimeMs(item.timestamp)} [${item.level.toUpperCase()}] ${singleLine}`;
}

export function formatConsoleAllArguments(item: ConsoleLogEntry): string {
  return item.data
    .map((d) => (typeof d === 'object' && d !== null ? fmt(d) : formatLogTextForCopy(String(d))))
    .join('\n\n');
}

export function renderConsoleLogRow(item: ConsoleLogEntry, foldMeta?: LogRowFoldMeta) {
  const parsed = extractConsoleTag(item.data);
  return (
    <LogRow
      content={parsed.message}
      contentStyle={s.logMessage}
      metadata={(
        <>
          <View style={[s.levelDot, { backgroundColor: LEVEL_COLORS[item.level] ?? Colors.textMuted }]}>
            <Text style={s.levelIcon}>{LEVEL_ICONS[item.level] ?? '●'}</Text>
          </View>
          {parsed.tag ? (
            <View style={s.tagBadge}>
              <Text style={s.tagBadgeText}>{parsed.tag}</Text>
            </View>
          ) : null}
        </>
      )}
      trailingMetadata={(
        <>
          {foldMeta && foldMeta.count > 1 ? (
            <View style={s.foldBadge}>
              <Text style={s.foldBadgeText}>
                {formatFoldBadge(foldMeta.count, foldMeta.firstTimestamp, foldMeta.lastTimestamp)}
              </Text>
            </View>
          ) : null}
          <Text style={s.time}>{formatTimeMs(item.timestamp)}</Text>
          <Text style={s.chevron}>›</Text>
        </>
      )}
    />
  );
}

export const ConsoleLogTab: React.FC<DebugFeatureRenderProps<ConsoleLogEntry[]>> = React.memo(({
  snapshot,
  levelFilter = 'info',
  foldEnabled = true,
  totalCount,
  onShowAll,
}) => {
  const rows = useMemo<ConsoleDisplayItem[]>(() => {
    const shouldFold = levelFilter === 'debug' && foldEnabled;
    return foldConsecutiveRows(snapshot, {
      enabled: shouldFold,
      getTimestamp: (entry) => entry.timestamp,
      getFoldKey: (entry) => (
        normalizeLogSeverity('console', entry.level) === 'debug'
          ? `${entry.level}:${extractConsoleTag(entry.data).fullText}`
          : undefined
      ),
    }).map((folded) => ({
      id: folded.entry.id,
      entry: folded.entry,
      foldMeta: folded.count > 1
        ? {
            count: folded.count,
            firstTimestamp: folded.firstTimestamp,
            lastTimestamp: folded.lastTimestamp,
          }
        : undefined,
    }));
  }, [snapshot, levelFilter, foldEnabled]);

  const hasHiddenLogs = rows.length === 0 && typeof totalCount === 'number' && totalCount > 0;

  return (
    <LogListScreen
      data={rows}
      detailPresentation="fullPanel"
      emptyText={hasHiddenLogs ? t('panel.channelHiddenLogs', { count: totalCount }) : t('console.noLogs')}
      emptyActionLabel={hasHiddenLogs && onShowAll ? t('panel.showAll') : undefined}
      onEmptyAction={hasHiddenLogs ? onShowAll : undefined}
      renderRow={(row) => renderConsoleLogRow(row.entry, row.foldMeta)}
      renderDetailHeader={({ entry: item }) => (
        <>
          <View style={[s.levelBadge, { backgroundColor: LEVEL_COLORS[item.level] ?? Colors.textMuted }]}>
            <Text style={s.levelBadgeText}>{item.level.toUpperCase()}</Text>
          </View>
          <Text style={s.detailTime}>{formatTimeMs(item.timestamp)}</Text>
        </>
      )}
      renderDetailBody={({ entry: item }) => {
        const summaryLine = formatConsoleSingleLineSummary(item);
        const allArgsText = formatConsoleAllArguments(item);
        return (
          <ScrollView style={s.detailBody} contentContainerStyle={s.detailBodyContent}>
            <View style={s.summaryCard}>
              <Text style={s.summaryText} selectable numberOfLines={3}>
                {summaryLine}
              </Text>
              <View style={s.copyRow}>
                <CopyButton text={summaryLine} label={t('console.summary')} />
                <CopyButton text={allArgsText} label={t('console.allArguments')} />
              </View>
            </View>
            {item.data.map((d, index) => {
              const argLabel = t('console.argument', { index: index + 1 });
              const isObject = typeof d === 'object' && d !== null;
              const rawText = isObject ? '' : String(d);
              const isStructuredString = !isObject && parseFormattedLog(rawText) !== null;
              const formatted = isObject ? fmt(d) : formatLogTextForCopy(rawText);
              return (
                <CollapsibleSection
                  key={index}
                  title={`${argLabel}${isObject ? ` (${t('console.object')})` : ''}`}
                  initiallyExpanded={index === 0 || (item.data.length <= 2 && index === 1)}
                >
                  {isObject ? (
                    <View style={s.sectionWithCopy}>
                      <CopyButton text={formatted} label={argLabel} />
                      <JsonView data={d} scrollable={false} />
                    </View>
                  ) : isStructuredString ? (
                    <FormattedLogDetail
                      rawMessage={rawText}
                      copyLabel={argLabel}
                    />
                  ) : (
                    <View style={s.sectionWithCopy}>
                      <CopyButton compact text={rawText} label={argLabel} />
                      <Text style={s.plainText} selectable>{rawText}</Text>
                    </View>
                  )}
                </CollapsibleSection>
              );
            })}
          </ScrollView>
        );
      }}
    />
  );
});

const s = StyleSheet.create({
  levelDot: {
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  levelIcon: { color: Colors.textInverse, fontSize: FontSize.XXS, fontWeight: FontWeight.bold },
  tagBadge: {
    backgroundColor: Colors.primaryGhost,
    paddingHorizontal: Spacing.XS,
    paddingVertical: 1,
    borderRadius: Radius.XS,
  },
  tagBadgeText: {
    fontSize: FontSize.XXS,
    fontWeight: FontWeight.semibold,
    color: Colors.primary,
  },
  foldBadge: {
    backgroundColor: Colors.surfaceInset,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingHorizontal: Spacing.XS,
    paddingVertical: 1,
    borderRadius: Radius.XS,
  },
  foldBadgeText: {
    fontSize: FontSize.XXS,
    fontWeight: FontWeight.semibold,
    color: Colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  logMessage: { fontSize: FontSize.MD, color: Colors.text, lineHeight: 18 },
  time: {
    fontSize: FontSize.XS,
    color: Colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  chevron: {
    fontSize: 16,
    lineHeight: 16,
    fontWeight: FontWeight.medium,
    color: Colors.textMuted,
  },
  levelBadge: { paddingHorizontal: Spacing.MD, paddingVertical: Spacing.XXS, borderRadius: Radius.SM },
  levelBadgeText: { color: Colors.textInverse, fontSize: FontSize.XS, fontWeight: FontWeight.bold },
  detailTime: {
    flex: 1,
    fontSize: FontSize.SM,
    color: Colors.textSecondary,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  detailBody: { flex: 1 },
  detailBodyContent: { padding: Spacing.MD },
  summaryCard: {
    backgroundColor: Colors.surface,
    borderRadius: Radius.LG,
    padding: Spacing.MD,
    marginBottom: Spacing.SM,
    gap: Spacing.SM,
  },
  summaryText: {
    fontFamily: 'Courier',
    fontSize: FontSize.XS,
    color: Colors.textSecondary,
    lineHeight: 16,
  },
  copyRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.SM,
  },
  sectionWithCopy: { gap: Spacing.SM },
  plainText: { fontFamily: 'Courier', fontSize: FontSize.SM, color: Colors.text, lineHeight: 18 },
});
