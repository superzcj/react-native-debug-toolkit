import type { LogChannelEntry } from '../../types/logChannel';

export const CHANNEL_LEVELS = [
  ['info', 'Info'],
  ['warn', 'Warn'],
  ['error', 'Error'],
  ['debug', 'Debug'],
] as const;
export type ChannelLevel = typeof CHANNEL_LEVELS[number][0];

const LEVEL_RANK: Record<ChannelLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export function channelLevel(entry: Pick<LogChannelEntry, 'level' | 'detail'>): ChannelLevel {
  switch (entry.level) {
    case 'trace':
    case 'debug':
      return 'debug';
    case 'warn':
      return 'warn';
    case 'error':
    case 'fatal':
      return 'error';
    default:
      return entry.level === undefined && entry.detail === true ? 'debug' : 'info';
  }
}

export function matchesChannelLevel(actual: ChannelLevel, minLevel: ChannelLevel = 'info'): boolean {
  return LEVEL_RANK[actual] >= LEVEL_RANK[minLevel];
}

export const normalizeChannelCategory = (category?: string | null): string | null =>
  category?.trim().toUpperCase() || null;

export function selectChannelLogs(
  entries: readonly LogChannelEntry[],
  minLevel: ChannelLevel = 'info',
  category: string | null = null,
): LogChannelEntry[] {
  const selected = normalizeChannelCategory(category);
  return entries.filter(entry => {
    const actual = channelLevel(entry);
    return matchesChannelLevel(actual, minLevel)
      && (selected === null || normalizeChannelCategory(entry.category) === selected);
  });
}

export function channelPreview(entry: Pick<LogChannelEntry, 'summary' | 'message'>): string {
  const summary = entry.summary?.trim();
  if (summary) return summary;
  return entry.message.split(/\r?\n/, 1)[0]?.trim() ?? '';
}

export function channelSignal(entry: Pick<LogChannelEntry, 'status' | 'durationMs' | 'level' | 'detail'>): {
  status: string;
  timing: string;
  error: boolean;
} {
  const severityError = channelLevel(entry) === 'error';
  const numericStatus = typeof entry.status === 'number' ? entry.status : Number(entry.status);
  const statusError = Number.isFinite(numericStatus) && numericStatus >= 400;
  const status = entry.status !== undefined && String(entry.status).trim() !== ''
    ? String(entry.status)
    : '';
  const timing = typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs)
    ? `${Math.round(entry.durationMs)}ms`
    : '';
  return {
    status,
    timing,
    error: severityError || statusError,
  };
}

export function formatChannelDetail(message: string): string {
  const trimmed = message.trim();
  if (!trimmed) return message;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    const firstBreak = message.indexOf('\n');
    if (firstBreak >= 0) {
      const rest = message.slice(firstBreak + 1).trim();
      if (rest.startsWith('{') || rest.startsWith('[')) {
        try {
          return message.slice(0, firstBreak) + '\n\n' + JSON.stringify(JSON.parse(rest), null, 2);
        } catch {
          // Return original text when body is not complete JSON.
        }
      }
    }
    return message;
  }
}

export function channelTime(timestamp: number): string {
  const date = new Date(timestamp);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map(value => String(value).padStart(2, '0'))
    .join(':') + '.' + String(date.getMilliseconds()).padStart(3, '0');
}

const chronological = (a: LogChannelEntry, b: LogChannelEntry): number =>
  a.timestamp - b.timestamp || a.id.localeCompare(b.id, 'en', { numeric: true });

function foldIdentity(entry: LogChannelEntry, preview: string): string | undefined {
  if (channelLevel(entry) !== 'debug') return undefined;
  if (entry.summary?.trim()) return preview;
  return /[\r\n]/.test(entry.message) ? undefined : preview;
}

export function channelRows(entries: readonly LogChannelEntry[], fold: boolean) {
  const rows: { entry: LogChannelEntry; preview: string; count: number; last: number }[] = [];
  for (const entry of [...entries].sort(chronological)) {
    const preview = channelPreview(entry);
    const previous = rows[rows.length - 1];
    const key = fold ? foldIdentity(entry, preview) : undefined;
    if (
      key
      && previous
      && normalizeChannelCategory(entry.category) === normalizeChannelCategory(previous.entry.category)
      && key === foldIdentity(previous.entry, previous.preview)
    ) {
      previous.count += 1;
      previous.last = entry.timestamp;
    } else {
      rows.push({ entry, preview, count: 1, last: entry.timestamp });
    }
  }
  return rows.reverse();
}
