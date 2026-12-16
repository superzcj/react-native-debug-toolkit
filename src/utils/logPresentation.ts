import type { NetworkLogEntry } from '../types/logs';
import { safeStringify } from './safeStringify';

export interface FoldedLogRow<T> {
  entry: T;
  count: number;
  firstTimestamp: number;
  lastTimestamp: number;
}

export interface FoldConsecutiveOptions<T> {
  enabled: boolean;
  getFoldKey: (entry: T) => string | undefined;
  getTimestamp: (entry: T) => number;
  /** When true (default), `entry` references the latest item in the folded run while preserving `firstTimestamp` and `lastTimestamp`. */
  preferLatestEntry?: boolean;
}

export function formatTimeMs(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return '--:--:--.---';
  }
  return (
    [date.getHours(), date.getMinutes(), date.getSeconds()]
      .map((value) => String(value).padStart(2, '0'))
      .join(':') +
    '.' +
    String(date.getMilliseconds()).padStart(3, '0')
  );
}

export function formatFoldBadge(count: number, firstTimestamp: number, lastTimestamp: number): string {
  const start = Math.min(firstTimestamp, lastTimestamp);
  const end = Math.max(firstTimestamp, lastTimestamp);
  return `×${count} · ${formatTimeMs(start)}–${formatTimeMs(end)}`;
}

/**
 * Folds consecutive entries sharing a non-empty fold key.
 * Pass entries in chronological order (oldest -> newest) so `firstTimestamp`..`lastTimestamp` reflect time progression.
 */
export function foldConsecutiveRows<T>(
  entries: readonly T[],
  options: FoldConsecutiveOptions<T>,
): FoldedLogRow<T>[] {
  const { enabled, getFoldKey, getTimestamp, preferLatestEntry = true } = options;
  if (!enabled || entries.length <= 1) {
    return entries.map((entry) => {
      const ts = getTimestamp(entry);
      return { entry, count: 1, firstTimestamp: ts, lastTimestamp: ts };
    });
  }

  const rows: FoldedLogRow<T>[] = [];
  let previousKey: string | undefined;

  for (const entry of entries) {
    const ts = getTimestamp(entry);
    const key = getFoldKey(entry);
    const lastRow = rows[rows.length - 1];
    if (key && lastRow && key === previousKey) {
      if (preferLatestEntry) {
        lastRow.entry = entry;
      }
      lastRow.count += 1;
      if (ts < lastRow.firstTimestamp) lastRow.firstTimestamp = ts;
      if (ts > lastRow.lastTimestamp) lastRow.lastTimestamp = ts;
    } else {
      rows.push({ entry, count: 1, firstTimestamp: ts, lastTimestamp: ts });
    }
    previousKey = key;
  }

  return rows;
}

/**
 * Matches leading `[ModuleTag]` prefixes (requiring at least one ASCII letter so `[0]` or `[object Object]` are excluded).
 */
export const CONSOLE_TAG_PREFIX_RE = /^(?=\[[A-Za-z0-9_.:-]*[A-Za-z])\[([A-Za-z0-9_.:-]+)\]\s*/;

export interface ParsedConsoleRow {
  tag: string | null;
  message: string;
  fullText: string;
}

export function extractConsoleTag(data: readonly unknown[] | undefined): ParsedConsoleRow {
  if (!data || data.length === 0) {
    return { tag: null, message: '', fullText: '' };
  }
  const formattedArgs = data.map((item) => (
    typeof item === 'string' ? item : safeStringify(item)
  ));
  const fullText = formattedArgs.join(' ');
  const first = data[0];
  if (typeof first !== 'string') {
    return { tag: null, message: fullText, fullText };
  }
  const match = CONSOLE_TAG_PREFIX_RE.exec(first);
  if (!match) {
    return { tag: null, message: fullText, fullText };
  }
  const tag = match[1]!;
  const strippedFirst = first.slice(match[0].length);
  const restParts = [strippedFirst, ...formattedArgs.slice(1)].filter((part) => part.length > 0);
  const message = restParts.length > 0 ? restParts.join(' ') : fullText;
  return { tag, message, fullText };
}

export function extractHostAndPathname(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return rawUrl.split(/[?#]/, 1)[0] ?? rawUrl;
  }
}

/**
 * Returns a fold key ONLY for fast (<1000ms), error-free 2xx GET/HEAD requests (host + pathname).
 * Write requests, slow requests, pending requests, or failed requests never fold.
 */
export function getNetworkPollFoldKey(entry: NetworkLogEntry): string | undefined {
  if (entry.error) return undefined;
  const method = String(entry.request?.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return undefined;
  const status = entry.response?.status;
  if (typeof status !== 'number' || status < 200 || status > 299) return undefined;
  if (typeof entry.duration !== 'number' || !Number.isFinite(entry.duration) || entry.duration < 0 || entry.duration >= 1000) {
    return undefined;
  }
  const target = extractHostAndPathname(entry.request?.url || '');
  return target ? `${method} ${target}` : undefined;
}

export function formatNavigationSingleLine(item: {
  action?: string;
  from?: string;
  to?: string;
  duration?: number;
}): string {
  const rawAction = typeof item.action === 'string' ? item.action.trim() : '';
  const action = rawAction && rawAction !== 'change' ? rawAction : '';
  const from = typeof item.from === 'string' ? item.from.trim() : '';
  const to = typeof item.to === 'string' ? item.to.trim() : '';
  const route = from && to && from !== to
    ? `${from} -> ${to}`
    : (to || from || '');
  const durationSuffix = typeof item.duration === 'number' && Number.isFinite(item.duration)
    ? ` (${Math.round(item.duration)}ms)`
    : '';
  if (action && route) {
    return `${action}: ${route}${durationSuffix}`;
  }
  if (route) {
    return `${route}${durationSuffix}`;
  }
  if (action) {
    return `${action}${durationSuffix}`;
  }
  return '';
}
