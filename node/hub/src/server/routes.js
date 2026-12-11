'use strict';

const {
  PROTOCOL_VERSION, CANONICAL_VERSION, API_PREFIX,
  HUB_NAME, HUB_VERSION, MAX_BATCH_EVENTS, MAX_BATCH_BYTES,
  MAX_STORAGE_BYTES, CONTEXT_DEFAULT_WINDOW_MS,
} = require('../protocol/constants');
const { createErrorResponse, getHttpStatus } = require('../protocol/errors');
const {
  isValidAppId, isValidSessionId, validateDeviceMetadata, normalizeSessionMeta,
  isValidEventType, isValidSequence, utf8ByteLength,
} = require('../protocol/validation');
const { sendJson, readJsonBody, sendError, getSourceIp } = require('./httpUtils');
const { parseIsoInstant, toIsoInstant } = require('../protocol/time');

function parseTimeBasis(url, fallback = 'received') {
  const value = url.searchParams.get('timeBasis') || fallback;
  return value === 'event' || value === 'received' ? value : null;
}

function parseOptionalIso(url, name) {
  const raw = url.searchParams.get(name);
  if (raw == null || raw === '') {
    return { ok: true, value: null, raw: null };
  }
  const parsed = parseIsoInstant(raw);
  if (parsed == null) {
    return { ok: false, field: name };
  }
  return { ok: true, value: parsed, raw };
}

function handleHealth(req, res) {
  sendJson(res, 200, { ok: true, name: HUB_NAME, version: HUB_VERSION });
}

function handleReady(req, res, hub) {
  if (!hub.isReady()) {
    return sendError(res, 'HUB_NOT_READY', 'Hub is initializing');
  }
  const info = hub.getHubInfo();
  const usage = hub.getStorageUsage();
  sendJson(res, 200, {
    ok: true,
    name: HUB_NAME,
    version: HUB_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    canonicalVersion: CANONICAL_VERSION,
    advertiseUrl: info.advertiseUrl,
    uptime: process.uptime(),
    serverTime: new Date().toISOString(),
    storageUsageBytes: usage,
    storageFull: hub.isStorageFull(),
    storage: { usedBytes: usage, limitBytes: MAX_STORAGE_BYTES },
    apps: hub.listAppIds(),
  });
}

async function handleSessionOpen(req, res, hub, appId) {
  if (!isValidAppId(appId)) {
    return sendError(res, 'INVALID_ARGUMENT', `Invalid appId: ${appId}`);
  }

  const body = await readJsonBody(req);
  if (!body) return sendError(res, 'INVALID_ARGUMENT', 'Request body required');

  if (body.protocolVersion !== PROTOCOL_VERSION) {
    return sendError(res, 'PROTOCOL_MISMATCH',
      `Expected protocol version ${PROTOCOL_VERSION}, got ${body.protocolVersion}`,
      {}, 'Upgrade the App or Hub to a matching version.');
  }
  if (body.canonicalVersion !== CANONICAL_VERSION) {
    return sendError(res, 'PROTOCOL_MISMATCH',
      `Expected canonical version ${CANONICAL_VERSION}, got ${body.canonicalVersion}`);
  }

  if (!isValidSessionId(body.sessionId)) {
    return sendError(res, 'INVALID_ARGUMENT', 'Invalid sessionId');
  }

  const deviceError = validateDeviceMetadata(body.device);
  if (deviceError) {
    return sendError(res, 'INVALID_ARGUMENT', deviceError);
  }

  if (body.clientAckThrough != null && body.clientAckThrough !== 0 && !isValidSequence(body.clientAckThrough)) {
    return sendError(res, 'INVALID_ARGUMENT', 'Invalid clientAckThrough');
  }

  const sourceIp = getSourceIp(req);
  const result = await hub.openSession(appId, body.sessionId, {
    device: body.device,
    startedAt: body.startedAt,
    clientAckThrough: body.clientAckThrough || 0,
  }, sourceIp);

  if (!result.ok) {
    const status = getHttpStatus(result.code);
    return sendJson(res, status || 409, createErrorResponse(result.code, result.message));
  }

  const httpStatus = result.isResume ? 200 : 201;
  sendJson(res, httpStatus, {
    ok: true,
    protocolVersion: PROTOCOL_VERSION,
    canonicalVersion: CANONICAL_VERSION,
    sessionId: result.sessionId,
    deviceId: result.deviceId,
    ackThrough: result.ackThrough,
    expectedSequence: result.expectedSequence,
    rejected: result.rejected,
    serverTime: new Date().toISOString(),
  });
}

