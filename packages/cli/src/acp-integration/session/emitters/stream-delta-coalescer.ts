/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Buffer } from 'node:buffer';
import type { SessionUpdate } from '@agentclientprotocol/sdk';

export const DEFAULT_STREAM_COALESCE_WINDOW_MS = 24;
export const DEFAULT_STREAM_COALESCE_MAX_BYTES = 4096;

/**
 * Whitelist of `_meta` keys that describe stream attribution rather than
 * discrete cards/notices. Any other defined key forces the update through the
 * non-coalesced barrier so special frames are never merged into streamed text.
 */
const COALESCEABLE_META_KEYS: ReadonlySet<string> = new Set([
  'parentToolCallId',
  'subagentType',
  'agent',
  'backgroundTurn',
  'timestamp',
]);

export interface StreamDeltaCoalescerOptions {
  windowMs?: number;
  maxBytes?: number;
}

type CoalesceableUpdateType = 'agent_message_chunk' | 'agent_thought_chunk';

interface ExtractedChunk {
  readonly key: string;
  readonly sessionUpdate: CoalesceableUpdateType;
  readonly text: string;
  readonly meta: Record<string, unknown> | undefined;
}

interface PendingBatch {
  readonly key: string;
  readonly sessionUpdate: CoalesceableUpdateType;
  readonly meta: Record<string, unknown> | undefined;
  readonly chunks: string[];
  bytes: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stableSerialize(
  value: unknown,
  seen: Set<object> = new Set(),
): string | null {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : null;
  }
  if (typeof value !== 'object') {
    return null;
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const serialized = stableSerialize(value[i], seen);
        if (serialized === null) return null;
        parts.push(serialized);
      }
      return `[${parts.join(',')}]`;
    }
    if (!isPlainRecord(value)) {
      return null;
    }
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = value[key];
      if (entry === undefined) continue;
      const serialized = stableSerialize(entry, seen);
      if (serialized === null) return null;
      parts.push(`${JSON.stringify(key)}:${serialized}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function extractCoalesceableChunk(
  update: SessionUpdate,
): ExtractedChunk | null {
  if (
    update.sessionUpdate !== 'agent_message_chunk' &&
    update.sessionUpdate !== 'agent_thought_chunk'
  ) {
    return null;
  }
  const updateRecord = update as unknown as Record<string, unknown>;
  for (const key of Object.keys(updateRecord)) {
    if (
      key !== 'sessionUpdate' &&
      key !== 'content' &&
      key !== '_meta' &&
      updateRecord[key] !== undefined
    ) {
      return null;
    }
  }
  const content = update.content;
  if (!isPlainRecord(content)) {
    return null;
  }
  const contentRecord: Record<string, unknown> = content;
  if (
    contentRecord['type'] !== 'text' ||
    typeof contentRecord['text'] !== 'string'
  ) {
    return null;
  }
  for (const key of Object.keys(contentRecord)) {
    if (key !== 'type' && key !== 'text' && contentRecord[key] !== undefined) {
      return null;
    }
  }
  const text = contentRecord['text'];
  const meta = update._meta;
  if (meta === undefined) {
    return {
      key: update.sessionUpdate,
      sessionUpdate: update.sessionUpdate,
      text,
      meta: undefined,
    };
  }
  if (!isPlainRecord(meta)) {
    return null;
  }
  for (const key of Object.keys(meta)) {
    if (meta[key] === undefined) continue;
    if (!COALESCEABLE_META_KEYS.has(key)) {
      return null;
    }
  }
  const serializedMeta = stableSerialize(meta);
  if (serializedMeta === null) {
    return null;
  }
  return {
    key: `${update.sessionUpdate}:${serializedMeta}`,
    sessionUpdate: update.sessionUpdate,
    text,
    meta,
  };
}

function buildCoalescedUpdate(batch: PendingBatch): SessionUpdate {
  const text =
    batch.chunks.length === 1 ? batch.chunks[0] : batch.chunks.join('');
  return (
    batch.meta !== undefined
      ? {
          sessionUpdate: batch.sessionUpdate,
          content: { type: 'text', text },
          _meta: batch.meta,
        }
      : {
          sessionUpdate: batch.sessionUpdate,
          content: { type: 'text', text },
        }
  ) as SessionUpdate;
}

function normalizePositiveOption(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

/**
 * Bounded micro-batch coalescer for streaming ACP text/thought chunks.
 *
 * - Emits the first chunk of each reply/stream segment immediately (0ms TTFT).
 * - Buffers consecutive chunks with an identical stream key for up to
 *   `windowMs` (default 24ms) or `maxBytes` UTF-8 bytes (default 4 KiB).
 * - Performs all state transitions synchronously and serializes deliveries
 *   through a strict FIFO chain so non-coalesced frames and stream switches
 *   never overtake buffered or in-flight chunks.
 */
export class StreamDeltaCoalescer {
  private readonly windowMs: number;
  private readonly maxBytes: number;
  private activeStreamKey: string | null = null;
  private pending: PendingBatch | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private tail: Promise<void> | null = null;
  private inFlightFlush: Promise<void> | null = null;
  private nonCoalescedActive = 0;
  private nonCoalescedIdle: Promise<void> | null = null;
  private resolveNonCoalescedIdle: (() => void) | null = null;
  private hasPendingError = false;
  private pendingError: unknown = undefined;
  private disposed = false;

  constructor(
    private readonly deliver: (update: SessionUpdate) => Promise<void>,
    options?: StreamDeltaCoalescerOptions,
  ) {
    this.windowMs = normalizePositiveOption(
      options?.windowMs,
      DEFAULT_STREAM_COALESCE_WINDOW_MS,
    );
    this.maxBytes = normalizePositiveOption(
      options?.maxBytes,
      DEFAULT_STREAM_COALESCE_MAX_BYTES,
    );
  }

  /**
   * Enqueues a `SessionUpdate` through the coalescer.
   *
   * Eligible first chunks emit immediately; compatible subsequent chunks are
   * coalesced within the configured window/byte budget; incompatible or
   * non-coalesceable frames flush buffered text ahead of themselves.
   */
  enqueue(update: SessionUpdate): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }

    const extracted = extractCoalesceableChunk(update);
    if (extracted === null) {
      return this.runAfterFlush(() => this.deliver(update));
    }

    if (this.activeStreamKey === null) {
      this.activeStreamKey = extracted.key;
      return this.enqueueDelivery(update, false);
    }

    if (this.activeStreamKey !== extracted.key) {
      this.clearTimer();
      const prevBatch = this.pending;
      this.pending = null;
      this.activeStreamKey = extracted.key;
      if (prevBatch !== null) {
        const prevPromise = this.enqueueDelivery(
          buildCoalescedUpdate(prevBatch),
          false,
        );
        this.trackActiveFlush(prevPromise);
        return this.enqueueDelivery(update, false, prevPromise);
      }
      return this.enqueueDelivery(update, false);
    }

    const chunkBytes = Buffer.byteLength(extracted.text, 'utf8');
    if (this.pending === null) {
      this.pending = {
        key: extracted.key,
        sessionUpdate: extracted.sessionUpdate,
        meta: extracted.meta,
        chunks: [extracted.text],
        bytes: chunkBytes,
      };
    } else {
      this.pending.chunks.push(extracted.text);
      this.pending.bytes += chunkBytes;
    }

    if (this.pending.bytes >= this.maxBytes) {
      this.clearTimer();
      const batch = this.pending;
      this.pending = null;
      const promise = this.enqueueDelivery(buildCoalescedUpdate(batch), false);
      this.trackActiveFlush(promise);
      return promise;
    }

    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.flushFromTimer();
      }, this.windowMs);
      this.timer.unref?.();
    }
    return Promise.resolve();
  }

  /**
   * Executes a non-coalesced delivery action strictly after any buffered or
   * in-flight coalesced chunks, and tracks it via an O(1) active counter so
   * later stream chunks never overtake an in-flight non-coalesced update while
   * consecutive non-coalesced updates remain synchronous with zero chaining.
   */
  runAfterFlush(fn: () => Promise<void>): Promise<void> {
    if (this.disposed) {
      return fn();
    }
    const pre = this.prepareNonCoalesced();
    let run: Promise<void>;
    if (pre !== undefined) {
      run = pre.then(() => fn());
    } else {
      try {
        run = Promise.resolve(fn());
      } catch (error) {
        run = Promise.reject(error);
      }
    }
    this.trackNonCoalesced(run);
    return run;
  }

  private prepareNonCoalesced(): Promise<void> | undefined {
    if (
      this.pending === null &&
      this.tail === null &&
      this.inFlightFlush === null &&
      !this.hasPendingError
    ) {
      this.activeStreamKey = null;
      return undefined;
    }
    return this.flush();
  }

  /**
   * Flushes any buffered chunks, waits for all in-flight deliveries to settle,
   * resets the stream boundary so the next chunk emits at 0ms TTFT, and
   * surfaces any delivery failure (including deferred timer-flush errors).
   */
  flush(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    this.clearTimer();
    this.activeStreamKey = null;

    const batch = this.pending;
    this.pending = null;

    if (batch !== null) {
      const priorError = this.consumePendingError();
      const batchPromise = this.enqueueDelivery(
        buildCoalescedUpdate(batch),
        false,
      );
      const trackedFlush = batchPromise.then(() => {
        if (priorError.hasError) {
          throw priorError.error;
        }
      });
      this.trackActiveFlush(trackedFlush);
      return trackedFlush;
    }

    const activeFlush = this.inFlightFlush;
    const currentTail = this.tail;
    if (activeFlush !== null) {
      return activeFlush.then(async () => {
        if (currentTail !== null) {
          await currentTail;
        }
        this.rethrowPendingError();
      });
    }

    if (currentTail !== null) {
      return currentTail.then(() => {
        this.rethrowPendingError();
      });
    }

    if (this.hasPendingError) {
      const error = this.pendingError;
      this.hasPendingError = false;
      this.pendingError = undefined;
      return Promise.reject(error);
    }

    return Promise.resolve();
  }

  /**
   * Synchronously clears any pending timer, drops unsent buffered chunks, and
   * marks the coalescer disposed so no further timers can be armed.
   */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.pending = null;
    this.activeStreamKey = null;
    this.inFlightFlush = null;
    this.hasPendingError = false;
    this.pendingError = undefined;
  }

  private flushFromTimer(): void {
    this.timer = null;
    if (this.disposed || this.pending === null) {
      return;
    }
    const batch = this.pending;
    this.pending = null;
    this.enqueueDelivery(buildCoalescedUpdate(batch), true);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private consumePendingError(): { hasError: boolean; error: unknown } {
    if (!this.hasPendingError) {
      return { hasError: false, error: undefined };
    }
    const error = this.pendingError;
    this.hasPendingError = false;
    this.pendingError = undefined;
    return { hasError: true, error };
  }

  private rethrowPendingError(): void {
    const consumed = this.consumePendingError();
    if (consumed.hasError) {
      throw consumed.error;
    }
  }

  private trackActiveFlush(promise: Promise<void>): void {
    this.inFlightFlush = promise;
    const clear = () => {
      if (this.inFlightFlush === promise) {
        this.inFlightFlush = null;
      }
    };
    promise.then(clear, clear);
  }

  private trackNonCoalesced(promise: Promise<void>): void {
    this.nonCoalescedActive++;
    const done = () => {
      if (this.nonCoalescedActive > 0) {
        this.nonCoalescedActive--;
      }
      if (this.nonCoalescedActive === 0) {
        const resolve = this.resolveNonCoalescedIdle;
        this.nonCoalescedIdle = null;
        this.resolveNonCoalescedIdle = null;
        resolve?.();
      }
    };
    promise.then(done, done);
  }

  private waitForNonCoalesced(): Promise<void> | null {
    if (this.nonCoalescedActive === 0) {
      return null;
    }
    if (this.nonCoalescedIdle === null) {
      this.nonCoalescedIdle = new Promise<void>((resolve) => {
        this.resolveNonCoalescedIdle = resolve;
      });
    }
    return this.nonCoalescedIdle;
  }

  private enqueueDelivery(
    update: SessionUpdate,
    background: boolean,
    prerequisite?: Promise<void>,
  ): Promise<void> {
    const prev = this.tail;
    const nonCoalescedWait =
      prerequisite === undefined ? this.waitForNonCoalesced() : null;
    let run: Promise<void>;
    if (prerequisite !== undefined) {
      run = prerequisite.then(() => this.deliver(update));
    } else if (prev === null && nonCoalescedWait === null) {
      try {
        run = Promise.resolve(this.deliver(update));
      } catch (error) {
        run = Promise.reject(error);
      }
    } else {
      const barrier =
        prev !== null && nonCoalescedWait !== null
          ? Promise.all([prev, nonCoalescedWait])
          : (prev ?? nonCoalescedWait!);
      run = barrier.then(
        () => this.deliver(update),
        () => this.deliver(update),
      );
    }

    let tracked!: Promise<void>;
    const clearIfTail = () => {
      if (this.tail === tracked) {
        this.tail = null;
      }
    };

    if (background) {
      tracked = run.then(
        () => {
          clearIfTail();
        },
        (error: unknown) => {
          clearIfTail();
          if (!this.disposed && !this.hasPendingError) {
            this.hasPendingError = true;
            this.pendingError = error;
          }
        },
      );
      this.tail = tracked;
      return tracked;
    }

    tracked = run.then(
      () => {
        clearIfTail();
      },
      () => {
        clearIfTail();
      },
    );
    this.tail = tracked;
    return run;
  }
}
