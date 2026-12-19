/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  fitInboundText,
  isManagedSenderAllowed,
  isValidManagedCredential,
  MANAGED_MAX_POLL_INTERVAL,
  MANAGED_MIN_POLL_INTERVAL,
  ManagedChannelDriver,
  managedPersistErrorText,
  managedSettledDeliveryState,
  resolveManagedPollInterval,
  resolveManagedPrivatePolicy,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelCapabilities,
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedChannelControlPlane,
} from '@qwen-code/channel-base';
import {
  MANAGED_CARD_PROGRESS_LIMIT,
  MANAGED_DINGTALK_PENDING_LIMIT,
  ManagedDingtalkStateStore,
  RECENT_LIMIT,
  WEBHOOK_LIMIT,
} from './managed-state.js';
import type {
  ManagedDingtalkCardProgress,
  ManagedDingtalkOutboundSegment,
  ManagedDingtalkPendingEvent,
  ManagedDingtalkState,
} from './managed-state.js';
import {
  extractDingtalkString,
  extractDingtalkTextContent,
} from './dingtalk-protocol.js';

export type { ManagedReceipt } from './managed-state.js';

// H5d of #12827: the DingTalk reference adapter on the managed path. It never
// drives a model: an inbound robot message becomes one platform event the control
// plane admits (route binding + input + wake in the Session journal), and a reply
// comes back through the receipted outbox the adapter pulls. Every claim persists
// before its side effect, so a restart replays the same event or reports the same
// segment as unknown — never a second input, never a second send. The shared
// control-plane state machine lives in ManagedChannelDriver; this file keeps only
// the DingTalk transport, the sessionWebhook cache, and the H5e card surface. See
// docs/design/2026-11-13-managed-channel-dingtalk-adapter.md.

/** What a reply needs, committed with the input and echoed by the outbox. */
export interface DingtalkReplyContext {
  conversationId: string;
  sessionWebhook: string;
  senderId: string;
  robotCode: string;
}

export interface DingtalkSettings {
  clientId: string;
  clientSecret: string;
  pollInterval: number;
  /**
   * True when a configured pollInterval was rejected and the default used.
   * Reported by dingtalkSettings itself so the constructor's diagnostic never
   * re-derives the clamp decision (#17396 R1-3).
   */
  pollIntervalRewritten?: boolean;
}

/** A connected stream the adapter reads robot messages from. */
export interface ManagedDingtalkStreamClient {
  connect(): Promise<void>;
  disconnect(): void;
}

/** The outcome of one webhook send, classified by the deps. */
export interface DingtalkWebhookFailure extends Error {
  definitive?: boolean;
}

export interface ManagedDingtalkAdapterDeps {
  readonly createStreamClient: (
    settings: DingtalkSettings,
    onMessage: (messageId: string, data: string) => boolean,
  ) => ManagedDingtalkStreamClient;
  readonly sendWebhook: (webhook: string, text: string) => Promise<void>;
  /**
   * Render one segment into the delivery's provider-native card (H5e). `create`
   * selects createAndDeliver versus a full-snapshot updateInstance edit. Failures
   * carry `.definitive` exactly like sendWebhook, so the adapter's rejected/unknown
   * arm is surface-agnostic. Optional: an adapter without card deps keeps the text
   * path.
   */
  readonly sendCardSegment?: (input: {
    outTrackId: string;
    templateId: string;
    target: { chatId: string; isGroup: boolean };
    body: string;
    create: boolean;
  }) => Promise<void>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedDingtalkAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedDingtalkAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. */
  readonly pollLoop?: boolean;
}

// H5e of #12827: the card body bound, in UTF-16 units, mirroring the Legacy status
// card's CONTENT_LIMIT. A ledger segment can be 48 KiB of UTF-8 and a reply up to 64
// of them, so a card cannot carry every reply; the overflow falls back to the text
// path rather than truncating content the receipts would then claim as delivered.
export const MANAGED_CARD_CONTENT_LIMIT = 20_000;

/**
 * The deterministic provider-side handle of one delivery's card. A pure function of
 * the delivery identity, so a restart re-derives the same handle and never creates a
 * second card, while a resend (a new deliveryId) gets its own. 45 characters, inside
 * the provider's 64-character outTrackId bound; the prefix mirrors the Legacy
 * qwen-status-/qwen-result- convention.
 */
