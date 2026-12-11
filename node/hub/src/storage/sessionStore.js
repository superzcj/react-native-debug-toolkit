'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { generateDeviceId } = require('../protocol/deviceId');
const { createEventEnvelope, createControlRecord } = require('../protocol/envelope');
const { STALE_TIMEOUT_MS, MAX_ENVELOPE_BYTES, SESSION_NOTE_MAX_CHARS } = require('../protocol/constants');
const { validateWireEvent } = require('../protocol/validation');
const { TIME_CLIP_MS, parseIsoInstant, toIsoInstant } = require('../protocol/time');

const EVENT_TIME = "typeof(ts) = 'integer' AND ts BETWEEN 1 AND " + TIME_CLIP_MS;

function timeFilter(timeBasis, sinceMs, untilMs) {
  const eventTime = timeBasis === 'event';
  const column = eventTime ? 'ts' : 'received_at';
  const clauses = eventTime ? [EVENT_TIME] : [];
  const params = [];
  if (Number.isFinite(sinceMs)) {
    const since = eventTime ? sinceMs : toIsoInstant(sinceMs);
    if (since != null) {
      clauses.push(!eventTime && since.length !== 24 ? '0' : column + ' >= ?');
      if (eventTime || since.length === 24) params.push(since);
    }
  }
  if (Number.isFinite(untilMs)) {
    const until = eventTime ? untilMs : toIsoInstant(untilMs);
    if (until != null && (eventTime || until.length === 24)) {
      clauses.push(column + ' <= ?'); params.push(until);
    }
  }
  return { clauses, params };
}

function rowToEvent(row) {
  try {
    return JSON.parse(row.data_json);
  } catch (error) {
    throw new Error('会话数据库事件数据损坏: ' + error.message);
  }
}

class SessionStore {
  constructor(sessionDir, appId, sessionId) {
    this._dir = sessionDir;
    this._appId = appId;
    this._sessionId = sessionId;
    this._dbPath = path.join(sessionDir, 'session.db');
    this._state = null;
    this._db = null;
    this._listeners = new Set();
    this.storageBytes = 0;
    this._purged = false;
  }

  initialize() {
    const exists = fs.existsSync(this._dbPath);
    if (exists) {
      this._state = this._read(db => db.prepare('SELECT * FROM session_state WHERE id = 1').get());
      if (!this._state) throw new Error('Missing session state in ' + this._dbPath);
      this._appId = this._state.app_id;
      return;
    }
    fs.mkdirSync(this._dir, { recursive: true });
    this._openWriter();
    this._db.exec('BEGIN');
    try {
      this._db.exec("CREATE TABLE session_state (" +
        "id INTEGER PRIMARY KEY CHECK (id = 1), app_id TEXT NOT NULL, device_json TEXT NOT NULL," +
        "device_id TEXT NOT NULL, ack INTEGER NOT NULL, last_seen_at TEXT NOT NULL," +
        "started_at TEXT NOT NULL, sync_state TEXT NOT NULL, source_ip TEXT NOT NULL, note TEXT, meta_json TEXT);" +
        "CREATE TABLE events (sequence INTEGER PRIMARY KEY, ts INTEGER NOT NULL," +
        "received_at TEXT NOT NULL, type TEXT NOT NULL, severity TEXT NOT NULL, data_json TEXT NOT NULL);" +
        "CREATE INDEX idx_events_type ON events(type, sequence);" +
        "CREATE INDEX idx_events_ordinary ON events(sequence) WHERE type NOT GLOB 'channel.*';");
      this._db.exec('COMMIT');
    } catch (error) {
      try { this._db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back. */ }
      throw error;
    }
  }

  _read(fn) {
    if (this._db) return fn(this._db);
    let db;
    try {
      db = new DatabaseSync(this._dbPath, { readOnly: true });
      return fn(db);
    }
    catch (error) {
      throw new Error('无法打开会话数据库 ' + this._dbPath + ': ' + error.message, { cause: error });
    } finally { db?.close(); }
  }

