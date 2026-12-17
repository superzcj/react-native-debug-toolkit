import React, { useMemo, useState } from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { t } from '../../i18n';
import {
  buildMobileDiagnosticSnippet,
  extractLogIdentifiers,
  formatLogTextForCopy,
  hasDistinctExtraData,
  parseFormattedLog,
  shortenIdentifier,
  type DiagnosticSnippetMeta,
} from '../../utils/channelLogFormat';
import { Colors } from '../theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../theme/layout';
import { CopyButton } from './CopyButton';
import { JsonView } from './JsonView';

export interface FormattedLogDetailProps {
  rawMessage: string;
  data?: unknown;
  meta?: Omit<DiagnosticSnippetMeta, 'message' | 'data'>;
  copyLabel?: string;
}

const MONO_FONT = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

function PayloadCard({ title, data }: { title: string; data: unknown }) {
  return (
    <View style={s.payloadCard}>
      <View style={s.payloadHeader}>
        <Text style={s.payloadTitle}>{title}</Text>
      </View>
      <JsonView data={data} scrollable={false} />
    </View>
  );
}

export const FormattedLogDetail: React.FC<FormattedLogDetailProps> = ({
  rawMessage,
  data,
  meta,
  copyLabel,
}) => {
  const [view, setView] = useState<'formatted' | 'raw'>('formatted');

  const messageParsed = useMemo(() => parseFormattedLog(rawMessage), [rawMessage]);
  const parsed = useMemo(
    () => messageParsed ?? parseFormattedLog(rawMessage, data),
    [messageParsed, rawMessage, data],
  );
  const hasExtraData = useMemo(
    () => hasDistinctExtraData(messageParsed, data),
    [messageParsed, data],
  );
  const formattedText = useMemo(() => formatLogTextForCopy(rawMessage, data), [rawMessage, data]);
  const rawDisplayText = useMemo(() => {
    if (rawMessage && data !== undefined && data !== null) {
      let serialized = '';
      try {
        serialized = JSON.stringify(data);
      } catch {
        serialized = String(data);
      }
      return rawMessage.includes(serialized) ? rawMessage : `${rawMessage}\n${serialized}`;
    }
    return rawMessage;
  }, [rawMessage, data]);

  const ids = useMemo(
    () => extractLogIdentifiers({ message: rawMessage, data, parsed }),
    [rawMessage, data, parsed],
  );
  const snippetText = useMemo(() => {
    if (!meta) {return '';}
    return buildMobileDiagnosticSnippet({ ...meta, message: rawMessage, data });
  }, [meta, rawMessage, data]);

  const activeView = parsed ? view : 'raw';
  const copyText = activeView === 'formatted' ? formattedText : rawDisplayText;
  const hasIds = Boolean(ids.commandId || ids.correlationId || ids.aid);

  return (
    <View style={s.container}>
      <View style={s.toolbar}>
        {parsed ? (
          <View style={s.segmented} accessibilityRole="tablist">
            <TouchableOpacity
              style={[s.segmentBtn, s.segmentLeft, activeView === 'formatted' && s.segmentActive]}
              onPress={() => setView('formatted')}
              activeOpacity={0.7}
              accessibilityRole="tab"
              accessibilityState={{ selected: activeView === 'formatted' }}
            >
              <Text style={[s.segmentText, activeView === 'formatted' && s.segmentTextActive]}>
                {t('detail.formatted')}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[s.segmentBtn, s.segmentRight, activeView === 'raw' && s.segmentActive]}
              onPress={() => setView('raw')}
              activeOpacity={0.7}
              accessibilityRole="tab"
              accessibilityState={{ selected: activeView === 'raw' }}
            >
              <Text style={[s.segmentText, activeView === 'raw' && s.segmentTextActive]}>
                {t('detail.raw')}
              </Text>
            </TouchableOpacity>
          </View>
        ) : null}

        <View style={s.actions}>
          {snippetText ? (
            <CopyButton
              compact
              text={snippetText}
              buttonText={t('detail.copySnippet')}
              label={copyLabel ? `${copyLabel} Snippet` : 'Snippet'}
            />
          ) : null}
          <CopyButton
            compact
            text={copyText}
            label={copyLabel}
          />
        </View>
      </View>

      {hasIds ? (
        <View style={s.idRow}>
          {ids.commandId ? (
            <CopyButton
              compact
              text={ids.commandId}
              label="cmdId"
              buttonText={`cmdId: ${shortenIdentifier(ids.commandId)} ⧉`}
            />
          ) : null}
          {ids.correlationId ? (
            <CopyButton
              compact
              text={ids.correlationId}
              label="corrId"
              buttonText={`corrId: ${shortenIdentifier(ids.correlationId)} ⧉`}
            />
          ) : null}
          {ids.aid ? (
            <CopyButton
              compact
              text={ids.aid}
              label="aid"
              buttonText={`aid: ${shortenIdentifier(ids.aid)} ⧉`}
            />
          ) : null}
        </View>
      ) : null}

      {activeView === 'formatted' && parsed ? (
        <View style={s.stack}>
          {parsed.kind === 'frame' && (parsed.direction || parsed.header) ? (
            <View style={s.heroCard}>
              {parsed.direction ? (
                <View style={[s.dirBadge, parsed.isError && s.dirBadgeErr]}>
                  <Text style={[s.dirBadgeText, parsed.isError && s.dirBadgeTextErr]}>
                    {parsed.direction.replace('->', '→')}
                  </Text>
                </View>
              ) : null}
              {parsed.header ? (
                <Text style={s.heroText} selectable>{parsed.header}</Text>
              ) : null}
            </View>
          ) : null}
          <PayloadCard title={t('detail.payload')} data={parsed.payload} />
          {hasExtraData ? (
            <PayloadCard title={t('detail.data')} data={data} />
          ) : null}
        </View>
      ) : (
        <View style={s.codeCard}>
          <Text style={s.rawCode} selectable>{rawDisplayText}</Text>
        </View>
      )}
    </View>
  );
};

