import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  ScrollView,
  ActivityIndicator,
} from 'react-native';
import { Colors, getMethodColor } from '../../ui/theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../../ui/theme/layout';
import { CollapsibleSection } from '../../ui/shared/CollapsibleSection';
import { JsonView } from '../../ui/shared/JsonView';
import { CopyButton } from '../../ui/shared/CopyButton';
import { LogListScreen } from '../../ui/shared/LogListScreen';
import { LogRow, LogRowMetaText } from '../../ui/shared/LogRow';
import { safeStringify } from '../../utils/safeStringify';
import { fmt } from '../../utils/copyToComputer';
import { LEVEL_COLORS, LEVEL_ICONS } from '../../constants/logLevels';
import type { DebugFeature, DebugFeatureRenderProps, LogSession } from '../../types';
import { getLocale, t } from '../../i18n';
import {
  SESSION_LOG_COLORS,
  countSessionLogs,
  flattenSessionLogs,
  type DetailFilter,
  type FlatSessionLogEntry,
  type LogCounts,
  type SessionLogStorageKey,
} from './sessionLogCatalog';

// ── Types ──────────────────────────────────────────────────────────────

export interface SessionHistoryState {
  sessions: LogSession[];
  currentSessionId: string;
  loading: boolean;
  selectedSession: SelectedSession | null;
  storageType: string;
  historyAvailable?: boolean;
  issues?: readonly { path: string; message: string }[];
  logCounts: Record<string, LogCounts>;
}

export interface SessionHistoryFeature extends DebugFeature<SessionHistoryState> {
  loadSession: (sessionId: string | null) => void;
}

export interface SelectedSession {
  sessionId: string;
  logs: Record<SessionLogStorageKey, unknown[]>;
}

// ── Helpers ────────────────────────────────────────────────────────────

