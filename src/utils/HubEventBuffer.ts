import { utf8ByteLength } from './deviceReport';

export const MAX_BATCH_EVENTS = 200;
export const MAX_BATCH_BYTES = 256 * 1024;
export const MAX_BUFFER_EVENTS = 4096;
export const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
export const MAX_EVENT_WIRE_BYTES = 60 * 1024;

const SEVERITIES = ['debug', 'info', 'warn', 'error', 'fatal'] as const;

export interface PendingEvent {
  json: string;
  bytes: number;
  copy?: { finish(error?: string): void };
  nextMetaJson?: string;
  gapDropped?: number;
}

export interface Batch {
  first: number;
  count: number;
  body: string;
  bytes: number;
  copy?: PendingEvent['copy'];
}

export interface FrozenUploadWindow {
  remaining: number;
  gap: Map<string, number>;
}

function normalizeSeverity(value: string): string {
  const lower = value?.toLowerCase?.() || 'info';
  return (SEVERITIES as readonly string[]).includes(lower) ? lower : 'info';
}

function normalizeEventTimestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Date.now();
  }
  const timestamp = Math.trunc(value);
  return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : Date.now();
}

export function encodeHubEvent(
  type: string,
  entry: unknown,
  timestamp: number,
  severity: string,
): PendingEvent {
  const json = JSON.stringify({ timestamp, type, severity, data: entry });
  // Sequence is inserted only when the batch is frozen.
  return { json: json.slice(1), bytes: utf8ByteLength(json) + 28 };
}

export class HubEventBuffer {
  private _pending: Array<PendingEvent | undefined> = [];
  private _head = 0;
  private _pendingBytes = 0;
  private _boundaryCount = 0;
  private _queuedGapCount = 0;
  private _queuedGapDropped = 0;
  private _gap = new Map<string, number>();

  inFlight: Batch | null = null;
  ackThrough = 0;

  get count(): number {
    return this._pending.length - this._head;
  }

  get queued(): number {
    return this.count - this._boundaryCount - this._queuedGapCount + (this.inFlight?.count ?? 0);
  }

  get numbered(): number {
    return this.inFlight?.count ?? 0;
  }

  get hasGap(): boolean {
    return this._gap.size > 0;
  }

  get hasBoundary(): boolean {
    return this._boundaryCount > 0;
  }

  get headEvent(): PendingEvent | undefined {
    return this._pending[this._head];
  }

  get headCopy(): PendingEvent['copy'] {
    return this._pending[this._head]?.copy;
  }

  get headBoundary(): string | undefined {
    return this._pending[this._head]?.nextMetaJson;
  }

  dropped(extraGap?: Map<string, number>): number {
    return (
      this._queuedGapDropped +
      [...this._gap.values(), ...(extraGap?.values() ?? [])].reduce((sum, n) => sum + n, 0)
    );
  }

  fits(entry: PendingEvent): boolean {
    return (
      entry.bytes <= MAX_EVENT_WIRE_BYTES &&
      this.count - this._boundaryCount - this._queuedGapCount + (this.inFlight?.count ?? 0) < MAX_BUFFER_EVENTS &&
      this._pendingBytes + (this.inFlight?.bytes ?? 0) + entry.bytes <= MAX_BUFFER_BYTES
    );
  }

  capture(type: string, entry: object): void {
    const { timestamp, level, severity } = entry as {
      timestamp?: number;
      level?: string;
      severity?: string;
    };
    const encoded = encodeHubEvent(
      type,
      entry,
      normalizeEventTimestamp(timestamp),
      normalizeSeverity(level || severity || 'info'),
    );
    if (!this.fits(encoded)) {
      this._gap.set(type, (this._gap.get(type) ?? 0) + 1);
    } else {
      this._pending.push(encoded);
      this._pendingBytes += encoded.bytes;
    }
  }

  queueGap(): void {
    if (!this._gap.size) return;
    const dropped = [...this._gap.values()].reduce((sum, n) => sum + n, 0);
    const event = encodeHubEvent(
      'gap',
      { dropped, byType: Object.fromEntries(this._gap), stage: 'hub-buffer' },
      Date.now(),
      'warn',
    );
    event.gapDropped = dropped;
    this._pending.push(event);
    this._pendingBytes += event.bytes;
    this._queuedGapCount++;
    this._queuedGapDropped += dropped;
    this._gap.clear();
  }

