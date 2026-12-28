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
  managedPersistErrorText,
  resolveManagedPollInterval,
  resolveManagedPrivatePolicy,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelControlPlane,
  ManagedChannelPolicy,
  ManagedInboundEvent,
} from '@qwen-code/channel-base';
import {
  FEISHU_ID_RE,
  extractFeishuSenderId,
  extractFeishuTextContent,
  type FeishuMessageEvent,
} from './feishu-protocol.js';
import {
  MANAGED_FEISHU_PENDING_LIMIT,
  ManagedFeishuStateStore,
  RECENT_LIMIT,
} from './managed-state.js';
import type {
  ManagedFeishuOutboundSegment,
  ManagedFeishuPendingEvent,
  ManagedFeishuState,
} from './managed-state.js';

export type { ManagedReceipt } from './managed-state.js';

// The managed Feishu adapter built directly on the shared ManagedLedgerStore +
// ManagedChannelDriver foundation: it never drives a model — an inbound private
// text message becomes one platform event admitted by the control plane, and
// each claimed reply segment goes out through Feishu OpenAPI with an explicit
// accepted/rejected/unknown receipt. Every claim persists before its side
// effect so a restart replays the same event or reports the same segment as
// unknown — never a second input, never a second send.

/** What a reply needs, committed with the input and echoed by the outbox. */
export interface FeishuReplyContext {
  chatId: string;
  senderId: string;
  appId: string;
}

export interface FeishuSettings {
  clientId: string;
  clientSecret: string;
  pollInterval: number;
  pollIntervalRewritten?: boolean;
}

/** The outcome of one Feishu message send, classified by the deps. */
export interface FeishuSendFailure extends Error {
  definitive?: boolean;
}

/** A connected Feishu event stream the adapter reads messages from. */
export interface ManagedFeishuStreamClient {
  connect(): Promise<void>;
  disconnect(): void;
}

export interface ManagedFeishuAdapterDeps {
  readonly createStreamClient: (
    settings: FeishuSettings,
    onMessage: (event: FeishuMessageEvent) => void,
  ) => ManagedFeishuStreamClient;
  readonly sendMessage: (
    chatId: string,
    text: string,
    messageId: string,
  ) => Promise<void>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedFeishuAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedFeishuAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. */
  readonly pollLoop?: boolean;
}

