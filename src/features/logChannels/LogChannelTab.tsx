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
  VEHICLE_MODULES,
  channelCategory,
  channelLevel,
  channelRows,
  channelTime,
  formatChannelDetail,
  selectChannelLogs,
} from './presentation';
import type { ChannelLevel } from './presentation';
import { t } from '../../i18n';

export function LogChannelTab({ snapshot, feature }: DebugFeatureRenderProps<LogChannelEntry[]>) {
  const [level, setLevel] = useState<ChannelLevel>('info');
  const [category, setCategory] = useState<string | null>(null);
  const [fold, setFold] = useState(true);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const vehicle = feature.name === 'channel.vehicle';
  const categories: readonly string[] = vehicle ? VEHICLE_MODULES
    : [...new Set(snapshot.flatMap(entry => channelCategory(entry, false) ?? []))];
  const selected = category && categories.includes(category) ? category : null;
  const rows = channelRows(selectChannelLogs(snapshot, level, selected, vehicle), level === 'debug' && fold, vehicle);
  const errorCount = selectChannelLogs(snapshot, 'error', selected, vehicle).length;
  const tag = (label: string, press: () => void, active: boolean, isError = false) => (
    <TouchableOpacity
      key={label}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={press}
      style={[styles.tag, active && styles.active]}
    >
      <Text style={[styles.tagText, isError && styles.error]}>{label}</Text>
    </TouchableOpacity>
  );
  return (
    <View style={styles.container}>
      <View style={styles.toolbar}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.controls} contentContainerStyle={styles.filterRow}>
          {CHANNEL_LEVELS.map(([value, label]) => tag(
            value === 'error' && errorCount ? label + ' (' + errorCount + ')' : label,
            () => setLevel(value), level === value, value === 'error' && errorCount > 0,
          ))}
          {level === 'debug' && tag('Fold ×N', () => setFold(!fold), fold)}
        </ScrollView>
        {categories.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.controls} contentContainerStyle={styles.filterRow}>
            {[null, ...categories].map(value => tag(value ?? 'ALL', () => setCategory(value), selected === value))}
          </ScrollView>
        )}
      </View>
      <FlatList
        data={rows}
        keyExtractor={({ entry }) => entry.id}
        initialNumToRender={15}
        windowSize={5}
        ListEmptyComponent={
          <Text style={styles.note}>{snapshot.length
            ? t('panel.channelHiddenLogs', { count: snapshot.length })
            : t('panel.channelNoLogs')}</Text>
        }
        renderItem={({ item: { entry, preview, count, last } }) => {
          const open = expanded.has(entry.id);
          const severity = channelLevel(entry, vehicle);
          const label = severity[0]!.toUpperCase() + severity.slice(1);
          const module = channelCategory(entry, vehicle) ?? 'LOG';
          const toggle = () => {
            const next = new Set(expanded);
            if (open) {next.delete(entry.id);}
            else {next.add(entry.id);}
            setExpanded(next);
          };
          return (
            <View style={styles.row}>
              <View style={styles.rowHeader}>
                <TouchableOpacity accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={toggle} style={styles.rowToggle}>
                  <Text numberOfLines={1} style={[styles.mono, styles.dim, styles.meta]}>
                    {channelTime(entry.timestamp)} · {module} · <Text style={severity === 'error' ? styles.error : undefined}>{label}</Text>
                  </Text>
                  <Text style={[styles.mono, styles.dim]}>{open ? '−' : '+'}</Text>
                </TouchableOpacity>
                {open && <CopyButton compact text={entry.message} />}
              </View>
              {open ? (
                <ScrollView horizontal nestedScrollEnabled directionalLockEnabled style={styles.codeBlock}>
                  <TouchableOpacity onPress={toggle} activeOpacity={1} style={styles.codeContent}>
                    <Text style={[styles.mono, styles.codeText]}>{formatChannelDetail(entry.message)}</Text>
                  </TouchableOpacity>
                </ScrollView>
              ) : (
                <TouchableOpacity onPress={toggle} accessible={false}>
                  {preview.split('\n').map((line, index) => (
                    <Text key={index} numberOfLines={1} style={[styles.mono, severity === 'error' && styles.error]}>{line}</Text>
                  ))}
                  {count > 1 && <Text style={[styles.mono, styles.dim]}>×{count} · {channelTime(entry.timestamp)}–{channelTime(last)}</Text>}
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
  tag: { minHeight: 30, justifyContent: 'center', paddingHorizontal: Spacing.SM, borderRadius: Radius.SM, borderWidth: StyleSheet.hairlineWidth, borderColor: Colors.border },
  tagText: { fontSize: 12, color: Colors.textSecondary, fontWeight: '500' },
  active: { backgroundColor: Colors.surfaceElevated, borderColor: Colors.textMuted },
  note: { fontSize: 12, color: Colors.textSecondary, padding: Spacing.SM },
  row: { paddingHorizontal: Spacing.SM, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: Colors.borderLight },
  rowHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.SM },
  rowToggle: { flex: 1, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 24, gap: Spacing.XS },
  mono: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontVariant: ['tabular-nums'], fontSize: 12, lineHeight: 17, color: Colors.text,
  },
  dim: { color: Colors.textSecondary },
  meta: { flexShrink: 1 },
  error: { color: Colors.error },
  codeBlock: { backgroundColor: Colors.codeBackground, borderRadius: Radius.SM, marginTop: Spacing.XS },
  codeContent: { flexShrink: 0, padding: Spacing.SM },
  codeText: { color: Colors.codeText },
});
