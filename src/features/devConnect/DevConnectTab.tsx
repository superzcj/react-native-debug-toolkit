import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';

import type { DebugFeatureRenderProps } from '../../types';
import { Colors } from '../../ui/theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../../ui/theme/layout';
import {
  type HubClient,
  type HubConnectionState,
  type HubStatus,
} from '../../utils/HubClient';
import {
  KEYS,
  persistPreference,
} from '../../utils/debugPreferences';
import {
  composeHubAddressInput,
  DEFAULT_HUB_PORT,
  resolveHubAddressSubmission,
  splitHubAddressFields,
  type HubAddressFields,
  type HubAddressRecommendation,
} from './hubAddressRecommendations';
import { HubAddressSection } from './HubAddressSection';
import { resolveAndApplyHubEndpoint } from './resolveAndApplyHubEndpoint';
import type { DevConnectState } from './types';
import { t, type TranslationKey } from '../../i18n';

export async function applyHubEndpointPreference(
  client: HubClient,
  endpoint: string | null,
): Promise<unknown | null> {
  if (endpoint === null) {
    client.clearRuntimeEndpoint();
  } else {
    client.setRuntimeEndpoint(endpoint);
  }
  return persistPreference(KEYS.hubEndpoint, endpoint);
}

const STATE_COLORS: Record<HubConnectionState, string> = {
  connecting: Colors.warning,
  connected: Colors.success,
  paused: Colors.textSecondary,
  retrying: Colors.warning,
  hub_unreachable: Colors.error,
  hub_not_ready: Colors.warning,
  storage_full: Colors.error,
  protocol_mismatch: Colors.error,
  invalid_config: Colors.textMuted,
  session_error: Colors.error,
};

const STATE_LABEL_KEYS: Record<HubConnectionState, TranslationKey | null> = {
  connecting: 'connect.connecting',
  connected: 'connect.connected',
  paused: 'connect.paused',
  retrying: 'connect.retrying',
  hub_unreachable: 'connect.hubUnreachable',
  hub_not_ready: 'connect.hubStarting',
  storage_full: 'connect.storageFull',
  protocol_mismatch: 'connect.versionMismatch',
  invalid_config: 'connect.notConfigured',
  session_error: null,
};

