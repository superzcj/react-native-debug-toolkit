'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { Mutex, atomicWriteJson } = require('./fsUtils');
const { generateDeviceId } = require('../protocol/deviceId');
const { createEventEnvelope, createControlRecord } = require('../protocol/envelope');
const { STALE_TIMEOUT_MS, SESSION_NOTE_MAX_CHARS } = require('../protocol/constants');
const { TIME_CLIP_MS, isValidTimestampMs, parseIsoInstant, toIsoInstant } = require('../protocol/time');

function rowToEvent(row) {
  try {
    return JSON.parse(row.data_json);
  } catch (error) {
    throw new Error(`会话数据库事件数据损坏: ${error.message}`);
  }
}

class SessionStore {
  constructor(sessionDir, appId, sessionId) {
    this._dir = sessionDir;
    this._appId = appId;
    this._sessionId = sessionId;
    this._manifestPath = path.join(sessionDir, 'manifest.json');
    this._dbPath = path.join(sessionDir, 'session.db');
    this._mutex = new Mutex();
    this._manifest = null;
    this._ackThrough = 0;
    this._device = null;
    this._deviceId = null;
    this._lastSeenAt = null;
    this._startedAt = null;
    this._syncState = 'live';
    this._sourceIp = null;
    this._truncated = false;
    this._note = null;
    this._db = null;
    this._listeners = new Set();
  }

  initialize() {
    fs.mkdirSync(this._dir, { recursive: true });
    this._loadManifest();
    this._openDatabase();
  }

  _loadManifest() {
    try {
      const raw = fs.readFileSync(this._manifestPath, 'utf8');
      this._manifest = JSON.parse(raw);
      this._ackThrough = Number(this._manifest.ackThrough) || 0;
      this._device = this._manifest.device || null;
      this._deviceId = this._manifest.deviceId || null;
      this._lastSeenAt = this._manifest.lastSeenAt || this._manifest.lastActiveAt || null;
      this._startedAt = this._manifest.startedAt || null;
      this._syncState = this._manifest.syncState || 'live';
      this._sourceIp = this._manifest.sourceIp || null;
      this._truncated = !!this._manifest.truncated;
      this._note = typeof this._manifest.note === 'string' && this._manifest.note.trim()
        ? this._manifest.note.trim()
        : null;
    } catch {
      this._manifest = null;
      this._ackThrough = 0;
    }
  }