async function handleEvents(req, res, hub, appId, sessionId) {
  if (!isValidAppId(appId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid appId');
  if (!isValidSessionId(sessionId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid sessionId');

  const session = hub.getSession(sessionId);
  if (!session) return sendError(res, 'NO_SESSION', 'Session not found');

  const info = session.getSessionInfo();
  if (info.appId !== appId) return sendError(res, 'INVALID_ARGUMENT', 'Session does not belong to this appId');

  const body = await readJsonBody(req, MAX_BATCH_BYTES);
  if (!body) return sendError(res, 'INVALID_ARGUMENT', 'Request body required');
  if (!Array.isArray(body.events) || body.events.length === 0) {
    return sendError(res, 'INVALID_ARGUMENT', 'events array required');
  }
  if (body.events.length > MAX_BATCH_EVENTS) {
    return sendError(res, 'INVALID_ARGUMENT', `Batch exceeds ${MAX_BATCH_EVENTS} event limit`);
  }

  if (!isValidSequence(body.firstSequence) || body.events.some((event, i) =>
    !isValidSequence(event?.sequence) || event.sequence !== body.firstSequence + i)) {
    return sendError(res, 'INVALID_ARGUMENT', 'Batch must have contiguous safe integer sequences');
  }

  const result = hub.appendEvents(session, body.firstSequence, body.events);

  if (!result.ok) {
    const status = getHttpStatus(result.code);
    return sendJson(res, status || 409, createErrorResponse(result.code, result.message, {
      expectedSequence: result.expectedSequence,
    }));
  }

  sendJson(res, 200, {
    ok: true,
    ackThrough: result.ackThrough,
    expectedSequence: result.expectedSequence,
    rejected: result.rejected,
  });
}

async function handleSessionDetails(req, res, hub, appId, sessionId) {
  if (!isValidAppId(appId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid appId');
  if (!isValidSessionId(sessionId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid sessionId');
  const session = hub.getSession(sessionId);
  if (!session) return sendError(res, 'NO_SESSION', 'Session not found');
  const info = session.getSessionInfo();
  if (info.appId !== appId) return sendError(res, 'INVALID_ARGUMENT', 'Session does not belong to this appId');
  if (req.method === 'GET') return sendJson(res, 200, { ok: true, session: info });

  const body = await readJsonBody(req, 8192);
  const hasNote = !!body && Object.hasOwn(body, 'note');
  const hasMeta = !!body && Object.hasOwn(body, 'meta');
  if (!hasNote && !hasMeta) {
    return sendError(res, 'INVALID_ARGUMENT', 'Request body must include note or meta');
  }
  if (hasNote && typeof body.note === 'string' && utf8ByteLength(body.note) > 2048) {
    return sendError(res, 'PAYLOAD_TOO_LARGE', 'Request body too large');
  }
  const validatedMeta = hasMeta ? normalizeSessionMeta(body.meta) : null;
  if (validatedMeta && !validatedMeta.ok) return sendError(res, 'INVALID_ARGUMENT', validatedMeta.message);
  const payload = { ok: true, sessionId };
  if (hasNote) {
    const noteResult = hub.setSessionNote(session, body.note);
    if (!noteResult.ok) return sendError(res, noteResult.code, noteResult.message);
    payload.note = noteResult.note;
  }
  if (hasMeta) {
    const metaResult = hub.setSessionMeta(session, validatedMeta.meta);
    if (!metaResult.ok) return sendError(res, metaResult.code, metaResult.message);
    payload.meta = metaResult.meta;
  }
  return sendJson(res, 200, payload);
}

async function handleHeartbeat(req, res, hub, appId, sessionId) {
  if (!isValidAppId(appId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid appId');
  if (!isValidSessionId(sessionId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid sessionId');

  const session = hub.getSession(sessionId);
  if (!session) return sendError(res, 'NO_SESSION', 'Session not found');

  const body = await readJsonBody(req);
  const result = await session.heartbeat(body?.syncState, body?.clientAckThrough);
  if (!result.ok) {
    const status = getHttpStatus(result.code);
    return sendJson(res, status || 409, createErrorResponse(result.code));
  }

  sendJson(res, 200, { ok: true, ...result });
}

function handleSessionsList(req, res, hub, appId) {
  if (!isValidAppId(appId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid appId');

  const url = new URL(req.url || '/', 'http://localhost');
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10), 50);
  const order = url.searchParams.get('order') || 'activity';
  const cursor = url.searchParams.get('cursor');
  const includeEventSummary = url.searchParams.get('includeEventSummary') === '1';
  const timeBasis = parseTimeBasis(url, 'event');
  if (includeEventSummary && !timeBasis) {
    return sendError(res, 'INVALID_ARGUMENT', 'Invalid timeBasis');
  }
  const since = parseOptionalIso(url, 'since');
  const until = parseOptionalIso(url, 'until');
  if (!since.ok || !until.ok) {
    return sendError(res, 'INVALID_ARGUMENT', 'Invalid since/until');
  }
  if (since.value != null && until.value != null && since.value > until.value) {
    return sendError(res, 'INVALID_ARGUMENT', 'since must be <= until');
  }

  let eventWindow = null;
  if (includeEventSummary) {
    eventWindow = {
      sinceMs: since.value ?? (until.value ?? Date.now()) - CONTEXT_DEFAULT_WINDOW_MS,
      untilMs: until.value ?? Date.now(),
      timeBasis: timeBasis || 'event',
    };
  }

  try {
    const result = hub.listSessions(appId, {
      limit,
      cursor,
      order,
      eventWindow,
    });
    sendJson(res, 200, {
      ok: true,
      ...result,
    });
  } catch (err) {
    if (err && err.code === 'CURSOR_INVALID') {
      return sendError(res, 'CURSOR_INVALID', err.message || 'Invalid session cursor');
    }
    throw err;
  }
}

function parseThroughSequence(url, defaultThrough) {
  const throughParam = url.searchParams.get('through');
  if (!throughParam) return defaultThrough;
  const asNumber = Number(throughParam);
  if (Number.isSafeInteger(asNumber) && asNumber >= 0) return asNumber;
  return defaultThrough;
}

function handleContext(req, res, hub, appId, sessionId) {
  if (!isValidAppId(appId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid appId');
  if (!isValidSessionId(sessionId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid sessionId');

  const session = hub.getSession(sessionId);
  if (!session) return sendError(res, 'NO_SESSION', 'Session not found');

  const info = session.getSessionInfo();
  if (info.appId !== appId) return sendError(res, 'INVALID_ARGUMENT', 'Session does not belong to this appId');

  const url = new URL(req.url || '/', 'http://localhost');
  const timeBasis = parseTimeBasis(url, 'received');
  if (!timeBasis) {
    return sendError(res, 'INVALID_ARGUMENT', 'Invalid timeBasis');
  }
  const since = parseOptionalIso(url, 'since');
  const until = parseOptionalIso(url, 'until');
  if (!since.ok || !until.ok) {
    return sendError(res, 'INVALID_ARGUMENT', 'Invalid since/until');
  }
  if (since.value != null && until.value != null && since.value > until.value) {
    return sendError(res, 'INVALID_ARGUMENT', 'since must be <= until');
  }

  const throughSequence = parseThroughSequence(url, info.ackThrough);
  const capturedAt = new Date().toISOString();
  const capturedAtMs = new Date(capturedAt).getTime();
  const windowMs = CONTEXT_DEFAULT_WINDOW_MS;
  const untilMs = until.value ?? capturedAtMs;
  const sinceMs = since.value ?? untilMs - windowMs;

  const selected = session.selectContext({
    sinceMs,
    untilMs,
    timeBasis,
    throughSequence,
    maxEvents: 200,
    errorLimit: 50,
    adjacent: 3,
  });

  sendJson(res, 200, {
    ok: true,
    sessionId,
    device: info.device,
    connectionState: info.connectionState,
    syncState: info.syncState,
    truncated: info.truncated,
    throughSequence,
    capturedAt,
    window: {
      since: toIsoInstant(sinceMs) || new Date(sinceMs).toISOString(),
      until: toIsoInstant(untilMs) || new Date(untilMs).toISOString(),
      timeBasis,
    },
    events: selected.events,
    ranges: selected.completeness.ranges,
    completeness: {
      matched: selected.completeness.matched,
      selected: selected.completeness.selected,
      omitted: selected.completeness.omitted,
      previewed: selected.completeness.previewed,
      observedTypes: selected.completeness.observedTypes,
      totalByType: selected.completeness.totalByType,
      syncState: selected.completeness.syncState,
      connectionState: selected.completeness.connectionState,
      warnings: selected.completeness.warnings,
    },
    selection: {
      total: selected.completeness.matched,
      selected: selected.completeness.selected,
      omitted: selected.completeness.omitted,
      byType: selected.selectedByType,
      totalByType: selected.completeness.totalByType,
    },
  });
}

function handleInspect(req, res, hub, appId, sessionId, entryId) {
  if (!isValidAppId(appId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid appId');
  if (!isValidSessionId(sessionId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid sessionId');

  const parts = entryId.split(':');
  if (parts.length !== 2) return sendError(res, 'INVALID_ARGUMENT', 'Invalid entryId format');
  const entrySessionId = parts[0];
  const sequence = parseInt(parts[1], 10);
  if (entrySessionId !== sessionId) {
    return sendError(res, 'INVALID_ARGUMENT', 'entryId session does not match path session');
  }
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    return sendError(res, 'INVALID_ARGUMENT', 'Invalid sequence in entryId');
  }

  const session = hub.getSession(sessionId);
  if (!session) return sendError(res, 'NO_SESSION', 'Session not found');

  const event = session.getEvent(sequence);
  if (!event) return sendError(res, 'ENTRY_NOT_FOUND', 'Entry not found');

  sendJson(res, 200, {
    ok: true,
    contentTrust: 'untrusted',
    event,
  });
}

function parseSinceSequence(url, headers) {
  const fromHeader = headers && headers['last-event-id'];
  const fromQuery = url.searchParams.get('sinceSequence') || url.searchParams.get('cursor');
  const raw = fromHeader || fromQuery;
  if (raw == null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function handleQueryEvents(req, res, hub, appId, sessionId) {
  if (!isValidAppId(appId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid appId');
  if (!isValidSessionId(sessionId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid sessionId');

  const session = hub.getSession(sessionId);
  if (!session) return sendError(res, 'NO_SESSION', 'Session not found');

  const info = session.getSessionInfo();
  if (info.appId !== appId) return sendError(res, 'INVALID_ARGUMENT', 'Session does not belong to this appId');

  const url = new URL(req.url || '/', 'http://localhost');
  const fromSequence = parseSinceSequence(url, req.headers);
  const type = url.searchParams.get('type');
  const order = url.searchParams.get('order');
  const hasCursor = fromSequence !== undefined || url.searchParams.has('sinceSequence') || url.searchParams.has('cursor');
  const window = url.searchParams.get('window');
  const ordinaryWindow = window === 'ordinary';
  if (window && !ordinaryWindow) {
    return sendError(res, 'INVALID_ARGUMENT', 'Invalid window');
  }
  if (order !== null && (order !== 'desc' || !isValidEventType(type) || url.searchParams.getAll('type').length !== 1 || hasCursor)) {
    return sendError(res, 'INVALID_ARGUMENT', 'order=desc requires one event type and no sequence cursor');
  }
  if (ordinaryWindow && (url.searchParams.has('type') || order || hasCursor)) {
    return sendError(res, 'INVALID_ARGUMENT', 'window=ordinary cannot be combined with type, order, or a sequence cursor');
  }
  const timeBasis = parseTimeBasis(url, 'received');
  if (!timeBasis) {
    return sendError(res, 'INVALID_ARGUMENT', 'Invalid timeBasis');
  }
  const since = parseOptionalIso(url, 'since');
  const until = parseOptionalIso(url, 'until');
  if (!since.ok || !until.ok) {
    return sendError(res, 'INVALID_ARGUMENT', 'Invalid since/until');
  }
  if (since.value != null && until.value != null && since.value > until.value) {
    return sendError(res, 'INVALID_ARGUMENT', 'since must be <= until');
  }

  const result = session.queryEvents({
    since: url.searchParams.get('since'),
    until: url.searchParams.get('until'),
    type,
    order,
    ordinaryWindow,
    severity: url.searchParams.get('severity'),
    text: url.searchParams.get('text'),
    limit: parseInt(url.searchParams.get('limit') || '200', 10),
    cursor: fromSequence,
    through: parseThroughSequence(url, info.ackThrough),
    timeBasis,
  });

  sendJson(res, 200, {
    ok: true,
    events: result.events,
    ackThrough: info.ackThrough,
    nextSequence: result.nextSequence ?? null,
    hasMore: result.hasMore,
  });
}

function handleStream(req, res, hub, appId, sessionId, streams) {
  if (!isValidAppId(appId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid appId');
  if (!isValidSessionId(sessionId)) return sendError(res, 'INVALID_ARGUMENT', 'Invalid sessionId');

  const session = hub.getSession(sessionId);
  if (!session) return sendError(res, 'NO_SESSION', 'Session not found');
  if (session.getSessionInfo().appId !== appId) {
    return sendError(res, 'INVALID_ARGUMENT', 'Session does not belong to this appId');
  }

  const url = new URL(req.url || '/', 'http://localhost');
  let cursor = parseSinceSequence(url, req.headers) ?? 0;
  let blocked;
  let scheduled;
  let closed = false;
  const maxPageBytes = 128 * 1024;

  function cleanup() {
    if (closed) return;
    closed = true;
    clearTimeout(blocked);
    clearImmediate(scheduled);
    clearInterval(keepalive);
    removeListener();
    streams.delete(destroy);
    res.removeListener('drain', drain);
  }

  function destroy() {
    cleanup();
    res.destroy();
  }

  function schedule() {
    if (closed || blocked || scheduled) return;
    scheduled = setImmediate(pump);
  }

  function drain() {
    clearTimeout(blocked);
    blocked = undefined;
    schedule();
  }

  function write(chunk) {
    if (!res.write(chunk)) blocked = setTimeout(destroy, 5000);
  }

  function pump() {
    scheduled = undefined;
    if (closed || blocked || cursor >= session.getSessionInfo().ackThrough) return;
    try {
      const rows = session.streamRows(cursor, maxPageBytes - 64);
      if (!rows.length) return destroy();
      cursor = rows.at(-1).sequence;
      write('id: ' + cursor + '\nevent: events\ndata: [' + rows.map(row => row.data_json).join(',') + ']\n\n');
      if (cursor < session.getSessionInfo().ackThrough) schedule();
    } catch (error) {
      console.error(error);
      destroy();
    }
  }

  const removeListener = session.addListener(purged => purged ? destroy() : schedule());
  const keepalive = setInterval(() => {
    if (!blocked && !scheduled) write(':keepalive\n\n');
  }, 30000);
  streams.add(destroy);
  res.on('drain', drain);
  res.once('close', cleanup);
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    'connection': 'keep-alive',
  });
  res.flushHeaders();
  schedule();
}

module.exports = {
  handleHealth, handleReady,
  handleSessionOpen, handleEvents, handleSessionDetails, handleHeartbeat,
  handleSessionsList, handleContext, handleInspect,
  handleQueryEvents, handleStream,
  API_PREFIX,
};
