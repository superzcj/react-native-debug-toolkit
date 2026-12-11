'use strict';

const ACTION_DEFS = Object.freeze({
  LOCAL_HUB_NOT_RUNNING: {
    actor: 'agent-capable',
    reasons: Object.freeze(['no_usable_implicit_hub']),
    maxAttempts: 1,
  },
  CAPTURE_LOGS: {
    actor: 'user-required',
    reasons: Object.freeze(['no_app', 'no_session', 'empty_session', 'paused_empty']),
    maxAttempts: 4,
  },
  ALLOW_STALE: {
    actor: 'agent-capable',
    reasons: Object.freeze(['only_stale']),
    maxAttempts: 1,
  },
  CONFIRM_TIME: {
    actor: 'user-required',
    reasons: Object.freeze(['no_time_overlap']),
    maxAttempts: 1,
  },
  CONFIRM_TARGET: {
    actor: 'user-required',
    reasons: Object.freeze(['candidate_budget_exceeded']),
    maxAttempts: 1,
  },
  CONNECT_HUB: {
    actor: 'user-required',
    reasons: Object.freeze(['explicit_hub_unreachable', 'candidate_hub_unreachable', 'hub_not_ready']),
    maxAttempts: 1,
  },
});

const UNAVAILABLE_DEFS = Object.freeze({
  INVALID_ARGUMENT: { exitCode: 2 },
  NO_EVIDENCE: { exitCode: 3 },
  TARGET_AMBIGUOUS: { exitCode: 3 },
  TIME_UNRESOLVED: { exitCode: 3 },
  HUB_UNREACHABLE: { exitCode: 4 },
  PROTOCOL_MISMATCH: { exitCode: 4 },
  INVALID_RESPONSE: { exitCode: 5 },
});

const STATE_DEFS = Object.freeze({
  evidence_ready: Object.freeze({ code: null, exitCode: 0 }),
  selection_required: Object.freeze({ code: 'TARGET_SELECTION_REQUIRED', exitCode: 0 }),
  action_required: Object.freeze({
    codes: Object.freeze(Object.keys(ACTION_DEFS)),
    exitCode: 0,
  }),
  unavailable: Object.freeze({
    codes: Object.freeze(Object.keys(UNAVAILABLE_DEFS)),
  }),
});

const CAPTURE_STEPS = Object.freeze(['open_app', 'upload_once', 'start_live', 'reproduce_issue']);
const CAPTURE_OUTCOMES = Object.freeze(['requested', 'already_observed']);
const LOCAL_HUB_SUGGESTED_COMMAND = 'npx --no-install debug-toolkit hub dev';

const DIAGNOSE_DEFINITIONS = Object.freeze({
  ACTION_DEFS,
  UNAVAILABLE_DEFS,
  STATE_DEFS,
  CAPTURE_STEPS,
  CAPTURE_OUTCOMES,
  LOCAL_HUB_SUGGESTED_COMMAND,
});

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function isValidTopEnvelope(candidate) {
  if (!isObj(candidate) || candidate.schemaVersion !== 1 || !Object.hasOwn(STATE_DEFS, candidate.state)) {
    return false;
  }
  if (candidate.state === 'evidence_ready') {
    return candidate.code === null
      && isObj(candidate.target)
      && isObj(candidate.session)
      && isObj(candidate.window)
      && isObj(candidate.context)
      && isObj(candidate.completeness);
  }
  if (candidate.state === 'selection_required') {
    return candidate.code === 'TARGET_SELECTION_REQUIRED'
      && isObj(candidate.selection)
      && Array.isArray(candidate.selection.candidates);
  }
  if (candidate.state === 'action_required') {
    return Object.hasOwn(ACTION_DEFS, candidate.code) && isObj(candidate.action);
  }
  if (candidate.state === 'unavailable') {
    return Object.hasOwn(UNAVAILABLE_DEFS, candidate.code) && isObj(candidate.error);
  }
  return false;
}

function getDiagnoseExitCode(result) {
  if (!result || typeof result !== 'object' || !Object.hasOwn(STATE_DEFS, result.state)) {
    return 5;
  }
  const stateDef = STATE_DEFS[result.state];
  if (Number.isInteger(stateDef.exitCode)) {
    return stateDef.exitCode;
  }
  if (result.state === 'unavailable' && Object.hasOwn(UNAVAILABLE_DEFS, result.code)) {
    return UNAVAILABLE_DEFS[result.code].exitCode;
  }
  return 5;
}

function finalizeDiagnoseResult(candidate) {
  const result = isValidTopEnvelope(candidate) ? candidate : {
    schemaVersion: 1,
    state: 'unavailable',
    code: 'INVALID_RESPONSE',
    error: { message: 'Invalid diagnose result envelope', attempted: [] },
  };
  return { result, exitCode: getDiagnoseExitCode(result) };
}

function formatDiagnoseContractHelp() {
  const lines = ['diagnose result contract (schemaVersion 1)', '', 'States:'];
  for (const [state, def] of Object.entries(STATE_DEFS)) {
    if (Number.isInteger(def.exitCode)) {
      lines.push(`  ${state}: exit ${def.exitCode}${def.code !== undefined ? ` code=${JSON.stringify(def.code)}` : ''}`);
    } else {
      lines.push(`  ${state}: codes ${def.codes.join(', ')}`);
    }
  }
  lines.push('', 'action_required codes:');
  for (const [code, def] of Object.entries(ACTION_DEFS)) {
    lines.push(`  ${code}: actor=${def.actor} maxAttempts=${def.maxAttempts} reasons=${def.reasons.join('|')} exit=0`);
  }
  lines.push('', 'unavailable codes:');
  for (const [code, def] of Object.entries(UNAVAILABLE_DEFS)) {
    lines.push(`  ${code}: exit ${def.exitCode}`);
  }
  lines.push('', `CAPTURE_LOGS steps: ${CAPTURE_STEPS.join(' -> ')}`);
  return lines.join('\n');
}

module.exports = {
  DIAGNOSE_DEFINITIONS,
  ACTION_DEFS,
  UNAVAILABLE_DEFS,
  STATE_DEFS,
  CAPTURE_STEPS,
  CAPTURE_OUTCOMES,
  LOCAL_HUB_SUGGESTED_COMMAND,
  getDiagnoseExitCode,
  finalizeDiagnoseResult,
  formatDiagnoseContractHelp,
};
