'use strict';

const http = require('http');
const { URL } = require('url');
const { apiPath, hubGet, listAllSessions, HubReadError } = require('../httpClient');
const { getExitCode } = require('../../protocol/errors');

const DEFAULT_DURATION_MS = 60 * 1000;
const MAX_EVENTS = 200;
const MAX_BYTES = 2 * 1024 * 1024;
const TRAILER_RESERVE = 8 * 1024;
const SESSION_CHECK_INTERVAL_MS = 2000;

async function resolveTailSession(options) {
  const { endpoint, appId, session: sessionId, allowStale } = options;
  try {
    const listed = await listAllSessions(endpoint, appId);
    const { sessions } = listed;
    if (!sessionId && sessions.length) {
      const active = sessions.filter(item => item.connectionState === 'active');
      if (active.length > 1) return {
        ok: false, code: 'MULTIPLE_ACTIVE_SESSIONS', message: `${active.length} active sessions found. Specify --session.`,
        candidates: active.slice(0, 10), exitCode: getExitCode('MULTIPLE_ACTIVE_SESSIONS'),
      };
      if (!active.length && !allowStale) return {
        ok: false, code: 'APP_OFFLINE', message: 'No active session. Use --session with --allow-stale to read stale data.',
        candidates: sessions.slice(0, 10), exitCode: getExitCode('APP_OFFLINE'),
      };
      const selected = active[0] || sessions[0];
      return { ok: true, sessionId: selected.sessionId,
        ...(active.length && selected.syncState === 'paused' ? { warnings: ['Session sync is paused. Logs since pause may be incomplete.'] } : {}),
      };
    }
    const session = sessions.find((item) => item.sessionId === sessionId);
    if (!session) {
      return {
        ok: false,
        code: 'NO_SESSION',
        message: sessionId ? 'Session not found for this app.' : 'No retained session was found for this app.',
        ...(!sessionId ? { suggestedAction: 'Open the test app and reproduce the issue.' } : {}),
        exitCode: getExitCode('NO_SESSION'),
      };
    }
    if (session.connectionState !== 'active' && !allowStale) {
      return {
        ok: false,
        code: 'STALE_SESSION',
        message: 'Session is stale. Pass --allow-stale to read it.',
        exitCode: getExitCode('STALE_SESSION'),
      };
    }
    return { ok: true, sessionId };
  } catch (err) {
    const code = err instanceof HubReadError ? err.code : 'HUB_UNREACHABLE';
    return {
      ok: false,
      code,
      message: err.message,
      exitCode: getExitCode(code),
    };
  }
}

