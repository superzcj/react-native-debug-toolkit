import type { LogChannelEntry } from '../../types/logChannel';

export const CHANNEL_LEVELS = [['info', 'Info'], ['error', 'Error'], ['debug', 'Debug']] as const;
export type ChannelLevel = typeof CHANNEL_LEVELS[number][0];
export const DEFAULT_CHANNEL_LEVELS: readonly ChannelLevel[] = ['info', 'error'];
export const VEHICLE_MODULES = ['4G', 'BLE', 'ECU'] as const;

export function channelLevel(entry: LogChannelEntry, vehicle = false): ChannelLevel | 'warn' {
  switch (entry.level) {
    case 'trace':
    case 'debug':
      return 'debug';
    case 'warn':
      return vehicle ? 'error' : 'warn';
    case 'error':
    case 'fatal':
      return 'error';
    default: {
      if (entry.level === undefined && entry.detail === true) {return 'debug';}
      if (!vehicle) {return 'info';}
      // Old vehicle entries used "info" for internal steps. Recognize communication by its wire text.
      const match = /^\d\d-\d\d .*? \[Info\]\s+(?:((?:App4GLog|AppLog)[:：]\s*App->Cloud)|(AppBleLog[:：]\s*(?:App->BT|BT->App))|(TFTLog[:：]))/.exec(entry.message);
      if (!match || normalizeChannelCategory(entry.category) !== (match[1] ? '4G' : match[2] ? 'BLE' : 'ECU')) {return 'debug';}
      const status = (entry.data as { status?: number } | undefined)?.status;
      return match[1] && typeof status === 'number' && (status < 200 || status >= 300) ? 'error' : 'info';
    }
  }
}

export const normalizeChannelCategory = (category?: string | null): string | null =>
  category?.trim().toUpperCase() || null;

export function channelCategory(entry: LogChannelEntry, vehicle: boolean): string | null {
  const category = normalizeChannelCategory(entry.category);
  return vehicle && category === 'CMD'
    ? ((entry.data as { channel?: string } | undefined)?.channel === 'ble' ? 'BLE' : '4G')
    : category;
}

export function selectChannelLogs(
  entries: readonly LogChannelEntry[],
  levels: ChannelLevel | readonly ChannelLevel[] = DEFAULT_CHANNEL_LEVELS,
  category: string | null = null,
  vehicle = false,
): LogChannelEntry[] {
  const selected = normalizeChannelCategory(category);
  const active: readonly ChannelLevel[] = Array.isArray(levels)
    ? levels
    : levels === 'debug' ? ['info', 'error', 'debug'] : [levels];
  return entries.filter(entry => {
    const level = channelLevel(entry, vehicle);
    const effective: ChannelLevel = level === 'warn' ? 'error' : level;
    return active.includes(effective) &&
      (selected === null || channelCategory(entry, vehicle) === selected);
  });
}

const PREFIX = /^\d\d-\d\d \d\d:\d\d:\d\d\.\d\d\d \[\w+\][ \t]+(?:AppLog|AppBleLog|TFTLog|App4GLog|AppDiagLog)[:：][ \t]?/;
const HTTP_REQUEST = /^App->Cloud ([A-Z]+ \S.*)$/;
const VEHICLE_DIRECTION = 'App->Cloud|Cloud->App|App->BT|BT->App|BT->VCU|VCU->BT|App';
const DIRECTION_AT_START = new RegExp('^(?:' + VEHICLE_DIRECTION + ')[ \\t]+');
const DETAIL_MARKER = new RegExp(
  '^((?:' + VEHICLE_DIRECTION + ')(?=[ \\t])|(?:URL|Headers|Body|Response)(?=[ \\t]*…?$))', 'm',
);

const LOCK_STATES = ['UNSPECIFIED', 'UNLOCK', 'LOCK'];
const COMMAND_STATUSES = ['UNSPECIFIED', 'SUCCEEDED', 'FAILED', 'REJECTED'];

function shortValue(value: string | number | boolean): string {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length <= 60 ? text : text.slice(0, 59) + '…';
}

