import type { LogChannelEntry } from '../../types/logChannel';

export type ChannelMinLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 } as const;

export const DEFAULT_CHANNEL_LEVEL: ChannelMinLevel = 'info';
export const CHANNEL_LEVELS = [
  ['info', 'Info+'],
  ['debug', 'Debug+'],
  ['warn', 'Warn+'],
  ['error', 'Error'],
] as const;

export function channelLevel({
  level,
  detail,
}: LogChannelEntry): ChannelMinLevel {
  switch (level) {
    case 'trace':
    case 'debug':
      return 'debug';
    case 'warn':
      return 'warn';
    case 'error':
    case 'fatal':
      return 'error';
    default:
      return level === undefined && detail === true ? 'debug' : 'info';
  }
}

function meetsLevel(
  entry: LogChannelEntry,
  minLevel: ChannelMinLevel,
): boolean {
  return LEVEL_RANK[channelLevel(entry)] >= LEVEL_RANK[minLevel];
}

export function normalizeChannelCategory(
  category?: string | null,
): string | null {
  return category?.trim().toUpperCase() || null;
}

export function listChannelCategories(
  entries: readonly LogChannelEntry[],
  minLevel: ChannelMinLevel = DEFAULT_CHANNEL_LEVEL,
): string[] {
  const categories = new Set<string>();
  for (const entry of entries) {
    if (!meetsLevel(entry, minLevel)) continue;
    const category = normalizeChannelCategory(entry.category);
    if (category !== null) categories.add(category);
  }
  return [...categories];
}

export function selectChannelLogs(
  entries: readonly LogChannelEntry[],
  minLevel: ChannelMinLevel = DEFAULT_CHANNEL_LEVEL,
  query = '',
  category: string | null = null,
): LogChannelEntry[] {
  const text = query.trim().toLowerCase();
  const selected = normalizeChannelCategory(category);
  return entries.filter(
    (entry) =>
      meetsLevel(entry, minLevel) &&
      (selected === null ||
        normalizeChannelCategory(entry.category) === selected) &&
      (!text || JSON.stringify(entry).toLowerCase().includes(text)),
  );
}

export const channelPlainText = (entries: readonly LogChannelEntry[]): string =>
  [...entries]
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((entry) => entry.message)
    .join('\n');

/** Export receives the retained store, not the compact/filtered screen. */
export const channelRawText = (entries: readonly LogChannelEntry[]): string =>
  JSON.stringify(entries, null, 2);
