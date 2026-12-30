/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const EPHEMERAL_DELTA_BUFFER_MAX_BYTES = 65_536;
export const EPHEMERAL_DELTA_BACKPRESSURE_TIMEOUT_MS = 30_000;

export type HostedDeltaKind = 'text' | 'thought';

export interface HostedEphemeralDelta {
  readonly anchorSequence: number;
  readonly deltaSeq: number;
  readonly messageId: string;
  readonly kind: HostedDeltaKind | 'workspace';
  readonly text: string;
  readonly toolUpdate?: {
    sessionUpdate: 'tool_call_update';
    toolCallId: string;
    name: string;
    status: 'queued' | 'pending' | 'in_progress';
  };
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
  private ackedJournalCursor = 0;
  private queuedBytes = 0;
  private closed = false;
  private abandoned = false;

  constructor(
    private readonly maxBytes = EPHEMERAL_DELTA_BUFFER_MAX_BYTES,
    private readonly backpressureTimeoutMs = EPHEMERAL_DELTA_BACKPRESSURE_TIMEOUT_MS,
  ) {}

  workspaceWait(
    { callId, name }: { callId: string; name: string },
    anchor: () => number,
    wake: () => void,
  ): (() => void) | undefined {
    const update = {
      sessionUpdate: 'tool_call_update' as const,
      toolCallId: callId,
      name,
    };
    // Budget both edges up front: observation must never block acquisition.
    const byteLength = Buffer.byteLength(
      JSON.stringify({ ...update, status: 'pending' }),
    );
    if (
      this.closed ||
      this.abandoned ||
      this.queuedBytes + 2 * byteLength > this.maxBytes
    )
      return;
    const emit = (status: 'queued' | 'pending') => {
      if (this.closed || this.abandoned) return;
      this.items.push({
        anchorSequence: Math.max(anchor(), this.ackedJournalCursor),
        deltaSeq: ++this.nextDeltaSeq,
        messageId: 'workspace-mount',
        kind: 'workspace',
        text: '',
        toolUpdate: { ...update, status },
        byteLength,
      });
      // Hold the pending edge's capacity until it is emitted.
      this.queuedBytes += status === 'queued' ? 2 * byteLength : 0;
      wake();
    };
    emit('queued');
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      emit('pending');
    };
  }

  workspaceWaitResolved(
    { callId, name }: { callId: string; name: string },
    anchor: () => number,
    wake: () => void,
  ): void {
    const update = {
      sessionUpdate: 'tool_call_update' as const,
      toolCallId: callId,
      name,
      status: 'in_progress' as const,
    };
    const byteLength = Buffer.byteLength(JSON.stringify(update));
    if (
      this.closed ||
      this.abandoned ||
      this.queuedBytes + byteLength > this.maxBytes
    )
      return;
    this.items.push({
      anchorSequence: Math.max(anchor(), this.ackedJournalCursor),
      deltaSeq: ++this.nextDeltaSeq,
      messageId: 'workspace-mount',
      kind: 'workspace',
      text: '',
      toolUpdate: update,
      byteLength,
    });
    this.queuedBytes += byteLength;
    wake();
  }

  async append(
    anchorSequence: number | (() => number),
    messageId: string,
    text: string,
    kind: HostedDeltaKind = 'text',
  ): Promise<number> {
    const byteLength = Buffer.byteLength(text, 'utf8');
    const deadline =
      this.backpressureTimeoutMs > 0
        ? Date.now() + this.backpressureTimeoutMs
        : undefined;
    while (
      !this.closed &&
      !this.abandoned &&
      this.queuedBytes > 0 &&
      this.queuedBytes + byteLength > this.maxBytes
    ) {
      const remainingMs =
        deadline === undefined ? undefined : deadline - Date.now();
      if (remainingMs !== undefined && remainingMs <= 0) {
        this.abandon();
        return 0;
      }
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const wake = () => {
          if (timer !== undefined) clearTimeout(timer);
          resolve();
        };
        this.waiters.push(wake);
        if (remainingMs !== undefined) {
          timer = setTimeout(() => {
            const idx = this.waiters.indexOf(wake);
            if (idx >= 0) this.waiters.splice(idx, 1);
            this.abandon();
            resolve();
          }, remainingMs);
          timer.unref();
        }
      });
    }
    if (this.closed || this.abandoned) return 0;
    const rawAnchor =
      typeof anchorSequence === 'function' ? anchorSequence() : anchorSequence;
    const resolvedAnchor = Math.max(rawAnchor, this.ackedJournalCursor);
    const deltaSeq = ++this.nextDeltaSeq;
    if (kind === 'text') this.streamedMessages.add(messageId);
    this.items.push({
      anchorSequence: resolvedAnchor,
      deltaSeq,
      messageId,
      kind,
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
    if (journalCursor > this.ackedJournalCursor) {
      this.ackedJournalCursor = journalCursor;
    }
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

  get isAbandoned(): boolean {
    return this.abandoned;
  }

  abandon(): void {
    this.abandoned = true;
    this.items.length = 0;
    this.streamedMessages.clear();
    this.queuedBytes = 0;
    this.notifyWaiters();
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
