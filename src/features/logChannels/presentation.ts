import type { LogChannelEntry } from '../../types/logChannel';

export const CHANNEL_LEVELS = [['info', 'Info'], ['error', 'Error'], ['debug', 'Debug']] as const;
export type ChannelLevel = typeof CHANNEL_LEVELS[number][0];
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
  level: ChannelLevel = 'info',
  category: string | null = null,
  vehicle = false,
): LogChannelEntry[] {
  const selected = normalizeChannelCategory(category);
  return entries.filter(entry =>
    (level === 'debug' || channelLevel(entry, vehicle) === level) &&
    (selected === null || channelCategory(entry, vehicle) === selected),
  );
}

const PREFIX = /^\d\d-\d\d \d\d:\d\d:\d\d\.\d\d\d \[\w+\][ \t]+(?:AppLog|AppBleLog|TFTLog|App4GLog|AppDiagLog)[:：][ \t]?/;

export function channelPreview(entry: LogChannelEntry): string {
  const [headline = '', ...lines] = entry.message.split(/\r?\n/).map(line => line.replace(PREFIX, '').trimStart());
  const ble = /^(App->BT|BT->App)\b.*\btype=(\S+)/.exec(headline);
  if (ble) {return ble[1] + ' ' + ble[2];}
  if (!headline.startsWith('App->Cloud ')) {return headline;}
  const [request, response] = entry.summary?.split(/\r?\n/) ?? [];
  const shortRequest = headline.replace(/^(App->Cloud \S+ )https?:\/\/[^/\s]+(?:\/app\/vehicles\/[^/?#\s]+)?/i, '$1');
  return [
    request?.startsWith('App->Cloud ') ? request : shortRequest,
    response?.startsWith('Cloud->App ') ? response : lines.find(line => line.startsWith('Cloud->App ')),
  ].filter(Boolean).join('\n');
}

function prettyJson(text: string): string | undefined {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // Truncated and non-JSON payloads still have useful text to display.
    return undefined;
  }
}

export function formatChannelDetail(message: string): string {
  const content = message.split(/\r?\n/).map(line => line.replace(PREFIX, '')).join('\n');
  if (content.startsWith('App->Cloud ')) {
    const sections = content.split(/\n(?=[ \t]*(?:(?:Response )?Headers(?:[ \t]+…)?[ \t]*$|(?:Response )?Body\b|Cloud->App\b))/m);
    return sections.map(section => {
      const body = /^((?:Response )?Body)\b([\s\S]*)$/.exec(section.trimStart());
      const pretty = body ? prettyJson(body[2] ?? '') : undefined;
      return body && pretty !== undefined ? body[1] + '\n' + pretty : section.trimStart();
    }).join('\n\n');
  }
  const firstBreak = content.indexOf('\n');
  if (firstBreak >= 0 && /^(App->BT|BT->App)\b/.test(content)) {
    const payload = prettyJson(content.slice(firstBreak + 1));
    if (payload !== undefined) {return content.slice(0, firstBreak) + '\n\n' + payload;}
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