export function managedCardOutTrackId(deliveryId: string): string {
  return `qwen-managed-${createHash('sha256')
    .update(deliveryId)
    .digest('hex')
    .slice(0, 32)}`;
}

/**
 * The operator-authored card template id from the channel config, or undefined when
 * absent or unusable. Reuses the credential rule rather than restating its CR/LF/NUL
 * predicate, so the next hardening of that rule lands in one copy (R1-10); a
 * copy-paste artifact cannot reach the card API.
 */
export function dingtalkCardTemplateId(
  config: Readonly<Record<string, unknown>>,
): string | undefined {
  const raw = config['cardTemplateId'];
  if (!isValidManagedCredential(raw)) return undefined;
  return raw.trim();
}

interface InboxItem {
  messageId: string;
  data: string;
}

/**
 * The surface one segment renders into. A text decision carries the prior card
 * progress when the text is an overflow fallback, so the loop persists the
 * `mode: 'text'` switch; a plain text decision (no card engaged) carries none.
 */
type CardDecision =
  | { render: 'text'; fallback?: ManagedDingtalkCardProgress }
  | { render: 'card'; outTrackId: string; body: string; create: boolean };

interface ResolvedDingtalkTarget {
  readonly conversationId: string;
  readonly webhook: string;
  readonly senderId: string;
}

export function dingtalkSettings(
  config: Readonly<Record<string, unknown>>,
): DingtalkSettings {
  const clientId = config['clientId'];
  const clientSecret = config['clientSecret'];
  if (!isValidManagedCredential(clientId))
    throw new Error('DingTalk channel requires a clientId.');
  if (!isValidManagedCredential(clientSecret))
    throw new Error('DingTalk channel requires a clientSecret.');
  const { pollInterval, rewritten } = resolveManagedPollInterval(
    config['pollInterval'],
  );
  return {
    clientId: clientId.trim(),
    clientSecret: clientSecret.trim(),
    pollInterval,
    pollIntervalRewritten: rewritten,
  };
}

export class ManagedDingtalkAdapter {
  readonly settings: DingtalkSettings;
  readonly policy: ManagedChannelPolicy;
  /** H5e: DingTalk renders one delivery as one card, edited per segment. */
  readonly capabilities: ManagedChannelCapabilities = { cards: true };
  private readonly cardTemplateId?: string;
  private readonly store: ManagedDingtalkStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedDingtalkAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly driver: ManagedChannelDriver<
    ManagedDingtalkPendingEvent,
    ManagedDingtalkOutboundSegment
  >;
  private state?: ManagedDingtalkState;
  private stream?: ManagedDingtalkStreamClient;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private loggedNoClaimSlot = false;
  private loggedAcceptFailure = false;
  private loggedNoReplyTarget = false;

