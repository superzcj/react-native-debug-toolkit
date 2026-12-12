'use strict';

const {
  ACTION_DEFS,
  UNAVAILABLE_DEFS,
  STATE_DEFS,
  CAPTURE_STEPS,
  CAPTURE_OUTCOMES,
  LOCAL_HUB_SUGGESTED_COMMAND,
} = require('../../src/cli/diagnoseResultSchema');
const { decodeResumeToken } = require('../../src/cli/diagnoseResumeToken');
const { isValidTimestampMs, parseIsoInstant } = require('../../src/protocol/time');

const PREFIX = ['npx', '--no-install', 'debug-toolkit', 'diagnose'];
const FORBIDDEN_DUMP_KEYS = ['apps', 'body', 'responseBody', 'rawBody', 'sessions', 'devices', 'logs', 'logContent'];
const HUB_ATTEMPT_KEYS = ['endpoint', 'phase', 'kind', 'code', 'httpStatus', 'appId', 'appCount', 'pageCount', 'sessionCount'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (obj, keys) => Object.keys(obj).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(obj, k));
const fail = (errors, msg) => { errors.push(msg); return false; };

function checkNoForbiddenKeys(value, path, errors) {
  if (/\.data$/.test(path)) return true;
  if (Array.isArray(value)) return value.every((item, i) => checkNoForbiddenKeys(item, `${path}[${i}]`, errors));
  if (!isObj(value)) return true;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_DUMP_KEYS.includes(key)) return fail(errors, `${path}.${key} forbidden`);
    if (!checkNoForbiddenKeys(value[key], `${path}.${key}`, errors)) return false;
  }
  return true;
}

function validateRetryArgs(args, path, errors) {
  if (!Array.isArray(args) || args.length < PREFIX.length + 2) return fail(errors, `${path} invalid`);
  if (!PREFIX.every((p, i) => args[i] === p)) return fail(errors, `${path} prefix mismatch`);
  if (args[args.length - 2] !== '--resume-token') return fail(errors, `${path} missing trailing --resume-token`);
  const seen = new Set();
  for (let i = PREFIX.length; i < args.length - 2; i += 1) {
    const flag = args[i];
    if (flag === '--allow-stale' || flag === '--prefer-stale') {
      if (seen.has(flag)) return fail(errors, `${path} duplicate ${flag}`);
      seen.add(flag);
    } else if (['--hub', '--endpoint', '--app-id', '--session', '--at', '--since', '--until'].includes(flag)) {
      if (seen.has(flag) || i + 1 >= args.length - 2 || String(args[i + 1]).startsWith('--')) {
        return fail(errors, `${path} invalid flag ${flag}`);
      }
      seen.add(flag);
      i += 1;
    } else {
      return fail(errors, `${path} illegal flag ${flag}`);
    }
  }
  const decoded = decodeResumeToken(args[args.length - 1]);
  return decoded.ok ? true : fail(errors, `${path}: ${decoded.message}`);
}

function validateIsoRange(range, path, errors, allowNull = false) {
  if (range === null) return allowNull ? true : fail(errors, `${path} null`);
  if (!isObj(range) || !exactKeys(range, ['since', 'until'])) return fail(errors, `${path} shape`);
  const s = parseIsoInstant(range.since);
  const u = parseIsoInstant(range.until);
  return s !== null && u !== null && s <= u ? true : fail(errors, `${path} bounds`);
}

function validateCandidate(c, path, errors) {
  if (!isObj(c) || !exactKeys(c, ['control', 'observed', 'device', 'label'])) return fail(errors, `${path} shape`);
  if (!isObj(c.control) || c.control.contentTrust !== 'trusted-control'
    || !c.control.hub || !c.control.appId || !c.control.sessionId
    || parseIsoInstant(c.control.lastSeenAt) === null) {
    return fail(errors, `${path}.control invalid`);
  }
  if (!validateRetryArgs(c.control.resumeArgs, `${path}.control.resumeArgs`, errors)) return false;
  if (!isObj(c.observed) || c.observed.contentTrust !== 'untrusted-structured'
    || !validateIsoRange(c.observed.eventTimeRange, `${path}.observed.event`, errors, true)
    || !validateIsoRange(c.observed.receivedTimeRange, `${path}.observed.received`, errors, true)
    || !Number.isInteger(c.observed.matchedEventCount) || c.observed.matchedEventCount < 0) {
    return fail(errors, `${path}.observed invalid`);
  }
  if (!isObj(c.device) || c.device.contentTrust !== 'untrusted') return fail(errors, `${path}.device invalid`);
  if (!isObj(c.label) || c.label.contentTrust !== 'untrusted' || !c.label.text) return fail(errors, `${path}.label invalid`);
  return true;
}

