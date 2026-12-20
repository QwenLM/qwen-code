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
import { getCredsFilePath, loadCredentials } from './accounts.js';
import {
  QQ_OPENID_RE,
  extractQQPrivateTextEvent,
  redactQQSecret,
  splitQQText,
} from './qq-protocol.js';
import type { QQMessageEvent } from './types.js';
import {
  MANAGED_QQ_PENDING_LIMIT,
  MANAGED_QQ_REPLY_SEQ_LIMIT,
  ManagedQqStateStore,
  RECENT_LIMIT,
} from './managed-state.js';
import type {
  ManagedQqOutboundSegment,
  ManagedQqPendingEvent,
  ManagedQqState,
} from './managed-state.js';

export type { ManagedReceipt } from './managed-state.js';

// The managed QQ adapter built directly on the shared ManagedLedgerStore +
// ManagedChannelDriver foundation: it never drives a model — an inbound private
// C2C text message becomes one platform event admitted by the control plane,
// and each claimed reply segment goes out through QQ Bot OpenAPI with an
// explicit accepted/rejected/unknown receipt. Every claim persists before its
// side effect so a restart replays the same event or reports the same segment
// as unknown — never a second input, never a second send.

/** What a reply needs, committed with the input and echoed by the outbox. */
export interface QqReplyContext {
  openId: string;
  senderId: string;
  appId: string;
  replyMsgId?: string;
}

export interface QqSettings {
  appId: string;
  appSecret: string;
  sandbox: boolean;
  pollInterval: number;
  pollIntervalRewritten?: boolean;
}

export type QqCredentialLoader = () => {
  appId: string;
  appSecret: string;
} | null;

/** The outcome of one QQ message send, classified by the deps. */
export interface QqSendFailure extends Error {
  definitive?: boolean;
}

export interface QqSendResult {
  readonly providerMessageId?: string;
}

export interface ManagedQqStreamEvent {
  readonly eventType: string;
  readonly payload: unknown;
}

/** A connected QQ Gateway WebSocket stream the adapter reads events from. */
export interface ManagedQqStreamClient {
  connect(): Promise<void>;
  disconnect(): void;
}

export interface ManagedQqAdapterDeps {
  readonly createStreamClient: (
    settings: QqSettings,
    onEvent: (event: ManagedQqStreamEvent) => void,
  ) => ManagedQqStreamClient;
  readonly sendMessage: (
    openId: string,
    text: string,
    messageId: string,
    replyMsgId?: string,
    msgSeq?: number,
    signal?: AbortSignal,
  ) => Promise<QqSendResult | void>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  /** Optional chunk size override, mirrored when reserving per-reply msg_seq slots. */
  readonly chunkLimit?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedQqAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  /**
   * Optional pre-resolved settings (e.g. from the CLI dispatcher) so stored
   * credentials are read once rather than twice across deps and adapter setup.
   */
  readonly settings?: QqSettings;
  readonly loadStoredCredentials?: QqCredentialLoader;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedQqAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. */
  readonly pollLoop?: boolean;
}

function loadStoredCredentialsForChannel(
  channelName: string,
): { appId: string; appSecret: string } | null {
  const safeName = channelName.replace(/[^A-Za-z0-9_-]/g, '_');
  return loadCredentials(getCredsFilePath(safeName));
}