  constructor(options: ManagedDingtalkAdapterOptions) {
    this.settings = dingtalkSettings(options.config);
    this.cardTemplateId = dingtalkCardTemplateId(options.config);
    this.policy = resolveManagedPrivatePolicy(
      'dingtalk',
      options.config,
      'DingTalk',
    );
    this.store = new ManagedDingtalkStateStore(
      options.name,
      options.cwd,
      this.settings.clientId,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    // The clamp in dingtalkSettings is silent; say so when it reports a rewrite, or
    // an operator tuning the poll rate sees no effect and no explanation (#17173
    // R12). The decision and the bounds come from the settings clamp itself, never
    // re-derived here (#17396 R1-3).
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed DingTalk pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MANAGED_MIN_POLL_INTERVAL}, ${MANAGED_MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    // A configured-but-unusable template id silently disables cards forever;
    // announce the refusal once (the fact, not the value) so "cards never appear" has
    // a diagnosable cause, like the pollInterval rewrite above. Non-fatal: without a
    // usable template the adapter stays on the text path (R1-10).
    if (
      options.config['cardTemplateId'] !== undefined &&
      this.cardTemplateId === undefined
    ) {
      this.log(
        'Managed DingTalk cardTemplateId is configured but unusable (not a non-empty string, or it contains CR/LF/NUL); cards are disabled and replies use the text path.',
      );
    }
    this.pollLoop = options.pollLoop ?? true;
    this.driver = new ManagedChannelDriver({
      label: 'DingTalk',
      controlPlane: this.controlPlane,
      policy: this.policy,
      log: this.log,
      isRunning: () => this.running,
      persist: () => this.persist(),
      recentLimit: RECENT_LIMIT,
      formatPersistErrorWithCause: true,
      rollbackOnSettlePersistFailure: true,
      containRefusalPersistFailure: true,
      logFreshStallReset: false,
      latchRegistrationErrors: false,
      containTransientOrphanRefusal: false,
    });
  }

  get stateFile(): string {
    return this.store.file;
  }

  get generation(): number | undefined {
    return this.state?.generation;
  }

  private get registeredGeneration(): number | undefined {
    return this.driver.registeredGeneration;
  }

  private set registeredGeneration(value: number | undefined) {
    this.driver.registeredGeneration = value;
  }

  private get instanceStalled(): boolean {
    return this.driver.instanceStalled;
  }

  private set instanceStalled(value: boolean) {
    this.driver.instanceStalled = value;
  }

  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Managed DingTalk adapter is already connected.');
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory. Stop, and
        // stop persisting: an in-flight tick or the shutdown drain must not rewrite
        // the file the new owner now holds.
        this.ownershipLost = true;
        this.log(
          'Managed DingTalk state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'DingTalk state is owned by another process; managed adapter not started.',
      );
    }
    try {
      const loaded = this.store.load();
      // The upgrade to per-registration ledgers strands the legacy
      // managed-state.json: make the drop explicit, never silent. Detect it even when
      // a keyed ledger already exists — a rollback to the pre-upgrade build can stage
      // fresh legacy claims after the upgrade (R2-6). The legacy ledger is not
      // adopted — that would replay one registration's pending into another. It is
      // archived only once the start succeeds (below), so a failed first start leaves
      // the file for a rollback to recover (R3-2).
      const legacy = this.store.strandedLegacyLedger();
      if (legacy) {
        const pendingLabel = legacy.readable ? legacy.pending : 'unknown';
        const outboundLabel = legacy.readable ? legacy.outbound : 'unknown';
        // An unreadable legacy is not an empty one: its counts are unknown and any
        // claims it held are stranded (R3-1). Name the inbound and outbound
        // consequences separately so an outbound-only strand does not report lost
        // inbound messages, and a quiescent 0/0 legacy reports no loss (R2-1).
        let consequence = '';
        if (!legacy.readable) {
          consequence =
            ' Its contents could not be read, so any staged-but-unadmitted claims it held are stranded.';
        } else {
          if (legacy.pending > 0)
            consequence +=
              ' Its staged-but-unadmitted claims were acked to the provider and are lost.';
          if (legacy.outbound > 0)
            consequence +=
              ' Its un-receipted outbound segments were dropped, so their delivery status is unknown.';
        }
        this.log(
          `Managed DingTalk upgraded to per-registration ledgers; the legacy ledger ${legacy.path} (${pendingLabel} pending, ${outboundLabel} outbound) is stranded and not replayed.${consequence}`,
        );
      }
      this.state = loaded ?? {
        version: 1,
        generation: 1,
        pending: [],
        outbound: [],
        recent: [],
        webhooks: {},
      };
      this.driver.rearmStallIfHeld(this.state);
      this.persist();
      this.abort = new AbortController();
      this.running = true;
      this.loggedNoClaimSlot = false;
      this.loggedAcceptFailure = false;
      this.loggedNoReplyTarget = false;
      this.driver.resetSessionState();
      this.stream = this.deps.createStreamClient(
        this.settings,
        (messageId, data) => this.onMessage(messageId, data),
      );
      await this.stream.connect();
      if (!this.running)
        throw new Error('Managed DingTalk adapter stopped during connection.');
      await this.driver.ensureRegistered(
        'dingtalk',
        this.settings.clientId,
        this.state.generation,
      );
      await this.reportOrphanedOutbound();
      // A lock compromise can land during the awaits above (the update timer fires
      // while register() is in flight). Re-check so connect() rejects rather than
      // resolving a healthy-looking start for a stopped, deaf adapter the CLI would
      // then park on.
      if (!this.running || this.ownershipLost)
        throw new Error('Managed DingTalk adapter stopped during connection.');
      // The start succeeded, so archive the reported legacy: a static legacy is not
      // re-announced on every later start, and a second registration of the entry is
      // not told the first registration's claims were its own (R2-6). A failed start
      // above leaves it untouched for a rollback to recover (R3-2); the notice then
      // simply repeats on the retry.
      if (legacy) {
        const archived = this.store.archiveStrandedLegacy();
        if (archived) {
          // The notice above names the legacy path, which this rename moves; name the
          // archived path too so an operator following the notice can still find the
          // preserved claims instead of hitting ENOENT (R4-1).
          this.log(
            `Managed DingTalk archived the legacy ledger to ${archived}; the claims it held are preserved there for inspection.`,
          );
        }
      }
      if (this.pollLoop) {
        this.loop = this.driver.runPollLoop({
          tick: () => this.tick(),
          getIntervalMs: () => this.settings.pollInterval,
          signal: this.abort.signal,
          onFinally: () => this.stop(),
        });
      }
    } catch (error) {
      this.stop();
      // Frames acked between stream.connect() and a failed registration were already
      // persisted as claims by onMessage, so a restart re-drives them; there is no
      // in-memory inbox to drain.
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    // Accepted frames are already durable claims (onMessage persists before acking),
    // so shutdown has no inbox to drain.
    await this.controlPlane.disconnect().catch(() => undefined);
    await this.release();
  }

