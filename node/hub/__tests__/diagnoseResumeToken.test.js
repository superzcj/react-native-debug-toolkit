'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createResumeState,
  validateResumeState,
  encodeResumeToken,
  decodeResumeToken,
  mergeResumeOptions,
  loadAndMergeResumeState,
  deriveResumeState,
  buildResumeArgs,
} = require('../src/cli/diagnoseResumeToken');

const HUB_A = 'http://hub-a.example.test:3800';
const HUB_B = 'http://hub-b.example.test:3800';

describe('diagnoseResumeToken round-trip and validation', () => {
  it('round-trips a canonical state via unsigned Base64URL JSON', () => {
    const state = createResumeState({
      hub: HUB_A,
      appId: 'com.example.app',
      at: '2026-08-17T10:32:00+08:00',
      allowStale: false,
    });
    const token = encodeResumeToken(state);
    expect(token).not.toContain('.');
    expect(decodeResumeToken(token)).toEqual({ ok: true, state });
  });

  it('rejects corrupt and invalid tokens', () => {
    expect(decodeResumeToken('not.valid.base64url')).toMatchObject({
      ok: false,
      code: 'INVALID_ARGUMENT',
    });
    expect(decodeResumeToken(Buffer.from('{bad-json', 'utf8').toString('base64url'))).toMatchObject({
      ok: false,
    });

    const state = createResumeState({ hub: HUB_A });
    const badVersion = { ...state, version: 99 };
    expect(decodeResumeToken(Buffer.from(JSON.stringify(badVersion), 'utf8').toString('base64url'))).toMatchObject({
      ok: false,
    });

    const extraKey = { ...state, extra: true };
    expect(decodeResumeToken(Buffer.from(JSON.stringify(extraKey), 'utf8').toString('base64url'))).toMatchObject({
      ok: false,
    });
  });

  it('rejects invalid endpoints, times, flags, attempts, and target matches on validate', () => {
    expect(validateResumeState(createResumeState({ hub: 'not-a-url' })).ok).toBe(false);
    expect(validateResumeState(createResumeState({ at: '08/17/2026' })).ok).toBe(false);
    expect(validateResumeState(createResumeState({ at: '2026-08-17T10:32:00' })).ok).toBe(false);
    expect(validateResumeState(createResumeState({ at: '2026-02-30T10:00:00+08:00' })).ok).toBe(false);
    expect(validateResumeState(createResumeState({ at: '2026-08-17T10:32:00+25:00' })).ok).toBe(false);

    const stale = createResumeState({});
    stale.stale.allow = 'yes';
    expect(validateResumeState(stale).ok).toBe(false);

    const attempts = createResumeState({});
    attempts.attempts.CAPTURE_LOGS = 1.5;
    expect(validateResumeState(attempts).ok).toBe(false);

    expect(deriveResumeState(createResumeState({}), { setTargetMatch: '' }).ok).toBe(false);
    expect(deriveResumeState(createResumeState({}), { setTargetMatch: 'x'.repeat(513) }).ok).toBe(false);
    expect(deriveResumeState(createResumeState({}), {
      setTargetMatch: Array.from({ length: 33 }, (_, i) => `t${i}`).join(' '),
    }).ok).toBe(false);
    expect(deriveResumeState(createResumeState({}), {
      setTargetMatch: `ok ${'y'.repeat(129)}`,
    }).ok).toBe(false);
  });
});