export function feishuSettings(
  config: Readonly<Record<string, unknown>>,
): FeishuSettings {
  const clientId = config['clientId'];
  const clientSecret = config['clientSecret'];
  if (!isValidManagedCredential(clientId))
    throw new Error('Feishu channel requires a clientId.');
  if (!isValidManagedCredential(clientSecret))
    throw new Error('Feishu channel requires a clientSecret.');
  // The managed path connects outbound over the SDK WebSocket; refuse
  // webhookPort rather than silently ignoring an operator's HTTP webhook config.
  if (config['webhookPort'] !== undefined && config['webhookPort'] !== null) {
    throw new Error(
      'The managed Feishu path uses WebSocket mode and does not support webhookPort.',
    );
  }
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

export class ManagedFeishuAdapter {
  readonly settings: FeishuSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly store: ManagedFeishuStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedFeishuAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly driver: ManagedChannelDriver<
    ManagedFeishuPendingEvent,
    ManagedFeishuOutboundSegment
  >;
  private state?: ManagedFeishuState;
  private stream?: ManagedFeishuStreamClient;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private loggedNoClaimSlot = false;
  private lastDropCause?: string;
  private loggedAcceptFailure = false;

  constructor(options: ManagedFeishuAdapterOptions) {
    this.settings = feishuSettings(options.config);
    this.policy = resolveManagedPrivatePolicy(
      'feishu',
      options.config,
      'Feishu',
    );
    this.store = new ManagedFeishuStateStore(
      options.name,
      options.cwd,
      this.settings.clientId,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed Feishu pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MANAGED_MIN_POLL_INTERVAL}, ${MANAGED_MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    this.pollLoop = options.pollLoop ?? true;
    this.driver = new ManagedChannelDriver({
      label: 'Feishu',
      controlPlane: this.controlPlane,
      policy: this.policy,
      log: this.log,
      isRunning: () => this.running,
      persist: () => this.persist(),
      recentLimit: RECENT_LIMIT,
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

  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Managed Feishu adapter is already connected.');
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory.
        // Stop, and stop persisting: an in-flight tick must not rewrite the file
        // the new owner now holds.
        this.ownershipLost = true;
        this.log(
          'Managed Feishu state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'Feishu state is owned by another process; managed adapter not started.',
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
      this.loggedNoClaimSlot = false;
      this.lastDropCause = undefined;
      this.loggedAcceptFailure = false;
      this.driver.resetSessionState();
      this.stream = this.deps.createStreamClient(this.settings, (event) =>
        this.onMessage(event),
      );
      await this.stream.connect();
      if (!this.running)
        throw new Error('Managed Feishu adapter stopped during connection.');
      await this.driver.ensureRegistered(
        'feishu',
        this.settings.clientId,
        this.state.generation,
      );
      await this.driver.reportOrphanedOutbound(this.state);
      // A lock compromise can land during the awaits above. Re-check so
      // connect() rejects rather than resolving a healthy start for a stopped
      // adapter.
      if (!this.running || this.ownershipLost)
        throw new Error('Managed Feishu adapter stopped during connection.');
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
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    // A lock-compromised adapter no longer owns the shared channel row:
    // disconnecting it would deregister the new owner.
    if (!this.ownershipLost) {
      await this.controlPlane.disconnect().catch(() => undefined);
    }
    await this.release();
  }

  /** One admission re-drive and one outbound pull, for callers that drive it. */
  async tick(): Promise<void> {
    await this.driver.ensureRegistered(
      'feishu',
      this.settings.clientId,
      this.state!.generation,
    );
    await this.driver.resubmitPending(this.state);
    await this.driver.reportOrphanedOutbound(this.state);
    await this.driver.pullOutbox<string, { readonly messageId: string }>(
      this.state,
      {
        resolveTarget: (delivery) => {
          const context =
            delivery.replyContext as Partial<FeishuReplyContext> | null;
          const chatId = context?.chatId;
          if (
            typeof chatId !== 'string' ||
            !chatId ||
            !FEISHU_ID_RE.test(chatId) ||
            !isManagedSenderAllowed(this.policy, context?.senderId ?? '')
          ) {
            return { ok: false };
          }
          return { ok: true, target: chatId };
        },
        prepareSegment: () => ({ messageId: randomUUID() }),
        sendSegment: async (_delivery, segment, chatId, prepared) => {
          try {
            await this.deps.sendMessage(
              chatId,
              segment.text,
              prepared.messageId,
            );
            return {
              outcome: 'accepted',
              ordinal: segment.ordinal,
              providerMessageId: prepared.messageId,
              acceptedAt: (this.deps.now ?? Date.now)(),
            };
          } catch (error) {
            const definitive = (error as FeishuSendFailure).definitive;
            return definitive
              ? { outcome: 'rejected' }
              : { outcome: 'unknown' };
          }
        },
      },
    );
  }

  // The Feishu WebSocket SDK invokes the event handler once and does not
  // redeliver after it returns, so acceptance is durable staging on disk
  // before returning. A full claim table, stall, registration outage, or save
  // failure drops visibly with a latched diagnostic.
  private onMessage(raw: FeishuMessageEvent): void {
    if (!this.running || this.ownershipLost) return;
    if (!raw || typeof raw !== 'object' || !raw.message || !raw.sender) {
      this.log('Managed Feishu received a malformed event; skipped.');
      return;
    }
    // Skip bot's own messages silently, matching Legacy FeishuChannel.
    if (raw.sender.sender_type === 'app') return;

    const messageId =
      typeof raw.message.message_id === 'string' &&
      raw.message.message_id.trim()
        ? raw.message.message_id.trim()
        : '';
    if (!messageId) {
      this.log('Managed Feishu event without a message_id is dropped.');
      return;
    }

    const tableFull =
      (this.state?.pending.length ?? 0) >= MANAGED_FEISHU_PENDING_LIMIT;
    if (
      this.driver.instanceStalled ||
      this.driver.registeredGeneration === 0 ||
      tableFull
    ) {
      const cause = this.driver.instanceStalled
        ? 'admission is stalled (instance-scoped refusal)'
        : this.driver.registeredGeneration === 0
          ? 'the channel is re-registering'
          : 'no durable claim slot';
      if (!this.loggedNoClaimSlot || this.lastDropCause !== cause) {
        this.loggedNoClaimSlot = true;
        this.lastDropCause = cause;
        this.log(
          `Managed Feishu dropped message ${messageId}: ${cause} (the provider does not redeliver).`,
        );
      }
      return;
    }
    try {
      if (this.stageInbound(messageId, raw)) {
        this.loggedNoClaimSlot = false;
        this.lastDropCause = undefined;
        this.loggedAcceptFailure = false;
      }
    } catch (error) {
      if (!this.loggedAcceptFailure) {
        this.loggedAcceptFailure = true;
        this.log(
          `Managed Feishu could not durably accept message ${messageId}: ${managedPersistErrorText(error)}; it is lost (the provider does not redeliver).`,
        );
      }
    }
  }

  private stageInbound(messageId: string, raw: FeishuMessageEvent): boolean {
    const state = this.state!;
    const msg = raw.message;
    const chatId =
      typeof msg.chat_id === 'string' && msg.chat_id.trim()
        ? msg.chat_id.trim()
        : '';
    const senderId = extractFeishuSenderId(raw.sender);
    const messageType =
      typeof msg.message_type === 'string' ? msg.message_type.trim() : '';
    const rawText = extractFeishuTextContent(
      messageType,
      typeof msg.content === 'string' ? msg.content : '',
    );
    const text = rawText ? fitInboundText(rawText) : rawText;
    const eventId = `feishu:${messageId}`;
    const skip = () => {
      state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
      try {
        this.persist();
      } catch (error) {
        this.log(
          `Managed Feishu could not record skipped message ${eventId}: ${managedPersistErrorText(error)}; nothing was lost.`,
        );
      }
    };

    // The managed path serves private chats under the private-chat policy.
    // Drop group frames until an explicit group policy exists (matching WeCom
    // and DingTalk).
    if (msg.chat_type === 'group') {
      this.log(
        `Managed Feishu group message ${messageId} is skipped; the managed path serves private chats only.`,
      );
      skip();
      return false;
    }
    if (!senderId || !chatId || !FEISHU_ID_RE.test(chatId) || !text) {
      const missing = [
        !senderId ? 'senderId' : undefined,
        !chatId || !FEISHU_ID_RE.test(chatId) ? 'chatId' : undefined,
        !text ? 'text' : undefined,
      ].filter((field): field is string => field !== undefined);
      const reason =
        missing.length === 1 &&
        missing[0] === 'text' &&
        messageType &&
        messageType !== 'text'
          ? `is not a text frame (message_type ${messageType})`
          : `is missing ${missing.join(', ')}`;
      this.log(`Managed Feishu message ${messageId} ${reason}; skipped.`);
      skip();
      return false;
    }
    if (!isManagedSenderAllowed(this.policy, senderId)) {
      this.log(
        `Managed Feishu sender ${senderId} is not allowed; message skipped.`,
      );
      skip();
      return false;
    }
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
        appId: this.settings.clientId,
      } satisfies FeishuReplyContext,
    };
    const previousPending = state.pending;
    state.pending = [...state.pending, { eventId, event }].slice(
      -MANAGED_FEISHU_PENDING_LIMIT,
    );
    try {
      this.persist();
    } catch (error) {
      // Roll back on save failure so dedupe does not drop a later copy of an
      // unpersisted claim.
      state.pending = previousPending;
      throw error;
    }
    return true;
  }

  private persist(): void {
    // Once the lock is compromised the state file belongs to another process;
    // never rewrite it, even from an in-flight tick's post-await persist.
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
