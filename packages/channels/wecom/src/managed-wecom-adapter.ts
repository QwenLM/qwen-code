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
  pollIntervalRewritten?: boolean;
}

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
          this.log(`Managed WeCom stream stopped: ${reason}; adapter stopped.`);
          this.displaced = true;
          this.stop();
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
      await this.driver.reportOrphanedOutbound(this.state);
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
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    if (!this.displaced && !this.ownershipLost) {
      await this.controlPlane.disconnect().catch(() => undefined);
    }
    await this.release();
  }

  async tick(): Promise<void> {
    await this.driver.ensureRegistered(
      'wecom',
      this.settings.botId,
      this.state!.generation,
    );
    await this.driver.resubmitPending(this.state);
    await this.driver.reportOrphanedOutbound(this.state);
    await this.driver.pullOutbox<string>(this.state, {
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
          return { outcome: 'unknown' };
        }
      },
    });
  }

  private onMessage(messageId: string, data: string): void {
    if (!this.running || this.ownershipLost) return;
    const tableFull =
      (this.state?.pending.length ?? 0) >= MANAGED_WECOM_PENDING_LIMIT;
    if (this.instanceStalled || this.registeredGeneration === 0 || tableFull) {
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
      if (this.stageInbound({ messageId, data })) {
        this.loggedNoClaimSlot = false;
        this.lastDropCause = undefined;
        this.loggedAcceptFailure = false;
      }
    } catch (error) {
      if (!this.loggedAcceptFailure) {
        this.loggedAcceptFailure = true;
        this.log(
          `Managed WeCom could not durably accept message ${messageId}: ${String(error)}; it is lost (the provider does not redeliver).`,
        );
      }
    }
  }

  private stageInbound(item: { messageId: string; data: string }): boolean {
    const state = this.state!;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(item.data) as Record<string, unknown>;
    } catch {
      this.log(`Managed WeCom message ${item.messageId} is not JSON; skipped.`);
      return false;
    }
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
      try {
        this.persist();
      } catch (error) {
        this.log(
          `Managed WeCom could not record skipped message ${eventId}: ${String(error)}; nothing was lost.`,
        );
      }
    };
    if (isGroup) {
      this.log(
        `Managed WeCom group message ${item.messageId} is skipped; the managed path serves private chats only.`,
      );
      skip();
      return false;
    }
    if (!senderId || !chatId || !text) {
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
      state.pending = previousPending;
      throw error;
    }
    return true;
  }

  private persist(): void {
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
