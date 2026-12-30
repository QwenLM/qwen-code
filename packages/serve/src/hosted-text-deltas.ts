/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { managedCommandId } from '@qwen-code/qwen-code-core/managed-runtime/managed-command-id.js';
import type {
  HostedDeltaKind,
  HostedPromptDeltaBuffer,
} from './hosted-ephemeral-deltas.js';

// The 3 KiB cap leaves headroom below the journal's 4 KiB text limit.
const DELTA_MAX_BYTES = 3072;
const DELTA_WINDOW_MS = 200;
// Each window is one ingest transaction, so a long answer refreshes less often.
const DELTA_LATE_WINDOW_MS = 500;
const DELTA_LATE_AFTER_MS = 2000;

/**
 * Commits streamed assistant text as activation-scoped `message.delta` journal
 * events — or queues anchored ephemeral deltas onto `HostedPromptDeltaBuffer`
 * when negotiated with the control plane — so a published prefix survives its
 * writer and a dead owner's prefix stays attributable to its epoch. The final
 * `message.committed` record carries the same pre-assigned messageId and does
 * not project again.
 *
 * A message's first text commits immediately. Later text commits at most once
 * per window, so the number of transactions does not follow the provider's
 * chunk count. The window widens once the text has streamed for two seconds.
 */
export class HostedTextDeltaStream {
  private messageId: string | undefined;
  private ordinal = 0;
  private firstSequence: number | undefined;
  private pending: Array<{ kind: HostedDeltaKind; text: string }> = [];
  private pendingBytes = 0;
  private startedAt = 0;
  private nextCommitAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private committing: Promise<void> = Promise.resolve();
  private failed = false;
  private ephemeralMessageActive = false;
  private hasPublishedText = false;
  private hasPublishedThought = false;

  constructor(
    private readonly session: ManagedSession,
    private readonly turnId: string,
    private readonly onFirstDelta?: () => void,
    private readonly ephemeralBuffer?: HostedPromptDeltaBuffer,
    private readonly onDelta?: () => void,
  ) {}

  bindMessageId(messageId: string): void {
    if (this.firstSequence !== undefined)
      throw new Error('Stream message still owns published deltas.');
    this.messageId = messageId;
    this.ordinal = 0;
    this.ephemeralMessageActive = false;
    this.hasPublishedText = false;
    this.hasPublishedThought = false;
  }