function bleSummary(direction: string, type: string, payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {return undefined;}
  const fields = payload as Record<string, unknown>;
  if (direction === 'App->BT' && type === 'Command') {
    const action = Object.entries(fields).find(([key]) => !['command_id', 'cmd_id', 'issued_at'].includes(key));
    if (!action) {return undefined;}
    const [key, value] = action;
    if (key === 'set_lock_state') {
      const state = typeof value === 'string' ? LOCK_STATES.indexOf(value.replace(/^LOCK_STATE_/, '')) : value;
      if (typeof state === 'number' && LOCK_STATES[state]) {return key + '=' + LOCK_STATES[state] + '(' + state + ')';}
    }
    if (key === 'set_power_on_pin' && typeof value === 'string' && !/^\[redacted len=\d+\]$/.test(value)) {
      return key + '=[redacted len=' + value.length + ']';
    }
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? key + '=' + shortValue(value) : key;
  }
  if (direction === 'BT->App' && type === 'CommandResult') {
    const status = typeof fields.status === 'number' ? COMMAND_STATUSES[fields.status]
      : typeof fields.status === 'string' ? fields.status.replace(/^COMMAND_STATUS_/, '').replace(/\(\d+\)$/, '').trim() : undefined;
    if (!status || !COMMAND_STATUSES.includes(status)) {return undefined;}
    const reason = typeof fields.reason_code === 'string' ? shortValue(fields.reason_code) : '';
    return status + (status !== 'SUCCEEDED' && reason ? ' (' + reason + ')' : '');
  }
  return undefined;
}