  _openWriter() {
    if (this._db) return;
    const db = new DatabaseSync(this._dbPath);
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
    } catch (error) {
      db.close();
      throw error;
    }
    this._db = db;
    this._insert = null;
    this._update = null;
    this._stream = null;
  }

  open(params, sourceIp) {
    const ack = this._state?.ack ?? 0;
    if (params.clientAckThrough > ack) {
      return { ok: false, code: 'SESSION_EXPIRED', message: 'Previously acknowledged events are missing. Start a new session.' };
    }
    const deviceJson = JSON.stringify(params.device);
    if (this._state && (deviceJson !== this._state.device_json
        || params.appId && params.appId !== this._appId)) {
      return { ok: false, code: 'SESSION_METADATA_CONFLICT' };
    }

    const isResume = !!this._state;
    const now = new Date().toISOString();
    if (!isResume) {
      const deviceId = generateDeviceId(this._appId, params.device.platform,
        params.device.manufacturer, params.device.model, sourceIp);
      const startedAt = toIsoInstant(params.startedAt) || parseIsoInstant(params.startedAt) && params.startedAt || now;
      this._state = this._db.prepare(
        "INSERT INTO session_state (id, app_id, device_json, device_id, ack, last_seen_at, started_at, sync_state, source_ip) VALUES (1, ?, ?, ?, 0, ?, ?, 'live', ?) RETURNING *",
      ).get(this._appId, deviceJson, deviceId, now, startedAt, sourceIp);
    } else {
      this._state.last_seen_at = now;
      this._state.sync_state = 'live';
    }
    return {
      ok: true, isResume, sessionId: this._sessionId, deviceId: this._state.device_id,
      ackThrough: ack, expectedSequence: ack + 1, rejected: [],
    };
  }

  appendEvents(firstSequence, wireEvents, storageFull = false) {
    if (this._purged) return { ok: false, code: 'SESSION_EXPIRED' };
    const ackThrough = this._state.ack;
    const expectedSequence = ackThrough + 1;
    if (firstSequence > expectedSequence) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'Gap detected', expectedSequence };
    }

    const last = firstSequence + (wireEvents.length - 1);
    const rejected = firstSequence <= ackThrough ? this._read(db => db.prepare(
      "SELECT data_json FROM events WHERE type = 'event_rejected' AND sequence BETWEEN ? AND ? ORDER BY sequence",
    ).all(firstSequence, Math.min(last, ackThrough)).map(row => rowToEvent(row).data)) : [];
    if (last <= ackThrough) return { ok: true, ackThrough, expectedSequence, rejected };
    if (storageFull) return { ok: false, code: 'STORAGE_FULL', message: 'Hub storage is full' };

    this._openWriter();
    this._insert ??= this._db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)');
    this._update ??= this._db.prepare('UPDATE session_state SET ack = ?, last_seen_at = ?, sync_state = ? WHERE id = 1');
    const meta = { sessionId: this._sessionId, appId: this._appId, deviceId: this._state.device_id };
    const lastSeenAt = new Date().toISOString();
    const channels = this._channels();
    this._db.exec('BEGIN');
    try {
      for (let i = Math.max(0, expectedSequence - firstSequence); i < wireEvents.length; i++) {
        const wire = wireEvents[i];
        const message = validateWireEvent(wire, channels);
        let event = message ? null : createEventEnvelope(wire, meta);
        let json = event && JSON.stringify(event);
        if (message || Buffer.byteLength(json) > MAX_ENVELOPE_BYTES) {
          const rejection = message
            ? { sequence: wire.sequence, reason: 'VALIDATION_ERROR', message }
            : { sequence: wire.sequence, reason: 'ENVELOPE_TOO_LARGE' };
          rejected.push(rejection);
          event = createControlRecord('event_rejected', meta, rejection);
          json = JSON.stringify(event);
        }
        this._insert.run(event.sequence, event.timestamp, event.receivedAt, event.type, event.severity, json);
      }
      this._update.run(last, lastSeenAt, this._state.sync_state);
      this._db.exec('COMMIT');
    } catch (error) {
      try { this._db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back. */ }
      throw error;
    }

    this._state.ack = last;
    this._state.last_seen_at = lastSeenAt;
    for (const listener of this._listeners) {
      try { listener(); } catch (error) { console.error(error); }
    }
    return { ok: true, ackThrough: last, expectedSequence: last + 1, rejected };
  }

  _device() {
    return this._deviceCache ??= JSON.parse(this._state.device_json);
  }

  _channels() {
    return this._channelIds ??= new Set(this._device().logChannels?.map(channel => channel.id));
  }

  _meta() {
    const raw = this._state?.meta_json ?? null;
    if (this._metaCacheRaw === raw) return this._metaCache;
    this._metaCacheRaw = raw;
    if (!raw) {
      this._metaCache = null;
      return null;
    }
    try {
      this._metaCache = JSON.parse(raw);
    } catch {
      this._metaCache = null;
    }
    return this._metaCache;
  }

  setNote(rawNote) {
    if (this._purged) return { ok: false, code: 'SESSION_EXPIRED' };
    if (rawNote !== null && typeof rawNote !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'note must be a string or null' };
    }
    const note = rawNote?.replace(/\s+/g, ' ').trim() || null;
    if (note && note.length > SESSION_NOTE_MAX_CHARS) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `note must be at most ${SESSION_NOTE_MAX_CHARS} characters` };
    }
    const archived = !this._db;
    this._openWriter();
    try {
      this._db.exec('BEGIN IMMEDIATE');
      try {
        if (!Object.hasOwn(this._state, 'note')
            && !this._db.prepare('PRAGMA table_info(session_state)').all().some(column => column.name === 'note')) {
          this._db.exec('ALTER TABLE session_state ADD COLUMN note TEXT');
        }
        this._db.prepare('UPDATE session_state SET note = ? WHERE id = 1').run(note);
        this._db.exec('COMMIT');
      } catch (error) {
        try { this._db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back. */ }
        throw error;
      }
      this._state.note = note;
      return { ok: true, note };
    } finally {
      if (archived) this.archive();
    }
  }

  setMeta(meta) {
    if (this._purged) return { ok: false, code: 'SESSION_EXPIRED' };
    const metaJson = meta ? JSON.stringify(meta) : null;
    const archived = !this._db;
    this._openWriter();
    try {
      this._db.exec('BEGIN IMMEDIATE');
      try {
        if (!Object.hasOwn(this._state, 'meta_json')
            && !this._db.prepare('PRAGMA table_info(session_state)').all().some(column => column.name === 'meta_json')) {
          this._db.exec('ALTER TABLE session_state ADD COLUMN meta_json TEXT');
        }
        this._db.prepare('UPDATE session_state SET meta_json = ? WHERE id = 1').run(metaJson);
        this._db.exec('COMMIT');
      } catch (error) {
        try { this._db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back. */ }
        throw error;
      }
      this._state.meta_json = metaJson;
      this._metaCacheRaw = metaJson;
      this._metaCache = meta;
      return { ok: true, meta };
    } finally {
      if (archived) this.archive();
    }
  }

  heartbeat(syncState) {
    if (this._purged) return { ok: false, code: 'SESSION_EXPIRED' };
    this._state.last_seen_at = new Date().toISOString();
    this._state.sync_state = syncState || 'live';
    return { ok: true, lastSeenAt: this._state.last_seen_at, connectionState: 'active', syncState: this._state.sync_state };
  }

  getSessionInfo() {
    const state = this._state;
    return {
      sessionId: this._sessionId, appId: this._appId, deviceId: state.device_id,
      device: this._device(), ackThrough: state.ack, startedAt: state.started_at,
      lastSeenAt: state.last_seen_at,
      connectionState: Date.now() - Date.parse(state.last_seen_at) <= STALE_TIMEOUT_MS ? 'active' : 'stale',
      syncState: state.sync_state, sourceIp: state.source_ip, truncated: false,
      note: state.note ?? null, meta: this._meta(),
    };
  }

  queryEvents(options = {}) {
    const { since, until, type, order, ordinaryWindow, severity, text,
      cursor, through, limit, timeBasis = 'received' } = options;
    const tail = order === 'desc' && !!type && cursor == null || ordinaryWindow;
    const maxLimit = Math.max(0, Math.min(Math.ceil(limit || 200), tail ? 1000 : 200));
    const { clauses, params } = timeFilter(timeBasis, parseIsoInstant(since), parseIsoInstant(until));
    if (cursor != null) { clauses.push('sequence > ?'); params.push(cursor); }
    if (through != null) { clauses.push('sequence <= ?'); params.push(through); }
    if (type) { clauses.push('type = ?'); params.push(type); }
    if (ordinaryWindow) clauses.push("type NOT GLOB 'channel.*'");
    if (severity) { clauses.push('severity = ?'); params.push(severity); }
    if (text) {
      clauses.push("instr(lower(json_extract(data_json, '$.data')), ?) > 0");
      params.push(String(text).toLowerCase());
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const rows = this._read(db => db.prepare('SELECT data_json FROM events' + where +
      ' ORDER BY sequence ' + (tail ? 'DESC' : 'ASC') + ' LIMIT ?').all(...params, maxLimit + 1));
    const hasMore = rows.length > maxLimit;
    if (hasMore) rows.pop();
    if (tail) rows.reverse();
    const events = rows.map(rowToEvent);
    return { events, hasMore, nextSequence: events.at(-1)?.sequence ?? cursor };
  }

  streamRows(cursor, byteLimit) {
    const sql = 'SELECT sequence, data_json FROM events WHERE sequence > ? ORDER BY sequence LIMIT 100';
    return this._read(db => {
      const statement = db === this._db ? this._stream ??= db.prepare(sql) : db.prepare(sql);
      const rows = [];
      let bytes = 0;
      for (const row of statement.iterate(cursor)) {
        bytes += Buffer.byteLength(row.data_json) + 1;
        if (bytes > byteLimit) break;
        rows.push(row);
      }
      return rows;
    });
  }

  getEventWindowSummary({ sinceMs, untilMs, timeBasis = 'event', throughSequence = this._state.ack } = {}) {
    const { clauses, params } = timeFilter(timeBasis, sinceMs, untilMs);
    const matches = clauses.join(' AND ') || '1';
    const start = Number.isFinite(sinceMs) ? sinceMs : 1;
    const end = Number.isFinite(untilMs) ? untilMs : TIME_CLIP_MS;
    const through = Math.min(throughSequence, this._state.ack);
    const scan = ' FROM events WHERE sequence <= ?';
    return this._read(db => {
      const bounds = db.prepare('SELECT count(*) FILTER (WHERE ' + matches + ') AS matched,' +
        ' min(ts) FILTER (WHERE ' + EVENT_TIME + ') AS minEvent, max(ts) FILTER (WHERE ' + EVENT_TIME + ') AS maxEvent,' +
        ' min(received_at) AS minReceived, max(received_at) AS maxReceived' + scan).get(...params, through);
      const nearest = db.prepare('SELECT ts' + scan + ' AND ' + EVENT_TIME +
        ' ORDER BY max(? - ts, ts - ?, 0), sequence LIMIT 1').get(through, start, end);
      return {
        matchedEventCount: bounds.matched,
        eventTimeRange: bounds.minEvent == null ? null : { since: toIsoInstant(bounds.minEvent), until: toIsoInstant(bounds.maxEvent) },
        receivedTimeRange: bounds.minReceived == null ? null : { since: bounds.minReceived, until: bounds.maxReceived },
        nearestEventTimestamp: toIsoInstant(nearest?.ts),
      };
    });
  }

  selectContext(options = {}) {
    const { selectContextFromEvents } = require('./contextSelector');
    const { maxEvents = 200, errorLimit = 50, adjacent = 3, timeBasis = 'event' } = options;
    const { clauses, params } = timeFilter(timeBasis, options.sinceMs, options.untilMs);
    const through = Math.min(options.throughSequence ?? this._state.ack, this._state.ack);
    const where = clauses.length ? ' AND ' + clauses.join(' AND ') : '';
    const scan = ' FROM events WHERE sequence <= ?' + where;

    return this._read(db => {
      const totals = db.prepare('SELECT type, count(*) AS n,' +
        ' min(ts) FILTER (WHERE ' + EVENT_TIME + ') AS minEvent, max(ts) FILTER (WHERE ' + EVENT_TIME + ') AS maxEvent,' +
        ' min(received_at) AS minReceived, max(received_at) AS maxReceived' +
        ' FROM events NOT INDEXED WHERE sequence <= ?' + where + ' GROUP BY type').all(through, ...params);
      const invalidTimestampCount = timeBasis === 'event'
        ? db.prepare('SELECT count(*) AS n FROM events WHERE sequence <= ? AND NOT (' + EVENT_TIME + ')').get(through).n
        : 0;
      const candidates = new Map();
      const add = rows => {
        for (const row of rows) {
          if (!candidates.has(row.sequence)) candidates.set(row.sequence, rowToEvent(row));
        }
      };
      add(db.prepare('SELECT sequence, data_json' + scan + ' ORDER BY sequence DESC LIMIT ?').all(through, ...params, maxEvents));
      if (errorLimit > 0) {
        const anchors = db.prepare('SELECT sequence, data_json' + scan +
          " AND severity IN ('error', 'fatal') ORDER BY sequence DESC LIMIT ?").all(through, ...params, errorLimit);
        add(anchors);
        if (anchors.length && adjacent > 0) {
          const before = db.prepare('SELECT sequence, data_json FROM events WHERE sequence < ?' + where + ' ORDER BY sequence DESC LIMIT ?');
          const after = db.prepare('SELECT sequence, data_json' + scan + ' AND sequence > ? ORDER BY sequence LIMIT ?');
          for (const anchor of anchors) {
            add(before.all(anchor.sequence, ...params, adjacent));
            add(after.all(through, ...params, anchor.sequence, adjacent));
          }
        }
      }
      return selectContextFromEvents([...candidates.values()].sort((a, b) => a.sequence - b.sequence), {
        ...options, maxEvents, errorLimit, adjacent, session: this.getSessionInfo(), invalidTimestampCount, totals,
      });
    });
  }

  getEvent(sequence) {
    const row = this._read(db => db.prepare('SELECT data_json FROM events WHERE sequence = ?').get(sequence));
    return row ? rowToEvent(row) : null;
  }

  addListener(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  getTotalBytes() {
    return [this._dbPath, this._dbPath + '-wal', this._dbPath + '-shm']
      .reduce((sum, file) => sum + (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0);
  }

  archive() {
    if (!this._db) return;
    this._db.close();
    this._db = this._insert = this._update = this._stream = null;
  }

  close() {
    for (const listener of this._listeners) listener(true);
    this._listeners.clear();
    this.archive();
  }

  purge() {
    this._purged = true;
    this.close();
    for (const file of [this._dbPath, this._dbPath + '-wal', this._dbPath + '-shm']) {
      fs.rmSync(file, { force: true });
    }
    try { fs.rmdirSync(this._dir); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
  }
}

module.exports = { SessionStore };
