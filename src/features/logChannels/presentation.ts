import type { LogChannelEntry } from '../../types/logChannel';

export function normalizeChannelCategory(category?: string | null): string | null {
  return category?.trim().toUpperCase() || null;
}

export function listChannelCategories(entries: readonly LogChannelEntry[]): string[] {
  const categories = new Set<string>();
  for (const entry of entries) {
    const category = normalizeChannelCategory(entry.category);
    if (category !== null) categories.add(category);
  }
  return [...categories];
}

export function selectChannelLogs(
  entries: readonly LogChannelEntry[],
  includeDetail: boolean,
  query: string,
  category: string | null = null,
): LogChannelEntry[] {
  const text = query.trim().toLowerCase();
  const selected = normalizeChannelCategory(category);
  return entries.filter(
    (entry) =>
      (includeDetail || text || !entry.detail) &&
      (selected === null || normalizeChannelCategory(entry.category) === selected) &&
      (!text || JSON.stringify(entry).toLowerCase().includes(text)),
  );
}
/** Export receives the retained store, not the compact/filtered screen. */
export const channelRawText = (entries: readonly LogChannelEntry[]): string =>
  JSON.stringify(entries, null, 2);