export function channelPreview(entry: LogChannelEntry): string {
  const [headline = '', ...lines] = entry.message.split(/\r?\n/).map(line => line.replace(PREFIX, '').trimStart());
  const ble = /^(App->BT|BT->App)\b.*\btype=(\S+)/.exec(headline);
  if (ble) {
    const [, direction = '', type = ''] = ble;
    const summary = bleSummary(direction, type, parseJson(lines.join('\n')));
    const opcode = /\bopcode=(0x[\da-f]+)(?=\s|$)/i.exec(headline)?.[1];
    return direction + ' ' + (summary ?? (type + (opcode ? ' op=' + opcode : '')));
  }
  if (!HTTP_REQUEST.test(headline)) {return headline;}
  const request = entry.summary?.split(/\r?\n/, 1)[0];
  return request?.startsWith('App->Cloud ') ? request
    : headline.replace(/^(App->Cloud \S+ )https?:\/\/[^/\s]+(?:\/app\/vehicles\/[^/?#\s]+)?/i, '$1');
}

export function vehiclePreviewLines(preview: string) {
  return preview.split('\n').map(line => {
    const direction = DIRECTION_AT_START.exec(line)?.[0] ?? '';
    const rest = line.slice(direction.length);
    const error = direction === 'BT->App ' && /^(?:FAILED|REJECTED)(?: |$)/.test(rest);
    const primary = error ? rest : /^(?:[A-Z]+ \/\S+|\w+=\[redacted len=\d+\]|\S+(?: op=0x[\da-f]+)?)/i.exec(rest)?.[0] ?? '';
    return { direction, primary, secondary: rest.slice(primary.length), error };
  });
}

export function vehicleSignal(entry: LogChannelEntry, error: boolean) {
  const fields = entry.data as { status?: number; durationMs?: number } | undefined;
  const [first = '', ...lines] = entry.message.split(/\r?\n/);
  const http = HTTP_REQUEST.test(first.replace(PREFIX, '').trimStart());
  const response = http && (!Number.isFinite(fields?.status) || !Number.isFinite(fields?.durationMs))
    ? lines.map(line => line.replace(PREFIX, '').trimStart()).find(line => line.startsWith('Cloud->App ')) : undefined;
  const status = Number.isFinite(fields?.status) ? fields!.status! : Number(response?.match(/^Cloud->App (\d{3})\b/)?.[1]);
  const duration = Number.isFinite(fields?.durationMs) ? fields!.durationMs! : Number(response?.match(/\((\d+) ?ms\)$/)?.[1]);
  const httpError = http && (status < 200 || status >= 300);
  const showStatus = Number.isFinite(status) && (!http || httpError);
  return {
    status: showStatus ? String(status) : error ? 'ERR' : '',
    timing: Number.isFinite(duration) ? duration + 'ms' : '',
    error: httpError || error,
  };
}

export function vehicleDetailParts(detail: string) {
  return detail.split(DETAIL_MARKER);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Truncated and non-JSON payloads still have useful text to display.
    return undefined;
  }
}

function formatBody(text: string): string {
  const payload = parseJson(text);
  return payload === undefined ? text.trim() : JSON.stringify(payload, null, 2);
}

export function formatChannelDetail(message: string): string {
  const content = message.split(/\r?\n/).map(line => line.replace(PREFIX, '')).join('\n');
  if (HTTP_REQUEST.test(content.split('\n', 1)[0] ?? '')) {
    const sections = content.split(/\n(?=[ \t]*(?:(?:Response )?Headers(?:[ \t]+…)?[ \t]*$|(?:Response )?Body\b|Cloud->App\b))/m);
    const detail: string[] = [];
    for (const section of sections) {
      const text = section.trimStart();
      if (text.startsWith('App->Cloud ')) {detail.push('URL\n' + text.slice('App->Cloud '.length));}
      else if (text.startsWith('Cloud->App')) {detail.push('Response\n' + text.slice('Cloud->App'.length).trimStart());}
      else if (/^Response Body\b/.test(text)) {detail.push(formatBody(text.slice('Response Body'.length)));}
      else if (/^Body\b/.test(text)) {detail.push('Body\n' + formatBody(text.slice('Body'.length)));}
      else if (!/^Response Headers\b/.test(text)) {detail.push(text);}
    }
    return detail.filter(Boolean).join('\n\n');
  }
  const firstBreak = content.indexOf('\n');
  if (firstBreak >= 0 && /^(App->BT|BT->App)\b/.test(content)) {
    const payload = parseJson(content.slice(firstBreak + 1));
    if (payload !== undefined) {return content.slice(0, firstBreak) + '\n\n' + JSON.stringify(payload, null, 2);}
  }
  return content;
}

export function channelTime(timestamp: number): string {
  const date = new Date(timestamp);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(value => String(value).padStart(2, '0')).join(':')
    + '.' + String(date.getMilliseconds()).padStart(3, '0');
}

const chronological = (a: LogChannelEntry, b: LogChannelEntry): number =>
  a.timestamp - b.timestamp || a.id.localeCompare(b.id, 'en', { numeric: true });

function channelFoldKey(entry: LogChannelEntry, preview: string): string | undefined {
  const event = preview.match(/^(?:App->Cloud )?push\.(renew|subscribed)\b/)?.[1];
  if (!event) {return preview;}
  const fields = entry.data as { vin?: string; channel?: string } | undefined;
  const identity = event === 'renew'
    ? fields?.vin ?? preview.match(/\bvin=(\S+)/)?.[1]
    : fields?.channel ?? preview.match(/\bchannel=(\S+)/)?.[1];
  return typeof identity === 'string' && identity ? event + ':' + identity : undefined;
}

export function channelRows(entries: readonly LogChannelEntry[], fold: boolean, vehicle: boolean) {
  const rows: { entry: LogChannelEntry; preview: string; count: number; last: number }[] = [];
  for (const entry of [...entries].sort(chronological)) {
    const preview = channelPreview(entry);
    const previous = rows[rows.length - 1];
    const key = fold ? channelFoldKey(entry, preview) : undefined;
    if (key && previous && !/[\r\n]/.test(entry.message + previous.entry.message)
      && channelLevel(entry, vehicle) === 'debug' && channelLevel(previous.entry, vehicle) === 'debug'
      && channelCategory(entry, vehicle) === channelCategory(previous.entry, vehicle)
      && key === channelFoldKey(previous.entry, previous.preview)) {
      previous.count += 1;
      previous.last = entry.timestamp;
    } else {
      rows.push({ entry, preview, count: 1, last: entry.timestamp });
    }
  }
  return rows.reverse();
}
