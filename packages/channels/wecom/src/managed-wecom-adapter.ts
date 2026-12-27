/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  fitInboundText,
  isManagedSenderAllowed,
  isValidManagedCredential,
  MANAGED_MAX_POLL_INTERVAL,
  MANAGED_MIN_POLL_INTERVAL,
  ManagedChannelDriver,
  resolveManagedPollInterval,
  resolveManagedPrivatePolicy,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedChannelControlPlane,
} from '@qwen-code/channel-base';
import {
  MANAGED_WECOM_PENDING_LIMIT,
  ManagedWecomStateStore,
  RECENT_LIMIT,
} from './managed-state.js';
import type {
  ManagedWecomOutboundSegment,
  ManagedWecomPendingEvent,
  ManagedWecomState,
} from './managed-state.js';
import {
  extractWeComInboundIdentity,
  extractWeComString,
  extractWeComTextFrameContent,
  isSecureWeComWsUrl,
} from './wecom-protocol.js';

export type { ManagedReceipt } from './managed-state.js';

// The managed WeCom adapter, mirroring the DingTalk reference discipline: it
// never drives a model — an inbound bot message becomes one platform event the
// control plane admits (route binding + input + wake in the Session journal), and
// a reply comes back through the receipted outbox the adapter pulls. Every claim
// persists before its side effect, so a restart replays the same event or reports
// the same segment as unknown — never a second input, never a second send. Two
// provider mechanics diverge from DingTalk: the SDK pushes each message once with
// no ack and no redelivery (a frame that cannot be durably staged is lost and
// logged as lost), and a reply travels over the live authenticated WebSocket keyed
// only by chatid (no session webhook to cache, snapshot or evict). The shared
// control-plane state machine lives in ManagedChannelDriver; this file keeps only
// the WeCom transport and framing. See
// docs/design/2026-11-16-managed-channel-wecom-adapter.md.

/** What a reply needs, committed with the input and echoed by the outbox. */
export interface WecomReplyContext {
  chatId: string;
  senderId: string;
  botId: string;
}

export interface WecomSettings {
  botId: string;
  secret: string;
  wsUrl?: string;
  pollInterval: number;
  /**
   * True when a configured pollInterval was rejected and the default used.
   * Reported by wecomSettings itself so the constructor's diagnostic never
   * re-derives the clamp decision.
   */
  pollIntervalRewritten?: boolean;
}

/** A connected stream the adapter reads bot messages from. */
export interface ManagedWecomStreamClient {
  connect(): Promise<void>;
  disconnect(): void;
}

export interface ManagedWecomAdapterDeps {
  readonly createStreamClient: (
    settings: WecomSettings,
    onMessage: (messageId: string, data: string) => void,
    onStopped: (reason: string) => void,
  ) => ManagedWecomStreamClient;
  readonly sendMessage: (chatId: string, text: string) => Promise<void>;
  /**
   * Whether the live socket can currently send. The claim phase consults it so a
   * transient disconnect (reconnect backoff) pauses delivery claims instead of
   * claiming batches it can only settle unknown — the control plane only claims
   * planned/partial deliveries, so each outage poll would otherwise take another
   * batch out of automatic delivery.
   */
  readonly isConnected: () => boolean;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedWecomAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedWecomAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. */
  readonly pollLoop?: boolean;
}

export function wecomSettings(
  config: Readonly<Record<string, unknown>>,
): WecomSettings {
  const botId = config['botId'];
  const secret = config['secret'];
  if (!isValidManagedCredential(botId))
    throw new Error('WeCom channel requires a botId.');
  if (!isValidManagedCredential(secret))
    throw new Error('WeCom channel requires a secret.');
  const rawWsUrl = config['wsUrl'];
  let wsUrl: string | undefined;
  // A blank or null optional wsUrl is absent, like the Legacy parser and the
  // sibling pollInterval key — not a refusal of the whole channel. A real value
  // still must be a wss:// URL, and a non-string is refused.
  if (rawWsUrl !== undefined && rawWsUrl !== null) {
    if (typeof rawWsUrl !== 'string')
      throw new Error('WeCom channel requires wsUrl to use wss://.');
    const trimmed = rawWsUrl.trim();
    if (trimmed) {
      if (!isSecureWeComWsUrl(trimmed))
        throw new Error('WeCom channel requires wsUrl to use wss://.');
      wsUrl = trimmed;
    }
  }
  const { pollInterval, rewritten } = resolveManagedPollInterval(
    config['pollInterval'],
  );
  return {
    botId: botId.trim(),
    secret: secret.trim(),
    ...(wsUrl ? { wsUrl } : {}),
    pollInterval,
    pollIntervalRewritten: rewritten,
  };
}