function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t('relative.justNow');
  if (mins < 60) return t('relative.minutesAgo', { count: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('relative.hoursAgo', { count: hours });
  const days = Math.floor(hours / 24);
  if (days === 1) return t('relative.yesterday');
  if (days < 7) return t('relative.daysAgo', { count: days });
  return new Date(ts).toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' });
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' });
}

function formatFullDate(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  if (isToday) return `${t('relative.today')} ${time}`;
  return d.toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' }) + ' ' + time;
}

function totalLogs(logs: Record<SessionLogStorageKey, unknown[]>): number {
  return Object.values(logs).reduce((sum, arr) => sum + arr.length, 0);
}

function shortId(id: string): string {
  return id.slice(-6).toUpperCase();
}

function toRecord(entry: FlatSessionLogEntry): Record<string, any> {
  return entry.raw as Record<string, any>;
}

function shortenUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

function sessionLogLabel(key: SessionLogStorageKey): string {
  const keys: Record<SessionLogStorageKey, Parameters<typeof t>[0]> = {
    console_logs: 'feature.console',
    network_logs: 'feature.network',
    native_logs: 'feature.native',
    track_logs: 'feature.track',
  };
  return keys[key] ? t(keys[key]!) : key.replace(/^channel\./, '');
}

// ── Main Tab ───────────────────────────────────────────────────────────

export const SessionHistoryTab: React.FC<DebugFeatureRenderProps<SessionHistoryState>> = React.memo(
  ({ snapshot, feature }) => {
    const { sessions, currentSessionId, loading, selectedSession, logCounts } = snapshot;

    const handleSelectSession = useCallback(
      (session: LogSession) => {
        if (session.id === currentSessionId) return;
        (feature as SessionHistoryFeature).loadSession(session.id);
      },
      [feature, currentSessionId],
    );

    const handleBack = useCallback(() => {
      (feature as SessionHistoryFeature).loadSession(null);
    }, [feature]);

    if (snapshot.historyAvailable === false) {
      return <View style={s.center}><Text style={s.emptyTitle}>History unavailable</Text><Text style={s.emptySub}>{snapshot.issues?.map(issue => issue.message).join('\n') || 'Log history is disabled.'}</Text></View>;
    }

    if (loading) {
      return (
        <View style={s.center}>
          <ActivityIndicator color={Colors.primary} />
        </View>
      );
    }

    if (selectedSession) {
      return (
        <SessionDetail
          logs={selectedSession.logs}
          sessionId={selectedSession.sessionId}
          onBack={handleBack}
        />
      );
    }

    const previousSessions = sessions.filter((s) => s.id !== currentSessionId);
    const currentSession = sessions.find((s) => s.id === currentSessionId);

    if (previousSessions.length === 0) {
      return (
        <View style={s.center}>
          <View style={s.emptyClock}>
            <Text style={s.emptyClockText}>⏱</Text>
          </View>
          <Text style={s.emptyTitle}>{t('session.noHistory')}</Text>
          <Text style={s.emptySub}>
            {t('session.description')}
          </Text>
        </View>
      );
    }

    return (
      <ScrollView style={s.container} contentContainerStyle={s.scrollContent}>
        {currentSession && (
          <View style={s.currentCard}>
            <View style={s.currentRow}>
              <View style={s.pulseDot} />
              <Text style={s.currentLabel}>{t('session.current')}</Text>
            </View>
            <Text style={s.currentTime}>{formatFullDate(currentSession.startedAt)}</Text>
          </View>
        )}

        <View style={s.timelineSection}>
          <Text style={s.timelineHeader}>{t('session.previous')}</Text>
          {previousSessions.map((session, idx) => {
            const counts = logCounts[session.id];
            const total = counts ? countSessionLogs(counts) : 0;
            return (
              <Pressable
                key={session.id}
                style={s.timelineRow}
                onPress={() => handleSelectSession(session)}
                android_ripple={{ color: 'rgba(0,0,0,0.04)' }}
              >
                <View style={s.railCol}>
                  <View style={s.railDot} />
                  {idx < previousSessions.length - 1 && <View style={s.railLine} />}
                </View>

                <View style={s.historyCard}>
                  <View style={s.cardTop}>
                    <Text style={s.cardTime}>{formatTime(session.startedAt)}</Text>
                    <Text style={s.cardRelative}>{relativeTime(session.startedAt)}</Text>
                  </View>

                  {counts && total > 0 ? (
                    <View style={s.pillRow}>
                      {(Object.keys(counts) as SessionLogStorageKey[]).map((key) => {
                        const c = counts[key] ?? 0;
                        if (c === 0) return null;
                        return (
                          <View key={key} style={[s.pill, { backgroundColor: (SESSION_LOG_COLORS[key] ?? Colors.primary) + '18' }]}>
                            <View style={[s.pillDot, { backgroundColor: SESSION_LOG_COLORS[key] ?? Colors.primary }]} />
                            <Text style={[s.pillText, { color: SESSION_LOG_COLORS[key] ?? Colors.primary }]}>
                              {c} {sessionLogLabel(key)}
                            </Text>
                          </View>
                        );
                      })}
                    </View>
                  ) : (
                    <Text style={s.cardEmpty}>{t('session.noLogs')}</Text>
                  )}

                  <View style={s.cardFooter}>
                    <Text style={s.cardId}>#{shortId(session.id)}</Text>
                    <Text style={s.cardChevron}>›</Text>
                  </View>
                </View>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>
    );
  },
);

// ── Session Detail (uses LogListScreen for tap-to-detail) ──────────────

const SessionDetail: React.FC<{
  logs: Record<SessionLogStorageKey, unknown[]>;
  sessionId: string;
  onBack: () => void;
}> = React.memo(({ logs, sessionId, onBack }) => {
  const [filter, setFilter] = useState<DetailFilter>('all');
  const total = totalLogs(logs);

  const flatEntries = useMemo(() => flattenSessionLogs(logs, filter), [logs, filter]);

  return (
    <View style={s.container}>
      <View style={s.sessionHeader}>
        <Pressable onPress={onBack} hitSlop={12} style={s.headerBackBtn}>
          <Text style={s.headerArrow}>‹</Text>
          <Text style={s.headerBackLabel}>{t('session.sessions')}</Text>
        </Pressable>
        <Text style={s.headerMeta}>#{shortId(sessionId)}</Text>
      </View>

      <LogListScreen
        data={flatEntries}
        reversed={false}
        emptyText={filter === 'all' ? t('session.noLogsInSession') : `${t('session.noLogs')} (${sessionLogLabel(filter)})`}
        renderListHeader={() => (
          <View style={s.filterBar}>
            <FilterChip label={t('common.all')} count={total} active={filter === 'all'} onPress={() => setFilter('all')} color={Colors.text} />
            {(Object.keys(logs) as SessionLogStorageKey[]).map((key) => {
              const c = (logs[key] ?? []).length;
              return (
                <FilterChip
                  key={key}
                  label={sessionLogLabel(key)}
                  count={c}
                  active={filter === key}
                  onPress={() => setFilter(key)}
                  color={SESSION_LOG_COLORS[key] ?? Colors.primary}
                />
              );
            })}
          </View>
        )}
        renderRow={(item) => <SessionLogRow entry={item} />}
        renderDetailHeader={(item) => <LogDetailHeader entry={item} />}
        renderDetailBody={(item) => <LogDetailBody entry={item} />}
      />
    </View>
  );
});

// ── Filter Chips ───────────────────────────────────────────────────────

const FilterChip: React.FC<{
  label: string;
  count: number;
  active: boolean;
  onPress: () => void;
  color: string;
}> = React.memo(({ label, count, active, onPress, color }) => (
  <Pressable
    onPress={onPress}
    style={[s.chip, active && { backgroundColor: color }]}
    hitSlop={4}
  >
    <Text style={[s.chipLabel, active && s.chipLabelActive]}>
      {label} <Text style={[s.chipCount, active && s.chipCountActive]}>{count}</Text>
    </Text>
  </Pressable>
));

// ── Log List Row ───────────────────────────────────────────────────────

export function renderSessionLogRow(entry: FlatSessionLogEntry) {
  const e = toRecord(entry);

  if (entry.type.startsWith('channel.')) {
    return <LogRow content={String(e.summary ?? e.message ?? '')} metadata={<Text>{String(e.category ?? '')} · {String(e.message ?? '')}</Text>}
      trailingMetadata={<Text>{formatTime(entry.timestamp)}</Text>} />;
  }
  if (entry.type === 'console_logs') {
    const level = e.level ?? 'log';
    const msg = Array.isArray(e.data)
      ? e.data.map((d: any) => (typeof d === 'string' ? d : safeStringify(d))).join(' ')
      : safeStringify(e.data);
    return (
      <LogRow
        content={msg}
        contentStyle={s.rowMsg}
        metadata={(
          <View style={[s.levelDot, { backgroundColor: LEVEL_COLORS[level] ?? Colors.textMuted }]}>
            <Text style={s.levelIcon}>{LEVEL_ICONS[level] ?? '●'}</Text>
          </View>
        )}
        trailingMetadata={(
          <Text style={s.rowTime}>{new Date(e.timestamp).toLocaleTimeString()}</Text>
        )}
      />
    );
  }

  if (entry.type === 'native_logs') {
    const level = e.level ?? 'unknown';
    const source = [e.platform, e.source, e.tag].filter(Boolean).join(' / ');
    return (
      <LogRow
        content={e.message ?? safeStringify(e)}
        contentStyle={s.rowMsg}
        metadata={(
          <>
            <View style={[
              s.levelDot,
              { backgroundColor: LEVEL_COLORS[level] ?? SESSION_LOG_COLORS.native_logs },
            ]}>
              <Text style={s.levelIcon}>{String(level).slice(0, 1).toUpperCase()}</Text>
            </View>
            {!!source && <LogRowMetaText style={s.rowSource}>{source}</LogRowMetaText>}
          </>
        )}
        trailingMetadata={(
          <Text style={s.rowTime}>{new Date(e.timestamp).toLocaleTimeString()}</Text>
        )}
      />
    );
  }

  if (entry.type === 'network_logs') {
    const method = e.request?.method ?? '?';
    const url = e.request?.url ?? '';
    const status = e.response?.status;
    const ok = !e.error && (!status || status < 400);
    return (
      <LogRow
        content={shortenUrl(url)}
        contentStyle={[s.rowMsg, !ok && { color: Colors.error }]}
        metadata={(
          <>
            <View style={[s.statusDot, { backgroundColor: ok ? Colors.success : Colors.error }]} />
            <Text style={[s.methodText, { color: getMethodColor(method) }]}>{method}</Text>
            {status != null && (
              <View style={[s.miniPill, { backgroundColor: ok ? Colors.success : Colors.error }]}>
                <Text style={s.miniPillText}>{status}</Text>
              </View>
            )}
          </>
        )}
        trailingMetadata={(
          <Text style={s.rowTime}>{new Date(e.timestamp).toLocaleTimeString()}</Text>
        )}
      />
    );
  }

  // track_logs
  const name = e.eventName ?? e.action ?? 'Event';
  return (
    <LogRow
      content={name}
      contentStyle={s.rowMsg}
      metadata={<View style={s.trackDot} />}
      trailingMetadata={(
        <Text style={s.rowTime}>
          {e.timestamp ? new Date(e.timestamp).toLocaleTimeString() : ''}
        </Text>
      )}
    />
  );
}

const SessionLogRow: React.FC<{ entry: FlatSessionLogEntry }> = React.memo(({ entry }) => (
  renderSessionLogRow(entry)
));

// ── Log Detail Header ──────────────────────────────────────────────────

const LogDetailHeader: React.FC<{ entry: FlatSessionLogEntry }> = React.memo(({ entry }) => {
  const e = toRecord(entry);

  if (entry.type === 'console_logs') {
    const level = e.level ?? 'log';
    return (
      <>
        <View style={[s.levelBadge, { backgroundColor: LEVEL_COLORS[level] ?? Colors.textMuted }]}>
          <Text style={s.levelBadgeText}>{level.toUpperCase()}</Text>
        </View>
        <Text style={s.detailTimestamp}>{new Date(e.timestamp).toLocaleString()}</Text>
      </>
    );
  }

  if (entry.type === 'network_logs') {
    const method = e.request?.method ?? '?';
    const status = e.response?.status;
    const ok = !e.error && (!status || status < 400);
    return (
      <View style={s.networkHeaderBadges}>
        <View style={[s.methodBadge, { backgroundColor: getMethodColor(method) }]}>
          <Text style={s.methodBadgeText}>{method}</Text>
        </View>
        {status != null && (
          <View style={[s.statusPill, { backgroundColor: ok ? Colors.success : Colors.error }]}>
            <Text style={s.statusPillText}>{status}</Text>
          </View>
        )}
        {e.duration != null && <Text style={s.durationText}>{e.duration}ms</Text>}
      </View>
    );
  }

  return (
    <Text style={s.detailTimestamp}>
      {new Date(e.timestamp).toLocaleString()}
    </Text>
  );
});

// ── Log Detail Body ────────────────────────────────────────────────────

const LogDetailBody: React.FC<{ entry: FlatSessionLogEntry }> = React.memo(({ entry }) => {
  const e = toRecord(entry);

  if (entry.type === 'console_logs') {
    const data = Array.isArray(e.data) ? e.data : [e.data];
    return (
      <ScrollView style={s.detailBody} contentContainerStyle={s.detailBodyContent}>
        {data.map((d: any, i: number) => {
          const formatted = typeof d === 'object' && d !== null ? fmt(d) : String(d);
          return (
            <CollapsibleSection
              key={i}
              title={`${t('console.argument', { index: i + 1 })}${typeof d === 'object' && d !== null ? ` (${t('console.object')})` : ''}`}
              initiallyExpanded={i === 0}
            >
              <View style={s.sectionWithCopy}>
                <CopyButton text={formatted} label={t('console.argument', { index: i + 1 })} />
                {typeof d === 'object' && d !== null ? (
                  <JsonView data={d} maxHeight={250} />
                ) : (
                  <Text style={s.plainText} selectable>{String(d)}</Text>
                )}
              </View>
            </CollapsibleSection>
          );
        })}
      </ScrollView>
    );
  }

  if (entry.type === 'network_logs') {
    return (
      <ScrollView style={s.detailBody} contentContainerStyle={s.detailBodyContent}>
        {/* URL */}
        <View style={s.urlCard}>
          <Text style={s.urlText} selectable numberOfLines={3}>{e.request?.url}</Text>
          <CopyButton text={e.request?.url ?? ''} label="URL" />
        </View>

        {/* Error */}
        {e.error && (
          <View style={s.errorBox}>
            <Text style={s.errorIcon}>⚠</Text>
            <Text style={s.errorText}>{e.error}</Text>
          </View>
        )}

        {/* Request Body */}
        <CollapsibleSection title={t('network.requestBody')} initiallyExpanded>
          {e.request?.body != null ? (
            <View style={s.sectionWithCopy}>
          <CopyButton text={fmt(e.request.body)} label={t('network.requestBody')} />
              <JsonView data={e.request.body} maxHeight={250} />
            </View>
          ) : (
          <Text style={s.emptySection}>{t('network.noRequestBody')}</Text>
          )}
        </CollapsibleSection>

        {/* Request Headers */}
        {e.request?.headers && (
          <CollapsibleSection title={t('network.requestHeaders')}>
            <View style={s.sectionWithCopy}>
              <CopyButton text={fmt(e.request.headers)} label={t('network.requestHeaders')} />
              <JsonView data={e.request.headers} maxHeight={200} />
            </View>
          </CollapsibleSection>
        )}

        {/* Response Body */}
        <CollapsibleSection title={t('network.responseBody')} initiallyExpanded>
          {e.response?.data != null ? (
            <View style={s.sectionWithCopy}>
          <CopyButton text={fmt(e.response.data)} label={t('network.responseBody')} />
              <JsonView data={e.response.data} maxHeight={300} />
            </View>
          ) : (
          <Text style={s.emptySection}>{t('network.noResponseBody')}</Text>
          )}
        </CollapsibleSection>

        {/* Response Headers */}
        {e.response?.headers && (
          <CollapsibleSection title={t('network.responseHeaders')}>
            <View style={s.sectionWithCopy}>
              <CopyButton text={fmt(e.response.headers)} label={t('network.responseHeaders')} />
              <JsonView data={e.response.headers} maxHeight={200} />
            </View>
          </CollapsibleSection>
        )}
      </ScrollView>
    );
  }

  return (
    <ScrollView style={s.detailBody} contentContainerStyle={s.detailBodyContent}>
      <View style={s.sectionWithCopy}>
        <CopyButton text={fmt(entry.raw)} label="Event" />
        <JsonView data={entry.raw} maxHeight={400} />
      </View>
    </ScrollView>
  );
});

// ── Styles ─────────────────────────────────────────────────────────────

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  scrollContent: { paddingTop: Spacing.MD, paddingBottom: 60 },

  // Center (loading / empty)
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: Colors.background, padding: 32 },
  emptyClock: {
    width: 64, height: 64, borderRadius: 32,
    backgroundColor: Colors.surface,
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: Colors.border,
    marginBottom: Spacing.LG,
  },
  emptyClockText: { fontSize: 28 },
  emptyTitle: { fontSize: FontSize.LG, fontWeight: FontWeight.semibold, color: Colors.text, marginBottom: Spacing.XS },
  emptySub: { fontSize: FontSize.MD, color: Colors.textSecondary, textAlign: 'center', lineHeight: 20 },

  // Current session
  currentCard: {
    backgroundColor: Colors.primary,
    marginHorizontal: Spacing.LG,
    borderRadius: Radius.XL,
    padding: Spacing.LG,
    marginBottom: Spacing.XL,
  },
  currentRow: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.XS },
  pulseDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: Colors.success, marginRight: Spacing.SM },
  currentLabel: { fontSize: FontSize.XS, fontWeight: FontWeight.bold, color: 'rgba(255,255,255,0.7)', letterSpacing: 0.8 },
  currentTime: { fontSize: FontSize.LG, color: Colors.textInverse, fontWeight: FontWeight.medium },

  // Timeline
  timelineSection: { paddingHorizontal: Spacing.LG },
  timelineHeader: { fontSize: FontSize.XS, fontWeight: FontWeight.bold, color: Colors.textMuted, letterSpacing: 0.8, marginBottom: Spacing.MD },
  timelineRow: { flexDirection: 'row' },

  railCol: { width: 24, alignItems: 'center', paddingTop: Spacing.MD },
  railDot: {
    width: 10, height: 10, borderRadius: 5,
    backgroundColor: Colors.surface,
    borderWidth: 2, borderColor: Colors.textMuted,
    zIndex: 1,
  },
  railLine: { width: 2, flex: 1, backgroundColor: Colors.border, marginTop: -1 },

  historyCard: {
    flex: 1,
    backgroundColor: Colors.surface,
    borderRadius: Radius.LG,
    padding: Spacing.MD,
    marginBottom: Spacing.SM,
    marginLeft: Spacing.SM,
  },
  cardTop: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: Spacing.SM },
  cardTime: { fontSize: FontSize.LG, fontWeight: FontWeight.semibold, color: Colors.text },
  cardRelative: { fontSize: FontSize.SM, color: Colors.textSecondary },
  cardEmpty: { fontSize: FontSize.SM, color: Colors.textMuted, marginBottom: Spacing.XXS },

  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.XS, marginBottom: Spacing.SM },
  pill: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: Spacing.SM, paddingVertical: Spacing.XXS, borderRadius: Radius.SM },
  pillDot: { width: 6, height: 6, borderRadius: 3, marginRight: Spacing.XS },
  pillText: { fontSize: FontSize.XS, fontWeight: FontWeight.semibold },

  cardFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: Spacing.XXS },
  cardId: { fontSize: FontSize.XS, color: Colors.textMuted, fontFamily: 'Courier', fontWeight: FontWeight.medium },
  cardChevron: { fontSize: FontSize.XL, color: Colors.textMuted, fontWeight: FontWeight.regular },

  // ── Session detail header ──
  sessionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.LG,
    paddingVertical: Spacing.SM,
    backgroundColor: Colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: Colors.borderLight,
  },
  headerBackBtn: { flexDirection: 'row', alignItems: 'center', paddingVertical: Spacing.XXS },
  headerArrow: { fontSize: FontSize.XL, color: Colors.primary, fontWeight: FontWeight.regular, marginRight: Spacing.XXS },
  headerBackLabel: { fontSize: FontSize.LG, color: Colors.primary, fontWeight: FontWeight.semibold },
  headerMeta: { fontSize: FontSize.XS, color: Colors.textSecondary, fontFamily: 'Courier' },

  // ── Filter bar ──
  filterBar: {
    flexDirection: 'row',
    paddingHorizontal: Spacing.MD,
    paddingVertical: Spacing.SM,
    backgroundColor: Colors.background,
    gap: Spacing.XS,
  },
  chip: { paddingHorizontal: Spacing.MD, paddingVertical: Spacing.XS, borderRadius: Radius.MD, backgroundColor: Colors.surface },
  chipLabel: { fontSize: FontSize.SM, fontWeight: FontWeight.medium, color: Colors.textSecondary },
  chipLabelActive: { color: Colors.textInverse },
  chipCount: { fontSize: FontSize.XS, fontWeight: FontWeight.semibold, color: Colors.textMuted },
  chipCountActive: { color: 'rgba(255,255,255,0.8)' },

  // ── Log rows (inside LogListScreen cards) ──
  levelDot: {
    width: 22, height: 22, borderRadius: 11,
    alignItems: 'center', justifyContent: 'center',
  },
  levelIcon: { color: Colors.textInverse, fontSize: FontSize.XS, fontWeight: FontWeight.bold },
  statusDot: { width: 8, height: 8, borderRadius: 4 },
  rowMsg: { fontSize: FontSize.MD, color: Colors.text, lineHeight: 20 },
  rowTime: { fontSize: FontSize.XS, color: Colors.textSecondary },
  rowSource: { fontSize: FontSize.XS, color: Colors.textSecondary },
  methodText: { fontSize: FontSize.SM, fontWeight: FontWeight.bold },
  miniPill: { paddingHorizontal: Spacing.SM, paddingVertical: Spacing.XXS, borderRadius: Radius.XS },
  miniPillText: { color: Colors.textInverse, fontSize: FontSize.XXS, fontWeight: FontWeight.bold },
  trackDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: Colors.primary },

  // ── Log detail header ──
  levelBadge: { paddingHorizontal: Spacing.MD, paddingVertical: Spacing.XXS, borderRadius: Radius.SM },
  levelBadgeText: { color: Colors.textInverse, fontSize: FontSize.SM, fontWeight: FontWeight.bold },
  detailTimestamp: { flex: 1, fontSize: FontSize.SM, color: Colors.textSecondary, textAlign: 'right' },
  networkHeaderBadges: { flexDirection: 'row', alignItems: 'center', gap: Spacing.SM, flex: 1 },
  methodBadge: { paddingHorizontal: Spacing.MD, paddingVertical: Spacing.XXS, borderRadius: Radius.SM },
  methodBadgeText: { color: Colors.textInverse, fontSize: FontSize.SM, fontWeight: FontWeight.bold },
  statusPill: { paddingHorizontal: Spacing.SM, paddingVertical: Spacing.XXS, borderRadius: Radius.SM },
  statusPillText: { color: Colors.textInverse, fontSize: FontSize.XS, fontWeight: FontWeight.bold },
  durationText: { fontSize: FontSize.XS, color: Colors.textSecondary, fontWeight: FontWeight.medium },

  // ── Log detail body ──
  detailBody: { flex: 1 },
  detailBodyContent: { padding: Spacing.MD, paddingBottom: 40 },
  sectionWithCopy: { gap: Spacing.SM },
  plainText: { fontFamily: 'Courier', fontSize: FontSize.SM, color: Colors.text, lineHeight: 20 },

  urlCard: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: Colors.surface,
    borderRadius: Radius.LG, padding: Spacing.MD, marginBottom: Spacing.SM, gap: Spacing.SM,
  },
  urlText: { flex: 1, fontSize: FontSize.SM, color: Colors.textSecondary, lineHeight: 18 },
  emptySection: { fontSize: FontSize.SM, color: Colors.textMuted, paddingVertical: Spacing.XXS },
  errorBox: {
    backgroundColor: Colors.errorDim,
    borderWidth: 1, borderColor: 'rgba(239,68,68,0.2)',
    borderRadius: Radius.LG, padding: Spacing.MD, marginBottom: Spacing.SM,
    flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.SM,
  },
  errorIcon: { fontSize: FontSize.MD, color: Colors.error },
  errorText: { flex: 1, fontSize: FontSize.SM, color: Colors.error, lineHeight: 18 },
});
