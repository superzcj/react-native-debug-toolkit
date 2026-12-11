import React, { useRef } from 'react';
import {
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';

import { Colors } from '../../ui/theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../../ui/theme/layout';
import {
  buildHubAddressRecommendations,
  DEFAULT_HUB_PORT,
  hubEndpointHost,
  type HubAddressFields,
  type HubAddressRecommendation,
} from './hubAddressRecommendations';
import { t } from '../../i18n';

export interface HubAddressSectionProps {
  fields: HubAddressFields;
  subnetPrefix: string | null;
  configuredEndpoint: string;
  inputError: string | null;
  onFieldChange: (key: keyof HubAddressFields, value: string) => void;
  onFocusInput: () => void;
  onBlurInput: () => void;
  onSubmitEndpoint: () => void;
  onSkipNextBlur: () => void;
  onRecommendationSelect: (recommendation: HubAddressRecommendation, focusOctet: () => void) => void;
}

export function HubAddressSection({
  fields,
  subnetPrefix,
  configuredEndpoint,
  inputError,
  onFieldChange,
  onFocusInput,
  onBlurInput,
  onSubmitEndpoint,
  onSkipNextBlur,
  onRecommendationSelect,
}: HubAddressSectionProps) {
  const octetRef = useRef<TextInput>(null);
  const portRef = useRef<TextInput>(null);
  const recommendations = buildHubAddressRecommendations({
    subnetPrefix,
    configuredEndpoint,
  });

  return (
    <View style={styles.section}>
      <Text style={styles.label}>{t('connect.hubAddress')}</Text>
      <View style={[styles.inputShell, inputError ? styles.inputError : null]}>
        <Text style={styles.affix}>http://</Text>
        <TextInput
          style={styles.prefixInput}
          value={fields.prefix}
          onChangeText={(prefix) => onFieldChange('prefix', prefix.replace(/[^\d.]/g, ''))}
          placeholder={subnetPrefix ? subnetPrefix.replace(/\.$/, '') : '192.168.1'}
          placeholderTextColor={Colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="numbers-and-punctuation"
          returnKeyType="next"
          onFocus={onFocusInput}
          onSubmitEditing={() => octetRef.current?.focus()}
          onBlur={onBlurInput}
        />
        <Text style={styles.affix}>.</Text>
        <TextInput
          ref={octetRef}
          style={styles.octetInput}
          value={fields.octet}
          onChangeText={(octet) => {
            if (octet !== '' && !/^\d{1,3}$/.test(octet)) return;
            if (octet !== '' && Number(octet) > 255) return;
            onFieldChange('octet', octet);
          }}
          placeholder="x"
          placeholderTextColor={Colors.textMuted}
          keyboardType="number-pad"
          maxLength={3}
          returnKeyType="next"
          onFocus={onFocusInput}
          onSubmitEditing={() => portRef.current?.focus()}
          onBlur={onBlurInput}
        />
        <Text style={styles.affix}>:</Text>
        <TextInput
          ref={portRef}
          style={styles.portInput}
          value={fields.port}
          onChangeText={(port) => {
            if (port !== '' && !/^\d{1,5}$/.test(port)) return;
            if (port !== '' && Number(port) > 65535) return;
            onFieldChange('port', port);
          }}
          placeholder={DEFAULT_HUB_PORT}
          placeholderTextColor={Colors.textMuted}
          keyboardType="number-pad"
          maxLength={5}
          returnKeyType="done"
          onFocus={onFocusInput}
          onSubmitEditing={onSubmitEndpoint}
          onBlur={onBlurInput}
        />
      </View>
      {inputError ? <Text style={styles.errorText}>{inputError}</Text> : null}
      {recommendations.length > 0 ? (
        <View style={styles.recommendations}>
          {recommendations.map((recommendation) => (
            <TouchableOpacity
              key={`${recommendation.kind}:${recommendation.value}`}
              style={styles.recommendation}
              onPressIn={onSkipNextBlur}
              onPress={() => onRecommendationSelect(recommendation, () => octetRef.current?.focus())}
              activeOpacity={0.7}
            >
              <Text style={styles.recommendationLabel}>
                {recommendation.kind === 'subnet' ? t('connect.lan') : t('connect.environment')}
              </Text>
              <Text style={styles.recommendationText}>
                {recommendation.kind === 'subnet'
                  ? recommendation.value
                  : hubEndpointHost(recommendation.value)}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginBottom: Spacing.MD },
  label: {
    fontSize: FontSize.SM,
    fontWeight: FontWeight.medium,
    color: Colors.textSecondary,
    marginBottom: Spacing.XXS,
  },
  inputShell: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: Radius.MD,
    paddingHorizontal: Spacing.SM,
    minHeight: 40,
  },
  inputError: {
    borderColor: Colors.error,
  },
  affix: {
    color: Colors.textMuted,
    fontSize: FontSize.MD,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  prefixInput: {
    flex: 1,
    paddingVertical: Spacing.SM,
    paddingHorizontal: Spacing.XXS,
    fontSize: FontSize.MD,
    color: Colors.text,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  octetInput: {
    width: 40,
    paddingVertical: Spacing.SM,
    paddingHorizontal: 0,
    fontSize: FontSize.MD,
    color: Colors.text,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  portInput: {
    width: 52,
    paddingVertical: Spacing.SM,
    paddingHorizontal: 0,
    fontSize: FontSize.MD,
    color: Colors.text,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
  errorText: {
    fontSize: FontSize.XS,
    color: Colors.error,
    marginTop: Spacing.XXS,
  },
  recommendations: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.XS,
    marginTop: Spacing.SM,
  },
  recommendation: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.XS,
    paddingHorizontal: Spacing.SM,
    paddingVertical: Spacing.XS,
    borderRadius: Radius.Pill,
    backgroundColor: Colors.primaryGhost,
    borderWidth: 1,
    borderColor: Colors.primaryDim,
  },
  recommendationLabel: {
    color: Colors.primaryLight,
    fontSize: FontSize.XXS,
    fontWeight: FontWeight.semibold,
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  recommendationText: {
    color: Colors.primary,
    fontSize: FontSize.SM,
    fontWeight: FontWeight.medium,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
  },
});