async function tailCommand(options) {
  const { endpoint, appId, session: sessionId, sinceSequence, follow, durationMs, allowStale } = options;
  const output = options.output || process.stdout;

  const resolved = await resolveTailSession({ endpoint, appId, session: sessionId, allowStale });
  if (!resolved.ok) {
    writeNdjson(output, { kind: 'error', contentTrust: 'trusted-control', error: resolved });
    writeNdjson(output, { kind: 'end', contentTrust: 'trusted-control', reason: 'error', sequences: [] });
    return { exitCode: resolved.exitCode };
  }

  const sid = resolved.sessionId;
  const limitMs = follow ? Infinity : (durationMs ?? DEFAULT_DURATION_MS);
  let eventCount = 0;
  let totalBytes = 0;
  let lastSequence = sinceSequence != null ? Number(sinceSequence) : null;

  return new Promise((resolve) => {
    const query = lastSequence != null && Number.isFinite(lastSequence)
      ? `?sinceSequence=${encodeURIComponent(String(lastSequence))}`
      : '';
    const streamPath = apiPath(appId, 'sessions', sid, 'stream') + query;
    const url = new URL(`${endpoint}${streamPath}`);

    const reqOptions = {
      hostname: url.hostname,
      port: url.port || 3800,
      path: url.pathname + url.search,
      method: 'GET',
      headers: {
        'accept': 'text/event-stream',
        ...(lastSequence != null ? { 'last-event-id': String(lastSequence) } : {}),
      },
    };

    const req = http.request(reqOptions, (res) => {
      if (res.statusCode !== 200) {
        writeNdjson(output, { kind: 'error', contentTrust: 'trusted-control', error: { code: 'HUB_UNREACHABLE', message: `HTTP ${res.statusCode}` } });
        finish('error');
        return;
      }

      let buffer = '';
      let eventType = '';
      let eventData = '';

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (line.startsWith('event: ')) {
            eventType = line.slice(7).trim();
          } else if (line.startsWith('data: ')) {
            eventData = line.slice(6);
          } else if (line === '') {
            if (eventData && eventType === 'events') {
              let page;
              try { page = JSON.parse(eventData); } catch { page = null; }
              if (!Array.isArray(page)) { finish('error'); return; }
              for (const event of page) {
                processEvent(event);
                if (finished) return;
              }
            }
            eventType = '';
            eventData = '';
          }
        }
      });

      res.on('end', () => finish('disconnect'));
      res.on('error', () => finish('error'));
      res.on('close', () => finish('disconnect'));
    });

    req.on('error', (err) => {
      if (finished) return;
      writeNdjson(output, { kind: 'error', contentTrust: 'trusted-control', error: { code: 'HUB_UNREACHABLE', message: err.message } });
      finish('error');
    });

    req.end();

    let durationTimer;
    if (limitMs !== Infinity) {
      durationTimer = setTimeout(() => finish('duration'), limitMs);
    }

    const sessionCheckTimer = setInterval(async () => {
      if (finished) return;
      try {
        const listed = await hubGet(endpoint, apiPath(appId, 'sessions'), 10000);
        if (finished) return;
        const sessions = listed.body?.sessions || [];
        const selected = sessions.find(session => session.sessionId === sid);
        if (!selected) {
          writeNdjson(output, {
            kind: 'control', contentTrust: 'trusted-control',
            control: { type: 'selection_required', previousSessionId: sid, details: { candidates: [], omittedCount: 0 } },
          });
          finish('selection_required');
          return;
        }
        const replacements = sessions
          .filter(session => session.sessionId !== sid && session.deviceId === selected.deviceId && session.connectionState === 'active')
          .slice(0, 10);
        if (replacements.length > 0) {
          writeNdjson(output, {
            kind: 'control', contentTrust: 'trusted-control',
            control: {
              type: 'selection_required', previousSessionId: sid,
              details: { candidates: replacements, omittedCount: Math.max(0, replacements.length - 10) },
            },
          });
          finish('selection_required');
        }
      } catch {
        // The SSE request has its own reconnect/error path.
      }
    }, SESSION_CHECK_INTERVAL_MS);

    const sigintHandler = () => finish('interrupted');
    process.on('SIGINT', sigintHandler);

    function processEvent(event) {
      const sequence = event?.sequence;
      if (!Number.isSafeInteger(sequence) || sequence < 1) {
        finish('error');
        return;
      }
      const record = { kind: 'event', contentTrust: 'untrusted', sessionId: sid, sequence, event };
      const line = JSON.stringify(record) + '\n';
      const lineBytes = Buffer.byteLength(line);
      if (totalBytes + lineBytes + TRAILER_RESERVE > MAX_BYTES) {
        finish('limit');
        return;
      }
      output.write(line);
      eventCount++;
      totalBytes += lineBytes;
      lastSequence = sequence;
      if (eventCount >= MAX_EVENTS) finish('limit');
    }

    let finished = false;
    function finish(reason) {
      if (finished) return;
      finished = true;

      clearTimeout(durationTimer);
      clearInterval(sessionCheckTimer);
      process.removeListener('SIGINT', sigintHandler);
      req.destroy();

      const endRecord = {
        kind: 'end',
        contentTrust: 'trusted-control',
        reason,
        sequences: lastSequence != null ? [{ sessionId: sid, sinceSequence: lastSequence }] : [],
        omittedCount: 0,
      };
      writeNdjson(output, endRecord);

      const exitCode = reason === 'interrupted' ? 130 : (reason === 'error' ? getExitCode('HUB_UNREACHABLE') : 0);
      resolve({ exitCode });
    }
  });
}

function writeNdjson(output, record) {
  try { output.write(JSON.stringify(record) + '\n'); } catch { /* ignore */ }
}

module.exports = { tailCommand, resolveTailSession };
