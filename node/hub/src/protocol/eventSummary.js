'use strict';

const { summarizeStateDiff } = require('./summarizeStateDiff');

const MAX_SUMMARY_CHARS = 180;
const CHANNEL_MAX_SUMMARY_CHARS = 320;
const DETAIL_THRESHOLD_CHARS = 240;
const CHANNEL_MESSAGE_PREFIX_RE = /^\s*(?:\d{4}-)?\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?\s+\[[A-Za-z]+\]\s+[A-Za-z0-9_.-]+:\s*/gm;

function cleanLine(value, maxLen = MAX_SUMMARY_CHARS) {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function stripChannelMessagePrefixes(message) {
  if (typeof message !== 'string') return '';
  return message.replace(CHANNEL_MESSAGE_PREFIX_RE, '');
}

function readErrorText(error) {
  if (typeof error === 'string') return cleanLine(error, 80);
  if (error && typeof error === 'object') {
    if (typeof error.message === 'string') return cleanLine(error.message, 80);
    if (typeof error.code === 'string') return cleanLine(error.code, 40);
  }
  return '';
}

function shortenUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.pathname}${parsed.search ? parsed.search.slice(0, 48) : ''}`;
  } catch {
    return rawUrl.slice(0, 96);
  }
}

function extractNetworkSummary(data) {
  const method = data.request?.method || data.method || '';
  const url = shortenUrl(data.request?.url || data.url || '');
  const status = data.response?.status ?? data.status;
  const duration = typeof data.duration === 'number' ? `${Math.round(data.duration)}ms` : '';
  const err = readErrorText(data.error);
  if (!method && !url && status == null && !err) return '';

  const left = [method ? String(method).toUpperCase() : '', url].filter(Boolean).join(' ');
  const rightParts = [];
  if (status != null && status !== '') rightParts.push(String(status));
  if (err) rightParts.push(`ERR:${err}`);
  if (duration) rightParts.push(`(${duration})`);
  const right = rightParts.join(' ');
  return cleanLine(left && right ? `${left} -> ${right}` : (left || right));
}

function extractStructuredSummary(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object') {
    return typeof data === 'string' ? cleanLine(data) : '';
  }

  if (event.type === 'network') {
    return extractNetworkSummary(data);
  }

  if (typeof event.type === 'string' && event.type.startsWith('channel.')) {
    const category = typeof data.category === 'string' && data.category.trim() ? data.category.trim() : '';
    const hasSummary = typeof data.summary === 'string' && data.summary.trim().length > 0;
    const rawText = hasSummary
      ? data.summary
      : (typeof data.message === 'string' && data.message.trim()
        ? stripChannelMessagePrefixes(data.message)
        : (data.title || ''));
    const text = cleanLine(rawText, CHANNEL_MAX_SUMMARY_CHARS);
    if (!text) return '';
    if (category && !text.toLowerCase().includes(category.toLowerCase())) {
      return cleanLine(`[${category}] ${text}`, CHANNEL_MAX_SUMMARY_CHARS);
    }
    return text;
  }

  if (event.type === 'console') {
    if (data.data !== undefined) {
      const values = Array.isArray(data.data) ? data.data : [data.data];
      const joined = values
        .filter((v) => v !== undefined)
        .map((v) => (typeof v === 'string' ? v : JSON.stringify(v)))
        .filter(Boolean)
        .join(' ');
      if (joined) return cleanLine(joined);
    }
    if (typeof data.message === 'string' && data.message.trim()) return cleanLine(data.message);
    if (Array.isArray(data.args) && data.args.length > 0) {
      const joined = data.args
        .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
        .filter(Boolean)
        .join(' ');
      if (joined) return cleanLine(joined);
    }
    if (typeof data.error === 'string') return cleanLine(data.error);
    return readErrorText(data.error);
  }

  if (event.type === 'native') {
    const body = (typeof data.message === 'string' && data.message.trim())
      || (typeof data.raw === 'string' && data.raw.trim())
      || readErrorText(data.error);
    const tag = typeof data.tag === 'string' && data.tag.trim() ? data.tag.trim() : '';
    if (tag && body) return cleanLine(`[${tag}] ${body}`);
    if (body) return cleanLine(body);
    return cleanLine(tag);
  }

  if (event.type === 'navigation') {
    const from = data.from || data.previousRoute || data.path || '';
    const to = data.to || data.currentRoute || data.routeName || data.name || '';
    const rawAction = typeof data.action === 'string' ? data.action.trim() : '';
    const action = rawAction && rawAction !== 'change' ? rawAction : '';
    const duration = typeof data.duration === 'number' && Number.isFinite(data.duration)
      ? ` (${Math.round(data.duration)}ms)`
      : '';
    const route = from && to && from !== to
      ? `${from} -> ${to}`
      : (to ? String(to) : (from ? String(from) : ''));
    if (action && route) return cleanLine(`${action}: ${route}${duration}`);
    if (route) return cleanLine(`${route}${duration}`);
    if (action) return cleanLine(`${action}${duration}`);
    return '';
  }

  if (event.type === 'state') {
    const store = data.storeId || data.store || data.storeName || data.name || '';
    const rawAction = typeof data.action === 'string' ? data.action : (data.action?.type || '');
    const action = rawAction && rawAction !== 'change' ? rawAction : '';
    const hasSnapshots = Object.prototype.hasOwnProperty.call(data, 'before')
      || Object.prototype.hasOwnProperty.call(data, 'after');
    const summary = typeof data.summary === 'string' && data.summary.trim()
      ? data.summary.trim()
      : (hasSnapshots ? summarizeStateDiff(data.before, data.after, rawAction) : '');
    if (summary) {
      const detail = action && summary !== action && !summary.startsWith(`${action} · `) ? `${action} · ${summary}` : summary;
      return cleanLine(store ? `${store}: ${detail}` : detail);
    }
    if (store && action) return cleanLine(`${store}: ${action}`);
    return cleanLine(String(store || action || ''));
  }

  if (event.type === 'track') {
    return cleanLine(String(data.event || data.eventName || data.name || data.summary || ''));
  }

  if (typeof data.summary === 'string' && data.summary.trim()) return cleanLine(data.summary);
  if (typeof data.message === 'string' && data.message.trim()) return cleanLine(data.message);
  return '';
}

function summarizeEventData(event) {
  const structured = extractStructuredSummary(event);
  if (structured) return structured;
  const serialized = JSON.stringify(event?.data ?? null);
  return cleanLine(serialized || '');
}

function projectEventSummary(event) {
  const data = event?.data && typeof event.data === 'object' ? event.data : null;
  const serializedLen = JSON.stringify(event?.data ?? null).length;
  const summary = summarizeEventData(event);
  const out = {
    entryId: event.entryId,
    sequence: event.sequence,
    timestamp: event.timestamp,
    receivedAt: event.receivedAt,
    type: event.type,
    severity: event.severity,
    summary,
    hasDetail: serializedLen > DETAIL_THRESHOLD_CHARS,
  };
  if (data && typeof data.category === 'string' && data.category.trim()) {
    out.category = data.category.trim();
  }
  const status = event.type === 'network' ? (data?.response?.status ?? data?.status) : undefined;
  if (status != null && status !== '') {
    out.status = status;
  }
  return out;
}

function projectContextEventSummary(event) {
  if (event?.preview?.isPreview === true) {
    return event;
  }
  const data = event?.data && typeof event.data === 'object' ? event.data : null;
  const compact = {
    _summary: true,
    summary: summarizeEventData(event),
  };
  if (data && typeof data.category === 'string' && data.category.trim()) {
    compact.category = data.category.trim();
  }
  const status = event.type === 'network' ? (data?.response?.status ?? data?.status) : undefined;
  if (status != null && status !== '') {
    compact.status = status;
  }
  return {
    ...event,
    data: compact,
  };
}

module.exports = {
  CHANNEL_MAX_SUMMARY_CHARS,
  cleanLine,
  stripChannelMessagePrefixes,
  extractStructuredSummary,
  summarizeEventData,
  projectEventSummary,
  projectContextEventSummary,
};
