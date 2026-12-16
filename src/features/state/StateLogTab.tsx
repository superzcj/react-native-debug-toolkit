import React, { useMemo } from 'react';
import { View, Text, StyleSheet, ScrollView } from 'react-native';
import { Colors } from '../../ui/theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../../ui/theme/layout';
import { safeStringify } from '../../utils/safeStringify';
import {
  foldConsecutiveRows,
  formatFoldBadge,
  formatTimeMs,
} from '../../utils/logPresentation';
import { summarizeStateDiff } from './summarizeStateDiff';
import { CollapsibleSection } from '../../ui/shared/CollapsibleSection';
import { JsonView } from '../../ui/shared/JsonView';
import { CopyButton } from '../../ui/shared/CopyButton';
import { LogListScreen } from '../../ui/shared/LogListScreen';
import { LogRow, LogRowMetaText } from '../../ui/shared/LogRow';
import type { DebugFeatureRenderProps } from '../../types';
import type { StateLogEntry } from '../../types/logs';
import { t } from '../../i18n';

/** Middleware / subscribe fallbacks that are not useful as a list title. */
const GENERIC_ACTIONS = new Set(['change']);

interface StateFoldMeta {
  count: number;
  firstTimestamp: number;
  lastTimestamp: number;
}

interface StateDisplayItem {
  id: string;
  entry: StateLogEntry;
  foldMeta?: StateFoldMeta;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const getActionColor = (action: string): string => {
  if (action.includes('add') || action.includes('create')) {return Colors.success;}
  if (action.includes('remove') || action.includes('delete')) {return Colors.error;}
  if (action.includes('update') || action.includes('set')) {return Colors.primary;}
  return Colors.info;
};

const getActionBgColor = (action: string): string => {
  if (action.includes('add') || action.includes('create')) {return Colors.successDim;}
  if (action.includes('remove') || action.includes('delete')) {return Colors.errorDim;}
  if (action.includes('update') || action.includes('set')) {return Colors.primaryGhost;}
  return 'rgba(14,165,233,0.12)';
};

export function findStateChanges(prev: unknown, next: unknown): string[] {
  if (typeof prev !== 'object' || typeof next !== 'object' || !prev || !next) {return [];}
  const allKeys = new Set([...Object.keys(prev as object), ...Object.keys(next as object)]);
  const changed: string[] = [];
  allKeys.forEach((key) => {
    const pv = (prev as Record<string, unknown>)[key];
    const nv = (next as Record<string, unknown>)[key];
    if (Object.is(pv, nv)) {return;}
    // Skip action methods — only surface state field diffs.
    if (typeof pv === 'function' || typeof nv === 'function' || pv === '[Function]' || nv === '[Function]') {return;}
    if (safeStringify(pv) !== safeStringify(nv)) {changed.push(key);}
  });
  return changed;
}

/**
 * List title = precomputed diff summary (preferred), falling back to summarizeStateDiff / named action.
 * Store name belongs in the footer — same split as Navigation (route vs action).
 */
export function resolveStateLogTitle(item: StateLogEntry): {
  title: string;
  colorKey: string;
  namedAction: string | null;
  changes: string[];
} {
  const changes = findStateChanges(item.before, item.after);
  const namedAction =
    item.action && !GENERIC_ACTIONS.has(item.action) ? item.action : null;
  const summary = typeof item.summary === 'string' ? item.summary.trim() : '';

  if (summary) {
    return {
      title: summary,
      colorKey: namedAction ?? 'update',
      namedAction,
      changes,
    };
  }
  if (isPlainRecord(item.before) && isPlainRecord(item.after)) {
    const diffSummary = summarizeStateDiff(item.before, item.after, item.action);
    if (diffSummary) {
      return {
        title: diffSummary,
        colorKey: namedAction ?? 'update',
        namedAction,
        changes,
      };
    }
  }
  if (changes.length > 0) {
    return {
      title: changes.join(', '),
      colorKey: namedAction ?? 'update',
      namedAction,
      changes,
    };
  }
  if (namedAction) {
    return {
      title: namedAction,
      colorKey: namedAction,
      namedAction,
      changes,
    };
  }
  return {
    title: t('state.stateChange'),
    colorKey: 'update',
    namedAction: null,
    changes,
  };
}

export function renderStateLogRow(item: StateLogEntry, foldMeta?: StateFoldMeta) {
  const { title, colorKey, namedAction } = resolveStateLogTitle(item);

  return (
    <LogRow
      content={title}
      contentStyle={s.action}
      metadata={(
        <>
          <View style={[s.actionIcon, { backgroundColor: getActionBgColor(colorKey) }]}>
            <View style={[s.actionDot, { backgroundColor: getActionColor(colorKey) }]} />
          </View>
          {item.storeId ? (
            <LogRowMetaText style={s.storeId}>{item.storeId}</LogRowMetaText>
          ) : null}
          {namedAction && namedAction !== title ? (
            <View style={s.actionBadge}>
              <Text style={s.actionBadgeText}>{namedAction}</Text>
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
        </>
      )}
    />
  );
}

export const StateLogTab: React.FC<DebugFeatureRenderProps<StateLogEntry[]>> = React.memo(({
  snapshot,
  foldEnabled = true,
}) => {
  const rows = useMemo<StateDisplayItem[]>(() => (
    foldConsecutiveRows(snapshot, {
      enabled: foldEnabled,
      getTimestamp: (entry) => entry.timestamp,
      getFoldKey: (entry) => `${entry.storeId ?? ''}::${resolveStateLogTitle(entry).title}`,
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
    }))
  ), [snapshot, foldEnabled]);

  return (
    <LogListScreen
      data={rows}
      emptyText={t('state.noChanges')}
      renderRow={(row) => renderStateLogRow(row.entry, row.foldMeta)}
      renderDetailHeader={({ entry: item }) => {
        const { title, colorKey } = resolveStateLogTitle(item);
        return (
          <View style={s.detailHeaderCenter}>
            <Text style={[s.detailAction, { color: getActionColor(colorKey) }]} numberOfLines={1}>
              {title}
            </Text>
            {item.storeId ? (
              <View style={s.actionBadge}>
                <Text style={s.actionBadgeText}>{item.storeId}</Text>
              </View>
            ) : null}
          </View>
        );
      }}
      renderDetailBody={({ entry: item }) => {
        const { namedAction } = resolveStateLogTitle(item);
        const changes = findStateChanges(item.before, item.after);
        return (
          <ScrollView style={s.detailBody} contentContainerStyle={s.detailBodyContent}>
            <View style={s.metaCard}>
              <View style={s.metaItem}>
                <Text style={s.metaLabel}>{t('common.time')}</Text>
                <Text style={s.metaValue}>{formatTimeMs(item.timestamp)}</Text>
              </View>
            </View>

            {(item.storeId || namedAction) ? (
              <View style={s.metaCard}>
                {item.storeId ? (
                  <View style={s.metaItem}>
                    <Text style={s.metaLabel}>{t('common.store')}</Text>
                    <Text style={s.metaValue}>{item.storeId}</Text>
                  </View>
                ) : null}
                {item.storeId && namedAction ? <View style={s.metaDivider} /> : null}
                {namedAction ? (
                  <View style={s.metaItem}>
                    <Text style={s.metaLabel}>{t('common.action')}</Text>
                    <Text style={s.metaValue}>{namedAction}</Text>
                  </View>
                ) : null}
              </View>
            ) : null}

            {changes.length > 0 && (
              <View style={s.changesCard}>
                <Text style={s.changesTitle}>{t('common.changedKeys')}</Text>
                <View style={s.changesTags}>
                  {changes.map((key) => (
                    <View key={key} style={s.changeTag}>
                      <Text style={s.changeTagText}>{key}</Text>
                    </View>
                  ))}
                </View>
              </View>
            )}

            <CollapsibleSection title={t('common.previousState')}>
              <View style={s.sectionWithCopy}>
                <CopyButton text={safeStringify(item.before, 2)} label={t('common.previousState')} />
                <JsonView data={item.before} maxHeight={250} highlightKeys={changes} />
              </View>
            </CollapsibleSection>

            <CollapsibleSection title={t('common.nextState')} initiallyExpanded>
              <View style={s.sectionWithCopy}>
                <CopyButton text={safeStringify(item.after, 2)} label={t('common.nextState')} />
                <JsonView data={item.after} maxHeight={250} highlightKeys={changes} />
              </View>
            </CollapsibleSection>
          </ScrollView>
        );
      }}
    />
  );
});

const s = StyleSheet.create({
  actionIcon: {
    width: 26,
    height: 26,
    borderRadius: Radius.SM,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionDot: { width: 8, height: 8, borderRadius: 4 },
  action: { fontSize: FontSize.MD, fontWeight: FontWeight.semibold, color: Colors.text },
  storeId: {
    color: Colors.textSecondary,
    fontSize: FontSize.XS,
    fontWeight: FontWeight.medium,
  },
  actionBadge: {
    backgroundColor: Colors.primaryGhost,
    paddingHorizontal: Spacing.SM,
    paddingVertical: 1,
    borderRadius: Radius.XS,
  },
  actionBadgeText: { fontSize: FontSize.XS, color: Colors.primary, fontWeight: FontWeight.semibold },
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

  detailHeaderCenter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.SM,
    flex: 1,
  },
  detailAction: { flexShrink: 1, fontSize: FontSize.LG, fontWeight: FontWeight.bold },

  detailBody: { flex: 1 },
  detailBodyContent: { padding: Spacing.MD, paddingBottom: 40 },
  sectionWithCopy: { gap: Spacing.SM },

  metaCard: {
    backgroundColor: Colors.surface,
    borderRadius: Radius.LG,
    padding: Spacing.MD,
    marginBottom: Spacing.SM,
    flexDirection: 'row',
    alignItems: 'center',
  },
  metaItem: { flex: 1 },
  metaDivider: { width: 1, height: 28, backgroundColor: Colors.border, marginHorizontal: Spacing.MD },
  metaLabel: { fontSize: FontSize.XS, color: Colors.textSecondary, fontWeight: FontWeight.semibold, textTransform: 'uppercase', marginBottom: 2 },
  metaValue: {
    fontSize: FontSize.MD,
    color: Colors.text,
    fontWeight: FontWeight.medium,
    fontVariant: ['tabular-nums'],
  },

  changesCard: {
    backgroundColor: Colors.surface,
    borderRadius: Radius.LG,
    padding: Spacing.MD,
    marginBottom: Spacing.SM,
  },
  changesTitle: { fontSize: FontSize.SM, fontWeight: FontWeight.semibold, color: Colors.textSecondary, marginBottom: Spacing.SM },
  changesTags: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.XXS },
  changeTag: {
    backgroundColor: Colors.warningDim,
    paddingHorizontal: Spacing.SM,
    paddingVertical: Spacing.XXS,
    borderRadius: Radius.XS,
    borderWidth: 1,
    borderColor: Colors.warning,
  },
  changeTagText: { fontSize: FontSize.XS, color: Colors.warning, fontWeight: FontWeight.semibold },
});
