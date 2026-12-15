'use strict';

const { ACTION_DEFS, CAPTURE_STEPS, CAPTURE_OUTCOMES } = require('./diagnoseResultSchema');
const { parseIsoInstant, toIsoInstant, isValidTimestampMs } = require('../protocol/time');

const TOKEN_VERSION = 1;
const PREFIX = Object.freeze(['npx', '--no-install', 'debug-toolkit', 'diagnose']);
const ACTION_NAMES = Object.freeze(Object.keys(ACTION_DEFS));
const EMPTY_ATTEMPTS = Object.freeze({
  LOCAL_HUB_NOT_RUNNING: 0,
  CAPTURE_LOGS: 0,
  ALLOW_STALE: 0,
  CONFIRM_TIME: 0,
  CONFIRM_TARGET: 0,
  CONNECT_HUB: 0,
});

const FIVE_MIN_MS = 5 * 60 * 1000;
const ALLOWED_STATE_KEYS = Object.freeze([
  'version', 'discovery', 'time', 'stale', 'selected', 'targetMatch',
  'targetConfirmationUsed', 'sessionReleasedForCapture', 'attempts', 'capture',
]);

const fail = (message, code = 'INVALID_ARGUMENT') => ({ ok: false, code, message });
const ok = (state) => ({ ok: true, state });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function normalizeHub(value, fieldName) {
  if (value == null) return { ok: true, value: null };
  if (typeof value !== 'string' || !value || value.length > 512) return fail(`${fieldName} must be a bounded Hub URL`);
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fail(`${fieldName} must use http or https`);
    return { ok: true, value: value.endsWith('/') ? value.slice(0, -1) : value };
  } catch {
    return fail(`${fieldName} must be an absolute URL`);
  }
}

function normalizeId(value, fieldName) {
  if (value == null || value === '') return { ok: true, value: null };
  if (typeof value !== 'string' || value.length > 256) return fail(`${fieldName} invalid`);
  return { ok: true, value };
}

function validateTargetMatch(text) {
  if (typeof text !== 'string' || !text || text.length > 512) return fail('invalid target match length');
  const tokens = text.split(/[\s\p{P}\p{S}]+/u).map((s) => s.trim().toLocaleLowerCase()).filter(Boolean);
  if (!tokens.length || tokens.length > 32 || tokens.some((t) => t.length > 128)) {
    return fail('target match tokens out of bounds');
  }
  return { ok: true, value: text, tokens };
}

function effectiveWindowMs(time) {
  if (!time || time.kind === 'none') return null;
  if (time.kind === 'at') {
    const at = parseIsoInstant(time.at);
    return at == null ? null : { sinceMs: at - FIVE_MIN_MS, untilMs: at + FIVE_MIN_MS, durationMs: 2 * FIVE_MIN_MS };
  }
  if (time.kind === 'range') {
    const sinceMs = parseIsoInstant(time.since);
    const untilMs = parseIsoInstant(time.until);
    return sinceMs == null || untilMs == null || sinceMs > untilMs
      ? null
      : { sinceMs, untilMs, durationMs: untilMs - sinceMs };
  }
  return null;
}

const isSubsetWindow = (inner, outer) => inner.sinceMs >= outer.sinceMs && inner.untilMs <= outer.untilMs;

function parseTimeFromOptions(options) {
  if (options.at) {
    if (options.since || options.until) return fail('at and since/until are mutually exclusive');
    if (parseIsoInstant(options.at) == null) return fail('at must be a strict offset-bearing ISO instant');
    return { ok: true, time: { kind: 'at', at: options.at, confirmationUsed: false } };
  }
  if (options.since || options.until) {
    if (!options.since || !options.until) return fail('since and until must both be provided');
    const sinceMs = parseIsoInstant(options.since);
    const untilMs = parseIsoInstant(options.until);
    if (sinceMs == null || untilMs == null || sinceMs > untilMs) return fail('invalid since/until ISO range');
    return { ok: true, time: { kind: 'range', since: options.since, until: options.until, confirmationUsed: false } };
  }
  return { ok: true, time: null };
}

