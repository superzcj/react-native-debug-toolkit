import React, { useState } from 'react';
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
import type { LogChannelEntry } from '../../types/logChannel';
import { CopyButton } from '../../ui/shared/CopyButton';
import { Colors } from '../../ui/theme/colors';
import { Radius, Spacing } from '../../ui/theme/layout';
import {
  CHANNEL_LEVELS,
  DEFAULT_CHANNEL_LEVELS,
  VEHICLE_MODULES,
  channelCategory,
  channelLevel,
  channelRows,
  channelTime,
  formatChannelDetail,
  selectChannelLogs,
  vehicleDetailParts,
  vehiclePreviewLines,
  vehicleSignal,
} from './presentation';
import type { ChannelLevel } from './presentation';
import { t } from '../../i18n';

export function LogChannelTab({ snapshot, feature }: DebugFeatureRenderProps<LogChannelEntry[]>) {
  const [selectedLevels, setSelectedLevels] = useState<readonly ChannelLevel[]>(DEFAULT_CHANNEL_LEVELS);
  const [category, setCategory] = useState<string | null>(null);
  const [fold, setFold] = useState(true);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const vehicle = feature.name === 'channel.vehicle';
  const categories: readonly string[] = vehicle ? VEHICLE_MODULES
    : [...new Set(snapshot.flatMap(entry => channelCategory(entry, false) ?? []))];
  const selected = category && categories.includes(category) ? category : null;
  const debugActive = selectedLevels.includes('debug');
  const allLevelsActive = CHANNEL_LEVELS.every(([value]) => selectedLevels.includes(value));
  const rows = channelRows(selectChannelLogs(snapshot, selectedLevels, selected, vehicle), debugActive && fold, vehicle);
  const errorCount = selectChannelLogs(snapshot, 'error', selected, vehicle).length;
  const toggleLevel = (value: ChannelLevel) => {
    setSelectedLevels(
      selectedLevels.includes(value)
        ? selectedLevels.filter(item => item !== value)
        : [...selectedLevels, value],
    );
  };
  const toggleAllLevels = () => {
    setSelectedLevels(allLevelsActive ? DEFAULT_CHANNEL_LEVELS : ['info', 'error', 'debug']);
  };
  const tag = (label: string, press: () => void, active: boolean, kind?: 'level' | 'module' | 'fold', isError = false, key = label) => (
    <TouchableOpacity
      key={key}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={press}
      style={[
        styles.tag, vehicle && styles.vehicleTag, active && styles.active,
        vehicle && kind === 'level' && styles.segmentTag,
        vehicle && !active && kind !== 'level' && styles.plainTag,
      ]}
    >
      <Text style={[styles.tagText, vehicle && active && styles.emphasis, isError && styles.error]}>{label}</Text>
    </TouchableOpacity>
  );
  const levels = [
    tag(t('common.all'), toggleAllLevels, allLevelsActive, 'level', false, 'level-all'),
    ...CHANNEL_LEVELS.map(([value, label]) => tag(
      value === 'error' && errorCount ? label + ' (' + errorCount + ')' : label,
      () => toggleLevel(value), selectedLevels.includes(value), 'level', value === 'error' && errorCount > 0, 'level-' + value,
    )),
  ];
  const foldTag = debugActive && tag('Fold ×N', () => setFold(!fold), fold, 'fold');
  const modules = [null, ...categories].map(value => tag(
    value ?? 'ALL', () => setCategory(value), selected === value, 'module', false, 'module-' + (value ?? 'all'),
  ));
  return (
    <View style={styles.container}>
      <View style={styles.toolbar}>
        {vehicle ? (
          <>
            <View style={[styles.filterRow, styles.wrappingFilters]}>
              <View style={styles.segment}>{levels}</View>
              {foldTag}
            </View>
            <View style={[styles.filterRow, styles.wrappingFilters]}>{modules}</View>
          </>
        ) : (
          <>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.controls} contentContainerStyle={styles.filterRow}>
              {levels}
              {foldTag}
            </ScrollView>
            {categories.length > 0 && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.controls} contentContainerStyle={styles.filterRow}>
                {modules}
              </ScrollView>
            )}
          </>
        )}
      </View>
      <FlatList
        data={rows}
        keyExtractor={({ entry }) => entry.id}
        initialNumToRender={15}
        windowSize={5}
        ListEmptyComponent={
          <Text style={[styles.note, vehicle && styles.vehicleNote]}>{snapshot.length
            ? t('panel.channelHiddenLogs', { count: snapshot.length })
            : t('panel.channelNoLogs')}</Text>
        }
        renderItem={({ item: { entry, preview, count, last } }) => {
          const open = expanded.has(entry.id);
          const severity = channelLevel(entry, vehicle);
          const error = severity === 'error';
          const label = severity[0]!.toUpperCase() + severity.slice(1);
          const module = channelCategory(entry, vehicle) ?? 'LOG';
          const time = channelTime(entry.timestamp);
          const signal = vehicle && !open ? vehicleSignal(entry, error) : undefined;
          const toggle = () => {
            const next = new Set(expanded);
            if (open) {next.delete(entry.id);}
            else {next.add(entry.id);}
            setExpanded(next);
          };
          return (
            <View style={[styles.row, vehicle && styles.vehicleRow, vehicle && open && styles.openRow]}>
              <View style={styles.rowHeader}>
                <TouchableOpacity accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={toggle} style={styles.rowToggle}>
                  {vehicle ? (
                    <>
                      <Text style={[styles.mono, styles.time]}>{time}</Text>
                      <Text style={[styles.mono, styles.module]}>{module}</Text>
                      <View style={styles.spacer} />
                      {signal && (signal.status || signal.timing) ? (
                        <Text style={[styles.mono, styles.dim, styles.signal]}>
                          <Text style={signal.error ? styles.error : undefined}>{signal.status}</Text>
                          {signal.status && signal.timing ? ' · ' : ''}{signal.timing}
                        </Text>
                      ) : null}
                    </>
                  ) : (
                    <Text style={[styles.mono, styles.dim, styles.meta]}>
                      {time} · {module} · <Text style={error ? styles.error : undefined}>{label}</Text>
                    </Text>
                  )}
                  <Text style={[styles.mono, vehicle ? styles.time : styles.dim]}>{open ? '−' : '+'}</Text>
                </TouchableOpacity>
                {open && <CopyButton compact text={entry.message} />}
              </View>
              {open ? (
                <TouchableOpacity onPress={toggle} activeOpacity={1} style={styles.codeBlock}>
                  <Text style={[styles.mono, styles.codeText, vehicle && styles.vehicleDetail]}>
                    {vehicle ? vehicleDetailParts(formatChannelDetail(entry.message)).map((part, index) =>
                      index % 2 === 0 ? part : (
                        <Text key={index} style={part.includes('->') || part === 'App' ? styles.emphasis : styles.sectionLabel}>{part}</Text>
                      ),
                    ) : formatChannelDetail(entry.message)}
                  </Text>
                </TouchableOpacity>
              ) : (
                <TouchableOpacity onPress={toggle} accessible={false}>
                  <Text style={[styles.mono, vehicle ? styles.vehiclePreview : error && styles.error]}>
                    {vehicle ? vehiclePreviewLines(preview).map(({ direction, primary, secondary, error: failed }, index) => (
                      <Text key={index}>
                        {index > 0 ? '\n' : ''}
                        <Text style={styles.muted}>{direction}</Text>
                        <Text style={failed ? [styles.emphasis, styles.error] : styles.emphasis}>{primary}</Text>
                        {secondary}
                      </Text>
                    )) : preview}
                  </Text>
                  {count > 1 && <Text style={[styles.mono, styles.dim, vehicle && styles.foldRange]}>×{count} · {time}–{channelTime(last)}</Text>}
                </TouchableOpacity>
              )}
              {entry.truncated && <Text style={[styles.mono, styles.dim]}>{t('panel.channelTruncated', { bytes: entry.originalBytes ?? 0 })}</Text>}
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  toolbar: { gap: Spacing.XS, paddingVertical: Spacing.XS, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Colors.borderLight },
  controls: { flexGrow: 0 },
  filterRow: { alignItems: 'center', gap: Spacing.XS, paddingHorizontal: Spacing.SM },
  wrappingFilters: { flexDirection: 'row', flexWrap: 'wrap' },
  tag: { minHeight: 30, justifyContent: 'center', paddingHorizontal: Spacing.SM, borderRadius: Radius.SM, borderWidth: StyleSheet.hairlineWidth, borderColor: Colors.border },
  vehicleTag: { minHeight: 26 },
  segment: {
    flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.XXS, padding: Spacing.XXS,
    borderRadius: Radius.MD, borderWidth: 1, borderColor: Colors.borderLight, backgroundColor: Colors.surfaceInset,
  },
  segmentTag: { borderWidth: 0, paddingHorizontal: 6 },
  plainTag: { borderColor: 'transparent' },
  tagText: { fontSize: 12, color: Colors.textSecondary, fontWeight: '500' },
  active: { backgroundColor: Colors.surfaceElevated, borderColor: Colors.textMuted },
  note: { fontSize: 12, color: Colors.textSecondary, padding: Spacing.SM },
  vehicleNote: {
    margin: Spacing.SM, paddingVertical: Spacing.MD,
    borderWidth: 1, borderColor: Colors.borderLight, borderRadius: Radius.MD,
  },
  row: { paddingHorizontal: Spacing.SM, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: Colors.borderLight },
  vehicleRow: {
    marginHorizontal: Spacing.SM, marginTop: 6, paddingTop: 5, paddingBottom: Spacing.SM,
    borderWidth: 1, borderBottomWidth: 1, borderLeftWidth: 2, borderRadius: Radius.MD, backgroundColor: Colors.surface,
  },
  openRow: { borderColor: Colors.primaryDim, borderLeftColor: Colors.primary },
  rowHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.SM },
  rowToggle: { flex: 1, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 24, gap: Spacing.XS },
  mono: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontVariant: ['tabular-nums'], fontSize: 12, lineHeight: 17, color: Colors.text,
  },
  dim: { color: Colors.textSecondary },
  muted: { color: Colors.textMuted },
  time: { color: Colors.textMuted, fontSize: 10 },
  module: {
    width: 28, fontSize: 10, lineHeight: 16, textAlign: 'center', fontWeight: '600',
    color: Colors.textSecondary, backgroundColor: Colors.surfaceElevated, borderRadius: Radius.XS, overflow: 'hidden',
  },
  spacer: { flex: 1 },
  signal: { fontSize: 10 },
  emphasis: { color: Colors.text, fontWeight: '600' },
  meta: { flexShrink: 1 },
  error: { color: Colors.error },
  codeBlock: { width: '100%', flexShrink: 1, backgroundColor: Colors.codeBackground, borderRadius: Radius.SM, marginTop: Spacing.XS, padding: Spacing.SM },
  codeText: { color: Colors.codeText },
  vehicleDetail: { lineHeight: 18.6 },
  sectionLabel: { color: Colors.textMuted, fontSize: 11 },
  vehiclePreview: { color: Colors.textSecondary, lineHeight: 18, marginTop: Spacing.XXS },
  foldRange: { fontSize: 10, marginTop: Spacing.XS },
});
