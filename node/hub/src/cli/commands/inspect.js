'use strict';

const { hubGet, apiPath } = require('../httpClient');
const { getExitCode } = require('../../protocol/errors');
const { projectEventSummary } = require('../../protocol/eventSummary');

const MAX_AROUND = 20;
const MAX_BATCH_ENTRIES = 10;

async function inspectSingleEntry({ endpoint, appId, entryId, around, full }) {
  const colonIdx = entryId.lastIndexOf(':');
  if (colonIdx <= 0) {
    return { ok: false, entryId, code: 'INVALID_ARGUMENT', message: 'Invalid entryId format. Expected sessionId:sequence', exitCode: 2 };
  }
  const sessionId = entryId.slice(0, colonIdx);
  const seqStr = entryId.slice(colonIdx + 1);
  if (!/^\d+$/.test(seqStr)) {
    return { ok: false, entryId, code: 'INVALID_ARGUMENT', message: 'Invalid sequence in entryId', exitCode: 2 };
  }
  const sequence = Number(seqStr);
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    return { ok: false, entryId, code: 'INVALID_ARGUMENT', message: 'Invalid sequence in entryId', exitCode: 2 };
  }

  const queryPath = apiPath(appId, 'sessions', sessionId, 'entries', entryId);
  let result;
  try {
    result = await hubGet(endpoint, queryPath, 15000);
  } catch (err) {
    return { ok: false, entryId, code: 'HUB_UNREACHABLE', message: err.message, exitCode: getExitCode('HUB_UNREACHABLE') };
  }

  if (!result.body?.ok) {
    const code = result.body?.error?.code || 'INTERNAL_ERROR';
    return {
      ok: false,
      entryId,
      code,
      message: result.body?.error?.message || 'Inspect failed',
      exitCode: getExitCode(code),
    };
  }

  const output = { ok: true, ...result.body, exitCode: 0 };
  if (around > 0) {
    const startAfter = Math.max(0, sequence - around - 1);
    const endThrough = sequence + around;
    const params = new URLSearchParams({
      sinceSequence: String(startAfter),
      through: String(endThrough),
      limit: String(around * 2 + 1),
    });
    const aroundPath = `${apiPath(appId, 'sessions', sessionId, 'events')}?${params}`;
    try {
      const aroundRes = await hubGet(endpoint, aroundPath, 15000);
      if (aroundRes.body?.ok && Array.isArray(aroundRes.body.events)) {
        const format = (ev) => (full ? ev : projectEventSummary(ev));
        output.before = aroundRes.body.events.filter((ev) => ev.sequence < sequence).map(format);
        output.after = aroundRes.body.events.filter((ev) => ev.sequence > sequence).map(format);
      } else {
        output.aroundWarning = aroundRes.body?.error?.message || 'Failed to fetch neighboring events';
      }
    } catch {
      output.aroundWarning = 'Failed to fetch neighboring events';
    }
  }

  return output;
}

async function inspectCommand(options) {
  const { endpoint, appId, entryId, entryIds, around = 0, full = false } = options;

  if (!Number.isInteger(around) || around < 0 || around > MAX_AROUND) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: `--around must be an integer from 0 through ${MAX_AROUND}`, exitCode: 2 };
  }

  const list = Array.isArray(entryIds) && entryIds.length > 0
    ? entryIds
    : (entryId ? [entryId] : []);

  if (list.length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'At least one entryId is required', exitCode: 2 };
  }
  if (list.length > MAX_BATCH_ENTRIES) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: `At most ${MAX_BATCH_ENTRIES} entryIds may be inspected per call`,
      exitCode: 2,
    };
  }

  if (list.length === 1) {
    return inspectSingleEntry({ endpoint, appId, entryId: list[0], around, full });
  }

  const entries = await Promise.all(list.map(async (id) => {
    const res = await inspectSingleEntry({ endpoint, appId, entryId: id, around, full });
    const { exitCode, ...rest } = res;
    return { entryId: id, ...rest, _exitCode: exitCode };
  }));
  const failed = entries.find((item) => !item.ok);
  const cleaned = entries.map(({ _exitCode, ...rest }) => rest);
  return {
    ok: !failed,
    contentTrust: 'untrusted',
    count: cleaned.length,
    entries: cleaned,
    exitCode: failed ? failed._exitCode : 0,
  };
}

module.exports = { inspectCommand };