function createResumeState(options = {}) {
  const time = options.at
    ? { kind: 'at', at: options.at, confirmationUsed: false }
    : options.since && options.until
      ? { kind: 'range', since: options.since, until: options.until, confirmationUsed: false }
      : { kind: 'none', confirmationUsed: false };
  return {
    version: TOKEN_VERSION,
    discovery: {
      explicitHub: options.hub || null,
      projectEndpoint: options.endpoint || null,
      appId: options.appId || null,
      sessionId: options.session || null,
    },
    time,
    stale: {
      allow: Boolean(options.allowStale || options.preferStale),
      prefer: Boolean(options.preferStale),
    },
    selected: { hub: null, appId: null, sessionId: null },
    targetMatch: options.targetMatch || null,
    targetConfirmationUsed: false,
    sessionReleasedForCapture: false,
    attempts: { ...EMPTY_ATTEMPTS },
    capture: { completed: [] },
  };
}

function validateResumeState(state) {
  if (!isObj(state) || state.version !== TOKEN_VERSION) return fail('invalid resume state version');
  const keys = Object.keys(state);
  if (keys.length !== ALLOWED_STATE_KEYS.length || !ALLOWED_STATE_KEYS.every((k) => Object.prototype.hasOwnProperty.call(state, k))) {
    return fail('resume state keys invalid');
  }
  if (!isObj(state.discovery) || !isObj(state.time) || !isObj(state.stale)
    || !isObj(state.selected) || !isObj(state.attempts) || !isObj(state.capture)
    || !Array.isArray(state.capture.completed)) {
    return fail('resume state nested shape invalid');
  }
  for (const f of ['explicitHub', 'projectEndpoint']) {
    const r = normalizeHub(state.discovery[f], `discovery.${f}`);
    if (!r.ok) return r;
  }
  for (const f of ['appId', 'sessionId']) {
    const r = normalizeId(state.discovery[f], `discovery.${f}`);
    if (!r.ok) return r;
  }
  const sh = normalizeHub(state.selected.hub, 'selected.hub');
  if (!sh.ok) return sh;
  for (const f of ['appId', 'sessionId']) {
    const r = normalizeId(state.selected[f], `selected.${f}`);
    if (!r.ok) return r;
  }
  if (typeof state.stale.allow !== 'boolean' || typeof state.stale.prefer !== 'boolean'
    || typeof state.targetConfirmationUsed !== 'boolean' || typeof state.sessionReleasedForCapture !== 'boolean') {
    return fail('resume state flags must be boolean');
  }
  if (state.time.kind === 'none') {
    if (typeof state.time.confirmationUsed !== 'boolean') return fail('time.confirmationUsed must be boolean');
  } else if (effectiveWindowMs(state.time) == null) {
    return fail('time window invalid');
  }
  if (Object.keys(state.attempts).length !== ACTION_NAMES.length
    || !ACTION_NAMES.every((n) => Number.isInteger(state.attempts[n]) && state.attempts[n] >= 0)) {
    return fail('attempts map invalid');
  }
  if (state.targetMatch != null) {
    const m = validateTargetMatch(state.targetMatch);
    if (!m.ok) return m;
  }
  const seenSteps = new Set();
  for (const item of state.capture.completed) {
    if (!isObj(item) || !CAPTURE_STEPS.includes(item.step) || !CAPTURE_OUTCOMES.includes(item.outcome) || seenSteps.has(item.step)) {
      return fail('capture.completed invalid');
    }
    seenSteps.add(item.step);
  }
  return ok(state);
}

function encodeResumeToken(state) {
  const v = validateResumeState(state);
  if (!v.ok) throw new Error(v.message);
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
}

function decodeResumeToken(token) {
  if (typeof token !== 'string' || !token || !/^[A-Za-z0-9_-]+$/.test(token)) {
    return fail('resume token format invalid');
  }
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    return validateResumeState(parsed);
  } catch {
    return fail('resume token payload is not JSON');
  }
}