describe('diagnoseResumeToken merge, transitions, and argv', () => {
  it('rejects Hub switches and selected App/Session argv changes', () => {
    let state = createResumeState({ hub: HUB_A, appId: 'app.a' });
    state = deriveResumeState(state, {
      select: { hub: HUB_A, appId: 'app.a', sessionId: 'sess-1' },
    }).state;

    expect(mergeResumeOptions(state, { hub: HUB_B }).ok).toBe(false);
    expect(mergeResumeOptions(state, { appId: 'app.b' }).ok).toBe(false);
    expect(mergeResumeOptions(state, { session: 'sess-2' }).ok).toBe(false);
  });

  it('allows allow-stale false->true and range narrowing only', () => {
    const state = createResumeState({
      since: '2026-08-17T02:00:00.000Z',
      until: '2026-08-17T03:00:00.000Z',
    });
    expect(mergeResumeOptions(state, { allowStale: true }).state.stale.allow).toBe(true);
    expect(mergeResumeOptions(state, {
      since: '2026-08-17T02:10:00.000Z',
      until: '2026-08-17T02:50:00.000Z',
    }).ok).toBe(true);
    expect(mergeResumeOptions(state, {
      since: '2026-08-17T01:00:00.000Z',
      until: '2026-08-17T03:00:00.000Z',
    }).ok).toBe(false);
  });

  it('allows one CONFIRM_TIME replacement then rejects a second', () => {
    let state = createResumeState({
      since: '2026-08-17T02:00:00.000Z',
      until: '2026-08-17T03:00:00.000Z',
    });
    state = deriveResumeState(state, { incrementAction: 'CONFIRM_TIME' }).state;
    const first = mergeResumeOptions(state, {
      since: '2026-08-17T04:00:00.000Z',
      until: '2026-08-17T04:30:00.000Z',
    });
    expect(first.ok).toBe(true);
    expect(first.state.time.confirmationUsed).toBe(true);
    expect(mergeResumeOptions(first.state, {
      since: '2026-08-17T05:00:00.000Z',
      until: '2026-08-17T05:10:00.000Z',
    }).ok).toBe(false);
  });

  it('handles CONFIRM_TARGET one-shot answer rules', () => {
    let state = createResumeState({});
    state = deriveResumeState(state, { incrementAction: 'CONFIRM_TARGET' }).state;
    expect(mergeResumeOptions(state, {}).ok).toBe(false);

    const answered = mergeResumeOptions(state, {
      targetMatch: 'iPhone 15 $(touch should-not-exist);',
      at: '2026-08-17T10:32:00+08:00',
    });
    expect(answered.ok).toBe(true);
    expect(answered.state.targetConfirmationUsed).toBe(true);
    expect(answered.state.targetMatch).toContain('$(touch should-not-exist)');
    expect(mergeResumeOptions(answered.state, { targetMatch: 'again' }).ok).toBe(false);
  });

  it('supports releaseSessionForCapture and bindEvidenceWindow transitions directly', () => {
    let state = createResumeState({ hub: HUB_A });
    expect(deriveResumeState(state, { releaseSessionForCapture: true }).ok).toBe(false);

    state = deriveResumeState(state, {
      select: { hub: HUB_A, appId: 'app.a', sessionId: 'sess-1' },
    }).state;

    const released = deriveResumeState(state, { releaseSessionForCapture: true });
    expect(released.ok).toBe(true);
    expect(released.state.selected.sessionId).toBeNull();
    expect(released.state.sessionReleasedForCapture).toBe(true);
    expect(buildResumeArgs(released.state)).not.toContain('--session');
    expect(mergeResumeOptions(released.state, { session: 'sess-2' }).ok).toBe(false);

    const reselected = deriveResumeState(released.state, {
      select: { hub: HUB_A, appId: 'app.a', sessionId: 'sess-2' },
    });
    expect(reselected.ok).toBe(true);

    const timed = createResumeState({
      since: '2026-08-17T02:00:00.000Z',
      until: '2026-08-17T03:00:00.000Z',
    });
    const bound = deriveResumeState(timed, {
      bindEvidenceWindow: {
        sinceMs: Date.parse('2026-08-17T02:10:00.000Z'),
        untilMs: Date.parse('2026-08-17T02:50:00.000Z'),
      },
    });
    expect(bound.ok).toBe(true);
    expect(bound.state.time.kind).toBe('range');

    expect(deriveResumeState(timed, {
      bindEvidenceWindow: {
        sinceMs: Date.parse('2026-08-17T01:00:00.000Z'),
        untilMs: Date.parse('2026-08-17T03:00:00.000Z'),
      },
    }).ok).toBe(false);
  });

  it('buildResumeArgs omits time when requested and never re-emits target-match', () => {
    let state = createResumeState({
      hub: HUB_B,
      at: '2026-08-17T10:32:00+08:00',
    });
    state = deriveResumeState(state, {
      select: { hub: HUB_B, appId: 'com.example.app', sessionId: 'sess-1' },
      setTargetMatch: 'iPhone 15 $(touch should-not-exist);',
    }).state;

    const full = buildResumeArgs(state);
    expect(full.slice(0, 4)).toEqual(['npx', '--no-install', 'debug-toolkit', 'diagnose']);
    expect(full).toContain('--at');
    expect(full).not.toContain('--target-match');
    expect(full.join(' ')).not.toContain('should-not-exist');

    const omitted = buildResumeArgs(state, { omitTime: true });
    expect(omitted).not.toContain('--at');
    expect(omitted).toContain('--resume-token');

    const sentinel = path.join(os.tmpdir(), `diagnose-sentinel-${process.pid}`);
    expect(fs.existsSync(sentinel)).toBe(false);
  });

  it('loadAndMergeResumeState never falls back after token errors', () => {
    expect(loadAndMergeResumeState({ resumeToken: 'bad.token', hub: HUB_A }))
      .toMatchObject({ ok: false });
    expect(loadAndMergeResumeState({ hub: HUB_A }).ok).toBe(true);
  });
});