export function DevConnectTab({ snapshot }: DebugFeatureRenderProps<DevConnectState>) {
  const client = snapshot.client;
  const { appId, resolveEndpoint: resolveFromSnapshot, isCurrent: isOwnerCurrent } = snapshot;
  const mounted = useRef(true);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const current = useCallback(() => mounted.current && (isOwnerCurrent?.() ?? true), [isOwnerCurrent]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; clearTimeout(blurTimer.current); };
  }, []);
  const canonicalEndpoint = snapshot.canonicalEndpoint;
  const focusedRef = useRef(false);
  const skipBlurRef = useRef(false);
  const [fields, setFields] = useState<HubAddressFields>(() =>
    splitHubAddressFields(canonicalEndpoint || '', snapshot.subnetPrefix),
  );
  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;
  const [inputError, setInputError] = useState<string | null>(null);
  const [status, setStatus] = useState<HubStatus>(client.getStatus());
  const [syncing, setSyncing] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const replaceFields = useCallback((next: HubAddressFields) => {
    fieldsRef.current = next;
    setFields(next);
  }, []);

  useEffect(() => {
    if (focusedRef.current) return;
    replaceFields(splitHubAddressFields(
      client.getEffectiveEndpoint() || canonicalEndpoint || '',
      snapshot.subnetPrefix,
    ));
  }, [client, canonicalEndpoint, replaceFields, snapshot.subnetPrefix, status.state]);

  useEffect(() => {
    setStatus(client.getStatus());
    return client.subscribeStatus(setStatus);
  }, [client]);

  const applyRawInput = useCallback(async (raw: string) => {
    if (!current()) return;
    const submission = resolveHubAddressSubmission(
      raw,
      snapshot.configuredEndpoint,
      snapshot.subnetPrefix,
    );
    if (submission.kind === 'clear') {
      if (!current()) return;
      const persistence = applyHubEndpointPreference(client, null);
      setInputError(null);
      replaceFields(splitHubAddressFields(submission.fallbackEndpoint, snapshot.subnetPrefix));
      const persistenceError = await persistence;
      if (!current()) return;
      if (persistenceError) {
        setInputError(persistenceError instanceof Error ? persistenceError.message : String(persistenceError));
      }
      return;
    }
    if (submission.kind === 'incomplete') {
      setInputError(null);
      return;
    }
    if (submission.kind === 'invalid') {
      setInputError(t('connect.invalidAddress'));
      return;
    }
    setInputError(null);
    if (!current()) return;
    const persistence = applyHubEndpointPreference(client, submission.endpoint);
    replaceFields(splitHubAddressFields(submission.endpoint, snapshot.subnetPrefix));
    const persistenceError = await persistence;
    if (!current()) return;
    if (persistenceError) {
      setInputError(persistenceError instanceof Error ? persistenceError.message : String(persistenceError));
    }
  }, [client, current, replaceFields, snapshot.configuredEndpoint, snapshot.subnetPrefix]);

  const handleEndpointSubmit = useCallback(() => {
    void applyRawInput(composeHubAddressInput(fieldsRef.current));
  }, [applyRawInput]);

  const handleInputBlur = useCallback(() => {
    focusedRef.current = false;
    clearTimeout(blurTimer.current);
    blurTimer.current = setTimeout(() => {
      if (!current() || focusedRef.current) return;
      if (skipBlurRef.current) {
        skipBlurRef.current = false;
        return;
      }
      void applyRawInput(composeHubAddressInput(fieldsRef.current));
    }, 50);
  }, [applyRawInput, current]);

  const handleRecommendationSelect = useCallback((
    recommendation: HubAddressRecommendation,
    focusOctet: () => void,
  ) => {
    skipBlurRef.current = true;
    setInputError(null);
    if (recommendation.kind === 'configured') {
      void applyRawInput(recommendation.value);
      return;
    }
    replaceFields({
      prefix: recommendation.value.replace(/\.$/, ''),
      octet: '',
      port: fieldsRef.current.port || DEFAULT_HUB_PORT,
    });
    focusOctet();
  }, [applyRawInput, replaceFields]);

  const handleSyncNow = useCallback(async () => {
    if (!current() || !appId || status.state === 'invalid_config' || status.state === 'session_error') return;

    setSyncing(true);
    setUploadError(null);
    try {
      if (!client.getEffectiveEndpoint() || status.state === 'protocol_mismatch') {
        const resolved = await (resolveFromSnapshot?.() ?? resolveAndApplyHubEndpoint(canonicalEndpoint || null, { client, isCurrent: current }));
        if (!resolved) return;
      }
      if (!current()) return;
      await client.syncNow();
    } catch (error) {
      if (current()) setUploadError(String(error instanceof Error ? error.message : error));
    } finally {
      if (current()) setSyncing(false);
    }
  }, [client, current, appId, resolveFromSnapshot, canonicalEndpoint, status.state]);

  const handleTogglePause = useCallback(() => {
    void (async () => {
      if (!current() || !appId) return;
      if (client.isSyncPaused() || !client.isActive() || status.state === 'protocol_mismatch') {
        if (!client.getEffectiveEndpoint() || status.state === 'protocol_mismatch') {
          const resolved = await (resolveFromSnapshot?.() ?? resolveAndApplyHubEndpoint(canonicalEndpoint || null, { client, isCurrent: current }));
          if (!resolved) return;
        }
        if (!current()) return;
        client.resumeSync();
        return;
      }
      client.pauseSync();
    })();
  }, [client, current, appId, resolveFromSnapshot, canonicalEndpoint, status.state]);

  const updateField = useCallback((key: keyof HubAddressFields, value: string) => {
    const next = { ...fieldsRef.current, [key]: value };
    fieldsRef.current = next;
    setFields(next);
    setInputError(null);
  }, []);

  const stateColor = STATE_COLORS[status.state] || Colors.textMuted;
  const live = client.isActive() && !client.isSyncPaused();
  const isErrorState = status.state === 'hub_unreachable' || status.state === 'storage_full' || status.state === 'protocol_mismatch';
  const isLoading = status.state === 'connecting' || syncing;
  const statusText = live && status.state === 'connected'
    ? t('connect.liveUploading')
    : STATE_LABEL_KEYS[status.state]
      ? t(STATE_LABEL_KEYS[status.state]!)
      : t('connect.error');

  const uploadButtonText = syncing
    ? t('connect.uploading')
    : isLoading
      ? t('connect.connecting')
      : t('connect.uploadOnce');

  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={styles.container}
    >
      <View style={[styles.statusBanner, live && status.state === 'connected' && styles.statusBannerLive]}>
        <View style={[styles.statusDot, { backgroundColor: stateColor }]} />
        <Text style={[styles.statusBannerText, live && status.state === 'connected' && styles.statusBannerTextLive]}>
          {statusText}
        </Text>
      </View>
      <Text style={styles.label}>App: {snapshot.appId || '—'}</Text>
      <Text style={styles.label}>Session: {status.session?.sessionId || '—'}</Text>
      {snapshot.reason ? <Text style={styles.stateHint}>{snapshot.reason}</Text> : null}
      {status.error || uploadError ? <Text style={styles.stateHint}>{uploadError || status.error}</Text> : null}
      <Text style={styles.label}>{t('connect.queueStatus', { queued: status.queued, dropped: status.dropped })}</Text>
      {status.state === 'session_error' ? (
        <TouchableOpacity style={styles.pauseButton} onPress={() => Alert.alert(
          t('connect.restartSession'), t('connect.restartWarning', { count: status.numbered }), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('connect.restartSession'), style: 'destructive', onPress: () => {
              if (current()) { setUploadError(null); client.restartSession(); }
            } },
          ],
        )}>
          <Text style={styles.pauseButtonText}>{t('connect.restartSession')}</Text>
        </TouchableOpacity>
      ) : null}

      <HubAddressSection
        fields={fields}
        subnetPrefix={snapshot.subnetPrefix}
        configuredEndpoint={snapshot.configuredEndpoint}
        inputError={inputError}
        onFieldChange={updateField}
        onFocusInput={() => { focusedRef.current = true; }}
        onBlurInput={handleInputBlur}
        onSubmitEndpoint={handleEndpointSubmit}
        onSkipNextBlur={() => { skipBlurRef.current = true; }}
        onRecommendationSelect={handleRecommendationSelect}
      />

      <View style={styles.actions}>
        <TouchableOpacity
          style={[
            styles.syncButton,
            isErrorState && styles.syncButtonError,
            isLoading && styles.syncButtonLoading,
          ]}
          onPress={handleSyncNow}
          disabled={!snapshot.appId || syncing || status.state === 'invalid_config' || status.state === 'session_error'}
          activeOpacity={0.75}
        >
          <View style={styles.syncButtonContent}>
            <View style={[styles.statusDot, { backgroundColor: stateColor }]} />
            <Text style={[
              styles.syncButtonText,
              isErrorState && styles.syncButtonTextError,
            ]}>
              {uploadButtonText}
            </Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.pauseButton}
          onPress={handleTogglePause}
          disabled={!snapshot.appId || syncing || status.state === 'invalid_config' || status.state === 'session_error'}
          activeOpacity={0.75}
        >
          <Text style={styles.pauseButtonText}>
            {live ? t('connect.stopLiveLogs') : t('connect.startLiveLogs')}
          </Text>
        </TouchableOpacity>
      </View>

      {isErrorState ? (
        <Text style={styles.stateHint}>
          {STATE_LABEL_KEYS[status.state] ? t(STATE_LABEL_KEYS[status.state]!) : ''}
          {status.state === 'protocol_mismatch' ? ` ${t('connect.upgrade')}` : ''}
          {status.state === 'storage_full' ? ` ${t('connect.storageFullHint')}` : ''}
        </Text>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: Spacing.LG,
    paddingTop: Spacing.MD,
    paddingBottom: Spacing.XXL,
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.SM,
    paddingHorizontal: Spacing.MD,
    paddingVertical: Spacing.SM,
    borderRadius: Radius.MD,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
    marginBottom: Spacing.SM,
  },
  statusBannerLive: {
    borderColor: Colors.success,
  },
  statusBannerText: {
    fontSize: FontSize.SM,
    fontWeight: FontWeight.semibold,
    color: Colors.textSecondary,
  },
  statusBannerTextLive: {
    color: Colors.success,
  },
  label: {
    fontSize: FontSize.SM,
    fontWeight: FontWeight.medium,
    color: Colors.textSecondary,
    marginBottom: Spacing.XXS,
  },
  actions: {
    flexDirection: 'row',
    gap: Spacing.SM,
    marginBottom: Spacing.MD,
  },
  syncButton: {
    flex: 1,
    paddingVertical: Spacing.SM + 1,
    borderRadius: Radius.LG,
    backgroundColor: Colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  syncButtonError: {
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.error,
  },
  syncButtonLoading: {
    opacity: 0.7,
  },
  syncButtonContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.SM,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  syncButtonText: {
    color: Colors.textInverse,
    fontSize: FontSize.MD,
    fontWeight: FontWeight.semibold,
  },
  syncButtonTextError: {
    color: Colors.error,
  },
  pauseButton: {
    paddingVertical: Spacing.SM + 1,
    paddingHorizontal: Spacing.MD,
    borderRadius: Radius.LG,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pauseButtonText: {
    color: Colors.primary,
    fontSize: FontSize.MD,
    fontWeight: FontWeight.semibold,
  },
  stateHint: {
    fontSize: FontSize.XS,
    color: Colors.textSecondary,
    lineHeight: 17,
  },
});
