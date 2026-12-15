'use strict';

const { parseIsoInstant, isValidTimestampMs, toIsoInstant } = require('../protocol/time');
const { createResumeState, deriveResumeState, buildResumeArgs } = require('./diagnoseResumeToken');

const FIVE_MIN_MS = 5 * 60 * 1000;
const TEN_MIN_MS = 10 * 60 * 1000;
const FIFTEEN_MIN_MS = 15 * 60 * 1000;
const MAX_SELECTION = 20;
const MAX_FACET_VALUES = 8;
const MAX_EXAMPLES = 5;
const MAX_NEAREST = 3;
const MAX_DISPLAY_TOKEN = 64;
const DEVICE_KEYS = ['platform', 'osVersion', 'manufacturer', 'model', 'appVersion', 'buildNumber'];

const invalid = (message, field = 'time') => ({ ok: false, code: 'INVALID_ARGUMENT', message, field });
const toInvalidResult = (p) => ({
  kind: 'invalid',
  message: p.message,
  attempted: [{ field: p.field || 'time', message: p.message }],
});
const fact = (reasonCode, window, extra = {}) => ({
  kind: 'fact',
  reasonCode,
  window,
  candidates: [],
  facets: {},
  examples: [],
  attempted: [],
  ...extra,
});

function parseDiagnoseTime(options, nowMs) {
  if (options.at && (options.since || options.until)) return invalid('--at cannot be combined with --since/--until');
  if (Boolean(options.since) !== Boolean(options.until)) return invalid('--since and --until must be provided together');
  if (options.at) {
    const atMs = parseIsoInstant(options.at);
    if (atMs === null) return invalid('--at must be offset-bearing ISO-8601');
    const sinceMs = atMs - FIVE_MIN_MS;
    const untilMs = atMs + FIVE_MIN_MS;
    if (!isValidTimestampMs(sinceMs) || !isValidTimestampMs(untilMs)) {
      return invalid('--at window is outside the supported ISO time range');
    }
    return { ok: true, explicit: true, sinceMs, untilMs, source: 'at', timeBasis: 'event' };
  }
  if (options.since) {
    const sinceMs = parseIsoInstant(options.since);
    const untilMs = parseIsoInstant(options.until);
    if (sinceMs === null || untilMs === null || sinceMs > untilMs) return invalid('Invalid time range');
    return { ok: true, explicit: true, sinceMs, untilMs, source: 'range', timeBasis: 'event' };
  }
  return { ok: true, explicit: false, sinceMs: nowMs - TEN_MIN_MS, untilMs: nowMs, source: 'default', timeBasis: 'event' };
}

function tokenizeTargetMatch(text) {
  if (typeof text !== 'string') return [];
  return text.split(/[\s\p{P}\p{S}]+/u).map((s) => s.trim().toLocaleLowerCase()).filter(Boolean);
}

function validateTargetMatchInput(text) {
  if (typeof text !== 'string' || !text || text.length > 512) return invalid('invalid target match length', 'target-match');
  const tokens = tokenizeTargetMatch(text);
  if (!tokens.length || tokens.length > 32 || tokens.some((t) => t.length > 128)) {
    return invalid('target match tokens out of bounds', 'target-match');
  }
  return { ok: true, tokens, text };
}

function pickDisplayDeviceFields(device) {
  const src = device && typeof device === 'object' ? device : {};
  const out = {};
  for (const key of DEVICE_KEYS) {
    if (typeof src[key] === 'string' && src[key]) out[key] = src[key];
  }
  return out;
}

function escapeDisplayLabel(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/[\n\r\t]/g, ' ')
    .slice(0, 256);
}

function extractSessionMetaTokens(session) {
  if (!session || typeof session !== 'object') return [];
  const out = [];
  if (typeof session.note === 'string' && session.note) out.push(session.note);
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : null;
  if (meta) {
    if (meta.account && typeof meta.account === 'object') {
      if (typeof meta.account.id === 'string' && meta.account.id) out.push(meta.account.id);
      if (typeof meta.account.label === 'string' && meta.account.label) out.push(meta.account.label);
    }
    if (Array.isArray(meta.items)) {
      for (const item of meta.items) {
        if (!item || typeof item !== 'object') continue;
        if (typeof item.id === 'string' && item.id) out.push(item.id);
        if (typeof item.label === 'string' && item.label) out.push(item.label);
        if (typeof item.detail === 'string' && item.detail) out.push(item.detail);
      }
    }
    if (Array.isArray(meta.tags)) {
      for (const tag of meta.tags) {
        if (typeof tag === 'string' && tag) out.push(tag);
      }
    } else if (meta.tags && typeof meta.tags === 'object') {
      for (const [k, v] of Object.entries(meta.tags)) {
        if (typeof k === 'string' && k) out.push(k);
        if (typeof v === 'string' && v) out.push(v);
      }
    }
  }
  const channels = session.device && Array.isArray(session.device.logChannels) ? session.device.logChannels : [];
  for (const ch of channels) {
    if (!ch || typeof ch !== 'object') continue;
    if (typeof ch.id === 'string' && ch.id) out.push(ch.id);
    if (typeof ch.title === 'string' && ch.title) out.push(ch.title);
  }
  return out;
}

