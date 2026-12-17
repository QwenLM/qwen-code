/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Buffer } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import type { SessionUpdate } from '@agentclientprotocol/sdk';

export const DEFAULT_STREAM_COALESCE_WINDOW_MS = 24;
export const DEFAULT_STREAM_COALESCE_MAX_BYTES = 4096;

const attribution = new Set([
  'parentToolCallId',
  'subagentType',
  'agent',
  'backgroundTurn',
  'timestamp',
]);

type Delta = SessionUpdate & {
  sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk';
  content: { type: 'text'; text: string };
};

function isDelta(update: SessionUpdate): update is Delta {
  return (
    (update.sessionUpdate === 'agent_message_chunk' ||
      update.sessionUpdate === 'agent_thought_chunk') &&
    update.content.type === 'text' &&
    update.content.text.length > 0 &&
    Object.keys(update.content).length === 2 &&
    Object.keys(update).every(
      (k) => k === 'sessionUpdate' || k === 'content' || k === '_meta',
    ) &&
    (!update._meta ||
      Object.entries(update._meta).every(
        ([key, value]) =>
          attribution.has(key) &&
          (typeof value === 'string' ||
            typeof value === 'number' ||
            value === undefined ||
            (value !== null &&
              typeof value === 'object' &&
              Object.getPrototypeOf(value) === Object.prototype)),
      ))
  );
}

export class StreamDeltaCoalescer {
  private active?: Delta;
  private pending?: Delta;
  private bytes = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private tail?: Promise<void>;
  private readonly discrete = new Set<Promise<void>>();
  private deferredError?: { error: unknown };
  private disposed = false;

  constructor(
    private readonly deliver: (update: SessionUpdate) => Promise<void>,
  ) {}

  enqueue(update: SessionUpdate): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!isDelta(update)) return this.runAfterFlush(() => this.deliver(update));
    if (
      this.active?.sessionUpdate !== update.sessionUpdate ||
      !isDeepStrictEqual(this.active._meta, update._meta)
    ) {
      const prior = this.drain();
      this.active = update;
      return this.send(update, prior);
    }
    const size = Buffer.byteLength(update.content.text);
    if (this.bytes + size > DEFAULT_STREAM_COALESCE_MAX_BYTES) {
      return this.send(update, this.drain());
    }
    if (!this.pending) {
      this.pending = { ...update, content: { ...update.content } };
    } else {
      this.pending.content.text += update.content.text;
    }
    this.bytes += size;
    if (this.bytes === DEFAULT_STREAM_COALESCE_MAX_BYTES) return this.drain()!;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        const sent = this.drain()!;
        const observed = sent.catch((error) => {
          this.deferredError ??= { error };
        });
        this.tail = observed;
        void observed.then(() => {
          if (this.tail === observed) this.tail = undefined;
        });
      }, DEFAULT_STREAM_COALESCE_WINDOW_MS);
      this.timer.unref?.();
    }
    return Promise.resolve();
  }

  private drain(): Promise<void> | undefined {
    if (!this.pending) return undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.pending;
    this.pending = undefined;
    this.bytes = 0;
    return this.send(batch);
  }

  private send(
    update: SessionUpdate,
    prior?: Promise<void>,
    force = false,
  ): Promise<void> {
    // Freeze predecessors here. Waiting for global idleness would include a
    // later discrete frame that itself waits for this chunk.
    const before =
      prior ??
      (this.discrete.size
        ? Promise.allSettled(this.discrete)
        : this.tail?.catch(() => undefined));
    this.discrete.clear();
    const run = async () => {
      if (before) await before;
      // `force` lets dispose() deliver exactly the batch its own drain produced;
      // chunks queued before disposal stay suppressed.
      if (force || !this.disposed) await this.deliver(update);
    };
    const sent = run();
    this.tail = sent;
    const clear = () => {
      if (this.tail === sent) this.tail = undefined;
    };
    sent.then(clear, clear);
    return sent;
  }

  runAfterFlush(fn: () => Promise<void>): Promise<void> {
    this.active = undefined;
    const batch = this.drain();
    const before = batch ?? this.tail;
    const run = async () => {
      if (before) {
        try {
          await before;
        } catch (error) {
          // A batch drained here has no awaiting caller of its own.
          if (batch) this.deferredError ??= { error };
        }
      }
      if (!this.disposed) await fn();
    };
    const sent = run();
    this.discrete.add(sent);
    const clear = () => this.discrete.delete(sent);
    sent.then(clear, clear);
    return sent;
  }

  async flush(): Promise<void> {
    this.active = undefined;
    const sent = this.drain() ?? this.tail;
    if (sent) await sent;
    if (this.deferredError) {
      const { error } = this.deferredError;
      this.deferredError = undefined;
      throw error;
    }
  }

  /**
   * Returns and clears a latched background-flush failure, if any, so a caller
   * tearing down without an intervening {@link flush} can still surface it.
   */
  consumeDeferredError(): { error: unknown } | undefined {
    const latched = this.deferredError;
    this.deferredError = undefined;
    return latched;
  }

  /**
   * Clears the timer and suppresses chunks queued before disposal, but delivers
   * the batch this call drains from the buffer so already-generated text is not
   * lost when a delivery is in flight. Returns that delivery (best-effort) for
   * the caller to observe failures.
   */
  dispose(): Promise<void> | undefined {
    clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.pending;
    this.pending = this.active = undefined;
    this.bytes = 0;
    this.disposed = true;
    return batch ? this.send(batch, undefined, true) : undefined;
  }
}
