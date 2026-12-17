import React, { useMemo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Colors } from '../../ui/theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../../ui/theme/layout';
import { CopyButton } from '../../ui/shared/CopyButton';
import { FormattedLogDetail } from '../../ui/shared/FormattedLogDetail';
import { LogListScreen } from '../../ui/shared/LogListScreen';
import { LogRow, LogRowMetaText } from '../../ui/shared/LogRow';
import { parseFormattedLog } from '../../utils/channelLogFormat';
import { fmt } from '../../utils/copyToComputer';
import {
  foldConsecutiveRows,
  formatFoldBadge,
  formatTimeMs,
} from '../../utils/logPresentation';
import { normalizeLogSeverity } from '../../utils/logSeverity';
import type { DebugFeatureRenderProps, NativeLogEntry } from '../../types';
import { t } from '../../i18n';

const LEVEL_COLORS: Record<string, string> = {
  trace: Colors.textMuted, debug: Colors.textMuted, info: Colors.primary,
  warn: Colors.warning, error: Colors.error, fatal: Colors.error, unknown: Colors.textMuted,
};

interface NativeFoldMeta {
  count: number;
  firstTimestamp: number;
  lastTimestamp: number;
}

interface NativeDisplayItem {
  id: string;
  entry: NativeLogEntry;
  foldMeta?: NativeFoldMeta;
}

export function renderNativeLogRow(item: NativeLogEntry, foldMeta?: NativeFoldMeta) {
  const source = [item.platform, item.source, item.tag].filter(Boolean).join(' / ');
  return (
    <LogRow
      content={item.message}
      contentStyle={s.message}
      metadata={(
        <>
          <View style={[s.level, { backgroundColor: LEVEL_COLORS[item.level] ?? LEVEL_COLORS.unknown }]}>
            <Text style={s.levelText}>{item.level.slice(0, 1).toUpperCase()}</Text>
          </View>
          {!!source && <LogRowMetaText style={s.meta}>{source}</LogRowMetaText>}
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

export const NativeLogTab: React.FC<DebugFeatureRenderProps<NativeLogEntry[]>> = React.memo(({
  snapshot,
  levelFilter = 'info',
  foldEnabled = true,
  totalCount,
  onShowAll,
}) => {
  const rows = useMemo<NativeDisplayItem[]>(() => {
    const shouldFold = levelFilter === 'debug' && foldEnabled;
    return foldConsecutiveRows(snapshot, {
      enabled: shouldFold,
      getTimestamp: (entry) => entry.timestamp,
      getFoldKey: (entry) => (
        normalizeLogSeverity('native', entry.level) === 'debug'
          ? `${entry.platform}|${entry.source}|${entry.tag ?? ''}|${entry.message}`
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
      emptyText={hasHiddenLogs ? t('panel.channelHiddenLogs', { count: totalCount }) : t('native.noLogs')}
      emptyActionLabel={hasHiddenLogs && onShowAll ? t('panel.showAll') : undefined}
      onEmptyAction={hasHiddenLogs ? onShowAll : undefined}
      renderRow={(row) => renderNativeLogRow(row.entry, row.foldMeta)}
      renderDetailHeader={({ entry: item }) => (
        <>
          <View style={[s.badge, { backgroundColor: LEVEL_COLORS[item.level] ?? LEVEL_COLORS.unknown }]}>
            <Text style={s.badgeText}>{item.level.toUpperCase()}</Text>
          </View>
          <Text style={s.detailTime}>{formatTimeMs(item.timestamp)}</Text>
        </>
      )}
      renderDetailBody={({ entry: item }) => {
        const isStructured = parseFormattedLog(item.message) !== null;
        return (
          <ScrollView style={s.detailBody} contentContainerStyle={s.detailContent}>
            {isStructured ? (
              <FormattedLogDetail
                rawMessage={item.message}
                copyLabel={item.tag || 'Native Log'}
              />
            ) : (
              <>
                <View style={s.copyRow}>
                  <CopyButton text={fmt(item)} label="Native Log" />
                </View>
                <Text style={s.messageBlock} selectable>{item.message}</Text>
              </>
            )}
            <Text style={s.rawBlock} selectable>{fmt(item)}</Text>
          </ScrollView>
        );
      }}
    />
  );
});

const s = StyleSheet.create({
  level: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  levelText: { color: Colors.textInverse, fontSize: FontSize.XS, fontWeight: FontWeight.bold },
  message: { fontSize: FontSize.MD, color: Colors.text, lineHeight: 20 },
  meta: { fontSize: FontSize.XS, color: Colors.textSecondary },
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
  badge: { paddingHorizontal: Spacing.MD, paddingVertical: Spacing.XXS, borderRadius: Radius.SM },
  badgeText: { color: Colors.textInverse, fontSize: FontSize.SM, fontWeight: FontWeight.bold },
  detailTime: {
    flex: 1,
    fontSize: FontSize.SM,
    color: Colors.textSecondary,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  detailBody: { flex: 1 },
  detailContent: { padding: Spacing.MD, paddingBottom: 32, gap: Spacing.MD },
  copyRow: { alignItems: 'flex-end' },
  messageBlock: { fontFamily: 'Courier', fontSize: FontSize.SM, color: Colors.text, lineHeight: 20 },
  rawBlock: { fontFamily: 'Courier', fontSize: FontSize.XS, color: Colors.textSecondary, lineHeight: 18 },
});
