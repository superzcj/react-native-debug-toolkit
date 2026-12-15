'use strict';

const { hubGet, apiPath } = require('../httpClient');
const { getExitCode } = require('../../protocol/errors');
const { SEVERITIES } = require('../../protocol/constants');
const { projectEventSummary } = require('../../protocol/eventSummary');

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function parseNonNegativeSeq(raw, flagName) {
  if (raw == null || raw === '') return { ok: true, value: undefined };
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw >= 0) return { ok: true, value: raw };
    return { ok: false, message: `${flagName} must be a non-negative integer` };
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return { ok: false, message: `${flagName} must be a non-negative integer` };
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num)) {
    return { ok: false, message: `${flagName} must be a non-negative integer` };
  }
  return { ok: true, value: num };
}

async function eventsCommand(options) {
  const {
    endpoint,
    appId,
    session: sessionId,
    type,
    severity,
    text,
    since,
    until,
    sinceSequence,
    through,
    order,
    limit,
    full,
  } = options;

  if (!sessionId) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: '--session is required for events',
      exitCode: 2,
    };
  }

  const effectiveLimit = limit == null ? DEFAULT_LIMIT : limit;
  if (!Number.isInteger(effectiveLimit) || effectiveLimit < 1 || effectiveLimit > MAX_LIMIT) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: `--limit must be an integer from 1 through ${MAX_LIMIT}`,
      exitCode: 2,
    };
  }
  if (order !== undefined && order !== 'asc' && order !== 'desc') {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: '--order must be asc or desc',
      exitCode: 2,
    };
  }
  if (severity !== undefined && !SEVERITIES.includes(severity)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: `--severity must be one of: ${SEVERITIES.join(', ')}`,
      exitCode: 2,
    };
  }
  const parsedSinceSeq = parseNonNegativeSeq(sinceSequence, '--since-sequence');
  if (!parsedSinceSeq.ok) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: parsedSinceSeq.message, exitCode: 2 };
  }
  const parsedThrough = parseNonNegativeSeq(through, '--through');
  if (!parsedThrough.ok) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: parsedThrough.message, exitCode: 2 };
  }

  const params = new URLSearchParams();
  params.set('limit', String(effectiveLimit));
  params.set('timeBasis', 'event');
  if (type) params.set('type', type);
  if (severity) params.set('severity', severity);
  if (text) params.set('text', text);
  if (since) params.set('since', since);
  if (until) params.set('until', until);
  if (parsedSinceSeq.value !== undefined) params.set('sinceSequence', String(parsedSinceSeq.value));
  if (parsedThrough.value !== undefined) params.set('through', String(parsedThrough.value));
  if (order === 'desc') params.set('order', 'desc');

  const queryPath = `${apiPath(appId, 'sessions', sessionId, 'events')}?${params}`;
  let result;
  try {
    result = await hubGet(endpoint, queryPath, 15000);
  } catch (err) {
    return {
      ok: false,
      code: 'HUB_UNREACHABLE',
      message: err.message,
      exitCode: getExitCode('HUB_UNREACHABLE'),
    };
  }

  if (!result.body?.ok || !Array.isArray(result.body.events)) {
    const code = result.body?.error?.code || 'INTERNAL_ERROR';
    return {
      ok: false,
      code,
      message: result.body?.error?.message || 'Query events failed',
      exitCode: getExitCode(code),
    };
  }

  const events = full
    ? result.body.events
    : result.body.events.map(projectEventSummary);

  return {
    ok: true,
    contentTrust: 'untrusted',
    mode: full ? 'full' : 'summary',
    sessionId,
    count: events.length,
    ackThrough: result.body.ackThrough ?? null,
    nextSequence: result.body.nextSequence ?? null,
    hasMore: Boolean(result.body.hasMore),
    events,
    exitCode: 0,
  };
}

function formatEventTimeShort(timestamp, receivedAt) {
  if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
    try {
      return `${new Date(timestamp).toISOString().slice(11, 23)}Z`;
    } catch { /* fallback below */ }
  }
  if (typeof receivedAt === 'string' && receivedAt.length >= 23) {
    const suffix = receivedAt.endsWith('Z') ? 'Z' : '';
    return `${receivedAt.slice(11, 23)}${suffix}`;
  }
  return '--:--:--.---Z';
}

function formatEventsCompactText(result) {
  const header = `session=${result.sessionId} count=${result.count} hasMore=${result.hasMore} nextSequence=${result.nextSequence ?? 'none'} tz=UTC (entryId=${result.sessionId}:<seq>)`;
  if (!Array.isArray(result.events) || result.events.length === 0) {
    return `${header}\n(no matching events)`;
  }
  const lines = [header];
  for (const ev of result.events) {
    const ts = formatEventTimeShort(ev.timestamp, ev.receivedAt);
    const more = ev.hasDetail ? ' [+]' : '';
    lines.push(`#${ev.sequence} ${ts} [${ev.type}/${ev.severity}] ${ev.summary}${more}`);
  }
  return lines.join('\n');
}

module.exports = { eventsCommand, formatEventsCompactText };
