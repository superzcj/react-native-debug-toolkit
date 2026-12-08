import React, { useState } from 'react';
import {
  FlatList,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import type { DebugFeatureRenderProps } from '../../types/feature';
import type { LogChannelEntry } from '../../types/logChannel';
import { Colors } from '../../ui/theme/colors';
import { CollapsibleSection } from '../../ui/shared/CollapsibleSection';
import { CopyButton } from '../../ui/shared/CopyButton';
import {
  CHANNEL_LEVELS,
  DEFAULT_CHANNEL_LEVEL,
  channelLevel,
  channelPlainText,
  channelRawText,
  listChannelCategories,
  normalizeChannelCategory,
  selectChannelLogs,
} from './presentation';
import type { ChannelMinLevel } from './presentation';
import type { LogChannelFeature } from './index';
import { getLocale, t } from '../../i18n';

export function LogChannelTab({
  snapshot,
  feature,
  searchQuery = '',
}: DebugFeatureRenderProps<LogChannelEntry[]>) {
  const [minLevel, setMinLevel] = useState<ChannelMinLevel>(
    DEFAULT_CHANNEL_LEVEL,
  );
  const [paused, setPaused] = useState<LogChannelEntry[] | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const zh = getLocale() === 'zh-CN';
  const limits = (feature as Partial<LogChannelFeature>).limits;
  const entries = paused ?? snapshot;
  const categories = listChannelCategories(entries, minLevel);
  const showCategories = categories.length >= 2;
  const selectedCategory =
    showCategories && category !== null && categories.includes(category)
      ? category
      : null;
  if (category !== selectedCategory) setCategory(selectedCategory);
  const rows = selectChannelLogs(
    entries,
    minLevel,
    searchQuery,
    selectedCategory,
  );
  const bodyLabel = zh ? '报文正文' : 'Message body';
  const share = (message: string) => {
    setError(null);
    void Share.share({ title: feature.label, message }).catch(() =>
      setError(zh ? '导出失败，请重试' : 'Export failed. Retry.'),
    );
  };
  return (
    <View style={styles.container}>
      <View style={styles.levelBar}>
        {CHANNEL_LEVELS.map(([value, label]) => {
          const selected = minLevel === value;
          return (
            <TouchableOpacity
              key={value}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() => setMinLevel(value)}
              style={[styles.pill, selected && styles.pillSelected]}
            >
              <Text
                style={[styles.pillLabel, selected && styles.pillLabelSelected]}
              >
                {label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
      <View style={styles.toolbar}>
        <TouchableOpacity
          accessibilityRole="button"
          disabled={rows.length === 0}
          onPress={() => share(channelPlainText(rows))}
        >
          <Text style={[styles.action, rows.length === 0 && styles.disabled]}>
            {zh ? '导出日志文本（按当前筛选）' : 'Export filtered log text'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityRole="button"
          onPress={() => share(channelRawText(feature.getSnapshot()))}
        >
          <Text style={styles.action}>
            {zh ? '导出原始 JSON' : 'Export raw JSON'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityRole="button"
          onPress={() => setPaused((value) => (value ? null : snapshot))}
        >
          <Text style={styles.action}>
            {paused ? (zh ? '继续显示' : 'Resume') : zh ? '暂停显示' : 'Pause'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          accessibilityRole="button"
          onPress={() => {
            feature.clear?.();
            setPaused(null);
            setCategory(null);
          }}
        >
          <Text style={styles.action}>
            {zh ? '清空本机' : 'Clear on phone'}
          </Text>
        </TouchableOpacity>
      </View>
      {showCategories && (
        <ScrollView
          horizontal
          style={styles.categoryBar}
          contentContainerStyle={styles.categoryPills}
          showsHorizontalScrollIndicator={false}
        >
          {[null, ...categories].map((value) => {
            const selected = selectedCategory === value;
            return (
              <TouchableOpacity
                key={value ?? ''}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => setCategory(value)}
                style={[styles.pill, selected && styles.pillSelected]}
              >
                <Text
                  style={[
                    styles.pillLabel,
                    selected && styles.pillLabelSelected,
                  ]}
                >
                  {value ?? t('common.all')}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      )}
      <Text style={styles.note}>
        {zh
          ? `显示 ${rows.length} 条 · 保留 ${snapshot.length} 条`
          : `${rows.length} shown · ${snapshot.length} retained`}
      </Text>
      {!!limits && (
        <Text style={styles.note}>
          {zh
            ? `最多保留 ${limits.maxLogs} 条 / ${Math.round(limits.maxBytes / 1024)} KiB`
            : `Retention: ${limits.maxLogs} entries / ${Math.round(limits.maxBytes / 1024)} KiB`}
        </Text>
      )}
      {error && (
        <Text accessibilityRole="alert" style={styles.note}>
          {error}
        </Text>
      )}
      <FlatList
        data={rows}
        keyExtractor={(entry) => entry.id}
        initialNumToRender={15}
        windowSize={5}
        ListEmptyComponent={
          <Text style={styles.note}>
            {zh ? '暂无匹配的日志' : 'No matching logs'}
          </Text>
        }
        renderItem={({ item }) => {
          const level = channelLevel(item);
          const summary = item.summary ?? item.message.split(/[\r\n]/, 1)[0];
          return (
            <View style={styles.row}>
              <View style={styles.rowHeader}>
                <Text style={styles.time}>
                  {new Date(item.timestamp).toLocaleTimeString()}
                </Text>
                <Text style={styles.time}>
                  {normalizeChannelCategory(item.category) ?? 'LOG'}
                </Text>
                <Text
                  style={[
                    styles.badge,
                    level === 'warn' && styles.warnBadge,
                    level === 'error' && styles.errorBadge,
                  ]}
                >
                  {level.toUpperCase()}
                </Text>
              </View>
              <Text selectable style={styles.summary}>
                {summary}
              </Text>
              {item.truncated && (
                <Text style={styles.warning}>
                  {zh
                    ? `已截断 · 原 ${item.originalBytes} 字节`
                    : `Truncated · originally ${item.originalBytes} bytes`}
                </Text>
              )}
              {(item.message !== summary || /[\r\n]/.test(item.message)) && (
                <CollapsibleSection compact title={bodyLabel}>
                  <CopyButton text={item.message} label={bodyLabel} />
                  <Text selectable style={styles.original}>
                    {item.message}
                  </Text>
                </CollapsibleSection>
              )}
              {!!item.attachments?.length && (
                <CollapsibleSection compact title={zh ? '报文' : 'Payload'}>
                  {item.attachments.map((part, index) => (
                    <View key={index}>
                      <Text style={styles.note}>{part.label}</Text>
                      <Text selectable style={styles.original}>
                        {part.value}
                      </Text>
                      <CopyButton text={part.value} label={part.label} />
                    </View>
                  ))}
                </CollapsibleSection>
              )}
              <CollapsibleSection
                compact
                title={zh ? '原始详情' : 'Raw details'}
              >
                <RawDetails
                  entry={item}
                  label={zh ? '原始 JSON' : 'Raw JSON'}
                />
              </CollapsibleSection>
            </View>
          );
        }}
      />
    </View>
  );
}
// Mounted only when the section expands; copy and display share the same serialization.
function RawDetails({
  entry,
  label,
}: {
  entry: LogChannelEntry;
  label: string;
}) {
  const raw = JSON.stringify(entry, null, 2);
  return (
    <>
      <CopyButton text={raw} label={label} />
      <Text selectable style={styles.original}>
        {raw}
      </Text>
    </>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  levelBar: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 12,
    paddingTop: 10,
  },
  toolbar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 14,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  action: { color: Colors.primary, fontSize: 12, paddingVertical: 6 },
  disabled: { color: Colors.textMuted },
  categoryBar: { flexGrow: 0 },
  categoryPills: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 12,
    paddingBottom: 4,
  },
  pill: {
    justifyContent: 'center',
    minHeight: 32,
    paddingHorizontal: 10,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  pillSelected: {
    borderColor: Colors.primary,
    backgroundColor: Colors.primaryDim,
  },
  pillLabel: { fontSize: 12, color: Colors.textSecondary },
  pillLabelSelected: { color: Colors.primaryLight },
  note: {
    color: Colors.textSecondary,
    fontSize: 12,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  row: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.borderLight,
    padding: 12,
    gap: 6,
  },
  rowHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  time: { fontSize: 12, color: Colors.textSecondary },
  badge: {
    fontSize: 10,
    fontWeight: '600',
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
    color: Colors.textSecondary,
    backgroundColor: Colors.surfaceElevated,
  },
  warnBadge: { color: Colors.warning, backgroundColor: Colors.warningDim },
  errorBadge: { color: Colors.error, backgroundColor: Colors.errorDim },
  summary: { fontSize: 14, fontWeight: '500', color: Colors.text },
  original: {
    fontSize: 12,
    lineHeight: 18,
    fontFamily: 'monospace',
    color: Colors.text,
  },
  warning: { fontSize: 12, color: Colors.warning },
});