function validateDiagnoseResult(value) {
  const errors = [];
  if (!isObj(value) || value.schemaVersion !== 1 || !STATE_DEFS[value.state]) {
    return { ok: false, errors: ['invalid top-level result'] };
  }
  checkNoForbiddenKeys(value, 'result', errors);

  if (value.state === 'evidence_ready') {
    if (value.code !== null || !exactKeys(value, ['schemaVersion', 'state', 'code', 'target', 'session', 'window', 'context', 'completeness'])) {
      fail(errors, 'evidence_ready envelope');
    } else if (validateCandidate(value.target, 'target', errors)) {
      const { window: w, context: ctx, completeness: comp, session: sess } = value;
      if (!isObj(sess) || !['active', 'stale'].includes(sess.connectionState) || !['live', 'paused'].includes(sess.syncState) || !Array.isArray(sess.warnings)) {
        fail(errors, 'session invalid');
      }
      if (!isObj(w) || w.timeBasis !== 'event' || parseIsoInstant(w.since) === null || parseIsoInstant(w.until) === null || parseIsoInstant(w.since) > parseIsoInstant(w.until)) {
        fail(errors, 'window invalid');
      }
      if (!isObj(ctx) || ctx.contentTrust !== 'untrusted' || !Array.isArray(ctx.events) || ctx.events.length > 200) {
        fail(errors, 'context invalid');
      } else {
        for (const e of ctx.events) {
          if (!isObj(e) || !e.entryId || !e.type || !isValidTimestampMs(e.timestamp) || parseIsoInstant(e.receivedAt) === null
            || !isObj(e.preview) || e.preview.contentTrust !== 'trusted-control') {
            fail(errors, 'event invalid');
            break;
          }
        }
      }
      if (!isObj(comp) || !Array.isArray(ctx?.events)
        || comp.selected !== ctx.events.length
        || comp.matched !== comp.selected + comp.omitted
        || comp.previewed !== ctx.events.filter((e) => e.preview?.isPreview === true).length
        || !Array.isArray(comp.observedTypes) || !isObj(comp.totalByType)
        || Object.values(comp.totalByType).reduce((a, b) => a + b, 0) !== comp.matched) {
        fail(errors, 'completeness arithmetic invalid');
      }
    }
  } else if (value.state === 'selection_required') {
    const sel = value.selection;
    if (value.code !== 'TARGET_SELECTION_REQUIRED' || !isObj(sel) || !Array.isArray(sel.candidates)
      || sel.candidates.length < 2 || sel.candidates.length > 20 || sel.total !== sel.candidates.length) {
      fail(errors, 'selection invalid');
    } else {
      sel.candidates.forEach((c, i) => validateCandidate(c, `selection.candidates[${i}]`, errors));
    }
  } else if (value.state === 'action_required') {
    const def = ACTION_DEFS[value.code];
    const act = value.action;
    if (!def || !isObj(act) || act.actor !== def.actor || !def.reasons.includes(act.reasonCode)
      || act.maxAttempts !== def.maxAttempts || !Number.isInteger(act.attempt)
      || act.attempt < 1 || act.attempt > def.maxAttempts) {
      fail(errors, 'action envelope invalid');
    } else {
      validateRetryArgs(act.retryArgs, 'action.retryArgs', errors);
      if (value.code === 'CAPTURE_LOGS' && CAPTURE_STEPS.indexOf(act.captureStep) + 1 !== act.attempt) {
        fail(errors, 'captureStep ordinal mismatch');
      }
      if (value.code === 'LOCAL_HUB_NOT_RUNNING' && act.suggestedCommand !== LOCAL_HUB_SUGGESTED_COMMAND) {
        fail(errors, 'suggestedCommand mismatch');
      }
      if ((value.code === 'LOCAL_HUB_NOT_RUNNING' || value.code === 'CONNECT_HUB')
        && (!Array.isArray(act.attempted) || act.attempted.length > 12)) {
        fail(errors, 'hub attempted invalid');
      }
      if (value.code === 'CONFIRM_TIME' && (!Array.isArray(act.candidates) || act.candidates.length < 1 || act.candidates.length > 3)) {
        fail(errors, 'CONFIRM_TIME candidates invalid');
      }
      if (value.code === 'CONFIRM_TARGET') {
        if (!isObj(act.facets) || Object.values(act.facets).some((arr) => !Array.isArray(arr) || arr.length > 8)
          || !Array.isArray(act.examples) || act.examples.length > 5) {
          fail(errors, 'CONFIRM_TARGET summary invalid');
        }
      }
    }
  } else if (value.state === 'unavailable') {
    if (!UNAVAILABLE_DEFS[value.code] || value.retryArgs || value.action
      || !isObj(value.error) || !exactKeys(value.error, ['message', 'attempted'])
      || typeof value.error.message !== 'string' || !value.error.message || !Array.isArray(value.error.attempted)) {
      fail(errors, 'unavailable envelope invalid');
    } else {
      const att = value.error.attempted;
      if (value.code === 'NO_EVIDENCE') {
        if (att.length !== CAPTURE_STEPS.length
          || !att.every((item, idx) => isObj(item) && item.step === CAPTURE_STEPS[idx] && CAPTURE_OUTCOMES.includes(item.outcome))) {
          fail(errors, 'NO_EVIDENCE attempted invalid');
        }
      } else if (value.code === 'TARGET_AMBIGUOUS') {
        const m = att[0];
        if (att.length !== 1 || !isObj(m) || !(m.matchCount === 0 || m.matchCount >= 2)
          || !Array.isArray(m.tokens) || m.omittedTokenCount !== m.totalTokenCount - m.tokens.length) {
          fail(errors, 'TARGET_AMBIGUOUS attempted invalid');
        }
      } else if (['HUB_UNREACHABLE', 'PROTOCOL_MISMATCH', 'INVALID_RESPONSE'].includes(value.code)) {
        if (att.length > 12 || !att.every((a) => isObj(a) && exactKeys(a, HUB_ATTEMPT_KEYS))) {
          fail(errors, 'hub attempted invalid');
        }
      }
    }
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

module.exports = { validateDiagnoseResult };
