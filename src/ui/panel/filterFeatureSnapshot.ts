import type { AnyDebugFeature } from '../../types/feature';
import {
  matchesLogLevelFilter,
  normalizeLogSeverity,
  type LogLevelFilter,
} from '../../utils/logSeverity';

export type SnapshotFilterMode = 'all' | 'bad' | 'info' | 'error' | 'debug';

export function filterFeatureSnapshot(
  feature: AnyDebugFeature,
  snapshot: unknown,
  query: string,
  filterMode: SnapshotFilterMode,
): unknown {
  const trimmedQuery = query.trim();
  if (
    Array.isArray(snapshot) &&
    (feature.name === 'console' || feature.name === 'native') &&
    (filterMode === 'info' || filterMode === 'error' || filterMode === 'debug')
  ) {
    const levelFilter: LogLevelFilter = filterMode;
    return snapshot.filter((item) => {
      const rawLevel = (item as { level?: string; severity?: string })?.level
        ?? (item as { severity?: string })?.severity;
      const severity = normalizeLogSeverity(feature.name, rawLevel);
      return matchesLogLevelFilter(severity, levelFilter) && matchesSearchQuery(item, trimmedQuery);
    });
  }
  if (typeof feature.filterSnapshot === 'function') {
    const onlyErrors = filterMode === 'bad' || filterMode === 'error';
    return feature.filterSnapshot(snapshot, trimmedQuery, onlyErrors);
  }
  if (!Array.isArray(snapshot) || !trimmedQuery) {
    return snapshot;
  }
  return snapshot.filter((item) => matchesSearchQuery(item, trimmedQuery));
}

export function matchesSearchQuery(item: unknown, query: string): boolean {
  if (!query) return true;
  return extractSearchableText(item).toLowerCase().includes(query.toLowerCase());
}

function extractSearchableText(item: unknown): string {
  if (item == null) return '';
  if (typeof item === 'string') return item;
  if (typeof item === 'number' || typeof item === 'boolean') return String(item);
  if (Array.isArray(item)) return item.map(extractSearchableText).join(' ');
  const parts: string[] = [];
  for (const val of Object.values(item as Record<string, unknown>)) {
    const text = extractSearchableText(val);
    if (text) parts.push(text);
  }
  return parts.join(' ');
}
