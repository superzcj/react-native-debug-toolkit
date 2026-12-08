import { FEATURE_KEYS } from '../../core/featureCatalog';
import type { AnyDebugFeature } from '../../types';

export function resolveStoredTabIndex(
  features: AnyDebugFeature[],
  storedTab: string | null,
): number {
  if (!storedTab) return 0;

  const nameIndex = features.findIndex((feature) => feature.name === storedTab);
  if (nameIndex >= 0) return nameIndex;

  const legacyName = FEATURE_KEYS[Number(storedTab)];
  return Math.max(0, features.findIndex((feature) => feature.name === legacyName));
}