function buildResumeArgs(state, { omitTime = false } = {}) {
  const token = encodeResumeToken(state);
  const args = [...PREFIX];
  const hub = state.selected.hub || state.discovery.explicitHub;
  const endpoint = state.selected.hub ? null : state.discovery.projectEndpoint;
  const appId = state.selected.appId || state.discovery.appId;
  const sessionId = state.sessionReleasedForCapture
    ? state.selected.sessionId
    : (state.selected.sessionId || state.discovery.sessionId);

  if (hub) args.push('--hub', hub);
  if (endpoint) args.push('--endpoint', endpoint);
  if (appId) args.push('--app-id', appId);
  if (sessionId) args.push('--session', sessionId);
  if (!omitTime) {
    if (state.time.kind === 'at') args.push('--at', state.time.at);
    else if (state.time.kind === 'range') args.push('--since', state.time.since, '--until', state.time.until);
  }
  if (state.stale.prefer) args.push('--prefer-stale');
  else if (state.stale.allow) args.push('--allow-stale');
  args.push('--resume-token', token);
  return args;
}

function deriveResumeState(previous, transition = {}) {
  const base = validateResumeState(previous);
  if (!base.ok) return base;
  const next = structuredClone(previous);

  if (transition.select) {
    const hub = normalizeHub(transition.select.hub, 'select.hub');
    const appId = normalizeId(transition.select.appId, 'select.appId');
    const sessionId = normalizeId(transition.select.sessionId, 'select.sessionId');
    if (!hub.ok) return hub;
    if (!appId.ok) return appId;
    if (!sessionId.ok) return sessionId;
    if (!hub.value || !appId.value) return fail('select requires hub and appId');
    if (next.selected.hub && next.selected.hub !== hub.value) return fail('cannot change selected hub');
    if (next.selected.appId && next.selected.appId !== appId.value) return fail('cannot change selected appId');
    if (
      next.selected.sessionId
      && !(transition.releaseSessionForCapture && sessionId.value === null)
      && next.selected.sessionId !== sessionId.value
    ) {
      return fail('cannot change selected sessionId');
    }
    next.selected = { hub: hub.value, appId: appId.value, sessionId: sessionId.value };
  }
  if (transition.incrementAction) {
    if (!ACTION_NAMES.includes(transition.incrementAction)) return fail('incrementAction unknown');
    next.attempts[transition.incrementAction] += 1;
  }
  if (transition.completeCaptureStep) {
    const { step, outcome } = transition.completeCaptureStep;
    if (!CAPTURE_STEPS.includes(step) || !CAPTURE_OUTCOMES.includes(outcome)
      || next.capture.completed.some((i) => i.step === step)) {
      return fail('completeCaptureStep invalid');
    }
    next.capture.completed.push({ step, outcome });
  }
  if (transition.allowStale) next.stale.allow = true;
  if (Object.prototype.hasOwnProperty.call(transition, 'setTargetMatch')) {
    const m = validateTargetMatch(transition.setTargetMatch);
    if (!m.ok) return m;
    next.targetMatch = m.value;
  }
  if (transition.releaseSessionForCapture) {
    if (!next.selected.hub || !next.selected.appId || !(next.selected.sessionId || previous.selected.sessionId)) {
      return fail('releaseSessionForCapture requires selected hub/app/session');
    }
    next.selected.sessionId = null;
    next.discovery.sessionId = null;
    next.sessionReleasedForCapture = true;
  }
  if (transition.bindEvidenceWindow) {
    const { sinceMs, untilMs } = transition.bindEvidenceWindow;
    if (!isValidTimestampMs(sinceMs) || !isValidTimestampMs(untilMs) || sinceMs > untilMs) {
      return fail('bindEvidenceWindow bounds invalid');
    }
    const current = effectiveWindowMs(next.time);
    if (current && !isSubsetWindow({ sinceMs, untilMs }, current)) {
      return fail('bindEvidenceWindow cannot widen explicit time');
    }
    next.time = {
      kind: 'range',
      since: toIsoInstant(sinceMs),
      until: toIsoInstant(untilMs),
      confirmationUsed: next.time.confirmationUsed,
    };
  }
  return validateResumeState(next);
}

