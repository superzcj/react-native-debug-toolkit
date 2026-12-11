import type { LogChannelConfig, LogChannelInput } from '../index';

export const VEHICLE_CHANNEL_CATEGORIES = ['4G', 'BLE', 'ECU'] as const;

const WIRE_PREFIX = /^\d\d-\d\d \d\d:\d\d:\d\d\.\d\d\d \[\w+\][ \t]+(?:AppLog|AppBleLog|TFTLog|App4GLog|AppDiagLog)[:：][ \t]?/;
const WIRE_INFO_RE = /^\d\d-\d\d .*? \[Info\]\s+(?:((?:App4GLog|AppLog)[:：]\s*App->Cloud)|(AppBleLog[:：]\s*(?:App->BT|BT->App))|(TFTLog[:：]))/;
const PIN_JSON_RE = /("set_power_on_pin"\s*:\s*")([^"]*)(")/g;
const PIN_KV_RE = /\b(set_power_on_pin=)(\[redacted len=\d+\]|[^\s,;}\])]+)/g;
const REDACTED_RE = /^\[redacted len=\d+\]$/;
const LOCK_STATES = ['UNSPECIFIED', 'UNLOCK', 'LOCK'];
const COMMAND_STATUSES = ['UNSPECIFIED', 'SUCCEEDED', 'FAILED', 'REJECTED'];

function redactPinValue(raw: string): string {
  return REDACTED_RE.test(raw) ? raw : `[redacted len=${raw.length}]`;
}

function redactMessageText(message: string): string {
  return message
    .replace(PIN_JSON_RE, (_m, pre: string, val: string, post: string) => pre + redactPinValue(val) + post)
    .replace(PIN_KV_RE, (_m, pre: string, val: string) => pre + redactPinValue(val));
}

function redactDataValue(value: unknown, depth = 0): unknown {
  if (depth > 8 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => redactDataValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'set_power_on_pin' && typeof v === 'string') {
      out[k] = redactPinValue(v);
    } else {
      out[k] = redactDataValue(v, depth + 1);
    }
  }
  return out;
}

function pickValidStatus(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0 && trimmed.length <= 32) return trimmed;
  }
  return undefined;
}

function toNumericStatus(status: string | number | undefined): number {
  if (typeof status === 'number') return status;
  if (typeof status === 'string' && status.trim() !== '') return Number(status);
  return NaN;
}

function shortText(value: string | number | boolean): string {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length <= 60 ? text : text.slice(0, 59) + '…';
}

function tryParseJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseBleInfo(
  direction: string,
  type: string,
  payload?: Record<string, unknown>,
): { summary?: string; failed?: boolean; status?: string } {
  if (!payload) return {};
  if (direction === 'App->BT' && type === 'Command') {
    const action = Object.entries(payload).find(([k]) => !['command_id', 'cmd_id', 'issued_at'].includes(k));
    if (!action) return {};
    const [key, val] = action;
    if (key === 'set_lock_state') {
      const idx = typeof val === 'string' ? LOCK_STATES.indexOf(val.replace(/^LOCK_STATE_/, '')) : val;
      if (typeof idx === 'number' && LOCK_STATES[idx]) {
        return { summary: `${key}=${LOCK_STATES[idx]}(${idx})` };
      }
    }
    if (key === 'set_power_on_pin' && typeof val === 'string') {
      return { summary: `${key}=${redactPinValue(val)}` };
    }
    return {
      summary: typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'
        ? `${key}=${shortText(val)}`
        : key,
    };
  }
  if (direction === 'BT->App' && type === 'CommandResult') {
    const status = typeof payload.status === 'number'
      ? COMMAND_STATUSES[payload.status]
      : typeof payload.status === 'string'
        ? payload.status.replace(/^COMMAND_STATUS_/, '').replace(/\(\d+\)$/, '').trim()
        : undefined;
    if (!status || !COMMAND_STATUSES.includes(status)) return {};
    const reason = typeof payload.reason_code === 'string' ? shortText(payload.reason_code) : '';
    const failed = status === 'FAILED' || status === 'REJECTED';
    return {
      summary: status + (status !== 'SUCCEEDED' && reason ? ` (${reason})` : ''),
      failed,
      status: failed ? status : undefined,
    };
  }
  return {};
}

