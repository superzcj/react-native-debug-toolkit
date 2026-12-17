import { t } from '../i18n';
import { formatTimeMs } from './logPresentation';

export interface ParsedFrameDetail {
  readonly kind: 'frame';
  readonly direction: string;
  readonly header: string;
  readonly payload: unknown;
  readonly isError: boolean;
}

export interface ParsedJsonDetail {
  readonly kind: 'json';
  readonly payload: unknown;
}

export type ParsedLogDetail = ParsedFrameDetail | ParsedJsonDetail;

export interface ExtractedLogIds {
  readonly aid?: string;
  readonly correlationId?: string;
  readonly commandId?: string;
}

export interface DiagnosticSnippetMeta {
  readonly title: string;
  readonly category?: string;
  readonly level: string;
  readonly timestamp: number;
  readonly message: string;
  readonly data?: unknown;
}

const LINE_PREFIX_RE = /^\d{2,4}-\d\d(?:-\d\d)? \d\d:\d\d:\d\d(?:\.\d+)? \[\w+\][ \t]+[\w.-]+[:：][ \t]?/;
const DIRECTION_RE = /^([\w.-]+->[\w.-]+)\b(.*)$/;
const ERROR_HEADER_RE = /\b(?:FAILED|REJECTED|ERROR|TIMEOUT)\b/i;
const SNIPPET_BODY_LIMIT = 4000;
const MAX_INLINE_JSON_ATTEMPTS = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasRenderableStructuredData(value: unknown): boolean {
  if (Array.isArray(value)) {return value.length > 0;}
  if (isRecord(value)) {return Object.keys(value).length > 0;}
  return false;
}

function tryParseJsonObject(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function splitDirectionHeader(line: string): { direction: string; header: string } {
  const trimmed = line.trim();
  const dirMatch = DIRECTION_RE.exec(trimmed);
  if (!dirMatch) {
    return { direction: '', header: trimmed };
  }
  return {
    direction: dirMatch[1] ?? '',
    header: (dirMatch[2] ?? '').trim(),
  };
}

function tryParseInlineJsonFrame(line: string): ParsedFrameDetail | null {
  const trimmed = line.trim();
  if (!trimmed || (!trimmed.endsWith('}') && !trimmed.endsWith(']'))) {return null;}
  let attempts = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch !== '{' && ch !== '[') {continue;}
    if (i === 0) {continue;}
    const prefix = trimmed.slice(0, i).trim();
    if (!prefix) {continue;}
    attempts += 1;
    if (attempts > MAX_INLINE_JSON_ATTEMPTS) {return null;}
    const payload = tryParseJsonObject(trimmed.slice(i));
    if (payload !== undefined) {
      const { direction, header } = splitDirectionHeader(prefix);
      return {
        kind: 'frame',
        direction,
        header,
        payload,
        isError: ERROR_HEADER_RE.test(prefix),
      };
    }
  }
  return null;
}

/**
 * Parse a log message (and optional structured `data`) into a structured representation
 * for mobile formatted views without affecting Web Hub code or wire formats.
 */
export function parseFormattedLog(message: string, data?: unknown): ParsedLogDetail | null {
  const raw = String(message ?? '');
  const trimmed = raw.trim();

  if (trimmed) {
    const standaloneJson = tryParseJsonObject(trimmed);
    if (standaloneJson !== undefined) {
      return { kind: 'json', payload: standaloneJson };
    }

    const content = raw
      .split(/\r?\n/)
      .map((line) => line.replace(LINE_PREFIX_RE, ''))
      .join('\n');
    const firstBreak = content.indexOf('\n');
    const firstLine = (firstBreak >= 0 ? content.slice(0, firstBreak) : content).trimStart();

    if (firstBreak >= 0) {
      const bodyText = content.slice(firstBreak + 1).trim();
      const payload = tryParseJsonObject(bodyText);
      if (payload !== undefined) {
        const { direction, header } = splitDirectionHeader(firstLine);
        return {
          kind: 'frame',
          direction,
          header,
          payload,
          isError: ERROR_HEADER_RE.test(firstLine),
        };
      }
    } else {
      const inlineFrame = tryParseInlineJsonFrame(firstLine);
      if (inlineFrame) {return inlineFrame;}
    }
  }

  if (hasRenderableStructuredData(data)) {
    const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? '';
    const { direction, header } = splitDirectionHeader(firstLine);
    return {
      kind: 'frame',
      direction,
      header,
      payload: data,
      isError: ERROR_HEADER_RE.test(firstLine),
    };
  }

  return null;
}

function safePrettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function hasDistinctExtraData(messageParsed: ParsedLogDetail | null, data?: unknown): boolean {
  if (!messageParsed || !hasRenderableStructuredData(data)) {return false;}
  return safePrettyJson(messageParsed.payload) !== safePrettyJson(data);
}

/**
 * Format a log entry into readable pretty-printed text for copying or inline display.
 */
export function formatLogTextForCopy(message: string, data?: unknown): string {
  const raw = String(message ?? '');
  const messageParsed = parseFormattedLog(raw);
  const parsed = messageParsed ?? parseFormattedLog(raw, data);
  if (!parsed) {
    if (data !== undefined && data !== null) {
      return raw ? `${raw}\n\n${safePrettyJson(data)}` : safePrettyJson(data);
    }
    return raw;
  }

  let formatted: string;
  if (parsed.kind === 'json') {
    formatted = safePrettyJson(parsed.payload);
  } else {
    const headline = [parsed.direction, parsed.header].filter(Boolean).join(' ').trim();
    const body = safePrettyJson(parsed.payload);
    formatted = headline ? `${headline}\n\n${body}` : body;
  }

  if (hasDistinctExtraData(messageParsed, data)) {
    return `${formatted}\n\nDATA:\n${safePrettyJson(data)}`;
  }

  return formatted;
}

function readStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {return value.trim();}
    if (typeof value === 'number' && Number.isFinite(value)) {return String(value);}
  }
  return undefined;
}

function readInlineToken(text: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(text);
  const value = match?.[1]?.trim();
  return value || undefined;
}

export function extractLogIdentifiers(input: {
  message?: string;
  data?: unknown;
  parsed?: ParsedLogDetail | null;
}): ExtractedLogIds {
  const sources: Record<string, unknown>[] = [];
  if (isRecord(input.data)) {sources.push(input.data);}
  if (input.parsed && isRecord(input.parsed.payload)) {
    sources.push(input.parsed.payload);
  }

  let aid: string | undefined;
  let correlationId: string | undefined;
  let commandId: string | undefined;

  for (const src of sources) {
    aid ??= readStringField(src, ['aid']);
    correlationId ??= readStringField(src, ['correlationId', 'correlation_id', 'corrId', 'corr_id']);
    commandId ??= readStringField(src, ['commandId', 'command_id', 'cmdId', 'cmd_id']);
  }

  const text = input.message ?? '';
  if (text) {
    aid ??= readInlineToken(text, /\baid=([^\s,;|]+)/);
    correlationId ??= readInlineToken(text, /\b(?:correlationId|correlation_id|corrId|corr_id)=([^\s,;|]+)/);
    commandId ??= readInlineToken(text, /\b(?:commandId|command_id|cmdId|cmd_id)=([^\s,;|]+)/);
  }

  return {
    ...(aid ? { aid } : {}),
    ...(correlationId ? { correlationId } : {}),
    ...(commandId ? { commandId } : {}),
  };
}

export function shortenIdentifier(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 16 ? `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}` : trimmed;
}

export function buildMobileDiagnosticSnippet(meta: DiagnosticSnippetMeta): string {
  const parsed = parseFormattedLog(meta.message, meta.data);
  const ids = extractLogIdentifiers({ message: meta.message, data: meta.data, parsed });
  const headerParts = [meta.title, meta.category?.toUpperCase(), meta.level.toUpperCase()]
    .filter(Boolean)
    .join(' · ');
  const idParts = [
    ids.aid ? `aid=${ids.aid}` : '',
    ids.correlationId ? `corrId=${ids.correlationId}` : '',
    ids.commandId ? `cmdId=${ids.commandId}` : '',
  ].filter(Boolean).join(', ');

  const lines = [
    `[${t('detail.copySnippet')}] ${headerParts}`,
    `${t('common.time')}: ${formatTimeMs(meta.timestamp)}`,
  ];
  if (idParts) {lines.push(`ID: ${idParts}`);}
  lines.push('---');

  const body = formatLogTextForCopy(meta.message, meta.data).trim();
  const capped = body.length > SNIPPET_BODY_LIMIT
    ? `${body.slice(0, SNIPPET_BODY_LIMIT)}\n… (truncated)`
    : body;
  lines.push(capped);
  return lines.join('\n');
}
