import React, { useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
} from 'react-native';
import { Colors, getMethodColor } from '../../ui/theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../../ui/theme/layout';
import { CollapsibleSection } from '../../ui/shared/CollapsibleSection';
import { JsonView } from '../../ui/shared/JsonView';
import { CopyButton } from '../../ui/shared/CopyButton';
import { fmt } from '../../utils/copyToComputer';
import {
  foldConsecutiveRows,
  formatFoldBadge,
  formatTimeMs,
  getNetworkPollFoldKey,
} from '../../utils/logPresentation';
import { LogListScreen } from '../../ui/shared/LogListScreen';
import { LogRow, LogRowMetaText } from '../../ui/shared/LogRow';
import type { DebugFeatureRenderProps, NetworkLogEntry } from '../../types';
import { t } from '../../i18n';

interface NetworkFoldMeta {
  count: number;
  firstTimestamp: number;
  lastTimestamp: number;
}

interface NetworkDisplayItem {
  id: string;
  entry: NetworkLogEntry;
  foldMeta?: NetworkFoldMeta;
}

const formatSize = (data: unknown): string => {
  if (!data) return '';
  try {
    const len = (typeof data === 'string' ? data : JSON.stringify(data)).length;
    if (len < 1024) return `(${len} B)`;
    if (len < 1024 * 1024) return `(${(len / 1024).toFixed(1)} KB)`;
    return `(${(len / (1024 * 1024)).toFixed(1)} MB)`;
  } catch {
    return '';
  }
};

const statusLabel = (item: NetworkLogEntry): string => {
  // XHR always emits response.status (0 on transport failure) — prefer error text.
  if (item.error) {
    if (item.error === 'Timeout') return t('network.timeout');
    if (item.error === 'Aborted') return t('network.abort');
    if (item.error === 'Network Error') return t('network.error');
    return 'ERR';
  }
  if (item.response?.status != null && item.response.status > 0) {
    return String(item.response.status);
  }
  return 'ERR';
};

