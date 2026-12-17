import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlatList,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import type { DebugFeatureRenderProps } from '../../types/feature';
import type { LogChannelDescriptor, LogChannelEntry } from '../../types/logChannel';
import { FullPanelDetailShell, usePanelOverlay } from '../../ui/panel/PanelOverlayContext';
import { CopyButton } from '../../ui/shared/CopyButton';
import { FormattedLogDetail } from '../../ui/shared/FormattedLogDetail';
import { Colors } from '../../ui/theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../../ui/theme/layout';
import {
  CHANNEL_LEVELS,
  channelLevel,
  channelRows,
  channelSignal,
  channelTime,
  formatChannelDetail,
  normalizeChannelCategory,
  selectChannelLogs,
  type ChannelLevel,
} from './presentation';
import { t } from '../../i18n';

export function LogChannelTab({ snapshot, feature }: DebugFeatureRenderProps<LogChannelEntry[]>) {
  const [level, setLevel] = useState<ChannelLevel>('info');
  const [category, setCategory] = useState<string | null>(null);
  const [fold, setFold] = useState(true);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [detailEntry, setDetailEntry] = useState<LogChannelEntry | null>(null);
  const panelOverlay = usePanelOverlay();
  const overlayOwnerRef = useRef<symbol | null>(null);
  if (!overlayOwnerRef.current) {
    overlayOwnerRef.current = Symbol('LogChannelDetail');
  }
  const featureLabelRef = useRef(feature.label);
  featureLabelRef.current = feature.label;

  const renderDetailShell = useCallback((entry: LogChannelEntry, absoluteFill: boolean) => {
    const severity = channelLevel(entry);
    const severityLabel = severity[0]!.toUpperCase() + severity.slice(1);
    const catLabel = normalizeChannelCategory(entry.category) ?? 'LOG';
    const signal = channelSignal(entry);
    const channelTitle = entry.channelTitle || featureLabelRef.current;

    return (
      <FullPanelDetailShell
        key={entry.id}
        absoluteFill={absoluteFill}
        onBack={() => setDetailEntry(null)}
        header={(
          <View style={styles.detailHeaderMeta}>
            <Text style={[styles.mono, styles.categoryBadge]}>{catLabel}</Text>
            <Text style={[styles.mono, styles.detailStatus, signal.error && styles.error]}>
              {signal.status || severityLabel}
            </Text>
            {signal.timing ? (
              <Text style={[styles.mono, styles.dim, styles.timing]}>{signal.timing}</Text>
            ) : null}
            <Text style={styles.detailTime}>{channelTime(entry.timestamp)}</Text>
          </View>
        )}
        body={(
          <ScrollView style={styles.detailBody} contentContainerStyle={styles.detailContent}>
            <FormattedLogDetail
              rawMessage={entry.message}
              data={entry.data}
              meta={{
                title: channelTitle,
                category: catLabel,
                level: severity,
                timestamp: entry.timestamp,
              }}
              copyLabel={channelTitle}
            />
            {entry.attachments && entry.attachments.length > 0 ? (
              <View style={styles.attachments}>
                {entry.attachments.map((att, index) => (
                  <View key={`${att.label}-${index}`} style={styles.attachmentCard}>
                    <Text style={styles.attachmentLabel}>{att.label}</Text>
                    <Text style={[styles.mono, styles.attachmentValue]} selectable>{att.value}</Text>
                  </View>
                ))}
              </View>
            ) : null}
            {entry.truncated ? (
              <Text style={[styles.mono, styles.dim]}>
                {t('panel.channelTruncated', { bytes: entry.originalBytes ?? 0 })}
              </Text>
            ) : null}
          </ScrollView>
        )}
      />
    );
  }, []);

  useEffect(() => {
    if (!panelOverlay) { return; }
    const owner = overlayOwnerRef.current!;
    if (detailEntry) {
      panelOverlay.setOverlay(owner, renderDetailShell(detailEntry, false));
    } else {
      panelOverlay.setOverlay(owner, null);
    }
    return () => {
      panelOverlay.setOverlay(owner, null);
    };
  }, [panelOverlay, detailEntry, renderDetailShell]);

  const declared = (feature as { channelDescriptor?: LogChannelDescriptor }).channelDescriptor?.categories ?? [];
  const categories: readonly string[] = [
    ...new Set([
      ...declared.flatMap(item => normalizeChannelCategory(item) ?? []),
      ...snapshot.flatMap(entry => normalizeChannelCategory(entry.category) ?? []),
    ]),
  ];
  const selected = category && categories.includes(category) ? category : null;
  const rows = channelRows(selectChannelLogs(snapshot, level, selected), level === 'debug' && fold);
  const errorCount = selectChannelLogs(snapshot, 'error', selected).length;

  const tag = (label: string, press: () => void, active: boolean, isError = false) => (
    <TouchableOpacity
      key={label}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={press}
      style={[styles.tag, active && styles.active]}
    >
      <Text style={[styles.tagText, active && styles.emphasis, isError && styles.error]}>{label}</Text>
    </TouchableOpacity>
  );

  const levels = CHANNEL_LEVELS.map(([value, label]) => tag(
    value === 'error' && errorCount ? `${label} (${errorCount})` : label,
    () => setLevel(value),
    level === value,
    value === 'error' && errorCount > 0,
  ));
  const foldTag = level === 'debug' && tag('Fold ×N', () => setFold(!fold), fold);
  const categoryTags = [null, ...categories].map(value => tag(
    value ?? 'ALL',
    () => setCategory(value),
    selected === value,
  ));

  return (
    <View style={styles.container}>
      <View style={styles.toolbar}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.controls} contentContainerStyle={styles.filterRow}>
          {levels}
          {foldTag}
        </ScrollView>
        {categories.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.controls} contentContainerStyle={styles.filterRow}>
            {categoryTags}
          </ScrollView>
        )}
      </View>
      <FlatList
        data={rows}
        keyExtractor={({ entry }) => entry.id}
        initialNumToRender={15}
        windowSize={5}
        ListEmptyComponent={
          <Text style={styles.note}>
            {snapshot.length
              ? t('panel.channelHiddenLogs', { count: snapshot.length })
              : t('panel.channelNoLogs')}
          </Text>
        }
        renderItem={({ item: { entry, preview, count, last } }) => {
          const open = expanded.has(entry.id);
          const severity = channelLevel(entry);
          const severityLabel = severity[0]!.toUpperCase() + severity.slice(1);
          const catLabel = normalizeChannelCategory(entry.category) ?? 'LOG';
          const time = channelTime(entry.timestamp);
          const signal = channelSignal(entry);
          const channelTitle = entry.channelTitle || feature.label;
          const formattedText = open ? formatChannelDetail(entry.message, entry.data) : '';
          const toggle = () => {
            const next = new Set(expanded);
            if (open) { next.delete(entry.id); }
            else { next.add(entry.id); }
            setExpanded(next);
          };
          return (
            <View style={[styles.row, open && styles.openRow]}>
              <View style={styles.rowHeader}>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityState={{ expanded: open }}
                  onPress={toggle}
                  style={styles.rowToggle}
                >
                  <Text style={[styles.mono, styles.time]}>{time}</Text>
                  <Text style={[styles.mono, styles.categoryBadge]}>{catLabel}</Text>
                  <Text style={[styles.mono, styles.dim, signal.error && styles.error]}>
                    {signal.status || severityLabel}
                  </Text>
                  {signal.timing ? (
                    <Text style={[styles.mono, styles.dim, styles.timing]}>{signal.timing}</Text>
                  ) : null}
                  <View style={styles.spacer} />
                  <Text style={[styles.chevron, open && styles.chevronOpen]}>
                    {open ? '⌄' : '›'}
                  </Text>
                </TouchableOpacity>
              </View>
              {open ? (
                <View style={styles.expandedBody}>
                  <View style={styles.inlineActions}>
                    <TouchableOpacity
                      accessibilityRole="button"
                      onPress={() => setDetailEntry(entry)}
                      style={styles.detailEntryBtn}
                      activeOpacity={0.7}
                    >
                      <Text style={styles.detailEntryText}>{t('detail.openDetail')} ›</Text>
                    </TouchableOpacity>
                    <CopyButton compact text={formattedText} label={channelTitle} />
                  </View>
                  <View style={styles.codeBlock}>
                    <Text style={[styles.mono, styles.codeText]} selectable>{formattedText}</Text>
                  </View>
                </View>
              ) : (
                <TouchableOpacity onPress={toggle} accessible={false}>
                  <Text style={[styles.mono, styles.preview, signal.error && styles.error]}>{preview}</Text>
                  {count > 1 && (
                    <Text style={[styles.mono, styles.dim, styles.foldRange]}>
                      ×{count} · {time}–{channelTime(last)}
                    </Text>
                  )}
                </TouchableOpacity>
              )}
              {entry.truncated && (
                <Text style={[styles.mono, styles.dim]}>
                  {t('panel.channelTruncated', { bytes: entry.originalBytes ?? 0 })}
                </Text>
              )}
            </View>
          );
        }}
      />
      {!panelOverlay && detailEntry ? renderDetailShell(detailEntry, true) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  toolbar: {
    gap: Spacing.XS,
    paddingVertical: Spacing.XS,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.borderLight,
  },
  controls: { flexGrow: 0 },
  filterRow: { alignItems: 'center', gap: Spacing.XS, paddingHorizontal: Spacing.SM },
  tag: {
    minHeight: 28,
    justifyContent: 'center',
    paddingHorizontal: Spacing.SM,
    borderRadius: Radius.SM,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.border,
  },
  tagText: { fontSize: 12, color: Colors.textSecondary, fontWeight: '500' },
  active: { backgroundColor: Colors.surfaceElevated, borderColor: Colors.textMuted },
  note: { fontSize: 12, color: Colors.textSecondary, padding: Spacing.SM },
  row: {
    paddingHorizontal: Spacing.SM,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.borderLight,
  },
  openRow: { backgroundColor: Colors.surface },
  rowHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.SM },
  rowToggle: { flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: 24, gap: Spacing.XS },
  mono: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontVariant: ['tabular-nums'],
    fontSize: 12,
    lineHeight: 17,
    color: Colors.text,
  },
  dim: { color: Colors.textSecondary, fontSize: 11 },
  time: { color: Colors.textMuted, fontSize: 10 },
  categoryBadge: {
    paddingHorizontal: 5,
    fontSize: 10,
    lineHeight: 16,
    fontWeight: '600',
    color: Colors.textSecondary,
    backgroundColor: Colors.surfaceElevated,
    borderRadius: Radius.XS,
    overflow: 'hidden',
  },
  timing: { fontSize: 10 },
  spacer: { flex: 1 },
  chevron: {
    fontSize: 16,
    lineHeight: 18,
    fontWeight: FontWeight.medium,
    color: Colors.textMuted,
    paddingLeft: Spacing.XS,
  },
  chevronOpen: {
    color: Colors.primary,
  },
  emphasis: { color: Colors.text, fontWeight: '600' },
  error: { color: Colors.error },
  preview: { color: Colors.text, lineHeight: 18, marginTop: 2 },
  expandedBody: {
    marginTop: Spacing.XS,
    gap: Spacing.XS,
  },
  inlineActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: Spacing.XS,
  },
  detailEntryBtn: {
    paddingHorizontal: Spacing.SM,
    paddingVertical: 2,
    borderRadius: Radius.XS,
    borderWidth: 1,
    borderColor: Colors.primaryDim,
    backgroundColor: Colors.primaryGhost,
  },
  detailEntryText: {
    fontSize: FontSize.XS,
    fontWeight: FontWeight.semibold,
    color: Colors.primaryLight,
  },
  codeBlock: {
    width: '100%',
    flexShrink: 1,
    backgroundColor: Colors.codeBackground,
    borderRadius: Radius.SM,
    padding: Spacing.SM,
  },
  codeText: { color: Colors.codeText },
  foldRange: { fontSize: 10, marginTop: 2 },
  detailHeaderMeta: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.XS,
    minWidth: 0,
  },
  detailStatus: {
    color: Colors.textSecondary,
    fontSize: FontSize.XS,
    fontWeight: FontWeight.semibold,
  },
  detailTime: {
    flex: 1,
    fontSize: FontSize.XS,
    color: Colors.textSecondary,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  detailBody: { flex: 1 },
  detailContent: {
    padding: Spacing.MD,
    paddingBottom: 32,
    gap: Spacing.MD,
  },
  attachments: {
    gap: Spacing.SM,
  },
  attachmentCard: {
    backgroundColor: Colors.surface,
    borderRadius: Radius.MD,
    borderWidth: 1,
    borderColor: Colors.borderLight,
    padding: Spacing.SM,
    gap: Spacing.XS,
  },
  attachmentLabel: {
    fontSize: FontSize.XS,
    fontWeight: FontWeight.semibold,
    color: Colors.textSecondary,
  },
  attachmentValue: {
    fontSize: FontSize.SM,
    color: Colors.codeText,
  },
});
