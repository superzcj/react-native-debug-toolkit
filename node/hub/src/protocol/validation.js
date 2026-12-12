'use strict';

const {
  APP_ID_PATTERN, TYPE_PATTERN, SESSION_ID_LENGTH, SEVERITIES,
  PLATFORM_MAX_BYTES, OS_VERSION_MAX_BYTES, MANUFACTURER_MAX_BYTES,
  MODEL_MAX_BYTES, APP_VERSION_MAX_BYTES, BUILD_NUMBER_MAX_BYTES,
  NATIVE_APP_ID_MAX_BYTES, MAX_EVENT_WIRE_BYTES,
  SESSION_META_MAX_BYTES, SESSION_META_MAX_ITEMS, SESSION_META_MAX_TAGS,
  SESSION_META_FIELD_MAX_CHARS, SESSION_META_TAG_KEY_MAX_CHARS,
} = require('./constants');

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENDPOINT_RE = /^http:\/\/[^/\s@:]+(?::\d+)?$/;
const RFC1918_RE = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})$/;
const LOOPBACK_RE = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|::1)$/i;

function isValidAppId(value) {
  return typeof value === 'string' && value !== '.' && value !== '..' && APP_ID_PATTERN.test(value);
}

function isValidSessionId(value) {
  return typeof value === 'string' && value.length === SESSION_ID_LENGTH && UUID_V4_RE.test(value);
}

function isValidEventType(value) {
  return typeof value === 'string' && TYPE_PATTERN.test(value);
}

function isValidSeverity(value) {
  return typeof value === 'string' && SEVERITIES.includes(value);
}

function normalizeSeverity(value) {
  if (isValidSeverity(value)) return value;
  const lower = typeof value === 'string' ? value.toLowerCase() : '';
  if (SEVERITIES.includes(lower)) return lower;
  return 'info';
}