export function transformVehicleLog(input: LogChannelInput): LogChannelInput | null {
  const message = redactMessageText(input.message);
  let data = redactDataValue(input.data);
  const attachments = input.attachments?.map(item => ({
    label: item.label,
    value: redactMessageText(item.value),
  }));
  const fields = data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : undefined;

  const rawCat = input.category?.trim().toUpperCase();
  const category = rawCat === 'CMD'
    ? (fields?.channel === 'ble' ? 'BLE' : '4G')
    : rawCat;

  const strippedLines = message.split(/\r?\n/).map(line => line.replace(WIRE_PREFIX, '').trimStart());
  const headline = strippedLines[0] ?? '';

  // Extract HTTP / structured status & durationMs
  const isHttp = /^App->Cloud [A-Z]+ \S/.test(headline);
  const cloudReply = isHttp ? strippedLines.find(line => line.startsWith('Cloud->App ')) : undefined;
  const rawStatus = pickValidStatus(input.status) ?? pickValidStatus(fields?.status);
  const parsedHttpStatus = cloudReply ? Number(cloudReply.match(/^Cloud->App (\d{3})\b/)?.[1]) : NaN;
  let status: string | number | undefined = rawStatus !== undefined
    ? rawStatus
    : (Number.isFinite(parsedHttpStatus) ? parsedHttpStatus : undefined);

  const rawDuration = input.durationMs ?? (typeof fields?.durationMs === 'number' ? fields.durationMs : undefined);
  const parsedDuration = cloudReply ? Number(cloudReply.match(/\((\d+) ?ms\)$/)?.[1]) : NaN;
  const durationMs = typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0
    ? rawDuration
    : (Number.isFinite(parsedDuration) ? parsedDuration : undefined);

  // BLE summary & failure detection
  let summary = input.summary ? redactMessageText(input.summary) : undefined;
  let bleFailed = false;
  const bleMatch = /^(App->BT|BT->App)\b.*\btype=(\S+)/.exec(headline);
  if (bleMatch) {
    const [, direction = '', type = ''] = bleMatch;
    const blePayload = tryParseJson(strippedLines.slice(1).join('\n'));
    const ble = parseBleInfo(direction, type, blePayload);
    const opcode = /\bopcode=(0x[\da-f]+)(?=\s|$)/i.exec(headline)?.[1];
    summary = `${direction} ${ble.summary ?? (type + (opcode ? ` op=${opcode}` : ''))}`;
    bleFailed = Boolean(ble.failed);
    if (status === undefined && ble.status) status = ble.status;
    if (data === undefined && blePayload !== undefined) {
      data = redactDataValue(blePayload);
    }
  } else if (isHttp) {
    const firstSummaryLine = summary?.split(/\r?\n/, 1)[0];
    summary = firstSummaryLine?.startsWith('App->Cloud ')
      ? firstSummaryLine
      : headline.replace(/^(App->Cloud \S+ )https?:\/\/[^/\s]+(?:\/app\/vehicles\/[^/?#\s]+)?/i, '$1');
  } else if (!summary) {
    const pushKind = headline.match(/^(?:App->Cloud )?push\.(renew|subscribed)\b/)?.[1];
    if (pushKind === 'renew') {
      const vin = (typeof fields?.vin === 'string' && fields.vin) || headline.match(/\bvin=(\S+)/)?.[1];
      summary = vin ? `App->Cloud push.renew vin=${vin}` : headline;
    } else if (pushKind === 'subscribed') {
      const ch = (typeof fields?.channel === 'string' && fields.channel) || headline.match(/\bchannel=(\S+)/)?.[1];
      summary = ch ? `App->Cloud push.subscribed channel=${ch}` : headline;
    } else if (headline && headline !== message) {
      summary = headline;
    }
  }

  // Recalculate effective severity level
  const numericStatus = toNumericStatus(status);
  const outcomeFailed = typeof fields?.outcome === 'string' && ['failed', 'rejected', 'timeout'].includes(fields.outcome);
  const hasErrorPayload = Boolean(fields?.error) || outcomeFailed || bleFailed;
  let level = input.level;
  if (level === 'trace' || level === 'debug') {
    level = 'debug';
  } else if (level === 'warn' || level === 'error' || level === 'fatal') {
    level = 'error';
  } else if (level === undefined && input.detail === true) {
    level = 'debug';
  } else {
    const wireMatch = WIRE_INFO_RE.exec(message);
    const expectedCategory = wireMatch ? (wireMatch[1] ? '4G' : wireMatch[2] ? 'BLE' : 'ECU') : null;
    if (!wireMatch || category !== expectedCategory) {
      level = hasErrorPayload ? 'error' : 'debug';
    } else if ((wireMatch[1] && Number.isFinite(numericStatus) && (numericStatus < 200 || numericStatus >= 300)) || hasErrorPayload) {
      level = 'error';
    } else {
      level = 'info';
    }
  }

  // Hide routine HTTP 2xx badge noise while keeping failure statuses explicit
  if (isHttp && typeof status === 'number' && status >= 200 && status < 300 && level !== 'error') {
    status = undefined;
  }

  const { status: _prevStatus, durationMs: _prevDurationMs, ...restInput } = input;
  return {
    ...restInput,
    message,
    ...(summary !== undefined ? { summary } : {}),
    ...(category !== undefined ? { category } : {}),
    level,
    ...(status !== undefined ? { status } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(data !== undefined ? { data } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
  };
}

/**
 * Temporary standalone vehicle log channel preset (`react-native-debug-toolkit/presets/vehicle`).
 * Uses only public `LogChannelConfig` contracts so it can be moved directly into a business App repository.
 */
export function createVehicleLogChannel(overrides: Partial<LogChannelConfig> = {}): LogChannelConfig {
  const customTransform = overrides.transform;
  return {
    id: overrides.id ?? 'vehicle',
    title: overrides.title ?? '整车',
    ...(overrides.enabled === undefined ? {} : { enabled: overrides.enabled }),
    ...(overrides.maxLogs === undefined ? {} : { maxLogs: overrides.maxLogs }),
    ...(overrides.maxBytes === undefined ? {} : { maxBytes: overrides.maxBytes }),
    categories: overrides.categories ?? VEHICLE_CHANNEL_CATEGORIES,
    transform: customTransform
      ? (input) => {
          const normalized = transformVehicleLog(input);
          return normalized === null ? null : customTransform(normalized);
        }
      : transformVehicleLog,
  };
}
