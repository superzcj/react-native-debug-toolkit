export const MAX_STATE_DIFF_FIELDS = 3;
export const MAX_STATE_VALUE_CHARS = 24;

const GENERIC_ACTIONS = new Set(['change']);

function isFunctionValue(value: unknown): boolean {
  return typeof value === 'function' || value === '[Function]';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeStateSerialize(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (value === undefined) {
    return 'undefined';
  }
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function') return '"[Function]"';
    if (typeof value === 'bigint') return JSON.stringify(`${value.toString()}n`);
    if (typeof value === 'symbol') return JSON.stringify(value.toString());
    return JSON.stringify(value);
  }
  if (seen.has(value)) {
    return '"[Circular]"';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value
        .map((item) =>
          item === undefined || typeof item === 'function' || typeof item === 'symbol'
            ? 'null'
            : safeStateSerialize(item, seen),
        )
        .join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter(
        (key) =>
          record[key] !== undefined &&
          typeof record[key] !== 'function' &&
          typeof record[key] !== 'symbol',
      )
      .map((key) => `${JSON.stringify(key)}:${safeStateSerialize(record[key], seen)}`);
    return `{${entries.join(',')}}`;
  } catch {
    return '"[Unserializable]"';
  } finally {
    seen.delete(value);
  }
}

function valuesEqual(prev: unknown, next: unknown): boolean {
  if (Object.is(prev, next)) {
    return true;
  }
  if (typeof prev !== 'object' || typeof next !== 'object' || prev === null || next === null) {
    return false;
  }
  return safeStateSerialize(prev) === safeStateSerialize(next);
}

export function formatStateDiffValue(value: unknown): string {
  if (value === undefined) {
    return 'undefined';
  }
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'string') {
    if (value.length === 0) {
      return '""';
    }
    const collapsed = value.replace(/\s+/g, ' ');
    return collapsed.length > MAX_STATE_VALUE_CHARS
      ? `${collapsed.slice(0, MAX_STATE_VALUE_CHARS)}…`
      : collapsed;
  }
  if (Array.isArray(value)) {
    return '[…]';
  }
  if (typeof value === 'object') {
    return '{…}';
  }
  return String(value);
}

function formatFieldChange(key: string, prev: unknown, next: unknown): string {
  if (Array.isArray(prev) && Array.isArray(next)) {
    return `${key}: […]`;
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    return `${key}: {…}`;
  }
  return `${key}: ${formatStateDiffValue(prev)}→${formatStateDiffValue(next)}`;
}

export function summarizeStateDiff(before: unknown, after: unknown, action?: string): string {
  const rawAction = typeof action === 'string' ? action.trim() : '';
  const namedAction = rawAction && !GENERIC_ACTIONS.has(rawAction) ? rawAction : '';

  if (Object.is(before, after)) {
    return namedAction;
  }

  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    const diffs: string[] = [];
    keys.forEach((key) => {
      const pv = before[key];
      const nv = after[key];
      if (Object.is(pv, nv)) {
        return;
      }
      if (isFunctionValue(pv) || isFunctionValue(nv)) {
        return;
      }
      if (valuesEqual(pv, nv)) {
        return;
      }
      diffs.push(formatFieldChange(key, pv, nv));
    });

    if (diffs.length === 0) {
      return namedAction;
    }
    const visible = diffs.slice(0, MAX_STATE_DIFF_FIELDS).join(', ');
    return diffs.length > MAX_STATE_DIFF_FIELDS
      ? `${visible} (+${diffs.length - MAX_STATE_DIFF_FIELDS} more)`
      : visible;
  }

  if (isFunctionValue(before) || isFunctionValue(after) || valuesEqual(before, after)) {
    return namedAction;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    return '[…]';
  }
  return `${formatStateDiffValue(before)}→${formatStateDiffValue(after)}`;
}