const s = StyleSheet.create({
  container: {
    gap: Spacing.SM,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: Spacing.XS,
  },
  segmented: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  segmentBtn: {
    paddingHorizontal: Spacing.SM,
    paddingVertical: 4,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surfaceElevated,
  },
  segmentLeft: {
    borderTopLeftRadius: Radius.SM,
    borderBottomLeftRadius: Radius.SM,
    marginRight: -1,
  },
  segmentRight: {
    borderTopRightRadius: Radius.SM,
    borderBottomRightRadius: Radius.SM,
  },
  segmentActive: {
    backgroundColor: Colors.primaryGhost,
    borderColor: Colors.primary,
    zIndex: 1,
  },
  segmentText: {
    fontSize: FontSize.XS,
    fontWeight: FontWeight.semibold,
    color: Colors.textSecondary,
  },
  segmentTextActive: {
    color: Colors.primaryLight,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: Spacing.XS,
    marginLeft: 'auto',
  },
  idRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.XS,
  },
  stack: {
    gap: Spacing.SM,
  },
  heroCard: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: Spacing.XS,
    padding: Spacing.SM,
    borderRadius: Radius.MD,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  dirBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: Radius.XS,
    backgroundColor: Colors.primaryGhost,
  },
  dirBadgeErr: {
    backgroundColor: Colors.errorDim,
  },
  dirBadgeText: {
    fontFamily: MONO_FONT,
    fontSize: FontSize.XS,
    fontWeight: FontWeight.bold,
    color: Colors.primaryLight,
  },
  dirBadgeTextErr: {
    color: Colors.error,
  },
  heroText: {
    flexShrink: 1,
    fontFamily: MONO_FONT,
    fontSize: FontSize.SM,
    lineHeight: 17,
    color: Colors.text,
  },
  payloadCard: {
    borderRadius: Radius.MD,
    borderWidth: 1,
    borderColor: Colors.codeBorder,
    backgroundColor: Colors.codeBackground,
    overflow: 'hidden',
  },
  payloadHeader: {
    paddingHorizontal: Spacing.MD,
    paddingVertical: Spacing.XS,
    backgroundColor: Colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: Colors.codeBorder,
  },
  payloadTitle: {
    fontFamily: MONO_FONT,
    fontSize: FontSize.XXS,
    fontWeight: FontWeight.semibold,
    letterSpacing: 0.8,
    color: Colors.textMuted,
  },
  codeCard: {
    borderRadius: Radius.MD,
    borderWidth: 1,
    borderColor: Colors.codeBorder,
    backgroundColor: Colors.codeBackground,
    padding: Spacing.MD,
  },
  rawCode: {
    fontFamily: MONO_FONT,
    fontSize: FontSize.SM,
    lineHeight: 18,
    color: Colors.codeText,
  },
});
