import type { AnyDebugFeature, FeatureSummary } from '../../types/feature';
import { t } from '../../i18n';

export type { FeatureSummary } from '../../types/feature';

export function buildFeatureSummary(
  feature: AnyDebugFeature,
  snapshot: unknown,
): FeatureSummary {
  if (typeof feature.getSummary === 'function') {
    return feature.getSummary(snapshot);
  }
  const items = Array.isArray(snapshot) ? snapshot : [];
  return {
    capabilityText: t(items.length === 1 ? 'summary.oneItemCaptured' : 'summary.manyItemsCaptured', {
      count: items.length,
    }),
    count: items.length || undefined,
    supportsBadFilter: false,
  };
}
