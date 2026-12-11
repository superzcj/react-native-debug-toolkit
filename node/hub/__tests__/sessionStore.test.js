'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { SessionStore } = require('../src/storage/sessionStore');
const { normalizeSessionMeta } = require('../src/protocol/validation');

const sessionId = '423e4567-e89b-42d3-a456-426614174000';

function wireEvent(sequence, overrides = {}) {
  return {
    sequence,
    timestamp: 1700000000000 + sequence,
    type: sequence % 2 === 0 ? 'network' : 'console',
    severity: sequence % 3 === 0 ? 'error' : 'info',
    data: { message: sequence === 5 ? 'Needle_100%' : `event-${sequence}` },
    ...overrides,
  };
}

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-toolkit-sqlite-'));
  const store = new SessionStore(dir, 'com.example.sqlite', sessionId);
  store.initialize();
  return { dir, store };
}

async function open(store) {
  await store.open({
    device: { platform: 'ios', nativeApplicationId: 'com.example.sqlite' },
    startedAt: Date.now(),
  }, '127.0.0.1');
}

describe('SessionStore SQLite persistence', () => {
  it('rolls back the v2 note migration if the write fails and retries without losing events', async () => {
    const { dir, store } = makeStore();
    let legacy, reopened;
    try {
      await open(store);
      store.appendEvents(1, [wireEvent(1)]);
      store._db.exec('ALTER TABLE session_state DROP COLUMN note');
      store.close();
      legacy = new SessionStore(dir, 'com.example.sqlite', sessionId);
      legacy.initialize();
      expect(legacy.getSessionInfo().note).toBeNull();
      legacy._openWriter();
      const prepare = legacy._db.prepare.bind(legacy._db);
      const write = jest.spyOn(legacy._db, 'prepare').mockImplementation(sql => {
        if (sql.startsWith('UPDATE session_state SET note')) {throw new Error('injected write failure');}
        return prepare(sql);
      });
      expect(() => legacy.setNote('first attempt')).toThrow('injected write failure');
      write.mockRestore();
      expect(legacy.getSessionInfo().note).toBeNull();
      expect(legacy._db.prepare('PRAGMA table_info(session_state)').all().map(column => column.name)).not.toContain('note');
      expect(legacy.setNote('retried')).toEqual({ ok: true, note: 'retried' });
      legacy.close();
      reopened = new SessionStore(dir, 'com.example.sqlite', sessionId);
      reopened.initialize();
      expect(reopened.getSessionInfo()).toMatchObject({ ackThrough: 1, note: 'retried' });
      expect(reopened.queryEvents().events.map(event => event.sequence)).toEqual([1]);
      reopened.purge();
      expect(reopened.setNote('late')).toEqual({ ok: false, code: 'SESSION_EXPIRED' });
      expect(fs.existsSync(path.join(dir, 'session.db'))).toBe(false);
    } finally {
      reopened?.close();
      legacy?.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appends in one batch and supports filters, literal text search, cursor, and bounded limits', async () => {
    const { dir, store } = makeStore();
    try {
      await open(store);
      const result = await store.appendEvents(1, Array.from({ length: 205 }, (_, i) => wireEvent(i + 1)));
      expect(result).toMatchObject({ ok: true, ackThrough: 205 });

      expect(store.queryEvents({ type: 'network', limit: 10 }).events.map(e => e.sequence))
        .toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
      expect(store.queryEvents({ severity: 'error', limit: 10 }).events.map(e => e.sequence))
        .toEqual([3, 6, 9, 12, 15, 18, 21, 24, 27, 30]);
      expect(store.queryEvents({ text: 'needle', limit: 10 }).events.map(e => e.sequence)).toEqual([5]);
      expect(store.queryEvents({ text: '_', limit: 10 }).events.map(e => e.sequence)).toEqual([5]);
      expect(store.queryEvents({ text: '%', limit: 10 }).events.map(e => e.sequence)).toEqual([5]);
      expect(store.queryEvents({ text: 'NEEDLE', limit: 10 }).events.map(e => e.sequence)).toEqual([5]);
      expect(store.queryEvents({ text: sessionId, limit: 10 }).events).toEqual([]);
      expect(store.queryEvents({ text: 'console', limit: 10 }).events).toEqual([]);
      const page = store.queryEvents({ limit: 999 });
      expect(page).toMatchObject({ hasMore: true, nextSequence: 200 });
      expect(page.events[0].sequence).toBe(1);
      expect(page.events).toHaveLength(200);
      const next = store.queryEvents({ cursor: page.nextSequence, limit: 10 });
      expect(next.events.map(e => e.sequence)).toEqual([201, 202, 203, 204, 205]);
      expect(next).toMatchObject({ hasMore: false, nextSequence: 205 });
      expect(store.queryEvents({ limit: -1 })).toMatchObject({ events: [], hasMore: true });
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the normalized limit to determine whether more events remain', async () => {
    const { dir, store } = makeStore();
    try {
      await open(store);
      expect(store.queryEvents({ limit: -1 })).toMatchObject({ events: [], hasMore: false });

      await store.appendEvents(1, [wireEvent(1), wireEvent(2)]);
      const page = store.queryEvents({ limit: 1.5 });
      expect(page.events.map(e => e.sequence)).toEqual([1, 2]);
      expect(page).toMatchObject({ hasMore: false });
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('filters invalid event times and only decodes the requested rows', async () => {
    const { dir, store } = makeStore();
    try {
      await open(store);
      await store.appendEvents(1, [wireEvent(1), wireEvent(2)]);
      const db = new DatabaseSync(path.join(dir, 'session.db'));
      db.exec("UPDATE events SET ts = 1.5, data_json = 'bad JSON' WHERE sequence = 2");
      db.close();

      const page = store.queryEvents({ limit: 1 });
      expect(page.events.map(e => e.sequence)).toEqual([1]);
      expect(page.hasMore).toBe(true);
      const eventPage = store.queryEvents({ timeBasis: 'event' });
      expect(eventPage.events.map(e => e.sequence)).toEqual([1]);
      expect(eventPage.hasMore).toBe(false);
      expect((store.getEventWindowSummary()).matchedEventCount).toBe(1);
      expect(store.selectContext({ throughSequence: 1 }).events.map(e => e.sequence)).toEqual([1]);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back both event rows and the ACK when a batch fails', async () => {
    const { dir, store } = makeStore();
    try {
      await open(store);
      await store.appendEvents(1, [wireEvent(1)]);
      const db = new DatabaseSync(path.join(dir, 'session.db'));
      db.exec("CREATE TRIGGER reject_test BEFORE INSERT ON events WHEN NEW.sequence = 3 BEGIN SELECT RAISE(ABORT, 'test failure'); END");
      db.close();

      expect(() => store.appendEvents(2, [wireEvent(2), wireEvent(3)])).toThrow('test failure');
      expect(store.getSessionInfo().ackThrough).toBe(1);
      store.close();

      const restarted = new SessionStore(dir, 'com.example.sqlite', sessionId);
      restarted.initialize();
      expect(restarted.getSessionInfo().ackThrough).toBe(1);
      expect(restarted.queryEvents({ limit: 10 }).events.map(e => e.sequence)).toEqual([1]);
      expect(restarted.open({ device: { platform: 'ios' }, clientAckThrough: 2 }, '127.0.0.1'))
        .toMatchObject({ ok: false, code: 'SESSION_EXPIRED' });
      restarted.close();
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses one read-only connection per archived diagnostic and preserves the bounded SQL results', async () => {
    const { dir, store } = makeStore();
    try {
      await open(store);
      await store.appendEvents(1, [
        wireEvent(1), wireEvent(2), wireEvent(3), wireEvent(4), wireEvent(5),
      ]);
      store.archive();
      const read = jest.spyOn(store, '_read');
      const window = { sinceMs: 1700000000002, untilMs: 1700000000005, throughSequence: 4 };
      expect(store.getEventWindowSummary(window)).toMatchObject({
        matchedEventCount: 3, nearestEventTimestamp: new Date(1700000000002).toISOString(),
      });
      expect(read).toHaveBeenCalledTimes(1);
      read.mockClear();
      const selected = store.selectContext({ ...window, maxEvents: 2, errorLimit: 1, adjacent: 1 });
      expect(selected.events.map(event => event.sequence)).toEqual([2, 3]);
      expect(selected.completeness).toMatchObject({
        matched: 3, omitted: 1, totalByType: { console: 1, network: 2 },
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(store._db).toBeNull();
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('purges the database and reports a damaged database explicitly', () => {
    const { dir, store } = makeStore();
    store.purge();
    expect(fs.existsSync(dir)).toBe(false);

    const damagedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-toolkit-sqlite-bad-'));
    fs.writeFileSync(path.join(damagedDir, 'session.db'), 'not a sqlite database');
    expect(() => new SessionStore(damagedDir, 'com.example.sqlite', sessionId).initialize())
      .toThrow(`无法打开会话数据库 ${path.join(damagedDir, 'session.db')}`);
    fs.rmSync(damagedDir, { recursive: true, force: true });
  });

  it('migrates legacy session_state for meta_json, persists normalized account/items, and clears to null', async () => {
    const { dir, store } = makeStore();
    let legacy, reopened;
    try {
      await open(store);
      store._db.exec('ALTER TABLE session_state DROP COLUMN meta_json');
      store.close();
      legacy = new SessionStore(dir, 'com.example.sqlite', sessionId);
      legacy.initialize();
      expect(legacy.getSessionInfo().meta).toBeNull();

      const validated = normalizeSessionMeta({
        account: { id: '  u-100  ', label: '138****8001' },
        items: [
          { id: 'VIN-001', label: 'BD250', detail: '车主', active: true },
          { id: 'VIN-001', label: 'duplicate-ignored' },
          { id: 'VIN-002', label: 'BD500', active: false },
        ],
        tags: { env: 'dev' },
      });
      const updated = legacy.setMeta(validated.meta);
      expect(updated).toEqual({
        ok: true,
        meta: {
          account: { id: 'u-100', label: '138****8001' },
          items: [
            { id: 'VIN-001', label: 'BD250', detail: '车主', active: true },
            { id: 'VIN-002', label: 'BD500' },
          ],
          tags: { env: 'dev' },
        },
      });
      legacy.close();

      reopened = new SessionStore(dir, 'com.example.sqlite', sessionId);
      reopened.initialize();
      expect(reopened.getSessionInfo().meta).toEqual(updated.meta);

      expect(reopened.setMeta(null)).toEqual({ ok: true, meta: null });
      expect(reopened.getSessionInfo().meta).toBeNull();
      expect(normalizeSessionMeta({ account: {}, items: [] })).toEqual({ ok: true, meta: null });
      expect(normalizeSessionMeta({ items: [{ id: '' }] })).toMatchObject({ ok: false });
    } finally {
      reopened?.close();
      legacy?.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