  /** One admission re-drive and one outbound pull, for callers that drive it. */
  async tick(): Promise<void> {
    await this.driver.ensureRegistered(
      'dingtalk',
      this.settings.clientId,
      this.state!.generation,
    );
    await this.driver.resubmitPending(this.state);
    await this.reportOrphanedOutbound();
    await this.pullOutbox();
  }

  // Returns whether the frame was durably accepted. Acceptance is the commit point:
  // the caller acks SUCCESS only on true, and true is returned only after
  // stageInbound has persisted the claim, so a hard kill in the window before the
  // next tick cannot lose an acked frame — the provider never redelivers on this
  // ack-once stream. A full claim table, a stall, or an unregistered instance leaves
  // the frame unacked (LATER) for provider redelivery; a store.save() failure also
  // returns false rather than letting the throw escape into the SDK callback.
  private onMessage(messageId: string, data: string): boolean {
    if (!this.running || this.ownershipLost) return false;
    if (
      this.instanceStalled ||
      this.registeredGeneration === 0 ||
      (this.state?.pending.length ?? 0) >= MANAGED_DINGTALK_PENDING_LIMIT
    ) {
      // Log only on the transition into the outage: during a stall every redelivery
      // meets this gate, and a line per frame would drown the log (#17173 R12). The
      // next accepted frame re-arms the line.
      if (!this.loggedNoClaimSlot) {
        this.loggedNoClaimSlot = true;
        this.log(
          `Managed DingTalk has no durable claim slot; message ${messageId} is left unacked for redelivery.`,
        );
      }
      return false;
    }
    try {
      // Only a staged claim is an acceptance: a skipped frame also returns normally
      // (it is acked), and must not re-arm the outage latches.
      if (this.stageInbound({ messageId, data })) {
        this.loggedNoClaimSlot = false;
        this.loggedAcceptFailure = false;
        this.loggedNoReplyTarget = false;
      }
      return true;
    } catch (error) {
      // A failed save leaves the frame unacked (LATER); say why, or a disk outage
      // reads as silent message loss (#17173 R10). Latched like the no-slot line: a
      // persistent store failure redelivers every frame, and a line per redelivery
      // would drown the log (#17396 R1-2).
      if (!this.loggedAcceptFailure) {
        this.loggedAcceptFailure = true;
        this.log(
          `Managed DingTalk could not durably accept message ${messageId}: ${managedPersistErrorText(error)}; it is left unacked for redelivery.`,
        );
      }
      return false;
    }
  }