function getSessionAccountLabel(session) {
  const account = session?.meta?.account;
  if (!account || typeof account !== 'object') return null;
  if (typeof account.label === 'string' && account.label.trim()) return account.label.trim();
  if (typeof account.id === 'string' && account.id.trim()) return account.id.trim();
  return null;
}

function formatSessionMetaSuffix(session) {
  const parts = [];
  const account = getSessionAccountLabel(session);
  if (account) parts.push(account);
  const items = Array.isArray(session?.meta?.items) ? session.meta.items : [];
  const primaryItem = items.find((item) => item && item.active) || items[0];
  if (primaryItem && typeof primaryItem === 'object') {
    const itemText = [primaryItem.id, primaryItem.label]
      .filter((v) => typeof v === 'string' && v.trim())
      .join(' ');
    if (itemText) parts.push(itemText);
  }
  if (typeof session?.note === 'string' && session.note.trim()) {
    parts.push(session.note.trim().slice(0, 48));
  }
  return parts;
}

function makeFinalTargetCandidate({ endpoint, appId, session }, resumeState) {
  const selected = deriveResumeState(resumeState, {
    select: { hub: endpoint, appId, sessionId: session.sessionId },
  });
  if (!selected.ok) throw new Error(selected.message);
  const device = session.device || {};
  const labelParts = [device.model || device.platform || 'device', appId, ...formatSessionMetaSuffix(session)];
  const labelText = escapeDisplayLabel(labelParts.join(' / '));
  return {
    candidate: {
      control: {
        contentTrust: 'trusted-control',
        hub: endpoint,
        appId,
        sessionId: session.sessionId,
        sourceIp: session.sourceIp || null,
        connectionState: session.connectionState,
        syncState: session.syncState,
        lastSeenAt: session.lastSeenAt,
        resumeArgs: buildResumeArgs(selected.state),
      },
      observed: {
        contentTrust: 'untrusted-structured',
        eventTimeRange: session.observation?.eventTimeRange || null,
        receivedTimeRange: session.observation?.receivedTimeRange || null,
        matchedEventCount: Number(session.observation?.matchedEventCount) || 0,
      },
      device: { ...pickDisplayDeviceFields(device), contentTrust: 'untrusted' },
      label: { contentTrust: 'untrusted', text: labelText },
    },
    nextState: selected.state,
  };
}

const isTimeRelevant = (session) => Number(session.observation?.matchedEventCount) > 0;
const hasRetainedEvents = (session) => Boolean(
  session.observation?.eventTimeRange
  || session.observation?.receivedTimeRange
  || session.observation?.nearestEventTimestamp
  || isTimeRelevant(session),
);

function distanceToWindow(session, window) {
  const ts = session.observation?.nearestEventTimestamp ? parseIsoInstant(session.observation.nearestEventTimestamp) : null;
  if (ts == null) return Number.POSITIVE_INFINITY;
  if (ts < window.sinceMs) return window.sinceMs - ts;
  return ts > window.untilMs ? ts - window.untilMs : 0;
}

function rowMatchesTokens(row, tokens) {
  const d = row.session.device || {};
  const fields = [
    row.appId,
    d.platform,
    d.model,
    d.appVersion,
    d.osVersion,
    d.manufacturer,
    d.buildNumber,
    row.session.sourceIp,
    ...extractSessionMetaTokens(row.session),
  ]
    .filter((v) => typeof v === 'string' && v)
    .map((v) => v.toLocaleLowerCase());
  return tokens.every((t) => fields.some((f) => f.includes(t)));
}

function buildMatchAttempted(tokens, matchCount) {
  const display = tokens.slice(0, 8).map((t) => ({
    contentTrust: 'untrusted',
    text: t.slice(0, MAX_DISPLAY_TOKEN),
    truncated: t.length > MAX_DISPLAY_TOKEN,
  }));
  return [{
    tokens: display,
    matchCount,
    totalTokenCount: tokens.length,
    omittedTokenCount: tokens.length - display.length,
  }];
}

