import type { AnyDebugFeature } from '../../types/feature';

export function filterFeatureSnapshot(
  feature: AnyDebugFeature,
  snapshot: unknown,
  query: string,
  filterMode: 'all' | 'bad',
): unknown {
  const trimmedQuery = query.trim();
  if (typeof feature.filterSnapshot === 'function') {
    return feature.filterSnapshot(snapshot, trimmedQuery, filterMode === 'bad');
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