  // Synchronously stage the frame as a durable claim. Acceptance is the commit
  // point: onMessage calls this before acking SUCCESS, so the claim is on disk before
  // the provider is told the frame was received and a hard kill in the window before
  // the next tick cannot lose it. The async submit() is left to the tick
  // (resubmitPending). A store.save() failure throws and onMessage returns false
  // (LATER) so the provider redelivers. Returns whether a claim was staged: a skipped
  // frame is acked too, but is not an acceptance.
  private stageInbound(item: InboxItem): boolean {
    const state = this.state!;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(item.data) as Record<string, unknown>;
    } catch {
      this.log(
        `Managed DingTalk message ${item.messageId} is not JSON; skipped.`,
      );
      return false;
    }
    const conversationId = extractDingtalkString(parsed['conversationId']);
    const sessionWebhook = extractDingtalkString(parsed['sessionWebhook']);
    const senderId =
      extractDingtalkString(parsed['senderStaffId']) ??
      extractDingtalkString(parsed['senderId']) ??
      '';
    const msgId = extractDingtalkString(parsed['msgId']) ?? item.messageId;
    const conversationType = extractDingtalkString(parsed['conversationType']);
    const rawText = extractDingtalkTextContent(parsed);
    const text = rawText ? fitInboundText(rawText) : rawText;
    const eventId = `dingtalk:${msgId}`;
    const skip = () => {
      state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
      this.persist();
    };
    // The managed path serves private chats under the private-chat policy. A group
    // frame would be answered into the group webhook for every member to read, so
    // drop it until an explicit group policy exists (Legacy's GroupGate defaults to
    // disabled for the same reason). Drop it before the webhook cache write so group
    // traffic never spends the cache budget the admission gate depends on (#17173
    // R3-2).
    if (conversationType === '2') {
      this.log(
        `Managed DingTalk group message ${item.messageId} is skipped; the managed path serves private chats only.`,
      );
      skip();
      return false;
    }
    if (!conversationId || !senderId || !text) {
      // A non-text or unroutable frame is acked and dropped; leave a line so the drop
      // is visible instead of silent (#17173 R12). Name the actual cause: a non-text
      // frame carrying both ids is the common trigger and must not read as a
      // malformed frame (#17396 R1-4). Only the messageId and the field/msgtype are
      // logged — never the text or the webhook.
      const msgtype = extractDingtalkString(parsed['msgtype']);
      const missing = [
        !conversationId ? 'conversationId' : undefined,
        !senderId ? 'senderId' : undefined,
        !text ? 'text' : undefined,
      ].filter((field): field is string => field !== undefined);
      const reason =
        missing.length === 1 &&
        missing[0] === 'text' &&
        msgtype &&
        msgtype !== 'text'
          ? `is not a text frame (msgtype ${msgtype})`
          : `is missing ${missing.join(', ')}`;
      this.log(
        `Managed DingTalk message ${item.messageId} ${reason}; skipped.`,
      );
      skip();
      return false;
    }
    // Evaluate the allowlist before touching the cache: a sender the policy refuses
    // must not spend the webhook-cache budget admission depends on (#17173 R4-2).
    if (!isManagedSenderAllowed(this.policy, senderId)) {
      this.log(
        `Managed DingTalk sender ${senderId} is not allowed; message skipped.`,
      );
      skip();
      return false;
    }
    // Remember the newest webhook for the conversation: the reply may arrive after
    // this webhook's own message is long gone. Only private frames from allowed
    // senders reach this point, so neither group traffic nor refused senders evict a
    // private conversation (#17173 R3-2, R4-2).
    if (sessionWebhook) {
      this.touchWebhook(conversationId, sessionWebhook);
    }
    const cached = this.cachedWebhook(conversationId);
    // A frame with no usable reply target — neither a committed sessionWebhook nor
    // one cached for the conversation — can never be answered; drop it at admission
    // instead of spending a claim slot and control-plane work on a reply the send
    // path would only reject (#17173 R1-32). Eviction of a definitively refused
    // webhook makes this a routine path; leave a line so the acked drop is
    // diagnosable (#17396 R1-1). Latched: a dead cache entry lands a whole burst here,
    // and the gate runs before the recent-window dedupe. Only ids are logged — the
    // webhook is a bearer capability.
    if (cached === undefined) {
      if (!this.loggedNoReplyTarget) {
        this.loggedNoReplyTarget = true;
        this.log(
          `Managed DingTalk message ${item.messageId} has no sessionWebhook and none cached for conversation ${conversationId}; skipped.`,
        );
      }
      skip();
      return false;
    }
    // A webhook-less frame admitted on the cached entry still counts as seen:
    // refresh its recency so the busiest conversation is not the one evicted
    // (#17173 R3-4).
    if (!sessionWebhook) {
      this.touchWebhook(conversationId, cached);
    }
    // Dedupe against both the settled window and the in-flight claims: a frame
    // redelivered while its claim is still pending (its admission answer was lost)
    // must not be staged a second time before recent is updated.
    if (
      state.recent.includes(eventId) ||
      state.pending.some((entry) => entry.eventId === eventId)
    ) {
      return false;
    }
    const event: ManagedInboundEvent = {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: conversationId,
        threadId: conversationId,
      },
      senderId,
      chatId: conversationId,
      threadId: conversationId,
      subject: null,
      text,
      attachments: [],
      replyContext: {
        conversationId,
        // Snapshot the reply target at admission: a frame admitted on the cached
        // webhook must not lose its reply if the cache entry is evicted before the
        // answer is claimed. send() still prefers the live cache, so a fresher
        // webhook keeps winning (#17173 R3-3).
        sessionWebhook: sessionWebhook ?? cached,
        senderId,
        robotCode: this.settings.clientId,
      } satisfies DingtalkReplyContext,
    };
    const previousPending = state.pending;
    state.pending = [...state.pending, { eventId, event }].slice(
      -MANAGED_DINGTALK_PENDING_LIMIT,
    );
    try {
      this.persist();
    } catch (error) {
      // A failed save must not leave the claim in memory: the dedupe arm would then
      // ack a redelivery for a claim the store never accepted, and this ack-once
      // stream never redelivers a SUCCESS-acked frame. Roll back so the redelivery
      // re-stages; onMessage turns the throw into LATER.
      state.pending = previousPending;
      throw error;
    }
    return true;
  }

  private async pullOutbox(): Promise<void> {
    const state = this.state;
    if (!state) return;
    await this.driver.pullOutbox<
      ResolvedDingtalkTarget,
      {
        readonly messageId: string;
        readonly card: CardDecision;
        readonly rollback: () => void;
      }
    >(state, {
      resolveTarget: (delivery) => {
        const context =
          delivery.replyContext as Partial<DingtalkReplyContext> | null;
        const conversationId = context?.conversationId;
        const webhook =
          (conversationId ? this.cachedWebhook(conversationId) : undefined) ??
          context?.sessionWebhook;
        const senderId = context?.senderId ?? '';
        if (
          !conversationId ||
          !webhook ||
          !isManagedSenderAllowed(this.policy, senderId)
        ) {
          return { ok: false };
        }
        return {
          ok: true,
          target: { conversationId, webhook, senderId },
        };
      },
      onDeliveryRejected: (delivery) => {
        // The delivery ends without a send: the progress is dead weight, not an
        // orphan, so drop it (R1-4).
        this.pruneCardProgress(delivery.deliveryId);
        try {
          this.persist();
        } catch (error) {
          this.log(
            `Managed DingTalk could not persist the card prune for ${delivery.deliveryId}: ${managedPersistErrorText(error)}.`,
          );
        }
      },
      prepareSegment: (delivery, segment) => {
        const card = this.cardDecision(delivery.deliveryId, segment);
        const messageId =
          card.render === 'card' ? card.outTrackId : randomUUID();
        // Copy the map, not just the reference: touchCardProgress mutates keys in
        // place (delete + defineProperty), so a reference snapshot would not restore
        // the prior value on rollback (round 5).
        const previousCards = state.cards && { ...state.cards };
        if (card.render === 'card') {
          this.touchCardProgress(delivery.deliveryId, {
            outTrackId: card.outTrackId,
            body: card.body,
            mode: 'card',
          });
        } else if (card.fallback) {
          // The overflow switch persists BEFORE the send so a restart stays on
          // text, but the accumulated card body is dropped: nothing can render or
          // recover it again, and keeping up to the content limit per dead delivery
          // would bloat every ledger write until the cap evicts (R3-1).
          this.touchCardProgress(delivery.deliveryId, {
            ...card.fallback,
            body: '',
            mode: 'text',
          });
        }
        return {
          messageId,
          card,
          rollback: () => {
            state.cards = previousCards;
          },
        };
      },
      sendSegment: async (delivery, segment, target, prepared) => {
        const { card, messageId } = prepared;
        try {
          if (card.render === 'card') {
            await this.deps.sendCardSegment!({
              outTrackId: card.outTrackId,
              templateId: this.cardTemplateId!,
              target: { chatId: target.senderId, isGroup: false },
              body: card.body,
              create: card.create,
            });
          } else {
            await this.deps.sendWebhook(target.webhook, segment.text);
          }
          return {
            outcome: 'accepted',
            ordinal: segment.ordinal,
            providerMessageId: messageId,
            acceptedAt: (this.deps.now ?? Date.now)(),
          };
        } catch (error) {
          const definitive = (error as DingtalkWebhookFailure).definitive;
          // Evict a webhook the provider definitively refused so a later frame does
          // not admit onto a dead entry (#17173 R1-32). Only when the cache still
          // holds exactly the webhook that was sent: a newer frame may have refreshed
          // the entry during the send, and deleting it would lose the fresh target
          // (round 5).
          if (
            card.render === 'text' &&
            definitive &&
            this.cachedWebhook(target.conversationId) === target.webhook
          ) {
            delete state.webhooks[target.conversationId];
            // The eviction is load-bearing for admission, so make it visible. Only
            // the conversation id is logged: the webhook is a bearer capability and
            // the provider errmsg is not trusted text.
            this.log(
              `Managed DingTalk evicted the cached webhook for conversation ${target.conversationId} after a definitive send refusal; the next frame must commit a fresh webhook.`,
            );
          }
          // A card refusal says nothing about the session webhook, which was not
          // used: never evict it on the card path. A definitive card refusal settles
          // the delivery rejected, so make it diagnosable — log the fact, not the
          // provider errmsg (untrusted text).
          if (card.render === 'card' && definitive) {
            this.log(
              `Managed DingTalk card send for ${delivery.deliveryId} was definitively refused; the delivery is rejected.`,
            );
          }
          return definitive ? { outcome: 'rejected' } : { outcome: 'unknown' };
        }
      },
      onSegmentOutcome: (delivery, _segment, outcome) => {
        // A rejected/unknown outcome ends the delivery's sends; the progress cannot
        // be resumed, so it leaves the ledger rather than waiting for eviction
        // (R1-4).
        if (outcome.outcome !== 'accepted') {
          this.pruneCardProgress(delivery.deliveryId);
        }
      },
      onSegmentReported: (delivery, _segment, outcome, settled) => {
        // A receipt that settles the delivery delivered prunes the progress right
        // away: keeping it would let the live cap evict a still-active delivery
        // (R1-4). A non-terminal settle keeps it for the next segment.
        if (
          outcome.outcome === 'accepted' &&
          managedSettledDeliveryState(settled) === 'delivered'
        ) {
          this.pruneCardProgress(delivery.deliveryId);
        }
      },
    });
  }

  private async reportOrphanedOutbound(): Promise<void> {
    await this.driver.reportOrphanedOutbound(
      this.state,
      (entry, replay, settled, dropped) => {
        // The orphan settled (or was dropped): its progress can no longer drive an
        // edit, so prune it here too — the outbox arm alone would leak it (R1-4).
        if (
          dropped ||
          replay.outcome !== 'accepted' ||
          managedSettledDeliveryState(settled) === 'delivered'
        ) {
          this.pruneCardProgress(entry.deliveryId);
        }
      },
    );
  }

  /**
   * The single own-key read of the webhook cache, shared by the admission gate and
   * the send path so the two cannot drift (#17173 round 5). Own-key membership, not
   * truthiness: a conversationId naming an Object.prototype member ('constructor',
   * 'toString', ...) must not resolve the inherited value on an empty cache (#17173
   * R2-2).
   */
  private cachedWebhook(conversationId: string): string | undefined {
    const webhooks = this.state!.webhooks;
    return Object.hasOwn(webhooks, conversationId)
      ? webhooks[conversationId]
      : undefined;
  }

  // Re-insert at the tail so the cap evicts the least-recently-SEEN conversation,
  // not the first-inserted one (#17173 R1-20). defineProperty, not assignment: a
  // conversationId of '__proto__' would otherwise hit the prototype setter and never
  // become an own enumerable key (#17173 R3-5).
  private touchWebhook(conversationId: string, value: string): void {
    const state = this.state!;
    delete state.webhooks[conversationId];
    Object.defineProperty(state.webhooks, conversationId, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const keys = Object.keys(state.webhooks);
    if (keys.length > WEBHOOK_LIMIT) delete state.webhooks[keys[0]!];
    this.persist();
  }

  /**
   * Decide the surface for one segment (H5e). Card mode engages only when the
   * adapter declares cards, a template is configured and the deps provide the card
   * send. The first segment creates the card; later segments edit it with the
   * accumulated body. An overflow — or a missing progress entry for a non-first
   * segment, which is what makes eviction safe — falls back to text rather than
   * re-creating a card the provider may already hold.
   */
  private cardDecision(
    deliveryId: string,
    segment: { ordinal: number; text: string },
  ): CardDecision {
    if (
      !this.capabilities.cards ||
      !this.cardTemplateId ||
      !this.deps.sendCardSegment
    ) {
      return { render: 'text' };
    }
    const progress = this.cardProgress(deliveryId);
    // Once a delivery switched to text it stays on text: editing a card whose later
    // segments went out as plain messages would duplicate the reply.
    if (progress?.mode === 'text') return { render: 'text' };
    if (segment.ordinal === 0) {
      if (segment.text.length > MANAGED_CARD_CONTENT_LIMIT) {
        return { render: 'text', fallback: progress };
      }
      return {
        render: 'card',
        outTrackId: managedCardOutTrackId(deliveryId),
        body: segment.text,
        create: !progress,
      };
    }
    if (progress?.mode === 'card') {
      const body = progress.body + segment.text;
      if (body.length > MANAGED_CARD_CONTENT_LIMIT) {
        return { render: 'text', fallback: progress };
      }
      return {
        render: 'card',
        outTrackId: progress.outTrackId,
        body,
        create: false,
      };
    }
    return { render: 'text' };
  }

  // Own-key membership, like the webhook cache: a deliveryId naming an
  // Object.prototype member must not resolve an inherited value.
  private cardProgress(
    deliveryId: string,
  ): ManagedDingtalkCardProgress | undefined {
    const cards = this.state!.cards;
    return cards && Object.hasOwn(cards, deliveryId)
      ? cards[deliveryId]
      : undefined;
  }

  // Same tail re-insert + defineProperty discipline as the webhook cache, so the cap
  // evicts the least-recently-touched delivery and a '__proto__' key stays an own
  // enumerable entry. An evicted in-flight delivery is safe: cardDecision reads its
  // absence as text, never as "create a second card".
  private touchCardProgress(
    deliveryId: string,
    progress: ManagedDingtalkCardProgress,
  ): void {
    const state = this.state!;
    const cards = state.cards ?? {};
    delete cards[deliveryId];
    Object.defineProperty(cards, deliveryId, {
      value: progress,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const keys = Object.keys(cards);
    if (keys.length > MANAGED_CARD_PROGRESS_LIMIT) delete cards[keys[0]!];
    state.cards = cards;
  }

  // Drop the map entirely once empty so a text-only deployment's ledger keeps its
  // pre-cards shape (and its validator accepts an absent `cards`).
  private pruneCardProgress(deliveryId: string): void {
    const cards = this.state!.cards;
    if (cards && Object.hasOwn(cards, deliveryId)) {
      delete cards[deliveryId];
      if (Object.keys(cards).length === 0) this.state!.cards = undefined;
    }
  }

  private persist(): void {
    // Once the lock is compromised the state file belongs to another process; never
    // rewrite it, even from an in-flight tick's post-await persist.
    if (this.ownershipLost) return;
    if (this.state) this.store.save(this.state);
  }

  private stop(): void {
    this.running = false;
    this.abort?.abort();
    try {
      this.stream?.disconnect();
    } catch {
      // The stream may already be closed; stopping is best-effort.
    }
  }

  private async release(): Promise<void> {
    const releaseLock = this.releaseLock;
    this.releaseLock = undefined;
    if (releaseLock) await releaseLock().catch(() => undefined);
  }
}