function buildCandidateSummary(candidates, rows = null) {
  const facetMaps = {};
  const add = (key, val) => {
    if (!val) return;
    if (!facetMaps[key]) facetMaps[key] = new Map();
    facetMaps[key].set(val, (facetMaps[key].get(val) || 0) + 1);
  };
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    add('app', c.control.appId);
    add('platform', c.device.platform);
    add('model', c.device.model);
    add('version', c.device.appVersion);
    add('sourceIp', c.control.sourceIp);
    const account = rows && rows[i] ? getSessionAccountLabel(rows[i].session) : null;
    if (account) add('account', account);
    const bucketMs = c.observed.eventTimeRange?.until ? parseIsoInstant(c.observed.eventTimeRange.until) : null;
    if (bucketMs != null) {
      const bucket = Math.floor(bucketMs / FIFTEEN_MIN_MS) * FIFTEEN_MIN_MS;
      add('eventBucket', toIsoInstant(bucket) || String(bucket));
    }
  }
  const facets = {};
  for (const [key, counts] of Object.entries(facetMaps)) {
    facets[key] = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
      .slice(0, MAX_FACET_VALUES)
      .map(([text, count]) => ({ contentTrust: 'untrusted', text: String(text).slice(0, 256), count }));
  }
  const examples = candidates
    .slice()
    .sort((a, b) => String(b.control.lastSeenAt).localeCompare(String(a.control.lastSeenAt)))
    .slice(0, MAX_EXAMPLES);
  return { facets, examples };
}

function deriveSelectedWindow(session, time, nowMs) {
  if (time.explicit) {
    const range = session.observation?.eventTimeRange;
    const eventSince = range ? parseIsoInstant(range.since) : null;
    const eventUntil = range ? parseIsoInstant(range.until) : null;
    if (isTimeRelevant(session) && eventSince != null && eventUntil != null) {
      const sinceMs = Math.max(time.sinceMs, eventSince);
      const untilMs = Math.min(time.untilMs, eventUntil);
      if (sinceMs <= untilMs) return { sinceMs, untilMs, timeBasis: 'event', source: 'intersection' };
    }
    return { sinceMs: time.sinceMs, untilMs: time.untilMs, timeBasis: 'event', source: time.source };
  }
  if (session.connectionState === 'stale') {
    const untilMs = session.observation?.eventTimeRange?.until
      ? parseIsoInstant(session.observation.eventTimeRange.until)
      : nowMs;
    const bound = untilMs == null ? nowMs : untilMs;
    return { sinceMs: bound - TEN_MIN_MS, untilMs: bound, timeBasis: 'event', source: 'stale-default' };
  }
  return { sinceMs: nowMs - TEN_MIN_MS, untilMs: nowMs, timeBasis: 'event', source: 'active-default' };
}

function effectiveTimeOptions(options, state) {
  if (options.at || options.since || options.until) return options;
  if (state?.time?.kind === 'at') return { ...options, at: state.time.at };
  if (state?.time?.kind === 'range') return { ...options, since: state.time.since, until: state.time.until };
  return options;
}

function collectRows(hubs) {
  const rows = [];
  for (const hub of hubs || []) {
    for (const app of hub.apps || []) {
      const sessions = app.sessions || [];
      if (!sessions.length) rows.push({ hub: hub.endpoint, appId: app.appId, session: null });
      for (const session of sessions) rows.push({ hub: hub.endpoint, appId: app.appId, session });
    }
  }
  return rows;
}

function finalizeCandidates(rows, resumeState, time, nowMs) {
  const built = rows.map((row) => ({
    ...makeFinalTargetCandidate({ endpoint: row.hub, appId: row.appId, session: row.session }, resumeState),
    row,
  }));
  if (built.length === 1) {
    const only = built[0];
    return {
      kind: 'selected',
      target: only.candidate,
      window: deriveSelectedWindow(only.row.session, time, nowMs),
      nextState: only.nextState,
    };
  }
  const candidates = built.map((item) => item.candidate);
  if (built.length <= MAX_SELECTION) {
    return { kind: 'selection', candidates, total: built.length };
  }
  const summary = buildCandidateSummary(candidates, rows);
  return fact('candidate_budget_exceeded', time, { candidates, facets: summary.facets, examples: summary.examples });
}