export class ManagedWecomAdapter {
  readonly settings: WecomSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly store: ManagedWecomStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedWecomAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly driver: ManagedChannelDriver<
    ManagedWecomPendingEvent,
    ManagedWecomOutboundSegment
  >;
  private state?: ManagedWecomState;
  private stream?: ManagedWecomStreamClient;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private displaced = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private loggedNoClaimSlot = false;
  private lastDropCause?: string;
  private loggedAcceptFailure = false;

  constructor(options: ManagedWecomAdapterOptions) {
    this.settings = wecomSettings(options.config);
    this.policy = resolveManagedPrivatePolicy('wecom', options.config, 'WeCom');
    this.store = new ManagedWecomStateStore(
      options.name,
      options.cwd,
      this.settings.botId,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    // The clamp in wecomSettings is silent; say so when it reports a rewrite, or
    // an operator tuning the poll rate sees no effect and no explanation. The
    // decision and the bounds come from the settings clamp itself, never
    // re-derived here.
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed WeCom pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MANAGED_MIN_POLL_INTERVAL}, ${MANAGED_MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    this.pollLoop = options.pollLoop ?? true;
    this.driver = new ManagedChannelDriver({
      label: 'WeCom',
      controlPlane: this.controlPlane,
      policy: this.policy,
      log: this.log,
      isRunning: () => this.running,
      persist: () => this.persist(),
      recentLimit: RECENT_LIMIT,
      formatPersistErrorWithCause: false,
      rollbackOnSettlePersistFailure: false,
      containRefusalPersistFailure: false,
      logFreshStallReset: true,
      latchRegistrationErrors: true,
      containTransientOrphanRefusal: true,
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

  protected get loggedRegistrationFailure(): boolean {
    return this.driver.loggedRegistrationFailure;
  }

  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Managed WeCom adapter is already connected.');
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory. Stop,
        // and stop persisting: an in-flight tick or the shutdown drain must not
        // rewrite the file the new owner now holds.
        this.ownershipLost = true;
        this.log(
          'Managed WeCom state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'WeCom state is owned by another process; managed adapter not started.',
      );
    }
    try {
      this.state = this.store.load() ?? {
        version: 1,
        generation: 1,
        pending: [],
        outbound: [],
        recent: [],
      };
      this.driver.rearmStallIfHeld(this.state);
      this.persist();
      this.abort = new AbortController();
      this.running = true;
      this.displaced = false;
      this.loggedNoClaimSlot = false;
      this.lastDropCause = undefined;
      this.loggedAcceptFailure = false;
      this.driver.resetSessionState();
      this.stream = this.deps.createStreamClient(
        this.settings,
        (messageId, data) => this.onMessage(messageId, data),
        (reason) => {
          // A server kick displaced this connection; reconnecting would displace
          // the new owner in turn. Stop instead of reporting a healthy start that
          // is permanently deaf.
          this.log(`Managed WeCom stream stopped: ${reason}; adapter stopped.`);
          this.displaced = true;
          this.stop();
          // The kick displaced the WS connection, not the state-file lock (still
          // ours): release it now so a restart of this entry can acquire it,
          // instead of holding it until SIGTERM while this process will never work
          // again. Distinct from ownershipLost, where the lock belongs to another
          // process and is NOT released.
          void this.release();
        },
      );
      await this.stream.connect();
      if (!this.running)
        throw new Error('Managed WeCom adapter stopped during connection.');
      await this.driver.ensureRegistered(
        'wecom',
        this.settings.botId,
        this.state.generation,
      );
      // Orphan-receipt replay contains its own transient refusals (it keeps the
      // entry and lets the outbox pull run), so a stale row cannot keep a healthy
      // stream from starting nor wedge outbound after it.
      await this.driver.reportOrphanedOutbound(this.state);
      // A lock compromise or a kick can land during the awaits above. Re-check so
      // connect() rejects rather than resolving a healthy-looking start for a
      // stopped, deaf adapter the CLI would then park on.
      if (!this.running || this.ownershipLost)
        throw new Error('Managed WeCom adapter stopped during connection.');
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
      // Frames staged between stream.connect() and a failed registration were
      // already persisted as claims by onMessage, so a restart re-drives them;
      // there is no in-memory inbox to drain.
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    // Accepted frames are already durable claims (onMessage persists before
    // returning), so shutdown has no inbox to drain. Neither a displaced nor a
    // lock-compromised adapter still owns the shared channel row: disconnecting it
    // would deregister the new owner (the server's disconnect has no generation
    // guard), which then drops inbound frames WeCom never redelivers. Skip the row
    // disconnect on both "no longer the owner" paths. The lock difference stays: a
    // kick released our lock above, but on compromise the lock belongs to another
    // process and release() is a no-op.
    if (!this.displaced && !this.ownershipLost) {
      await this.controlPlane.disconnect().catch(() => undefined);
    }
    await this.release();
  }

  /** One admission re-drive and one outbound pull, for callers that drive it. */
  async tick(): Promise<void> {
    await this.driver.ensureRegistered(
      'wecom',
      this.settings.botId,
      this.state!.generation,
    );
    await this.driver.resubmitPending(this.state);
    await this.driver.reportOrphanedOutbound(this.state);
    await this.driver.pullOutbox<string, { readonly messageId: string }>(
      this.state,
      {
        canClaim: () => this.deps.isConnected(),
        resolveTarget: (delivery) => {
          const context =
            delivery.replyContext as Partial<WecomReplyContext> | null;
          const chatId = context?.chatId;
          if (
            !chatId ||
            !isManagedSenderAllowed(this.policy, context?.senderId ?? '')
          ) {
            return { ok: false };
          }
          return { ok: true, target: chatId };
        },
        prepareSegment: () => ({ messageId: randomUUID() }),
        sendSegment: async (_delivery, segment, chatId, prepared) => {
          try {
            await this.deps.sendMessage(chatId, segment.text);
            return {
              outcome: 'accepted',
              ordinal: segment.ordinal,
              providerMessageId: prepared.messageId,
              acceptedAt: (this.deps.now ?? Date.now)(),
            };
          } catch {
            // The aibot send path has no verified errcode retryability table, so
            // every send failure — socket failure, ack timeout, queue overflow or a
            // non-zero-errcode receipt frame — classifies as unknown: re-drivable,
            // never a claimed definitive refusal that could settle a rate-limited
            // segment's whole delivery rejected. A verified errcode table is a
            // follow-up (design decision 4).
            return { outcome: 'unknown' };
          }
        },
      },
    );
  }

  // The SDK pushes each frame once and never redelivers it, so there is no ack to
  // withhold: acceptance is the durable staging itself. A full claim table or a
  // stall leaves the frame dropped (logged, latched); a store.save() failure also
  // drops it — unlike DingTalk's LATER arm, there is no provider redelivery to
  // leave it for, and the loss must be visible instead of silent.
  private onMessage(messageId: string, data: string): void {
    if (!this.running || this.ownershipLost) return;
    const tableFull =
      (this.state?.pending.length ?? 0) >= MANAGED_WECOM_PENDING_LIMIT;
    if (this.instanceStalled || this.registeredGeneration === 0 || tableFull) {
      // Name the actual cause: a stall or a registration outage drops frames with
      // slots free, so a claim-slot line would blame the wrong thing. Latched per
      // cause transition: one outage yields one line, and a cause change
      // mid-outage is still announced. The next accepted frame re-arms.
      const cause = this.instanceStalled
        ? 'admission is stalled (instance-scoped refusal)'
        : this.registeredGeneration === 0
          ? 'the channel is re-registering'
          : 'no durable claim slot';
      if (!this.loggedNoClaimSlot || this.lastDropCause !== cause) {
        this.loggedNoClaimSlot = true;
        this.lastDropCause = cause;
        this.log(
          `Managed WeCom dropped message ${messageId}: ${cause} (the provider does not redeliver).`,
        );
      }
      return;
    }
    try {
      // Only a staged claim is an acceptance: a skipped frame also returns
      // normally, and must not re-arm the outage latches.
      if (this.stageInbound({ messageId, data })) {
        this.loggedNoClaimSlot = false;
        this.lastDropCause = undefined;
        this.loggedAcceptFailure = false;
      }
    } catch (error) {
      // A failed save loses the frame: the provider never redelivers it. Say why,
      // or a disk outage reads as silent message loss. Latched like the no-slot
      // line: a persistent store failure drops every frame, and a line per frame
      // would drown the log.
      if (!this.loggedAcceptFailure) {
        this.loggedAcceptFailure = true;
        this.log(
          `Managed WeCom could not durably accept message ${messageId}: ${String(error)}; it is lost (the provider does not redeliver).`,
        );
      }
    }
  }

  // Synchronously stage the frame as a durable claim. The SDK event handler calls
  // this before returning, so the claim is on disk before the frame is gone for
  // good — the provider never redelivers it. The async submit() is left to the tick
  // (resubmitPending). A store.save() failure throws and onMessage logs the loss.
  // Returns whether a claim was staged: a skipped frame is not an acceptance.
  private stageInbound(item: { messageId: string; data: string }): boolean {
    const state = this.state!;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(item.data) as Record<string, unknown>;
    } catch {
      this.log(`Managed WeCom message ${item.messageId} is not JSON; skipped.`);
      return false;
    }
    // `null`, arrays and primitives parse successfully but are not frames; reject
    // them here so indexing below cannot throw into onMessage's catch and poison
    // the durable-store loss latch with a malformed-frame error.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.log(
        `Managed WeCom message ${item.messageId} is not a JSON object; skipped.`,
      );
      return false;
    }
    const { senderId, chatId, isGroup } = extractWeComInboundIdentity(parsed, {
      trim: true,
    });
    const rawText = extractWeComTextFrameContent(parsed);
    const text = rawText ? fitInboundText(rawText) : rawText;
    const eventId = `wecom:${item.messageId}`;
    const skip = () => {
      state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
      // A skipped frame was never a durable claim, so a store failure here loses
      // nothing — contain it separately so it cannot poison the durable-loss latch
      // (loggedAcceptFailure) reserved for real staging failures, which would then
      // silence a genuinely lost text frame.
      try {
        this.persist();
      } catch (error) {
        this.log(
          `Managed WeCom could not record skipped message ${eventId}: ${String(error)}; nothing was lost.`,
        );
      }
    };
    // The managed path serves private chats under the private-chat policy. A group
    // frame would be answered into the group for every member to read, so drop it
    // until an explicit group policy exists (the DingTalk slice made the same
    // decision).
    if (isGroup) {
      this.log(
        `Managed WeCom group message ${item.messageId} is skipped; the managed path serves private chats only.`,
      );
      skip();
      return false;
    }
    if (!senderId || !chatId || !text) {
      // A non-text or unroutable frame is dropped; leave a line so the drop is
      // visible instead of silent. Name the actual cause: a non-text frame carrying
      // both ids is the common trigger and must not read as a malformed frame. Only
      // the messageId and the field/msgtype are logged — never the text.
      const msgtype = extractWeComString(parsed['msgtype']);
      const missing = [
        !senderId ? 'senderId' : undefined,
        !chatId ? 'chatId' : undefined,
        !text ? 'text' : undefined,
      ].filter((field): field is string => field !== undefined);
      const reason =
        missing.length === 1 &&
        missing[0] === 'text' &&
        msgtype &&
        msgtype !== 'text'
          ? `is not a text frame (msgtype ${msgtype})`
          : `is missing ${missing.join(', ')}`;
      this.log(`Managed WeCom message ${item.messageId} ${reason}; skipped.`);
      skip();
      return false;
    }
    if (!isManagedSenderAllowed(this.policy, senderId)) {
      this.log(
        `Managed WeCom sender ${senderId} is not allowed; message skipped.`,
      );
      skip();
      return false;
    }
    // Dedupe against both the settled window and the in-flight claims: a frame
    // redelivered by the SDK while its claim is still pending (its admission answer
    // was lost) must not be staged a second time before recent is updated.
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
        chatId,
        threadId: chatId,
      },
      senderId,
      chatId,
      threadId: chatId,
      subject: null,
      text,
      attachments: [],
      replyContext: {
        chatId,
        senderId,
        botId: this.settings.botId,
      } satisfies WecomReplyContext,
    };
    const previousPending = state.pending;
    state.pending = [...state.pending, { eventId, event }].slice(
      -MANAGED_WECOM_PENDING_LIMIT,
    );
    try {
      this.persist();
    } catch (error) {
      // A failed save must not leave the claim in memory: the dedupe arm would then
      // drop a later copy of a claim the store never accepted. Roll back so the loss
      // is exactly one frame; onMessage logs it.
      state.pending = previousPending;
      throw error;
    }
    return true;
  }

  private persist(): void {
    // Once the lock is compromised the state file belongs to another process; never
    // rewrite it, even from an in-flight tick's post-await persist. A displaced
    // adapter has likewise released its lock on the kick, so it must not write
    // either — a restart of the entry may already own the file.
    if (this.ownershipLost || this.displaced) return;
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