  _openDatabase() {
    let db;
    try {
      db = new DatabaseSync(this._dbPath);
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = FULL');
      db.exec(`CREATE TABLE IF NOT EXISTS events(
        session_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        received_at TEXT NOT NULL,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        data_json TEXT NOT NULL,
        PRIMARY KEY (session_id, sequence)
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_events_type ON events(session_id, type)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_events_severity ON events(session_id, severity)');
      db.prepare(
        'DELETE FROM events WHERE session_id = ? AND sequence > ?',
      ).run(this._sessionId, this._ackThrough);
      this._db = db;
    } catch (error) {
      try { db?.close(); } catch { /* ignore */ }
      throw new Error(`无法打开会话数据库 ${this._dbPath}: ${error.message}`);
    }
  }

  _saveManifest() {
    this._manifest = {
      sessionId: this._sessionId,
      appId: this._appId,
      deviceId: this._deviceId,
      device: this._device,
      ackThrough: this._ackThrough,
      lastSeenAt: this._lastSeenAt,
      lastActiveAt: this._lastSeenAt,
      startedAt: this._startedAt,
      syncState: this._syncState,
      sourceIp: this._sourceIp,
      truncated: this._truncated,
      note: this._note,
      updatedAt: new Date().toISOString(),
    };
    atomicWriteJson(this._manifestPath, this._manifest);
  }

  async open(params, sourceIp) {
    await this._mutex.acquire();
    try {
      if (this._manifest) {
        if (this._manifest.appId !== this._appId) {
          return { ok: false, code: 'SESSION_METADATA_CONFLICT' };
        }
        if (JSON.stringify(this._device || {}) !== JSON.stringify(params.device || {})) {
          return { ok: false, code: 'SESSION_METADATA_CONFLICT' };
        }
      }

      const deviceId = generateDeviceId(
        this._appId,
        params.device?.platform,
        params.device?.manufacturer,
        params.device?.model,
        sourceIp,
      );

      const isResume = !!this._manifest;
      this._device = params.device;
      this._deviceId = deviceId;
      this._lastSeenAt = new Date().toISOString();
      this._syncState = 'live';
      this._sourceIp = sourceIp;
      if (!this._startedAt) {
        this._startedAt = params.startedAt
          ? new Date(params.startedAt).toISOString()
          : this._lastSeenAt;
      }

      this._saveManifest();

      return {
        ok: true,
        isResume,
        sessionId: this._sessionId,
        deviceId,
        ackThrough: this._ackThrough,
        expectedSequence: this._ackThrough + 1,
        rejected: [],
      };
    } finally {
      this._mutex.release();
    }
  }

  async appendEvents(firstSequence, wireEvents) {
    await this._mutex.acquire();
    try {
      const expectedSeq = this._ackThrough + 1;
      let startIdx = 0;

      if (firstSequence <= this._ackThrough) {
        const skipCount = this._ackThrough - firstSequence + 1;
        if (skipCount >= wireEvents.length) {
          return {
            ok: true,
            ackThrough: this._ackThrough,
            expectedSequence: expectedSeq,
            rejected: [],
          };
        }
        startIdx = skipCount;
        if (wireEvents[startIdx].sequence !== expectedSeq) {
          return {
            ok: false,
            code: 'INVALID_ARGUMENT',
            message: 'Non-contiguous sequence after duplicate prefix',
          };
        }
      } else if (firstSequence > expectedSeq) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          message: `Gap detected: expected sequence ${expectedSeq}, got ${firstSequence}`,
          expectedSequence: expectedSeq,
        };
      }

      const newEvents = wireEvents.slice(startIdx);
      if (newEvents.length === 0) {
        return {
          ok: true,
          ackThrough: this._ackThrough,
          expectedSequence: expectedSeq,
          rejected: [],
        };
      }

      for (let i = 0; i < newEvents.length; i += 1) {
        const expected = expectedSeq + i;
        if (newEvents[i].sequence !== expected) {
          return {
            ok: false,
            code: 'INVALID_ARGUMENT',
            message: `Non-contiguous sequence: expected ${expected}, got ${newEvents[i].sequence}`,
          };
        }
      }

      const sessionMeta = {
        sessionId: this._sessionId,
        appId: this._appId,
        deviceId: this._deviceId,
      };

      const batch = [];
      const rejected = [];
      for (const wireEvent of newEvents) {
        try {
          const envelope = createEventEnvelope(wireEvent, sessionMeta);
          const json = JSON.stringify(envelope);
          if (Buffer.byteLength(json) > 64 * 1024) {
            const control = createControlRecord('event_rejected', sessionMeta, {
              sequence: wireEvent.sequence,
              reason: 'ENVELOPE_TOO_LARGE',
              originalType: wireEvent.type,
            });
            batch.push([control, JSON.stringify(control)]);
            rejected.push({ sequence: wireEvent.sequence, reason: 'ENVELOPE_TOO_LARGE' });
          } else {
            batch.push([envelope, json]);
          }
        } catch (error) {
          const control = createControlRecord('event_rejected', sessionMeta, {
            sequence: wireEvent.sequence,
            reason: 'VALIDATION_ERROR',
            message: error.message,
          });
          batch.push([control, JSON.stringify(control)]);
          rejected.push({
            sequence: wireEvent.sequence,
            reason: 'VALIDATION_ERROR',
            message: error.message,
          });
        }
      }

      const insert = this._db.prepare(
        'INSERT INTO events(session_id, sequence, ts, received_at, type, severity, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      this._db.exec('BEGIN');
      try {
        for (const [envelope, json] of batch) {
          insert.run(
            this._sessionId,
            envelope.sequence,
            envelope.timestamp,
            envelope.receivedAt,
            envelope.type,
            envelope.severity,
            json,
          );
        }
        this._db.exec('COMMIT');
      } catch (error) {
        try { this._db.exec('ROLLBACK'); } catch { /* preserve original error */ }
        throw error;
      }

      this._ackThrough = expectedSeq + newEvents.length - 1;
      this._lastSeenAt = new Date().toISOString();
      this._saveManifest();

      if (this._listeners.size) {
        const envelopes = batch.map(([envelope]) => envelope);
        for (const listener of this._listeners) {
          try { listener(envelopes); } catch { /* ignore */ }
        }
      }

      return {
        ok: true,
        ackThrough: this._ackThrough,
        expectedSequence: this._ackThrough + 1,
        rejected,
      };
    } finally {
      this._mutex.release();
    }
  }

  async heartbeat(syncState) {
    await this._mutex.acquire();
    try {
      this._lastSeenAt = new Date().toISOString();
      this._syncState = syncState || 'live';
      this._saveManifest();
      return {
        ok: true,
        lastSeenAt: this._lastSeenAt,
        connectionState: 'active',
        syncState: this._syncState,
      };
    } finally {
      this._mutex.release();
    }
  }

  async setNote(rawNote) {
    if (rawNote !== null && typeof rawNote !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'note must be a string or null' };
    }
    const normalized = rawNote == null ? null : rawNote.replace(/\s+/g, ' ').trim();
    const nextNote = normalized ? normalized : null;
    if (nextNote && nextNote.length > SESSION_NOTE_MAX_CHARS) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: `note must be at most ${SESSION_NOTE_MAX_CHARS} characters`,
      };
    }
    await this._mutex.acquire();
    try {
      this._note = nextNote;
      this._saveManifest();
      return { ok: true, sessionId: this._sessionId, note: this._note };
    } finally {
      this._mutex.release();
    }
  }

  getConnectionState() {
    if (!this._lastSeenAt) return 'stale';
    const elapsed = Date.now() - new Date(this._lastSeenAt).getTime();
    return elapsed <= STALE_TIMEOUT_MS ? 'active' : 'stale';
  }

  getSessionInfo() {
    return {
      sessionId: this._sessionId,
      appId: this._appId,
      deviceId: this._deviceId,
      device: this._device,
      ackThrough: this._ackThrough,
      lastSeenAt: this._lastSeenAt,
      startedAt: this._startedAt,
      connectionState: this.getConnectionState(),
      syncState: this._syncState,
      sourceIp: this._sourceIp,
      truncated: this._truncated,
      note: this._note,
    };
  }

  queryEvents(options) {
    const {
      since,
      until,
      type,
      order,
      ordinaryWindow,
      severity,
      text,
      cursor: fromSequence,
      limit,
      timeBasis = 'received',
    } = options || {};
    const typeTail = order === 'desc' && !!type && fromSequence == null;
    const tail = typeTail || ordinaryWindow;
    const maxLimit = Math.max(0, Math.min(Math.ceil(limit || 200), tail ? 1000 : 200));
    const where = [];
    const params = [];
    if (fromSequence !== undefined && fromSequence !== null) {
      where.push('sequence > ?');
      params.push(fromSequence);
    }
    if (since && timeBasis === 'received') {
      where.push('received_at >= ?');
      params.push(since);
    }
    if (until && timeBasis === 'received') {
      where.push('received_at <= ?');
      params.push(until);
    }
    if (type) {
      where.push('type = ?');
      params.push(type);
    }
    if (ordinaryWindow) {
      where.push("type NOT GLOB 'channel.*'");
    }
    if (severity) {
      where.push('severity = ?');
      params.push(severity);
    }
    if (text) {
      where.push("instr(lower(json_extract(data_json, '$.data')), ?) > 0");
      params.push(String(text).toLowerCase());
    }

    const sinceMs = timeBasis === 'event' && since ? parseIsoInstant(since) : null;
    const untilMs = timeBasis === 'event' && until ? parseIsoInstant(until) : null;
    if (timeBasis === 'event') {
      where.push("typeof(ts) = 'integer' AND ts BETWEEN 1 AND ?");
      params.push(TIME_CLIP_MS);
      if (sinceMs != null) {
        where.push('ts >= ?');
        params.push(sinceMs);
      }
      if (untilMs != null) {
        where.push('ts <= ?');
        params.push(untilMs);
      }
    }

    const whereSql = where.length ? ` AND ${where.join(' AND ')}` : '';
    const total = this._db.prepare(
      `SELECT COUNT(*) AS total FROM events WHERE session_id = ?${whereSql}`,
    ).get(this._sessionId, ...params).total;
    const events = this._db.prepare(
      `SELECT data_json FROM events${typeTail ? ' INDEXED BY idx_events_type' : ''} WHERE session_id = ?${whereSql} ORDER BY sequence ${tail ? 'DESC' : 'ASC'} LIMIT ?`,
    ).all(this._sessionId, ...params, maxLimit).map(rowToEvent);
    if (tail) {
      events.reverse();
    }

    return {
      events,
      hasMore: total > maxLimit,
      nextSequence: events.length > 0 ? events[events.length - 1].sequence : fromSequence,
      total,
    };
  }

  getEventWindowSummary({
    sinceMs = -Infinity,
    untilMs = Infinity,
    timeBasis = 'event',
    throughSequence = this._ackThrough,
  } = {}) {
    let matchedEventCount = 0;
    let minEvent = Infinity;
    let maxEvent = -Infinity;
    let minReceived = Infinity;
    let maxReceived = -Infinity;
    let nearestTimestamp = null;
    let nearestDistance = Infinity;
    const rows = this._db.prepare(
      'SELECT ts, received_at FROM events WHERE session_id = ? AND sequence <= ? ORDER BY sequence',
    ).iterate(this._sessionId, throughSequence);
    for (const row of rows) {
      const eventMs = isValidTimestampMs(row.ts) ? row.ts : null;

      if (eventMs != null) {
        minEvent = Math.min(minEvent, eventMs);
        maxEvent = Math.max(maxEvent, eventMs);
        let distance = 0;
        if (Number.isFinite(sinceMs) && eventMs < sinceMs) {
          distance = sinceMs - eventMs;
        } else if (Number.isFinite(untilMs) && eventMs > untilMs) {
          distance = eventMs - untilMs;
        }
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearestTimestamp = eventMs;
        }
      }

      const receivedMs = parseIsoInstant(row.received_at);
      if (receivedMs != null) {
        minReceived = Math.min(minReceived, receivedMs);
        maxReceived = Math.max(maxReceived, receivedMs);
      }

      const time = timeBasis === 'event' ? eventMs : timeBasis === 'received' ? receivedMs : null;
      if (time != null && sinceMs <= time && time <= untilMs) {
        matchedEventCount += 1;
      }
    }

    const toRange = (min, max) => {
      const since = toIsoInstant(min);
      const until = toIsoInstant(max);
      return since && until ? { since, until } : null;
    };

    return {
      matchedEventCount,
      eventTimeRange: toRange(minEvent, maxEvent),
      receivedTimeRange: toRange(minReceived, maxReceived),
      nearestEventTimestamp: nearestTimestamp == null ? null : toIsoInstant(nearestTimestamp),
    };
  }

  selectContext(options = {}) {
    const { selectContextFromEvents } = require('./contextSelector');
    const bounded = Number.isFinite(options.throughSequence);
    const where = bounded ? ' AND sequence <= ?' : '';
    const params = bounded ? [this._sessionId, options.throughSequence] : [this._sessionId];
    const statement = this._db.prepare(
      `SELECT data_json FROM events WHERE session_id = ?${where} ORDER BY sequence`,
    );
    function* events() {
      for (const row of statement.iterate(...params)) yield rowToEvent(row);
    }
    return selectContextFromEvents(events(), { ...options, session: this.getSessionInfo() });
  }

  getEvent(sequence) {
    const row = this._db.prepare(
      'SELECT data_json FROM events WHERE session_id = ? AND sequence = ?',
    ).get(this._sessionId, sequence);
    return row ? rowToEvent(row) : null;
  }

  addListener(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  getTotalBytes() {
    let total = 0;
    for (const filePath of [
      this._dbPath,
      `${this._dbPath}-wal`,
      `${this._dbPath}-shm`,
      this._manifestPath,
    ]) {
      try { total += fs.statSync(filePath).size; } catch { /* missing */ }
    }
    return total;
  }

  close() {
    this._listeners.clear();
    if (this._db) {
      this._db.close();
      this._db = null;
    }
  }

  purge() {
    this.close();
    for (const filePath of [
      this._manifestPath,
      this._dbPath,
      `${this._dbPath}-wal`,
      `${this._dbPath}-shm`,
    ]) {
      try { fs.unlinkSync(filePath); } catch { /* missing */ }
    }
    try { fs.rmdirSync(this._dir); } catch { /* not empty / missing */ }
  }
}

module.exports = { SessionStore };