const buildCurl = (log: NetworkLogEntry): string => {
  const q = (s: string) => s.replace(/'/g, "'\\''");
  let c = `curl -X ${log.request.method} '${q(log.request.url)}'`;
  if (log.request.headers) {
    Object.entries(log.request.headers).forEach(([k, v]) => (c += ` \\\n  -H '${q(k)}: ${q(String(v))}'`));
  }
  if (log.request.body) {
    const bodyStr = typeof log.request.body === 'string' ? log.request.body : JSON.stringify(log.request.body);
    c += ` \\\n  -d '${q(bodyStr)}'`;
  }
  return c;
};

export function renderNetworkLogRow(item: NetworkLogEntry, foldMeta?: NetworkFoldMeta) {
  const ok = !item.error && (!item.response || item.response.status < 400);
  const statusColor = ok ? Colors.success : Colors.error;
  const urlParts = formatUrlParts(item.request.url);
  const slow = item.duration != null && item.duration >= 1000;

  return (
    <LogRow
      content={urlParts.path}
      contentStyle={[s.pathText, !ok && { color: Colors.error }]}
      metadata={(
        <>
          <View style={[s.metaChip, { backgroundColor: getMethodColor(item.request.method) }]}>
            <Text style={s.metaChipText}>{item.request.method}</Text>
          </View>
          <View style={[s.metaChip, { backgroundColor: statusColor }]}>
            <Text style={s.metaChipText}>{statusLabel(item)}</Text>
          </View>
          {item.duration != null && (
            <Text style={[s.metaStat, slow && { color: Colors.warning }]}>
              {item.duration}ms
            </Text>
          )}
          {!!urlParts.host && (
            <LogRowMetaText style={s.hostText}>{urlParts.host}</LogRowMetaText>
          )}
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
        </>
      )}
    />
  );
}

export const NetworkLogTab: React.FC<DebugFeatureRenderProps<NetworkLogEntry[]>> = React.memo(({
  snapshot,
  foldEnabled = true,
}) => {
  const rows = useMemo<NetworkDisplayItem[]>(() => {
    const chronological = [...snapshot].sort((a, b) => a.timestamp - b.timestamp);
    return foldConsecutiveRows(chronological, {
      enabled: foldEnabled,
      getTimestamp: (entry) => entry.timestamp,
      getFoldKey: getNetworkPollFoldKey,
      preferLatestEntry: true,
    })
      .map((folded) => ({
        id: folded.entry.id,
        entry: folded.entry,
        foldMeta: folded.count > 1
          ? {
              count: folded.count,
              firstTimestamp: folded.firstTimestamp,
              lastTimestamp: folded.lastTimestamp,
            }
          : undefined,
      }))
      .reverse();
  }, [snapshot, foldEnabled]);

  return (
    <LogListScreen
      data={rows}
      reversed={false}
      emptyText={t('network.noRequests')}
      renderRow={(row) => renderNetworkLogRow(row.entry, row.foldMeta)}
      renderDetailHeader={({ entry: log }) => {
        const statusColor = log.error || (log.response && log.response.status >= 400) ? Colors.error : Colors.success;
        return (
          <View style={s.detailHeaderCenter}>
            <View style={[s.methodBadge, { backgroundColor: getMethodColor(log.request.method) }]}>
              <Text style={s.methodBadgeText}>{log.request.method}</Text>
            </View>
            <View style={[s.statusPill, { backgroundColor: statusColor }]}>
              <Text style={s.statusPillText}>{statusLabel(log)}</Text>
            </View>
            {log.duration != null && <Text style={s.durationText}>{log.duration}ms</Text>}
            <Text style={s.detailTime}>{formatTimeMs(log.timestamp)}</Text>
          </View>
        );
      }}
      renderDetailBody={({ entry: log }) => {
        const curlStr = buildCurl(log);
        return (
          <ScrollView style={s.detailBody} contentContainerStyle={s.detailBodyContent}>
            <View style={s.urlCard}>
              <Text style={s.urlText} selectable numberOfLines={8}>{log.request.url}</Text>
              <CopyButton text={log.request.url} label="URL" />
            </View>

            <CollapsibleSection title={t('network.requestBody')} initiallyExpanded>
              {log.request.body != null ? (
                <View style={s.sectionWithCopy}>
                  <CopyButton text={fmt(log.request.body)} label={t('network.requestBody')} />
                  <JsonView data={log.request.body} maxHeight={250} />
                </View>
              ) : (
                <Text style={s.emptySection}>{t('network.noRequestBody')}</Text>
              )}
            </CollapsibleSection>

            <CollapsibleSection title={`${t('network.responseBody')} ${formatSize(log.response?.data)}`} initiallyExpanded>
              {log.error && (
                <View style={s.errorBox}>
                  <Text style={s.errorIcon}>⚠</Text>
                  <Text style={s.errorText}>{log.error}</Text>
                </View>
              )}
              {log.response?.data != null ? (
                <View style={s.sectionWithCopy}>
                  <CopyButton text={fmt(log.response.data)} label={t('network.responseBody')} />
                  <JsonView data={log.response.data} maxHeight={600} />
                </View>
              ) : (
                <Text style={s.emptySection}>{t('network.noResponseBody')}</Text>
              )}
            </CollapsibleSection>

            <CollapsibleSection title={t('network.requestHeaders')}>
              {log.request.headers ? (
                <View style={s.sectionWithCopy}>
                  <CopyButton text={fmt(log.request.headers)} label={t('network.requestHeaders')} />
                  <JsonView data={log.request.headers} maxHeight={200} />
                </View>
              ) : (
                <Text style={s.emptySection}>{t('network.noHeaders')}</Text>
              )}
            </CollapsibleSection>

            {log.response?.headers && (
              <CollapsibleSection title={t('network.responseHeaders')}>
                <View style={s.sectionWithCopy}>
                  <CopyButton text={fmt(log.response.headers)} label={t('network.responseHeaders')} />
                  <JsonView data={log.response.headers} maxHeight={200} />
                </View>
              </CollapsibleSection>
            )}

            <CollapsibleSection title="cURL">
              <View style={s.sectionWithCopy}>
                <CopyButton text={curlStr} label="cURL" />
                <View style={s.codeBlock}>
                  <Text style={s.codeText} selectable>{curlStr}</Text>
                </View>
              </View>
            </CollapsibleSection>
          </ScrollView>
        );
      }}
    />
  );
});

function formatUrlParts(url: string): { host: string; path: string } {
  try {
    const parsed = new URL(url);
    return {
      host: parsed.host,
      path: parsed.pathname + parsed.search,
    };
  } catch {
    return { host: '', path: url };
  }
}

const s = StyleSheet.create({
  pathText: {
    fontSize: FontSize.SM,
    fontWeight: FontWeight.medium,
    color: Colors.text,
    lineHeight: 16,
  },
  metaChip: {
    paddingHorizontal: Spacing.XS,
    paddingVertical: 1,
    borderRadius: Radius.XS,
  },
  metaChipText: {
    color: Colors.textInverse,
    fontSize: FontSize.XXS,
    fontWeight: FontWeight.semibold,
  },
  metaStat: {
    fontSize: FontSize.XXS,
    color: Colors.textMuted,
    fontWeight: FontWeight.semibold,
    flexShrink: 0,
    fontVariant: ['tabular-nums'],
  },
  hostText: {
    fontSize: FontSize.XXS,
    color: Colors.textSecondary,
    fontWeight: FontWeight.semibold,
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
  time: {
    fontSize: FontSize.XXS,
    color: Colors.textMuted,
    fontVariant: ['tabular-nums'],
  },
  detailHeaderCenter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.SM,
    flex: 1,
  },
  methodBadge: {
    paddingHorizontal: Spacing.MD,
    paddingVertical: Spacing.XXS,
    borderRadius: Radius.SM,
  },
  methodBadgeText: { color: Colors.textInverse, fontSize: FontSize.MD, fontWeight: FontWeight.bold },
  statusPill: { paddingHorizontal: Spacing.SM, paddingVertical: 2, borderRadius: Radius.SM },
  statusPillText: { color: Colors.textInverse, fontSize: FontSize.XS, fontWeight: FontWeight.bold },
  durationText: {
    fontSize: FontSize.SM,
    color: Colors.textSecondary,
    fontWeight: FontWeight.medium,
    fontVariant: ['tabular-nums'],
  },
  detailTime: {
    flex: 1,
    fontSize: FontSize.XS,
    color: Colors.textSecondary,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  detailBody: { flex: 1 },
  detailBodyContent: { padding: Spacing.MD, paddingBottom: 32 },
  urlCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surface,
    borderRadius: Radius.LG,
    padding: Spacing.MD,
    marginBottom: Spacing.SM,
    gap: Spacing.SM,
  },
  urlText: { flex: 1, fontSize: FontSize.SM, color: Colors.textSecondary, lineHeight: 16 },
  sectionWithCopy: { gap: Spacing.SM },
  emptySection: { fontSize: FontSize.SM, color: Colors.textMuted, paddingVertical: Spacing.XXS },
  errorBox: {
    backgroundColor: Colors.errorDim,
    borderWidth: 1,
    borderColor: 'rgba(239,68,68,0.2)',
    borderRadius: Radius.MD,
    padding: Spacing.MD,
    marginBottom: Spacing.MD,
    borderLeftWidth: 3,
    borderLeftColor: Colors.error,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.SM,
  },
  errorIcon: { fontSize: FontSize.MD, color: Colors.error },
  errorText: { flex: 1, fontSize: FontSize.SM, color: Colors.error, lineHeight: 18 },
  codeBlock: {
    backgroundColor: Colors.codeBackground,
    borderRadius: Radius.LG,
    padding: Spacing.MD,
  },
  codeText: { fontFamily: 'Courier', fontSize: FontSize.SM, color: Colors.codeText, lineHeight: 18 },
});