  async retractOriginal(
    messageId: string,
    source: {
      sourceBootId: string;
      sourceEventEpoch: string;
      sourceActivation: ManagedSession['activation'];
    },
    ephemeralMode = false,
  ): Promise<void> {
    const authority = this.session.authority;
    const events = authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    );
    if (
      events.some(
        (event) =>
          event.kind === 'message.retracted' &&
          event.payload['messageId'] === messageId,
      )
    )
      return;
    const deltas = events.filter(
      (event) =>
        event.kind === 'message.delta' &&
        event.payload['messageId'] === messageId &&
        event.payload['turnId'] === this.turnId,
    );
    let fromSequence: number;
    let throughSequence: number;
    if (deltas.length > 0) {
      if (
        deltas.some(
          (event) =>
            event.subject?.type !== 'activation' ||
            event.subject.activationId !==
              source.sourceActivation.activationId ||
            event.subject.epoch !== source.sourceActivation.epoch,
        )
      )
        throw new Error('Original stream owner conflicts.');
      fromSequence = deltas[0].sequence;
      throughSequence = deltas.at(-1)!.sequence;
    } else if (ephemeralMode && authority.committedSequence >= 1) {
      const started = events.findLast(
        (event) =>
          event.kind === 'model.attempt' &&
          typeof event.payload['attemptId'] === 'string' &&
          event.payload['attemptId'].startsWith(`${this.turnId}:main:`) &&
          event.payload['state'] === 'started',
      );
      if (!started) return;
      if (
        started.subject?.type !== 'activation' ||
        started.subject.activationId !== source.sourceActivation.activationId ||
        started.subject.epoch !== source.sourceActivation.epoch
      )
        throw new Error('Original stream owner conflicts.');
      fromSequence = started.sequence;
      throughSequence = authority.committedSequence;
    } else {
      return;
    }
    const activation = this.session.activation;
    const commandId = managedCommandId(
      `assistant-retract:${this.turnId}:${messageId}`,
    );
    await authority.appendExecutionEvent(
      {
        operation: 'assistantRetract',
        commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256')
          .update(`${messageId}:${fromSequence}:${throughSequence}`)
          .digest('hex'),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'message.retracted',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          ...activation,
        },
        payload: {
          messageId,
          turnId: this.turnId,
          fromSequence,
          throughSequence,
          sourceBootId: source.sourceBootId,
          sourceEventEpoch: source.sourceEventEpoch,
        },
      }),
      { class: 'harness', activation },
    );
  }

  /**
   * The messageId the in-flight assistant message must commit under. Its text
   * commits first: the message record does not project it again, so text
   * still buffered here would never reach a client.
   */
  async takeMessageId(): Promise<string | undefined> {
    await this.flush();
    const id = this.messageId;
    this.messageId = undefined;
    this.firstSequence = undefined;
    this.ephemeralMessageActive = false;
    this.hasPublishedText = false;
    this.hasPublishedThought = false;
    return id;
  }

  /**
   * Journal the retraction of the current message's published deltas
   * (#13319): a restarted model attempt replays the request and publishes a
   * fresh answer, and the server blanks every delta at or after
   * `fromSequence` on the durable public feed. The stream resets so the
   * replay publishes under a fresh message identity.
   */
  async retract(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = [];
    this.pendingBytes = 0;
    await this.committing;
    const messageId = this.messageId;
    const fromSequence = this.firstSequence;
    this.messageId = undefined;
    this.ordinal = 0;
    this.firstSequence = undefined;
    this.ephemeralMessageActive = false;
    this.hasPublishedText = false;
    this.hasPublishedThought = false;
    if (messageId === undefined || fromSequence === undefined) return;
    this.ephemeralBuffer?.dropUnsentForMessage(messageId);
    const authority = this.session.authority;
    const activation = this.session.activation;
    const commandId = managedCommandId(
      `assistant-retract:${this.turnId}:${messageId}`,
    );
    await authority.appendExecutionEvent(
      {
        operation: 'assistantRetract',
        commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256')
          .update(`${messageId}:${fromSequence}`)
          .digest('hex'),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'message.retracted',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          ...activation,
        },
        payload: {
          messageId,
          turnId: this.turnId,
          fromSequence,
        },
      }),
      { class: 'harness', activation },
    );
  }

  async delta(text: string): Promise<void> {
    if (!text) return;
    return this.push('text', text);
  }

  /**
   * Streams model reasoning over the ephemeral ingest buffer when negotiated.
   * Skipped when falling back to closed-schema durable `message.delta` records.
   */
  async thought(text: string): Promise<void> {
    if (
      !text ||
      this.ephemeralBuffer === undefined ||
      this.ephemeralBuffer.isAbandoned
    )
      return;
    return this.push('thought', text);
  }

  private push(kind: HostedDeltaKind, text: string): Promise<void> {
    this.messageId ??= randomUUID();
    const tail = this.pending.at(-1);
    if (tail && tail.kind === kind) {
      tail.text += text;
    } else {
      this.pending.push({ kind, text });
    }
    this.pendingBytes += Buffer.byteLength(text, 'utf8');
    const isFirstOfKind =
      kind === 'thought' ? !this.hasPublishedThought : !this.hasPublishedText;
    if (isFirstOfKind) this.startedAt = performance.now();
    if (this.failed || isFirstOfKind || this.pendingBytes >= DELTA_MAX_BYTES)
      return this.flush();
    // Not awaited: text that arrives during a slow commit joins the next one.
    this.timer ??= setTimeout(
      () =>
        void this.flush().catch(() => {
          this.failed = true;
        }),
      Math.max(0, this.nextCommitAt - performance.now()),
    );
    return Promise.resolve();
  }

  /** Commits the buffered text. Rejects once any earlier commit has failed. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.committing = this.committing.then(async () => {
      if (this.pending.length === 0) return;
      const entries = this.pending;
      this.pending = [];
      this.pendingBytes = 0;
      const now = performance.now();
      this.nextCommitAt =
        now +
        (now - this.startedAt < DELTA_LATE_AFTER_MS
          ? DELTA_WINDOW_MS
          : DELTA_LATE_WINDOW_MS);
      for (const entry of entries) {
        await this.commitText(entry.text, entry.kind);
      }
    });
    return this.committing;
  }

  private async commitText(text: string, kind: HostedDeltaKind): Promise<void> {
    let rest = text;
    while (rest.length > 0) {
      // Binary-search the longest prefix within the byte cap: walking one
      // character at a time re-measures the whole prefix per step.
      let end = Math.min(rest.length, DELTA_MAX_BYTES);
      if (Buffer.byteLength(rest.slice(0, end), 'utf8') > DELTA_MAX_BYTES) {
        let lo = 0;
        let hi = end;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (Buffer.byteLength(rest.slice(0, mid), 'utf8') <= DELTA_MAX_BYTES)
            lo = mid;
          else hi = mid - 1;
        }
        end = lo;
      }
      // Never split a surrogate pair across two durable chunks.
      if (
        end > 0 &&
        end < rest.length &&
        (rest.charCodeAt(end - 1) & 0xfc00) === 0xd800 &&
        (rest.charCodeAt(end) & 0xfc00) === 0xdc00
      ) {
        end -= 1;
      }
      await this.commit(rest.slice(0, end), kind);
      rest = rest.slice(end);
    }
  }

  private async commit(text: string, kind: HostedDeltaKind): Promise<void> {
    const messageId = this.messageId;
    if (messageId === undefined) return;
    const authority = this.session.authority;
    if (
      this.ephemeralBuffer !== undefined &&
      !this.ephemeralBuffer.isAbandoned
    ) {
      let anchorSequence = authority.committedSequence;
      const deltaSeq = await this.ephemeralBuffer.append(
        () => {
          anchorSequence = authority.committedSequence;
          return anchorSequence;
        },
        messageId,
        text,
        kind,
      );
      if (deltaSeq > 0) {
        this.ordinal += 1;
        this.ephemeralMessageActive = true;
        const isFirst =
          kind === 'thought'
            ? !this.hasPublishedThought
            : !this.hasPublishedText;
        if (kind === 'thought') this.hasPublishedThought = true;
        else this.hasPublishedText = true;
        this.firstSequence ??= Math.max(1, anchorSequence);
        if (isFirst) this.onFirstDelta?.();
        if (this.onDelta && (!isFirst || this.onDelta !== this.onFirstDelta)) {
          this.onDelta();
        }
        return;
      }
      if (
        kind === 'thought' ||
        !this.ephemeralBuffer.isAbandoned ||
        this.ephemeralMessageActive
      ) {
        return;
      }
    } else if (kind === 'thought' || this.ephemeralMessageActive) {
      return;
    }
    const activation = this.session.activation;
    const ordinal = this.ordinal;
    this.ordinal += 1;
    const commandId = managedCommandId(
      `assistant-delta:${this.turnId}:${messageId}:${ordinal}`,
    );
    const receipt = await authority.appendExecutionEvent(
      {
        operation: 'assistantDelta',
        commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256').update(text).digest('hex'),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'message.delta',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          ...activation,
        },
        payload: {
          messageId,
          turnId: this.turnId,
          role: 'assistant',
          text,
        },
      }),
      { class: 'harness', activation },
    );
    const isFirst = !this.hasPublishedText;
    this.hasPublishedText = true;
    // The first delta's journal sequence keys the retraction range a later
    // restarted attempt publishes through `retract()`.
    this.firstSequence ??= receipt.firstSequence;
    if (isFirst) this.onFirstDelta?.();
    if (this.onDelta && (!isFirst || this.onDelta !== this.onFirstDelta)) {
      this.onDelta();
    }
  }
}