function isConfiguredCredentialField(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

export function qqSettings(
  config: Readonly<Record<string, unknown>>,
  loadStoredCredentials?: string | QqCredentialLoader,
): QqSettings {
  const rawAppId = config['appID'];
  const rawAppSecret = config['appSecret'];
  const hasAppId = isConfiguredCredentialField(rawAppId);
  const hasAppSecret = isConfiguredCredentialField(rawAppSecret);

  if (hasAppId && !hasAppSecret) {
    throw new Error(
      'QQ channel requires an appSecret when appID is configured.',
    );
  }
  if (!hasAppId && hasAppSecret) {
    throw new Error(
      'QQ channel requires an appID when appSecret is configured.',
    );
  }

  let appId: unknown = rawAppId;
  let appSecret: unknown = rawAppSecret;
  if (!hasAppId && !hasAppSecret && loadStoredCredentials !== undefined) {
    const saved =
      typeof loadStoredCredentials === 'string'
        ? loadStoredCredentialsForChannel(loadStoredCredentials)
        : loadStoredCredentials();
    if (saved) {
      appId = saved.appId;
      appSecret = saved.appSecret;
    }
  }

  if (!isValidManagedCredential(appId)) {
    throw new Error('QQ channel requires an appID.');
  }
  if (!isValidManagedCredential(appSecret)) {
    throw new Error('QQ channel requires an appSecret.');
  }

  const rawSandbox = config['sandbox'];
  if (rawSandbox !== undefined && typeof rawSandbox !== 'boolean') {
    throw new Error('QQ channel sandbox must be a boolean.');
  }
  const { pollInterval, rewritten } = resolveManagedPollInterval(
    config['pollInterval'],
  );
  return {
    appId: appId.trim(),
    appSecret: appSecret.trim(),
    sandbox: rawSandbox ?? false,
    pollInterval,
    pollIntervalRewritten: rewritten,
  };
}

function reserveReplySeq(
  existing: Record<string, number> | undefined,
  replyMsgId: string,
  count: number,
): { startSeq: number; nextReplySeq: Record<string, number> } {
  const prevSeq = existing?.[replyMsgId] ?? 0;
  const startSeq = prevSeq + 1;
  const entries = Object.entries(existing ?? {}).filter(
    ([key]) => key !== replyMsgId,
  );
  entries.push([replyMsgId, prevSeq + count]);
  const bounded =
    entries.length > MANAGED_QQ_REPLY_SEQ_LIMIT
      ? entries.slice(-MANAGED_QQ_REPLY_SEQ_LIMIT)
      : entries;
  return {
    startSeq,
    nextReplySeq: Object.fromEntries(bounded),
  };
}

export class ManagedQqAdapter {
  readonly settings: QqSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly accountId: string;
  private readonly store: ManagedQqStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedQqAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly driver: ManagedChannelDriver<
    ManagedQqPendingEvent,
    ManagedQqOutboundSegment
  >;
  private state?: ManagedQqState;
  private stream?: ManagedQqStreamClient;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private loggedNoClaimSlot = false;
  private lastDropCause?: string;
  private loggedAcceptFailure = false;

  constructor(options: ManagedQqAdapterOptions) {
    this.settings =
      options.settings ??
      qqSettings(options.config, options.loadStoredCredentials ?? options.name);
    this.policy = resolveManagedPrivatePolicy('qq', options.config, 'QQ');
    // Never include appSecret or accessToken in accountId or directory keys.
    this.accountId = this.settings.sandbox
      ? `sandbox:${this.settings.appId}`
      : this.settings.appId;
    this.store = new ManagedQqStateStore(
      options.name,
      options.cwd,
      this.settings.appId,
      this.settings.sandbox,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    const rawLog =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    this.log = (line) =>
      rawLog(redactQQSecret(line, [this.settings.appSecret]));
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed QQ pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MANAGED_MIN_POLL_INTERVAL}, ${MANAGED_MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    this.pollLoop = options.pollLoop ?? true;
    this.driver = new ManagedChannelDriver({
      label: 'QQ',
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
    if (this.running || this.releaseLock) {
      throw new Error('Managed QQ adapter is already connected.');
    }
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory.
        // Stop, and stop persisting: an in-flight tick must not rewrite the
        // file the new owner now holds.
        this.ownershipLost = true;
        this.log(
          'Managed QQ state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'QQ state is owned by another process; managed adapter not started.',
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
        this.onEvent(event),
      );
      await this.stream.connect();
      if (!this.running || this.ownershipLost) {
        throw new Error('Managed QQ adapter stopped during connection.');
      }
      await this.driver.ensureRegistered(
        'qq',
        this.accountId,
        this.state.generation,
      );
      await this.driver.reportOrphanedOutbound(this.state);
      // A lock compromise can land during the awaits above. Re-check so
      // connect() rejects rather than resolving a healthy start for a stopped
      // adapter.
      if (!this.running || this.ownershipLost) {
        throw new Error('Managed QQ adapter stopped during connection.');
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
      'qq',
      this.accountId,
      this.state!.generation,
    );
    await this.driver.resubmitPending(this.state);
    await this.driver.reportOrphanedOutbound(this.state);
    await this.driver.pullOutbox<
      { readonly openId: string; readonly replyMsgId?: string },
      {
        readonly messageId: string;
        readonly msgSeq?: number;
        readonly rollback?: () => void;
      }
    >(this.state, {
      resolveTarget: (delivery) => {
        const context = delivery.replyContext as Partial<QqReplyContext> | null;
        const openId = context?.openId;
        const senderId = context?.senderId;
        const appId = context?.appId;
        const replyMsgId = context?.replyMsgId;
        if (
          typeof openId !== 'string' ||
          !QQ_OPENID_RE.test(openId) ||
          typeof senderId !== 'string' ||
          senderId !== openId ||
          appId !== this.settings.appId ||
          !isManagedSenderAllowed(this.policy, senderId) ||
          (replyMsgId !== undefined &&
            (typeof replyMsgId !== 'string' || replyMsgId.trim().length === 0))
        ) {
          return { ok: false };
        }
        const normalizedReplyMsgId = replyMsgId?.trim();
        return {
          ok: true,
          target: {
            openId,
            ...(normalizedReplyMsgId
              ? { replyMsgId: normalizedReplyMsgId }
              : {}),
          },
        };
      },
      prepareSegment: (_delivery, segment, target) => {
        const messageId = randomUUID();
        const state = this.state!;
        if (!target.replyMsgId) {
          return { messageId };
        }
        const chunks = splitQQText(segment.text, this.deps.chunkLimit);
        const chunkCount = Math.max(1, chunks.length);
        const previousReplySeq = state.replySeq;
        const { startSeq, nextReplySeq } = reserveReplySeq(
          previousReplySeq,
          target.replyMsgId,
          chunkCount,
        );
        state.replySeq = nextReplySeq;
        return {
          messageId,
          msgSeq: startSeq,
          rollback: () => {
            state.replySeq = previousReplySeq;
          },
        };
      },
      sendSegment: async (_delivery, segment, target, prepared) => {
        try {
          const result = await this.deps.sendMessage(
            target.openId,
            segment.text,
            prepared.messageId,
            target.replyMsgId,
            prepared.msgSeq,
            this.abort?.signal,
          );
          const candidateId = result?.providerMessageId?.trim();
          if (!candidateId || candidateId.length > 512) {
            // Never fabricate a local UUID as a QQ provider message id: an
            // accepted receipt without the provider's identity is ambiguous.
            return { outcome: 'unknown' };
          }
          return {
            outcome: 'accepted',
            ordinal: segment.ordinal,
            providerMessageId: candidateId,
            acceptedAt: (this.deps.now ?? Date.now)(),
          };
        } catch (error) {
          const definitive =
            (error as QqSendFailure | null | undefined)?.definitive === true;
          return definitive ? { outcome: 'rejected' } : { outcome: 'unknown' };
        }
      },
    });
  }

  // QQ Gateway pushes each event once and does not redeliver after dispatch,
  // so acceptance is durable staging on disk before returning. A full claim
  // table, stall, registration outage, or save failure drops visibly with a
  // latched diagnostic.
  private onEvent(event: ManagedQqStreamEvent): void {
    if (!this.running || this.ownershipLost) return;
    if (!event || typeof event !== 'object') {
      this.log('Managed QQ received a malformed event; skipped.');
      return;
    }

    if (
      event.eventType === 'GROUP_AT_MESSAGE_CREATE' ||
      event.eventType === 'GROUP_MESSAGE_CREATE'
    ) {
      const id =
        event.payload &&
        typeof event.payload === 'object' &&
        typeof (event.payload as { id?: unknown }).id === 'string'
          ? (event.payload as { id: string }).id.trim()
          : '';
      this.log(
        `Managed QQ group message${id ? ` ${id}` : ''} is skipped; the managed path serves private chats only.`,
      );
      return;
    }

    if (event.eventType !== 'C2C_MESSAGE_CREATE') {
      return;
    }

    const raw = event.payload as QQMessageEvent | null | undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.log('Managed QQ received a malformed C2C event; skipped.');
      return;
    }

    const messageId = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!messageId) {
      this.log('Managed QQ C2C event without an id is dropped.');
      return;
    }

    if (raw.author?.bot) {
      this.log(`Managed QQ bot message ${messageId} is skipped.`);
      return;
    }

    const tableFull =
      (this.state?.pending.length ?? 0) >= MANAGED_QQ_PENDING_LIMIT;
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
          `Managed QQ dropped message ${messageId}: ${cause} (the provider does not redeliver).`,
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
          `Managed QQ could not durably accept message ${messageId}: ${managedPersistErrorText(error)}; it is lost (the provider does not redeliver).`,
        );
      }
    }
  }

  private stageInbound(messageId: string, raw: QQMessageEvent): boolean {
    const state = this.state!;
    const eventId = `qq:${messageId}`;
    const skip = () => {
      if (state.recent.includes(eventId)) return;
      state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
      try {
        this.persist();
      } catch (error) {
        this.log(
          `Managed QQ could not record skipped message ${eventId}: ${managedPersistErrorText(error)}; nothing was lost.`,
        );
      }
    };

    const extracted = extractQQPrivateTextEvent(raw);
    if (!extracted) {
      const rawSender = raw.author?.user_openid || raw.author?.id;
      const senderId = typeof rawSender === 'string' ? rawSender.trim() : '';
      const rawText = typeof raw.content === 'string' ? raw.content.trim() : '';
      const missing = [
        !senderId || !QQ_OPENID_RE.test(senderId) ? 'valid openid' : undefined,
        !rawText ? 'text' : undefined,
      ].filter((field): field is string => field !== undefined);
      this.log(
        `Managed QQ message ${messageId} is missing ${missing.join(', ') || 'required fields'}; skipped.`,
      );
      skip();
      return false;
    }

    if (!isManagedSenderAllowed(this.policy, extracted.senderId)) {
      this.log(
        `Managed QQ sender ${extracted.senderId} is not allowed; message skipped.`,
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

    const openId = extracted.senderId;
    const text = fitInboundText(extracted.text);
    const event: ManagedInboundEvent = {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: openId,
        threadId: openId,
      },
      senderId: openId,
      chatId: openId,
      threadId: openId,
      subject: null,
      text,
      attachments: [],
      replyContext: {
        openId,
        senderId: openId,
        appId: this.settings.appId,
        replyMsgId: extracted.messageId,
      } satisfies QqReplyContext,
    };

    const previousPending = state.pending;
    state.pending = [...state.pending, { eventId, event }].slice(
      -MANAGED_QQ_PENDING_LIMIT,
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