function isValidSequence(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isValidPayloadHash(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function utf8ByteLength(str) {
  return Buffer.byteLength(str, 'utf8');
}

function validateStringField(value, maxBytes, fieldName) {
  if (typeof value !== 'string') return `${fieldName} must be a string`;
  if (utf8ByteLength(value) > maxBytes) return `${fieldName} exceeds ${maxBytes} byte limit`;
  return null;
}

function validateDeviceMetadata(device) {
  if (!device || typeof device !== 'object') return 'device metadata is required';
  const errors = [];

  if (!device.platform || typeof device.platform !== 'string')
    errors.push('platform is required');
  else {
    const e = validateStringField(device.platform, PLATFORM_MAX_BYTES, 'platform');
    if (e) errors.push(e);
  }

  const optional = [
    ['osVersion', OS_VERSION_MAX_BYTES],
    ['manufacturer', MANUFACTURER_MAX_BYTES],
    ['model', MODEL_MAX_BYTES],
    ['appVersion', APP_VERSION_MAX_BYTES],
    ['buildNumber', BUILD_NUMBER_MAX_BYTES],
    ['nativeApplicationId', NATIVE_APP_ID_MAX_BYTES],
  ];

  for (const [field, max] of optional) {
    if (device[field] !== undefined && device[field] !== null) {
      const e = validateStringField(device[field], max, field);
      if (e) errors.push(e);
    }
  }

  if (device.logChannels !== undefined) {
    if (!Array.isArray(device.logChannels) || device.logChannels.length > 16) errors.push('logChannels must contain at most 16 channels');
    else {
      const ids = new Set();
      for (const channel of device.logChannels) {
        let validCategories = true;
        if (channel && channel.categories !== undefined) {
          const seen = new Set();
          validCategories = Array.isArray(channel.categories)
            && channel.categories.length >= 1
            && channel.categories.length <= 8
            && channel.categories.every(cat => typeof cat === 'string' && cat.trim().length > 0 && utf8ByteLength(cat.trim()) <= 24
              && (seen.has(cat.trim().toUpperCase()) ? false : (seen.add(cat.trim().toUpperCase()), true)));
        }
        if (!channel || typeof channel.id !== 'string' || !/^channel\.[A-Za-z0-9_-]{1,40}$/.test(channel.id)
          || ids.has(channel.id) || typeof channel.title !== 'string' || !channel.title.trim() || channel.title.length > 80
          || !validCategories)
          errors.push('Invalid log channel descriptor');
        else ids.add(channel.id);
      }
    }
  }
  return errors.length > 0 ? errors.join('; ') : null;
}

function normalizeEndpoint(value) {
  if (!value || typeof value !== 'string') return null;
  let trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return null;

  // If no protocol, try to add http://
  if (!/^https?:\/\//i.test(trimmed)) {
    // Bare IPv4 or hostname
    if (/^[\d.]+$/.test(trimmed) || /^[a-zA-Z][\w.-]*$/.test(trimmed)) {
      trimmed = `http://${trimmed}:3800`;
    } else if (/^[\d.]+:\d+$/.test(trimmed) || /^[a-zA-Z][\w.-]*:\d+$/.test(trimmed)) {
      trimmed = `http://${trimmed}`;
    } else {
      return null;
    }
  }

  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:') return null;
    if (!url.hostname) return null;
    if (url.username || url.password) return null;
    if (url.pathname !== '/' && url.pathname !== '') return null;
    if (url.search || url.hash) return null;

    const port = url.port || '3800';
    return `http://${url.hostname}:${port}`;
  } catch {
    return null;
  }
}

function isPrivateIp(ip) {
  return RFC1918_RE.test(ip) || LOOPBACK_RE.test(ip);
}

function isLoopback(host) {
  return LOOPBACK_RE.test(host);
}

function validateWireEvent(event, declaredChannels) {
  if (!event || typeof event !== 'object') return 'event must be an object';

  if (!isValidSequence(event.sequence))
    return 'invalid sequence number';
  if (!Number.isSafeInteger(event.timestamp) || event.timestamp <= 0)
    return 'invalid timestamp';
  if (!isValidEventType(event.type))
    return 'invalid event type';
  if (event.type === 'event_rejected' || (event.type.startsWith('channel.') && declaredChannels && !declaredChannels.has(event.type)))
    return 'reserved event type or undeclared log channel';

  const severity = normalizeSeverity(event.severity);
  if (!severity) return 'invalid severity';

  if (event.payloadHash !== undefined && event.payloadHash !== null) {
    if (!isValidPayloadHash(event.payloadHash)) return 'invalid payloadHash';
  }

  const serialized = JSON.stringify(event);
  if (utf8ByteLength(serialized) > MAX_EVENT_WIRE_BYTES)
    return `event exceeds ${MAX_EVENT_WIRE_BYTES} byte wire limit`;

  return null;
}

function normalizeMetaString(value, maxChars, fieldName) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, message: `${fieldName} must be a string` };
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) return { ok: true, value: null };
  if (normalized.length > maxChars) {
    return { ok: false, message: `${fieldName} must be at most ${maxChars} characters` };
  }
  return { ok: true, value: normalized };
}

