/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type {
  ChannelDelivery,
  ChannelDeliveryReceipt,
  ChannelRoute,
  ChannelRouteScope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-record.js';
import {
  parseChannelDelivery,
  parseChannelRoute,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-record.js';
import { isTerminalRunState } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  CHANNEL_INPUT_SOURCE,
  CHANNEL_RESOURCE_KINDS,
  MANAGED_CHANNEL_LIMITS,
  channelDeliveryCancelRequestedBody,
  channelDeliveryCancelledBody,
  channelDeliveryId,
  channelDeliveryPlanBody,
  channelDeliveryReceiptBody,
  channelDeliveryRejectedBody,
  channelDeliveryResendBody,
  channelDeliveryResendable,
  channelDeliverySendingBody,
  channelDeliveryUnknownBody,
  channelInputText,
  channelResendDeliveryId,
  channelRouteId,
  CHANNEL_CAPACITY_NOTICE,
  CHANNEL_TRUNCATION_NOTICE,
  channelRouteOpenBody,
  channelRouteRolloverBody,
  decodeChannelInputEnvelope,
  decodeChannelReply,
  encodeChannelInputEnvelope,
  encodeChannelPolicy,
  encodeChannelReply,
  planChannelSegments,
  truncateChannelTextUtf8,
  type ChannelAttachment,
  type ChannelInputEnvelope,
  type ChannelPolicy,
  type ChannelReply,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js';
import type {
  ManagedSessionActor,
  ManagedSessionCommand,
  ManagedSessionInputRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type {
  ManagedSessionDomain,
  ManagedSessionDurableRef,
  ManagedSessionEvent,
  ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LoopType } from '@qwen-code/qwen-code-core/telemetry/types.js';
import {
  hostedLoopStopMessage,
  type HostedLoopStop,
} from './hosted-turn-tool-call-cap.js';

// H5b/H5c of #12827: the hosted funnel of a Session's channel routes and
// deliveries. The control plane's adapter surface drives it through one
// operation route; every verb commits a record revision (or the input and
// its wake) as facts arrive, replays by its derived command id, and reads
// the committed chain before acting — never its own memory. See
// docs/design/2026-10-07-managed-channel-runtime.md.

/** The narrow Session slice a HostedChannelSession commits through. */
export interface HostedChannelStore {
  readonly authority: {
    readonly committedSequence: number;
    eventsInSequenceRange(
      from: number,
      to: number,
    ): readonly ManagedSessionEvent[];
    extensionRecord(
      domain: ManagedSessionDomain,
      recordId: string,
    ): { readonly record: unknown; readonly revision: number } | undefined;
    extensionRecordsInDomain(
      domain: ManagedSessionDomain,
    ): ReadonlyArray<{ readonly record: unknown }>;
    commitExtensionRecord(
      command: ManagedSessionCommand,
      request: {
        readonly domain: ManagedSessionDomain;
        readonly record: unknown;
        readonly input?: ManagedSessionInputRequest;
      },
      actor: ManagedSessionActor,
    ): Promise<unknown>;
    submitInput(
      command: ManagedSessionCommand,
      input: ManagedSessionInputRequest,
    ): Promise<unknown>;
  };
  readonly resources: {
    publish(kind: string, bytes: Buffer): Promise<ManagedSessionDurableRef>;
    read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  };
  readonly sink: {
    project(): Promise<ChatRecord[]>;
    write(record: ChatRecord): Promise<unknown>;
  };
}

export interface ChannelInboundAttachment {
  readonly fileName: string;
  readonly mimeType: string;
  readonly bytes: Buffer;
}

export interface ChannelSubmitInputParams {
  readonly inputId: string;
  readonly channelInstanceId: string;
  readonly accountId: string;
  readonly accountGeneration: number;
  readonly platformEventId: string;
  readonly semanticRevision: number;
  readonly scope: ChannelRouteScope;
  readonly policy: ChannelPolicy;
  readonly senderId: string;
  readonly chatId: string | null;
  readonly threadId: string | null;
  readonly subject: string | null;
  readonly text: string;
  readonly attachments: readonly ChannelInboundAttachment[];
  readonly replyContext: unknown;
}

export interface ChannelSubmitInputResult {
  readonly inputId: string;
  readonly turnId: string;
  readonly routeId: string;
  readonly routeRevision: number;
  readonly replayed: boolean;
  readonly attachments: readonly ChannelAttachment[];
}

/** What the adapter needs to send: the outstanding segments' text. */
export interface ChannelClaimResult {
  readonly delivery: ChannelDelivery;
  readonly reply: ChannelReply;
  readonly segments: ReadonlyArray<{
    readonly ordinal: number;
    readonly segmentId: string;
    readonly text: string;
  }>;
}

/** An older account generation admits nothing new (H5 decision 6). */
export class ChannelGenerationStaleError extends Error {
  constructor(routeId: string, committed: number, offered: number) {
    super(
      `Channel route ${routeId} is at account generation ${committed}; generation ${offered} admits nothing new (channel_generation_stale).`,
    );
  }
}

const TRUSTED: ManagedSessionActor = { class: 'trusted_entry' };

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export class HostedChannelSession {
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: HostedChannelStore,
    private readonly key: ManagedSessionKey,
  ) {}

  route(routeId: string): ChannelRoute | undefined {
    const existing = this.store.authority.extensionRecord(
      'channel_route',
      routeId,
    );
    return existing ? parseChannelRoute(existing.record) : undefined;
  }

  delivery(deliveryId: string): ChannelDelivery | undefined {
    const existing = this.store.authority.extensionRecord(
      'channel_delivery',
      deliveryId,
    );
    return existing ? parseChannelDelivery(existing.record) : undefined;
  }

  /** The committed admission of one input, or undefined. */
  acceptedInput(inputId: string): ManagedSessionEvent | undefined {
    const authority = this.store.authority;
    return authority
      .eventsInSequenceRange(1, authority.committedSequence)
      .find(
        (event) =>
          event.kind === 'input.accepted' &&
          event.payload['inputId'] === inputId &&
          event.payload['source'] === CHANNEL_INPUT_SOURCE,
      );
  }

  async envelopeOf(inputId: string): Promise<ChannelInputEnvelope | undefined> {
    const accepted = this.acceptedInput(inputId);
    if (accepted === undefined) return undefined;
    const ref = assertManagedSessionDurableRef(
      accepted.payload['contentRef'],
      'channel input contentRef',
    );
    return decodeChannelInputEnvelope(await this.store.resources.read(ref));
  }

  /**
   * `submitChannelInput`: stages the attachments, publishes the envelope,
   * and commits — in one transaction — the route revision the event owes
   * (its opening or its generation rollover) together with the input and
   * its wake; an event on a committed route at the same generation commits
   * the input alone. A redelivery answers the committed admission.
   */
  submitInput(
    params: ChannelSubmitInputParams,
  ): Promise<ChannelSubmitInputResult> {
    return this.serial(async () => {
      const replayed = await this.envelopeOf(params.inputId);
      if (replayed !== undefined) {
        return {
          inputId: params.inputId,
          turnId: params.inputId,
          routeId: replayed.routeId,
          routeRevision: replayed.routeRevision,
          replayed: true,
          attachments: replayed.attachments,
        };
      }
      const routeId = channelRouteId({
        channelInstanceId: params.channelInstanceId,
        accountId: params.accountId,
        scope: params.scope,
      });
      const existing = this.route(routeId);
      if (
        existing !== undefined &&
        existing.accountGeneration > params.accountGeneration
      ) {
        throw new ChannelGenerationStaleError(
          routeId,
          existing.accountGeneration,
          params.accountGeneration,
        );
      }
      const routeRevision =
        existing === undefined
          ? 1
          : existing.accountGeneration === params.accountGeneration
            ? existing.routeRevision
            : existing.routeRevision + 1;
      // The byte verdict of the envelope must land before any attachment
      // byte is published: encode with each publishable attachment's
      // eventual (fixed-width, 36-char) identity, so an over-bound input
      // refuses here — the staging below then publishes nothing behind a
      // refusal (R10 P1).
      encodeChannelInputEnvelope({
        channelInstanceId: params.channelInstanceId,
        accountId: params.accountId,
        accountGeneration: params.accountGeneration,
        platformEventId: params.platformEventId,
        semanticRevision: params.semanticRevision,
        routeId,
        routeRevision,
        senderId: params.senderId,
        chatId: params.chatId,
        threadId: params.threadId,
        subject: params.subject,
        text: params.text,
        attachments: params.attachments.map((attachment) => {
          const digest = sha256(attachment.bytes);
          return attachment.bytes.byteLength >
            MANAGED_CHANNEL_LIMITS.maxInlineAttachmentBytes
            ? {
                fileName: attachment.fileName,
                mimeType: attachment.mimeType,
                byteLength: attachment.bytes.byteLength,
                digest,
                omitted: 'too_large' as const,
              }
            : {
                fileName: attachment.fileName,
                mimeType: attachment.mimeType,
                byteLength: attachment.bytes.byteLength,
                digest,
                ref: {
                  kind: CHANNEL_RESOURCE_KINDS.attachment,
                  resourceId: '00000000-0000-4000-8000-000000000000',
                  schemaVersion: 1,
                  byteLength: attachment.bytes.byteLength,
                  digest,
                },
              };
        }),
        replyContext: params.replyContext,
      });
      const attachments = await this.stageAttachments(params.attachments);
      const envelope: ChannelInputEnvelope = {
        channelInstanceId: params.channelInstanceId,
        accountId: params.accountId,
        accountGeneration: params.accountGeneration,
        platformEventId: params.platformEventId,
        semanticRevision: params.semanticRevision,
        routeId,
        routeRevision,
        senderId: params.senderId,
        chatId: params.chatId,
        threadId: params.threadId,
        subject: params.subject,
        text: params.text,
        attachments,
        replyContext: params.replyContext,
      };
      const bytes = encodeChannelInputEnvelope(envelope);
      const input: ManagedSessionInputRequest = {
        inputId: params.inputId,
        turnId: params.inputId,
        source: CHANNEL_INPUT_SOURCE,
        contentRef: await this.store.resources.publish(
          CHANNEL_RESOURCE_KINDS.input,
          bytes,
        ),
        deadline: null,
        admissionRef: await this.store.resources.publish(
          'managed-admission',
          Buffer.from('{}', 'utf8'),
        ),
        wakeReason: 'input',
      };
      if (existing !== undefined && routeRevision === existing.routeRevision) {
        await this.store.authority.submitInput(
          {
            operation: 'submitChannelInput',
            commandId: params.inputId,
            sessionKey: this.key,
            contentDigest: sha256(bytes),
          },
          input,
        );
      } else {
        const policyRef = await this.store.resources.publish(
          CHANNEL_RESOURCE_KINDS.policy,
          encodeChannelPolicy(params.policy),
        );
        const record =
          existing === undefined
            ? channelRouteOpenBody({
                routeId,
                channelInstanceId: params.channelInstanceId,
                accountId: params.accountId,
                accountGeneration: params.accountGeneration,
                rootSessionId: this.key.sessionId,
                sessionId: this.key.sessionId,
                scope: params.scope,
                policyRef,
              })
            : channelRouteRolloverBody(existing, {
                accountGeneration: params.accountGeneration,
                policyRef,
              });
        await this.store.authority.commitExtensionRecord(
          {
            operation: 'bindChannelRoute',
            commandId: `${routeId}:${routeRevision}`,
            sessionKey: this.key,
            contentDigest: digest(record),
          },
          { domain: 'channel_route', record, input },
          TRUSTED,
        );
      }
      return {
        inputId: params.inputId,
        turnId: params.inputId,
        routeId,
        routeRevision,
        replayed: false,
        attachments,
      };
    });
  }

  /** The text the wake turn runs for one channel input. */
  async turnText(inputId: string): Promise<string | undefined> {
    const envelope = await this.envelopeOf(inputId);
    return envelope === undefined ? undefined : channelInputText(envelope);
  }

  /**
   * F5/direction (a): settle an interrupted channel wake turn with its
   * terminal settlement. A text turn has no checkpoint to continue and
   * minting its user record a second time is forbidden, so the one honest
   * terminal for a channel turn that died mid-flight is a cancelled
   * result — it never plans a reply, and its thread resumes immediately.
   * True always means the turn is settled — by this call or a racing one.
   */
  settleInterruptedWake(turnId: string): Promise<boolean> {
    return this.serial(async () => {
      const authority = this.store.authority;
      const alreadySettled = authority
        .eventsInSequenceRange(1, authority.committedSequence)
        .some(
          (event) =>
            event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
        );
      // An already-settled turn is the answer itself: the input consumes,
      // and the pump continues — never a second tombstone or a freeze for
      // a reply the racing path already answered terminally.
      if (alreadySettled) return true;
      await this.store.sink.write({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: this.key.sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        cwd: '/workspace',
        version: 'hosted-harness/1',
        subtype: 'turn_result',
        systemPayload: {
          promptId: turnId,
          state: 'cancelled',
          stopReason: 'harness_interruption',
          endedAt: Date.now(),
        },
      } as unknown as ChatRecord);
      return true;
    });
  }

  /**
   * `planChannelDelivery` for the reply of one settled channel turn: one
   * delivery per input, derived from the turn's own settled result, so a
   * crash between settle and plan re-plans the same chain on open.
   */
  planReply(turnId: string): Promise<ChannelDelivery | undefined> {
    return this.serial(() => this.planReplyUnserialized(turnId));
  }

  private async planReplyUnserialized(
    turnId: string,
  ): Promise<ChannelDelivery | undefined> {
    const deliveryId = channelDeliveryId(turnId);
    const existing = this.delivery(deliveryId);
    if (existing !== undefined) return existing;
    // The settle gate reads the journal, not the record projection: the
    // production sink commits turn results as `turn.settled` events and
    // never projects them, so only the journal knows the turn ended.
    const settled = this.store.authority
      .eventsInSequenceRange(1, this.store.authority.committedSequence)
      .findLast(
        (event) =>
          event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
      );
    if (settled === undefined) return undefined;
    const outcome = settled.payload['outcome'];
    const loopFailure =
      outcome === 'error' && settled.payload['stopReason'] === 'loop_detected';
    if (outcome !== 'completed' && !loopFailure) return undefined;
    const envelope = await this.envelopeOf(turnId);
    if (envelope === undefined) return undefined;
    // The envelope pin must still hold before any byte is published: a
    // plan whose route re-keyed since its input was admitted would be
    // refused at commitDelivery, and every refused attempt would orphan a
    // fresh reply+segment resource pair behind it (R10 P2).
    const route = this.route(envelope.routeId);
    if (route === undefined || route.routeRevision !== envelope.routeRevision)
      return undefined;
    let stopNotice: string | undefined;
    if (loopFailure) {
      const ref = assertManagedSessionDurableRef(
        settled.payload['resultRef'],
        'channel turn result',
      );
      const record = JSON.parse(
        (await this.store.resources.read(ref)).toString('utf8'),
      ) as { systemPayload?: { loopStop?: HostedLoopStop } };
      const stop = record.systemPayload?.loopStop;
      if (stop?.loopType !== LoopType.TURN_TOOL_CALL_CAP) return undefined;
      stopNotice = hostedLoopStopMessage(stop);
    }
    const assistantText = (await this.store.sink.project())
      .filter(
        (entry) =>
          entry.type === 'assistant' && entry.daemonPromptId === turnId,
      )
      .flatMap((entry) =>
        (entry.message?.parts ?? [])
          .filter((part) => !part.thought)
          .map((part) => (typeof part.text === 'string' ? part.text : '')),
      )
      .join('')
      .trim();
    // Keep the stop reason visible even if the draft exceeds the reply limit.
    const text = [stopNotice, assistantText].filter(Boolean).join('\n\n');
    if (text.length === 0) return undefined;
    // The representative reply is envelope-fitted while the segments carry
    // the full answer. The reply resource must satisfy the inline bound
    // itself, and that bound is measured on the serialized reply: JSON
    // escaping can push an escape-heavy answer past the inline limit even
    // when the raw text is well under it. The plan no longer truncates the
    // answer, so this loop is what bounds the reply; every shrink re-runs a
    // bounded code-point cut and (re)appends the truncation notice.
    const pieces = planChannelSegments(text);
    let replyText = pieces.join('');
    let budget = MANAGED_CHANNEL_LIMITS.maxSegmentBytes / 2;
    for (let attempt = 0; attempt < 4; attempt++) {
      const candidate = encodeChannelReply({
        text: replyText,
        replyContext: envelope.replyContext,
      });
      if (
        candidate.byteLength <= MANAGED_CHANNEL_LIMITS.maxEnvelopeBytes ||
        replyText.length === 0
      ) {
        break;
      }
      // Strip the notice the planned text carries before re-cutting, so it is
      // never re-cut mid-wording, and re-append that same notice: an
      // over-capacity answer keeps the capacity wording on the reply too,
      // while an envelope-only shrink keeps the size wording.
      const planNotice = replyText.endsWith(CHANNEL_CAPACITY_NOTICE)
        ? CHANNEL_CAPACITY_NOTICE
        : CHANNEL_TRUNCATION_NOTICE;
      let core = replyText;
      if (core.endsWith(planNotice)) {
        core = core.slice(0, core.length - planNotice.length);
      }
      if (core.length === 0) return undefined;
      replyText = truncateChannelTextUtf8(core, budget, planNotice);
      budget = Math.floor(budget / 2);
    }
    if (replyText.length === 0) return undefined;
    const reply: ChannelReply = {
      text: replyText,
      replyContext: envelope.replyContext,
    };
    const contentRef = await this.store.resources.publish(
      CHANNEL_RESOURCE_KINDS.reply,
      encodeChannelReply(reply),
    );
    // One ledger segment per planned piece: the segments carry the full
    // answer while the representative reply above stays envelope-fitted.
    // Publish concurrently (each publish is a durability round trip) and
    // await them all before the commit; Promise.all keeps the ordinal order.
    const segments = await Promise.all(
      pieces.map(async (piece, ordinal) => ({
        segmentId: `${deliveryId}:${ordinal}`,
        contentRef: await this.store.resources.publish(
          CHANNEL_RESOURCE_KINDS.segment,
          Buffer.from(piece, 'utf8'),
        ),
      })),
    );
    const record = channelDeliveryPlanBody({
      deliveryId,
      routeId: envelope.routeId,
      routeRevision: envelope.routeRevision,
      sourceTurnId: turnId,
      contentRef,
      segments,
    });
    await this.commitDelivery(record, 1, 'planChannelDelivery');
    return record;
  }

  /**
   * Every settled channel turn without its delivery gets one: the open
   * path's reconciliation of the settle → plan crash window.
   */
  async reconcileReplies(): Promise<string[]> {
    const authority = this.store.authority;
    const planned: string[] = [];
    for (const event of authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    )) {
      if (
        event.kind !== 'input.accepted' ||
        event.payload['source'] !== CHANNEL_INPUT_SOURCE
      )
        continue;
      const turnId = event.payload['turnId'];
      if (typeof turnId !== 'string') continue;
      if (this.delivery(channelDeliveryId(turnId)) !== undefined) continue;
      try {
        if ((await this.planReply(turnId)) !== undefined) planned.push(turnId);
      } catch {
        // A turn that can never plan — its route re-keyed since the input,
        // say — must not break the reconciliation of every turn behind it.
      }
    }
    return planned;
  }

  /** The deliveries still owed to a dispatcher: planned, or partial. */
  pendingDeliveries(): ChannelDelivery[] {
    return this.store.authority
      .extensionRecordsInDomain('channel_delivery')
      .map((entry) => parseChannelDelivery(entry.record))
      .filter((delivery) => {
        const state = delivery.run.delivery?.state;
        return state === 'planned' || state === 'partial';
      });
  }

  /**
   * `dispatchChannelDelivery`: the dispatcher claimed the delivery (or
   * resumed a partial one). Answers the outstanding segments' text.
   */
  claim(deliveryId: string): Promise<ChannelClaimResult> {
    return this.serial(async () => {
      let delivery = this.mustDelivery(deliveryId);
      const state = delivery.run.delivery?.state;
      if (state === 'planned' || state === 'partial') {
        delivery = await this.revise(
          delivery,
          channelDeliverySendingBody(delivery),
          'dispatchChannelDelivery',
        );
      } else if (state !== 'sending') {
        throw new Error(
          `Channel delivery ${deliveryId} is ${state} and cannot be claimed.`,
        );
      }
      return this.claimResult(delivery);
    });
  }

  private async claimResult(
    delivery: ChannelDelivery,
  ): Promise<ChannelClaimResult> {
    const reply = decodeChannelReply(
      await this.store.resources.read(delivery.contentRef),
    );
    const segments = [];
    let remaining = MANAGED_CHANNEL_LIMITS.maxClaimTextBytes;
    for (const segment of delivery.segments) {
      if (segment.receipt !== null) continue;
      const text = (
        await this.store.resources.read(segment.contentRef)
      ).toString('utf8');
      // The control plane reads this answer through a 1 MiB JSON response
      // cap, so carry only the leading unreceipted segments that fit the
      // claim text budget; the adapter re-claims the rest after each receipt
      // (the partial/resume protocol). Always answer at least one segment so
      // a claim can make progress, and stop reading once the budget is spent.
      const cost = Buffer.byteLength(JSON.stringify(text), 'utf8');
      if (segments.length > 0 && cost > remaining) break;
      segments.push({
        ordinal: segment.ordinal,
        segmentId: segment.segmentId,
        text,
      });
      remaining -= cost;
    }
    return { delivery, reply, segments };
  }

  /**
   * `acceptChannelReceipt` for one segment: partial while segments remain,
   * delivered with the last. A receipt that arrives while the line is
   * partial resumes it first — one allowed step per revision.
   */
  receipt(
    deliveryId: string,
    ordinal: number,
    receipt: ChannelDeliveryReceipt,
  ): Promise<ChannelDelivery> {
    return this.serial(async () => {
      let delivery = this.mustDelivery(deliveryId);
      const segment = delivery.segments[ordinal];
      if (segment === undefined) {
        // Refuse before any revision: a partial line commits `sending`
        // before the receipt body below could name the missing segment.
        throw new Error(
          `Channel delivery ${deliveryId} has no segment ${ordinal}.`,
        );
      }
      if (segment?.receipt !== null && segment?.receipt !== undefined) {
        if (segment.receipt.providerMessageId === receipt.providerMessageId)
          return delivery;
        throw new Error(
          `Channel delivery segment ${segment.segmentId} already has a receipt.`,
        );
      }
      if (delivery.run.delivery?.state === 'partial') {
        delivery = await this.revise(
          delivery,
          channelDeliverySendingBody(delivery),
          'dispatchChannelDelivery',
        );
      }
      return this.revise(
        delivery,
        channelDeliveryReceiptBody(delivery, ordinal, receipt),
        'acceptChannelReceipt',
      );
    });
  }

  /** The outcome the adapter or the lease reconciler proved short of a receipt. */
  settle(
    deliveryId: string,
    outcome: 'unknown' | 'rejected',
    reconciliationId?: string,
  ): Promise<ChannelDelivery> {
    return this.serial(async () => {
      const delivery = this.mustDelivery(deliveryId);
      const state = delivery.run.delivery?.state;
      if (state === outcome) return delivery;
      if (isTerminalRunState(delivery.run.state)) {
        // A settled, failed or cancelled chain admits no further revision:
        // answer it unchanged, so the caller's ledger can follow the
        // authority instead of looping on a 4xx.
        return delivery;
      }
      return this.revise(
        delivery,
        outcome === 'unknown'
          ? channelDeliveryUnknownBody(delivery)
          : channelDeliveryRejectedBody(delivery),
        'acceptChannelReceipt',
        reconciliationId,
      );
    });
  }

  /** `cancelChannelDelivery`: a planned one settles; a sending one records the request. */
  cancel(deliveryId: string): Promise<ChannelDelivery> {
    return this.serial(async () => {
      const delivery = this.mustDelivery(deliveryId);
      const state = delivery.run.delivery?.state;
      if (state === 'cancelled') return delivery;
      // A delivered, failed or cancelled chain admits no further revision,
      // and a flag-only flip fails the successor rule forever — answer it
      // unchanged, the same terminal guard settle() uses.
      if (isTerminalRunState(delivery.run.state)) return delivery;
      if (state === 'planned') {
        return this.revise(
          delivery,
          channelDeliveryCancelledBody(delivery),
          'cancelChannelDelivery',
        );
      }
      if (delivery.cancelRequested) return delivery;
      return this.revise(
        delivery,
        channelDeliveryCancelRequestedBody(delivery),
        'cancelChannelDelivery',
      );
    });
  }

  /**
   * An explicit resend: a new chain beside the unknown or rejected one,
   * carrying only the segments proven unsent (decision 11).
   */
  resend(deliveryId: string, resendKey?: string): Promise<ChannelDelivery> {
    return this.serial(async () => {
      const original = this.mustDelivery(deliveryId);
      const stableId =
        resendKey === undefined
          ? undefined
          : `${deliveryId}:r${createHash('sha256')
              .update(resendKey)
              .digest('hex')
              .slice(0, 16)}`;
      if (stableId !== undefined) {
        const existing = this.delivery(stableId);
        if (existing !== undefined) return existing;
      }
      if (!channelDeliveryResendable(original)) {
        throw new Error(
          `Channel delivery ${deliveryId} is ${original.run.delivery?.state} and cannot be resent.`,
        );
      }
      let resentId = stableId;
      if (resentId === undefined) {
        let attempt = 1;
        while (
          this.delivery(channelResendDeliveryId(deliveryId, attempt)) !==
          undefined
        ) {
          attempt += 1;
        }
        resentId = channelResendDeliveryId(deliveryId, attempt);
      }
      const record = channelDeliveryResendBody(original, resentId);
      await this.commitDelivery(record, 1, 'planChannelDelivery');
      return record;
    });
  }

  private async stageAttachments(
    attachments: readonly ChannelInboundAttachment[],
  ): Promise<ChannelAttachment[]> {
    if (attachments.length > MANAGED_CHANNEL_LIMITS.maxAttachments) {
      throw new Error(
        `Channel input carries more than ${MANAGED_CHANNEL_LIMITS.maxAttachments} attachments (byte_limit).`,
      );
    }
    const staged: ChannelAttachment[] = [];
    for (const attachment of attachments) {
      const common = {
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        byteLength: attachment.bytes.byteLength,
        digest: sha256(attachment.bytes),
      };
      if (
        attachment.bytes.byteLength >
        MANAGED_CHANNEL_LIMITS.maxInlineAttachmentBytes
      ) {
        staged.push({ ...common, omitted: 'too_large' });
        continue;
      }
      staged.push({
        ...common,
        ref: await this.store.resources.publish(
          CHANNEL_RESOURCE_KINDS.attachment,
          attachment.bytes,
        ),
      });
    }
    return staged;
  }

  private mustDelivery(deliveryId: string): ChannelDelivery {
    const delivery = this.delivery(deliveryId);
    if (delivery === undefined) {
      throw new Error(`Channel delivery ${deliveryId} has no record.`);
    }
    return delivery;
  }

  private async revise(
    previous: ChannelDelivery,
    next: ChannelDelivery,
    operation: string,
    commandId?: string,
  ): Promise<ChannelDelivery> {
    const existing = this.store.authority.extensionRecord(
      'channel_delivery',
      previous.deliveryId,
    );
    await this.commitDelivery(
      next,
      (existing?.revision ?? 0) + 1,
      operation,
      commandId,
    );
    return next;
  }

  private async commitDelivery(
    record: ChannelDelivery,
    revision: number,
    operation: string,
    commandId?: string,
  ): Promise<void> {
    await this.store.authority.commitExtensionRecord(
      {
        operation,
        commandId: commandId ?? `${record.deliveryId}:${revision}`,
        sessionKey: this.key,
        contentDigest: digest(record),
      },
      { domain: 'channel_delivery', record },
      TRUSTED,
    );
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writes.then(work);
    this.writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
