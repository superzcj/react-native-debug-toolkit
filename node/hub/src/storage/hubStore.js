'use strict';

const fs = require('fs');
const path = require('path');
const { SessionStore } = require('./sessionStore');
const {
  RETENTION_MS, MAX_STORAGE_BYTES,
  PROTOCOL_VERSION, CANONICAL_VERSION,
} = require('../protocol/constants');

function safeAppDir(appId) {
  return appId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);
}

function encodeSessionCursor(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decodeSessionCursor(value) {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
}

function decodeSessionCursorStrict(cursor, appId, order) {
  let decoded;
  try {
    decoded = decodeSessionCursor(cursor);
  } catch (_err) {
    const err = new Error('malformed session cursor');
    err.code = 'CURSOR_INVALID';
    throw err;
  }
  if (!decoded || decoded.version !== 1 || decoded.order !== order) {
    const err = new Error('session cursor conflict');
    err.code = 'CURSOR_INVALID';
    throw err;
  }
  if (appId && decoded.appId !== appId) {
    const err = new Error('session cursor app mismatch');
    err.code = 'CURSOR_INVALID';
    throw err;
  }
  if (typeof decoded.afterSessionId !== 'string') {
    const err = new Error('session cursor missing afterSessionId');
    err.code = 'CURSOR_INVALID';
    throw err;
  }
  return decoded;
}

class HubStore {
  constructor(dataDir) {
    this._dataDir = dataDir;
    this._sessions = new Map();
    this._cleanupTimer = null;
    this._initialized = false;
    this._advertiseUrl = null;
    this._storageBytes = 0;
  }

  async initialize() {
    fs.mkdirSync(this._dataDir, { recursive: true });
    this._loadExistingSessions();
    await this.runCleanup();
    this._cleanupTimer = setInterval(() => this.runCleanup().catch(error => console.error(error)), 60 * 60 * 1000);
    this._initialized = true;
  }

  _loadExistingSessions() {
    for (const app of fs.readdirSync(this._dataDir, { withFileTypes: true })) {
      if (!app.isDirectory()) continue;
      const appPath = path.join(this._dataDir, app.name);
      for (const dir of fs.readdirSync(appPath, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const sessionPath = path.join(appPath, dir.name);
        if (fs.existsSync(path.join(sessionPath, 'manifest.json'))) {
          throw new Error('Old Hub data at ' + sessionPath + '. Start with a fresh --data-dir.');
        }
        if (!fs.existsSync(path.join(sessionPath, 'session.db'))) continue;
        const store = new SessionStore(sessionPath, app.name, dir.name);
        this._measure(store);
        try {
          store.initialize();
          this._sessions.set(dir.name, store);
        } catch (error) {
          if (error.cause?.message.includes('no such table: session_state')) {
            throw new Error('Old Hub data at ' + sessionPath + '. Start with a fresh --data-dir.', { cause: error });
          }
          console.error(error.message);
        }
      }
    }
  }

  isReady() { return this._initialized; }

  getHubInfo() {
    return {
      protocolVersion: PROTOCOL_VERSION,
      canonicalVersion: CANONICAL_VERSION,
      advertiseUrl: this._advertiseUrl,
    };
  }

  setAdvertiseUrl(advertiseUrl) { this._advertiseUrl = advertiseUrl; }

  openSession(appId, sessionId, params, sourceIp) {
    let store = this.getSession(sessionId);
    if (store) return store.open({ ...params, appId }, sourceIp);
    if (params.clientAckThrough > 0) {
      return { ok: false, code: 'SESSION_EXPIRED', message: 'Previously acknowledged session is missing. Start a new session.' };
    }
    if (this.isStorageFull()) return { ok: false, code: 'STORAGE_FULL', message: 'Hub storage is full' };

    const sessionDir = path.join(this._dataDir, safeAppDir(appId), sessionId);
    if (fs.existsSync(path.join(sessionDir, 'session.db'))) {
      return { ok: false, code: 'SESSION_EXPIRED', message: 'The saved session is unreadable. Start a new session.' };
    }
    store = new SessionStore(sessionDir, appId, sessionId);
    try {
      store.initialize();
      const result = store.open(params, sourceIp);
      this._sessions.set(sessionId, store);
      this._measure(store);
      return result;
    } catch (error) {
      try { store.purge(); } catch (cleanupError) { console.error(cleanupError); }
      throw error;
    }
  }

  appendEvents(session, firstSequence, events) {
    try {
      return session.appendEvents(firstSequence, events, this.isStorageFull());
    } finally {
      this._measure(session);
    }
  }

  setSessionNote(session, note) {
    try {
      return session.setNote(note);
    } finally {
      this._measure(session);
    }
  }

  setSessionMeta(session, meta) {
    try {
      return session.setMeta(meta);
    } finally {
      this._measure(session);
    }
  }

  getSession(sessionId) {
    const store = this._sessions.get(sessionId);
    if (store?.getSessionInfo().connectionState === 'stale') {
      store.archive();
      this._measure(store);
    }
    return store || null;
  }

  listAppIds() {
    return [...new Set([...this._sessions.values()].map(store => store.getSessionInfo().appId))]
      .filter(Boolean)
      .sort();
  }

  listSessions(appId, options) {
    const {
      limit,
      cursor = null,
      order = 'activity',
      eventWindow = null,
      activeFirst,
    } = options || {};
    const maxLimit = Math.min(limit || 50, 50);

    const sessions = [];
    const storesById = new Map();
    for (const [, store] of this._sessions) {
      const info = store.getSessionInfo();
      if (appId && info.appId !== appId) continue;
      sessions.push(info);
      storesById.set(info.sessionId, store);
    }

    const total = sessions.length;
    let sorted;

    if (order === 'sessionId') {
      sorted = sessions.slice().sort((a, b) => a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0);
      if (cursor) {
        const decoded = decodeSessionCursorStrict(cursor, appId, order);
        sorted = sorted.filter((info) => info.sessionId > decoded.afterSessionId);
      }
    } else {
      if (cursor) {
        const err = new Error('activity order does not support cursors');
        err.code = 'CURSOR_INVALID';
        throw err;
      }
      sorted = sessions.slice().sort((a, b) => {
        if (activeFirst !== false) {
          if (a.connectionState === 'active' && b.connectionState !== 'active') return -1;
          if (b.connectionState === 'active' && a.connectionState !== 'active') return 1;
        }
        return (b.lastSeenAt || '').localeCompare(a.lastSeenAt || '');
      });
    }

    const remaining = sorted;
    const page = remaining.slice(0, maxLimit);
    const omitted = Math.max(0, remaining.length - page.length);
    const hasMore = omitted > 0;
    const last = page[page.length - 1];
    const nextCursor = hasMore && order === 'sessionId' && last
      ? encodeSessionCursor({
        version: 1,
        appId: appId || last.appId,
        order,
        afterSessionId: last.sessionId,
      })
      : null;

    if (eventWindow) {
      for (const info of page) {
        const store = storesById.get(info.sessionId);
        info.observation = store.getEventWindowSummary({ ...eventWindow, throughSequence: info.ackThrough });
      }
    }

    return {
      sessions: page,
      total,
      omitted,
      hasMore,
      nextCursor,
    };
  }

  _measure(store) {
    const previous = store.storageBytes ?? 0;
    store.storageBytes = store.getTotalBytes();
    this._storageBytes += store.storageBytes - previous;
  }

  getStorageUsage() {
    return this._storageBytes;
  }

  isStorageFull() {
    return this._storageBytes >= MAX_STORAGE_BYTES;
  }

  async runCleanup() {
    const now = Date.now();
    for (const [sessionId, store] of this._sessions) {
      const info = store.getSessionInfo();
      if (now - Date.parse(info.lastSeenAt) > RETENTION_MS) {
        store.purge();
        this._sessions.delete(sessionId);
        this._measure(store);
        try { fs.rmdirSync(path.join(this._dataDir, safeAppDir(info.appId))); }
        catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
      } else if (info.connectionState === 'stale') {
        store.archive();
        this._measure(store);
      }
    }
  }

  close() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    for (const [, store] of this._sessions) {
      store.close();
    }
    this._sessions.clear();
    this._storageBytes = 0;
    this._initialized = false;
  }
}

module.exports = { HubStore, safeAppDir, encodeSessionCursor, decodeSessionCursor };