function normalizeSessionMeta(raw) {
  if (raw === null) return { ok: true, meta: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'meta must be an object or null' };
  }
  const normalized = {};

  if (raw.account !== undefined && raw.account !== null) {
    if (typeof raw.account !== 'object' || Array.isArray(raw.account)) {
      return { ok: false, message: 'meta.account must be an object' };
    }
    const id = normalizeMetaString(raw.account.id, SESSION_META_FIELD_MAX_CHARS, 'meta.account.id');
    if (!id.ok) return id;
    const label = normalizeMetaString(raw.account.label, SESSION_META_FIELD_MAX_CHARS, 'meta.account.label');
    if (!label.ok) return label;
    if (id.value || label.value) {
      normalized.account = {
        ...(id.value ? { id: id.value } : {}),
        ...(label.value ? { label: label.value } : {}),
      };
    }
  }

  if (raw.items !== undefined && raw.items !== null) {
    if (!Array.isArray(raw.items)) return { ok: false, message: 'meta.items must be an array' };
    if (raw.items.length > SESSION_META_MAX_ITEMS) {
      return { ok: false, message: `meta.items must contain at most ${SESSION_META_MAX_ITEMS} items` };
    }
    const seenIds = new Set();
    const items = [];
    for (let i = 0; i < raw.items.length; i++) {
      const entry = raw.items[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, message: `meta.items[${i}] must be an object` };
      }
      const id = normalizeMetaString(entry.id, SESSION_META_FIELD_MAX_CHARS, `meta.items[${i}].id`);
      if (!id.ok) return id;
      if (!id.value) return { ok: false, message: `meta.items[${i}].id is required` };
      if (seenIds.has(id.value)) continue;
      seenIds.add(id.value);
      const label = normalizeMetaString(entry.label, SESSION_META_FIELD_MAX_CHARS, `meta.items[${i}].label`);
      if (!label.ok) return label;
      const detail = normalizeMetaString(entry.detail, SESSION_META_FIELD_MAX_CHARS, `meta.items[${i}].detail`);
      if (!detail.ok) return detail;
      if (entry.active !== undefined && typeof entry.active !== 'boolean') {
        return { ok: false, message: `meta.items[${i}].active must be a boolean` };
      }
      items.push({
        id: id.value,
        ...(label.value ? { label: label.value } : {}),
        ...(detail.value ? { detail: detail.value } : {}),
        ...(entry.active ? { active: true } : {}),
      });
    }
    if (items.length > 0) normalized.items = items;
  }

  if (raw.omittedItems !== undefined) {
    if (!Number.isSafeInteger(raw.omittedItems) || raw.omittedItems < 0) {
      return { ok: false, message: 'meta.omittedItems must be a non-negative integer' };
    }
    if (raw.omittedItems) normalized.omittedItems = raw.omittedItems;
  }

  if (raw.tags !== undefined && raw.tags !== null) {
    if (typeof raw.tags !== 'object' || Array.isArray(raw.tags)) {
      return { ok: false, message: 'meta.tags must be an object' };
    }
    const entries = Object.entries(raw.tags);
    if (entries.length > SESSION_META_MAX_TAGS) {
      return { ok: false, message: `meta.tags must contain at most ${SESSION_META_MAX_TAGS} entries` };
    }
    const tags = {};
    for (const [rawKey, rawVal] of entries) {
      const key = normalizeMetaString(rawKey, SESSION_META_TAG_KEY_MAX_CHARS, 'meta.tags key');
      if (!key.ok) return key;
      if (!key.value) return { ok: false, message: 'meta.tags key must not be empty' };
      const val = normalizeMetaString(rawVal, SESSION_META_FIELD_MAX_CHARS, `meta.tags.${key.value}`);
      if (!val.ok) return val;
      if (val.value) tags[key.value] = val.value;
    }
    if (Object.keys(tags).length > 0) normalized.tags = tags;
  }

  if (!normalized.account && !normalized.items && !normalized.tags && !normalized.omittedItems) {
    return { ok: true, meta: null };
  }
  if (utf8ByteLength(JSON.stringify(normalized)) > SESSION_META_MAX_BYTES) {
    return { ok: false, message: `meta exceeds ${SESSION_META_MAX_BYTES} byte limit` };
  }
  return { ok: true, meta: normalized };
}

module.exports = {
  isValidAppId,
  isValidSessionId,
  isValidEventType,
  isValidSeverity,
  normalizeSeverity,
  isValidSequence,
  isValidPayloadHash,
  utf8ByteLength,
  validateStringField,
  validateDeviceMetadata,
  normalizeSessionMeta,
  normalizeEndpoint,
  isPrivateIp,
  isLoopback,
  validateWireEvent,
  UUID_V4_RE,
  ENDPOINT_RE,
  RFC1918_RE,
  LOOPBACK_RE,
};