function resolveDiagnoseTarget({ hubs, options = {}, resumeState, nowMs }) {
  const state = resumeState || createResumeState(options);
  const timeParse = parseDiagnoseTime(effectiveTimeOptions(options, state), nowMs);
  if (!timeParse.ok) return toInvalidResult(timeParse);

  const explicitHub = state.selected.hub || options.hub || state.discovery.explicitHub || null;
  const explicitApp = state.selected.appId || options.appId || state.discovery.appId || null;
  const explicitSession = state.sessionReleasedForCapture
    ? (state.selected.sessionId || null)
    : (state.selected.sessionId || options.session || state.discovery.sessionId || null);
  const allowStale = Boolean(options.allowStale || options.preferStale || state.stale.allow || state.stale.prefer);
  const preferStale = Boolean(options.preferStale || state.stale.prefer);
  const targetMatchText = options.targetMatch || state.targetMatch || null;
  const confirmTargetUsed = Boolean(state.targetConfirmationUsed);

  let rows = collectRows(hubs);
  if (explicitHub) rows = rows.filter((r) => r.hub === explicitHub);
  if (explicitApp) rows = rows.filter((r) => r.appId === explicitApp);
  if (!rows.length) return fact('no_app', timeParse);

  const sessionRows = rows.filter((r) => r.session);
  if (!sessionRows.length) return fact('no_session', timeParse);
  if (explicitSession) {
    rows = sessionRows.filter((r) => r.session.sessionId === explicitSession);
    if (!rows.length) return fact('no_session', timeParse);
  } else {
    rows = sessionRows;
  }

  let targetMatchValidated = null;
  if (targetMatchText && !explicitSession) {
    const validated = validateTargetMatchInput(targetMatchText);
    if (!validated.ok) return toInvalidResult(validated);
    targetMatchValidated = validated;
    const matched = rows.filter((r) => rowMatchesTokens(r, validated.tokens));
    if (matched.length === 0) {
      return {
        kind: 'terminal',
        code: 'TARGET_AMBIGUOUS',
        message: 'Target match did not identify a unique Session',
        attempted: buildMatchAttempted(validated.tokens, 0),
      };
    }
    rows = matched;
  }

  if (new Set(rows.map((r) => `${r.hub}\0${r.appId}`)).size > 1) {
    if (timeParse.explicit) {
      const relevantHubs = new Set(rows.filter((r) => isTimeRelevant(r.session)).map((r) => r.hub));
      if (relevantHubs.size >= 1) rows = rows.filter((r) => relevantHubs.has(r.hub));
    } else {
      const activeHubs = new Set(rows.filter((r) => r.session.connectionState === 'active').map((r) => r.hub));
      if (activeHubs.size === 1) rows = rows.filter((r) => activeHubs.has(r.hub));
    }
  }

  if (timeParse.explicit && !explicitSession) {
    const relevant = rows.filter((r) => isTimeRelevant(r.session));
    if (relevant.length) {
      rows = relevant;
    } else if (rows.every((r) => !hasRetainedEvents(r.session))) {
      return fact('empty_session', timeParse);
    } else {
      const candidates = rows
        .slice()
        .sort((a, b) => distanceToWindow(a.session, timeParse) - distanceToWindow(b.session, timeParse))
        .slice(0, MAX_NEAREST)
        .map((r) => makeFinalTargetCandidate({ endpoint: r.hub, appId: r.appId, session: r.session }, state).candidate);
      return fact('no_time_overlap', timeParse, {
        candidates,
        attempted: [{
          window: { since: toIsoInstant(timeParse.sinceMs), until: toIsoInstant(timeParse.untilMs) },
          candidateCount: rows.length,
        }],
      });
    }
  }

  if (!timeParse.explicit) {
    const staleRows = rows.filter((r) => r.session.connectionState === 'stale');
    const activeRows = rows.filter((r) => r.session.connectionState === 'active');
    if (preferStale) {
      rows = staleRows.length ? staleRows : activeRows;
    } else if (activeRows.length) {
      rows = activeRows;
    } else if (staleRows.length) {
      if (!allowStale) return fact('only_stale', timeParse);
      rows = staleRows;
    }
  }

  if (rows.length === 1 && !timeParse.explicit) {
    const s = rows[0].session;
    const empty = explicitSession ? !isTimeRelevant(s) : (!hasRetainedEvents(s) || !isTimeRelevant(s));
    if (empty) return fact(s.syncState === 'paused' ? 'paused_empty' : 'empty_session', timeParse);
  }

  if (targetMatchValidated && confirmTargetUsed && rows.length > MAX_SELECTION) {
    return {
      kind: 'terminal',
      code: 'TARGET_AMBIGUOUS',
      message: 'Target match did not identify a unique Session',
      attempted: buildMatchAttempted(targetMatchValidated.tokens, rows.length),
    };
  }

  return finalizeCandidates(rows, state, timeParse, nowMs);
}

module.exports = {
  parseDiagnoseTime,
  tokenizeTargetMatch,
  makeFinalTargetCandidate,
  resolveDiagnoseTarget,
  buildCandidateSummary,
  pickDisplayDeviceFields,
  escapeDisplayLabel,
};