  pushOrUpdateBoundary(nextMetaJson: string): void {
    this.queueGap();
    const lastIdx = this._pending.length - 1;
    const last = lastIdx >= this._head ? this._pending[lastIdx] : undefined;
    if (last?.nextMetaJson !== undefined) {
      last.nextMetaJson = nextMetaJson;
    } else {
      this._pending.push({ json: '', bytes: 0, nextMetaJson });
      this._boundaryCount++;
    }
  }

  updateLastBoundary(nextMetaJson: string): void {
    for (let i = this._pending.length - 1; i >= this._head; i--) {
      const pending = this._pending[i];
      if (pending?.nextMetaJson !== undefined) {
        pending.nextMetaJson = nextMetaJson;
        break;
      }
    }
  }

  prependCopy(event: PendingEvent): void {
    this._pending.splice(this._head, 0, event);
    this._pendingBytes += event.bytes;
  }

  takeHead(): void {
    const event = this._pending[this._head]!;
    this._pendingBytes -= event.bytes;
    if (event.gapDropped) {
      this._queuedGapCount--;
      this._queuedGapDropped -= event.gapDropped;
    }
    if (event.nextMetaJson !== undefined) {
      this._boundaryCount--;
    }
    this._pending[this._head++] = undefined;
    if (this._head >= 256 && this._head * 2 >= this._pending.length) {
      this._pending = this._pending.slice(this._head);
      this._head = 0;
    }
  }

  takeGap(): Map<string, number> {
    const gap = this._gap;
    this._gap = new Map();
    return gap;
  }

  mergeGap(gap: Map<string, number>): void {
    for (const [key, count] of gap) {
      this._gap.set(key, (this._gap.get(key) ?? 0) + count);
    }
  }

  nextBatch(canSendLogs: boolean, once?: FrozenUploadWindow | null): Batch | null {
    const first = this.ackThrough + 1;
    const prefix = '{"firstSequence":' + first + ',"events":[';
    const pieces: string[] = [];
    let bytes = prefix.length + 2;
    const gap = once?.gap ?? this._gap;
    const copy = this.headCopy;
    const count = copy
      ? 1
      : canSendLogs
        ? Math.min(once?.remaining ?? this.count, this.count, MAX_BATCH_EVENTS)
        : 0;

    const add = (event: PendingEvent) => {
      const sequence = String(first + pieces.length);
      const eventBytes = event.bytes - 16 + sequence.length;
      if (bytes + eventBytes + (pieces.length ? 1 : 0) > MAX_BATCH_BYTES) return false;
      bytes += eventBytes + (pieces.length ? 1 : 0);
      pieces.push('{"sequence":' + sequence + ',' + event.json);
      return true;
    };

    for (let i = 0; i < count; i++) {
      if (this._pending[this._head]?.nextMetaJson !== undefined) break;
      if (!add(this._pending[this._head]!)) break;
      this.takeHead();
      if (once) once.remaining--;
    }
    if (!copy && canSendLogs && !this._boundaryCount && gap.size && pieces.length < MAX_BATCH_EVENTS) {
      const dropped = [...gap.values()].reduce((sum, n) => sum + n, 0);
      const gapEvent = encodeHubEvent(
        'gap',
        { dropped, byType: Object.fromEntries(gap), stage: 'hub-buffer' },
        Date.now(),
        'warn',
      );
      if (add(gapEvent)) gap.clear();
    }
    return pieces.length
      ? { first, count: pieces.length, body: prefix + pieces.join(',') + ']}', bytes, copy }
      : null;
  }

  acknowledge(lastSequence: number, batch: Batch, rejectedReason?: string): void {
    this.ackThrough = lastSequence;
    this.inFlight = null;
    batch.copy?.finish(rejectedReason);
  }

  resetSession(): void {
    this.inFlight?.copy?.finish('Copy delivery is unknown because the connection changed.');
    this.inFlight = null;
    this.ackThrough = 0;
  }

  clearPending(extraGap?: Map<string, number>): void {
    this.headCopy?.finish('Copy was cancelled before sending.');
    this.inFlight?.copy?.finish('Copy delivery is unknown because the connection changed.');
    this._pending = [];
    this._head = this._pendingBytes = 0;
    this._boundaryCount = 0;
    this._queuedGapCount = this._queuedGapDropped = 0;
    extraGap?.clear();
    this._gap = new Map();
  }
}
