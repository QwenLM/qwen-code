/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const EPHEMERAL_DELTA_BUFFER_MAX_BYTES = 65_536;

export interface HostedEphemeralDelta {
  readonly anchorSequence: number;
  readonly deltaSeq: number;
  readonly messageId: string;
  readonly text: string;
  readonly byteLength: number;
}

/**
 * Per-Turn bounded in-memory queue of coalesced assistant text deltas awaiting
 * delivery over `POST /events:ingest`. Hosted on `HostedSession` so chunks
 * emitted before a pull-mode `/events/push` hand-off or across a restarted
 * pusher stay ordered against private journal sequences.
 */
export class HostedPromptDeltaBuffer {
  private readonly items: HostedEphemeralDelta[] = [];
  private readonly streamedMessages = new Set<string>();
  private readonly waiters: Array<() => void> = [];
  private nextDeltaSeq = 0;
  private sentThroughDeltaSeq = 0;
  private queuedBytes = 0;
  private closed = false;

  constructor(private readonly maxBytes = EPHEMERAL_DELTA_BUFFER_MAX_BYTES) {}

  async append(
    anchorSequence: number,
    messageId: string,
    text: string,
  ): Promise<number> {
    const byteLength = Buffer.byteLength(text, 'utf8');
    while (
      !this.closed &&
      this.queuedBytes > 0 &&
      this.queuedBytes + byteLength > this.maxBytes
    ) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    if (this.closed) return 0;
    const deltaSeq = ++this.nextDeltaSeq;
    this.streamedMessages.add(messageId);
    this.items.push({
      anchorSequence,
      deltaSeq,
      messageId,
      text,
      byteLength,
    });
    this.queuedBytes += byteLength;
    return deltaSeq;
  }

  unacknowledged(
    afterDeltaSeq: number,
    journalCursor: number,
  ): readonly HostedEphemeralDelta[] {
    return this.items.filter(
      (item) =>
        item.deltaSeq > afterDeltaSeq && item.anchorSequence >= journalCursor,
    );
  }

  hasUnacknowledged(afterDeltaSeq: number, journalCursor: number): boolean {
    return this.items.some(
      (item) =>
        item.deltaSeq > afterDeltaSeq && item.anchorSequence >= journalCursor,
    );
  }

  markSentThrough(deltaSeq: number): void {
    if (deltaSeq > this.sentThroughDeltaSeq) {
      this.sentThroughDeltaSeq = deltaSeq;
    }
  }

  ack(deltaCursor: number, journalCursor: number): void {
    let write = 0;
    let freed = false;
    for (const item of this.items) {
      if (item.deltaSeq <= deltaCursor || item.anchorSequence < journalCursor) {
        this.queuedBytes -= item.byteLength;
        freed = true;
      } else {
        this.items[write++] = item;
      }
    }
    if (write < this.items.length) {
      this.items.length = write;
    }
    if (this.queuedBytes < 0) this.queuedBytes = 0;
    if (freed) this.notifyWaiters();
  }

  dropUnsentForMessage(messageId: string): void {
    let write = 0;
    let freed = false;
    for (const item of this.items) {
      if (
        item.messageId === messageId &&
        item.deltaSeq > this.sentThroughDeltaSeq
      ) {
        this.queuedBytes -= item.byteLength;
        freed = true;
      } else {
        this.items[write++] = item;
      }
    }
    if (write < this.items.length) {
      this.items.length = write;
    }
    if (this.queuedBytes < 0) this.queuedBytes = 0;
    if (freed) this.notifyWaiters();
  }

  hasStreamedMessage(messageId: string): boolean {
    return this.streamedMessages.has(messageId);
  }

  get bufferedBytes(): number {
    return this.queuedBytes;
  }

  close(): void {
    this.closed = true;
    this.items.length = 0;
    this.queuedBytes = 0;
    this.notifyWaiters();
  }

  private notifyWaiters(): void {
    if (this.waiters.length === 0) return;
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const resolve of pending) resolve();
  }
}

export function ensureHostedPromptDeltaBuffer(
  holder: { ephemeralDeltas?: Map<string, HostedPromptDeltaBuffer> },
  promptId: string,
): HostedPromptDeltaBuffer {
  holder.ephemeralDeltas ??= new Map();
  let buffer = holder.ephemeralDeltas.get(promptId);
  if (!buffer) {
    buffer = new HostedPromptDeltaBuffer();
    holder.ephemeralDeltas.set(promptId, buffer);
  }
  return buffer;
}

export function clearHostedEphemeralDeltas(holder: {
  ephemeralDeltas?: Map<string, HostedPromptDeltaBuffer>;
}): void {
  if (!holder.ephemeralDeltas) return;
  for (const buffer of holder.ephemeralDeltas.values()) buffer.close();
  holder.ephemeralDeltas.clear();
}