function mergeResumeOptions(state, options = {}) {
  const base = validateResumeState(state);
  if (!base.ok) return base;
  const next = structuredClone(state);

  if (options.hub != null) {
    const hub = normalizeHub(options.hub, 'hub');
    if (!hub.ok) return hub;
    const bound = next.selected.hub || next.discovery.explicitHub;
    if (bound && hub.value !== bound) return fail('argv cannot switch Hub bound by token');
    if (!next.selected.hub) next.discovery.explicitHub = hub.value;
  }
  if (options.endpoint != null) {
    const endpoint = normalizeHub(options.endpoint, 'endpoint');
    if (!endpoint.ok) return endpoint;
    if (next.selected.hub) return fail('argv cannot reopen discovery endpoint after Hub selection');
    if (next.discovery.projectEndpoint && endpoint.value !== next.discovery.projectEndpoint) {
      return fail('argv cannot change project endpoint bound by token');
    }
    next.discovery.projectEndpoint = endpoint.value;
  }
  if (options.appId != null) {
    const boundApp = next.selected.appId || next.discovery.appId;
    if (boundApp && options.appId !== boundApp) return fail('argv cannot change App bound by token');
    if (!next.selected.appId) next.discovery.appId = options.appId;
  }
  if (options.session != null) {
    if (next.selected.hub || next.selected.appId || next.selected.sessionId) {
      if (!next.selected.sessionId || options.session !== next.selected.sessionId) {
        return fail('argv cannot change or set selected Session');
      }
    } else if (next.discovery.sessionId && options.session !== next.discovery.sessionId) {
      return fail('argv cannot change discovery Session bound by token');
    } else {
      next.discovery.sessionId = options.session;
    }
  }
  if (options.allowStale === false && next.stale.allow) return fail('--allow-stale may only change false to true');
  if (options.preferStale) {
    next.stale.prefer = true;
    next.stale.allow = true;
  } else if (options.allowStale) {
    next.stale.allow = true;
  }

  const timeParse = parseTimeFromOptions(options);
  if (!timeParse.ok) return timeParse;
  const hasTargetMatch = options.targetMatch != null && options.targetMatch !== '';
  const hasTime = timeParse.time != null;

  if (next.attempts.CONFIRM_TARGET === 1 && !next.targetConfirmationUsed) {
    if (!hasTargetMatch && !hasTime) return fail('CONFIRM_TARGET continuation requires target match and/or time');
    if (hasTargetMatch) {
      const m = validateTargetMatch(options.targetMatch);
      if (!m.ok) return m;
      next.targetMatch = m.value;
    }
    if (hasTime) {
      const current = effectiveWindowMs(next.time);
      if (current) {
        const inner = effectiveWindowMs(timeParse.time);
        if (!inner || !isSubsetWindow(inner, current)) return fail('CONFIRM_TARGET time refinement must be a subset');
        next.time = { ...timeParse.time, confirmationUsed: next.time.confirmationUsed };
      } else {
        next.time = { ...timeParse.time, confirmationUsed: false };
      }
    }
    next.targetConfirmationUsed = true;
    return validateResumeState(next);
  }

  if (next.targetConfirmationUsed && hasTargetMatch) return fail('target confirmation already used');
  if (hasTime) {
    const current = effectiveWindowMs(next.time);
    if (next.attempts.CONFIRM_TIME === 1 && !next.time.confirmationUsed && !next.targetConfirmationUsed) {
      const replacement = { ...timeParse.time, confirmationUsed: true };
      const nextWindow = effectiveWindowMs(replacement);
      if (!current || !nextWindow || nextWindow.durationMs > current.durationMs) {
        return fail('invalid CONFIRM_TIME replacement window');
      }
      next.time = replacement;
    } else if (current) {
      const inner = effectiveWindowMs(timeParse.time);
      if (!inner || !isSubsetWindow(inner, current)) return fail('time window may only be narrowed');
      next.time = { ...timeParse.time, confirmationUsed: next.time.confirmationUsed };
    } else {
      return fail('arbitrary time requires CONFIRM_TARGET authorization');
    }
  }
  if (hasTargetMatch && !next.targetConfirmationUsed) return fail('--target-match only allowed after CONFIRM_TARGET');

  return validateResumeState(next);
}

function loadAndMergeResumeState(options = {}) {
  if (!options.resumeToken) return validateResumeState(createResumeState(options));
  const decoded = decodeResumeToken(options.resumeToken);
  return decoded.ok ? mergeResumeOptions(decoded.state, options) : decoded;
}

module.exports = {
  TOKEN_VERSION,
  EMPTY_ATTEMPTS,
  createResumeState,
  validateResumeState,
  encodeResumeToken,
  decodeResumeToken,
  mergeResumeOptions,
  loadAndMergeResumeState,
  deriveResumeState,
  buildResumeArgs,
};
