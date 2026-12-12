import React, { useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  ScrollView,
  ActivityIndicator,
} from 'react-native';
import { Colors } from '../../ui/theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../../ui/theme/layout';
import type { DebugFeature, DebugFeatureRenderProps, LogSession } from '../../types';
import { getLocale, t } from '../../i18n';
import {
  SESSION_LOG_COLORS,
  countSessionLogs,
  type LogCounts,
  type SessionLogStorageKey,
} from './sessionLogCatalog';
import {
  formatSessionTime,
  renderSessionLogRow,
  SessionDetailView,
  sessionLogLabel,
  shortSessionId,
} from './SessionDetailView';

export { renderSessionLogRow };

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

function formatFullDate(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  if (isToday) return `${t('relative.today')} ${time}`;
  return d.toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' }) + ' ' + time;
}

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
      return (
        <View style={s.center}>
          <Text style={s.emptyTitle}>History unavailable</Text>
          <Text style={s.emptySub}>{snapshot.issues?.map(issue => issue.message).join('\n') || 'Log history is disabled.'}</Text>
        </View>
      );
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
        <SessionDetailView
          logs={selectedSession.logs}
          sessionId={selectedSession.sessionId}
          onBack={handleBack}
        />
      );
    }

    const previousSessions = sessions.filter((item) => item.id !== currentSessionId);
    const currentSession = sessions.find((item) => item.id === currentSessionId);

    if (previousSessions.length === 0) {
      return (
        <View style={s.center}>
          <View style={s.emptyClock}>
            <Text style={s.emptyClockText}>⏱</Text>
          </View>
          <Text style={s.emptyTitle}>{t('session.noHistory')}</Text>
          <Text style={s.emptySub}>{t('session.description')}</Text>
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
                    <Text style={s.cardTime}>{formatSessionTime(session.startedAt)}</Text>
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
                    <Text style={s.cardId}>#{shortSessionId(session.id)}</Text>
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

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  scrollContent: { paddingTop: Spacing.MD, paddingBottom: 60 },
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
});
