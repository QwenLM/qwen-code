/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  fitInboundText,
  isManagedSenderAllowed,
  MANAGED_MAX_POLL_INTERVAL,
  MANAGED_MIN_POLL_INTERVAL,
  ManagedChannelDriver,
  managedPersistErrorText,
  resolveManagedPollInterval,
  resolveManagedPrivatePolicy,
  sanitizeLogText,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelControlPlane,
  ManagedChannelPolicy,
  ManagedInboundEvent,
} from '@qwen-code/channel-base';
import type {
  DwsIdentity,
  DwsImMessage,
  DwsImMessageResult,
  DwsImSource,
} from './dws-client.js';
import {
  DwsEventProcessError,
  type DwsEventSubscription,
} from './dws-event-stream.js';
import {
  DWS_EVENT_RESTART_DELAY_MS,
  DWS_EVENT_RESTART_MAX_DELAY_MS,
  DWS_EVENT_STABLE_RESET_MS,
  DWS_MAX_SELF_SENDER_IDS,
  deriveDwsAccountId,
  hasDwsControlCharacters,
  isDefinitiveDwsSendFailure,
  isDwsDirectEventType,
  validateDwsProfile,
} from './dws-protocol.js';
import {
  MANAGED_DWS_PENDING_LIMIT,
  ManagedDwsStateStore,
  RECENT_LIMIT,
} from './managed-state.js';
import type {
  DwsReplyContext,
  ManagedDwsOutboundSegment,
  ManagedDwsPendingEvent,
  ManagedDwsState,
} from './managed-state.js';

export type { DwsSendFailure } from './dws-protocol.js';
export type { DwsReplyContext, ManagedReceipt } from './managed-state.js';

export interface DwsSettings {
  profile?: string;
  executable: string;
  pollInterval: number;
  pollIntervalRewritten?: boolean;
}

/** Narrow DWS client surface consumed by the managed adapter. */
export interface ManagedDwsClient {
  assertCompatible?(signal?: AbortSignal): Promise<void>;
  assertAuthenticated(signal?: AbortSignal): Promise<DwsIdentity>;
  subscribeToIm(
    source: DwsImSource,
    onMessage: (message: DwsImMessage) => DwsImMessageResult,
    onError: (error: Error) => void,
  ): Promise<DwsEventSubscription>;
}

export interface ManagedDwsAdapterDeps {
  readonly createClient: (settings: DwsSettings) => ManagedDwsClient;
  readonly sendMessage: (
    target: DwsReplyContext,
    text: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
}

export interface ManagedDwsAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedDwsAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. */
  readonly pollLoop?: boolean;
}

export function dwsSettings(
  config: Readonly<Record<string, unknown>>,
): DwsSettings {
  const profile = validateDwsProfile(config['profile']);

  const rawExecutable = config['executable'];
  let executable = 'dws';
  if (rawExecutable !== undefined) {
    if (
      typeof rawExecutable !== 'string' ||
      !rawExecutable.trim() ||
      hasDwsControlCharacters(rawExecutable)
    ) {
      throw new Error(
        'DWS executable must be a non-empty string without control characters.',
      );
    }
    executable = rawExecutable.trim();
  }

  // Fail closed when Legacy-only DWS capabilities are explicitly enabled so an
  // operator's configuration is never silently ignored on the managed path.
  const watchTodos = config['watchTodos'];
  if (watchTodos !== undefined && typeof watchTodos !== 'boolean') {
    throw new Error('DWS watchTodos must be a boolean.');
  }
  if (watchTodos === true) {
    throw new Error(
      'The managed DWS path does not support watchTodos (native todos).',
    );
  }

  const groupPolicy = config['groupPolicy'];
  if (groupPolicy !== undefined && groupPolicy !== 'disabled') {
    throw new Error(
      'The managed DWS path serves private chats only and does not support groupPolicy other than "disabled".',
    );
  }

  const { pollInterval, rewritten } = resolveManagedPollInterval(
    config['pollInterval'],
  );
  return {
    ...(profile ? { profile } : {}),
    executable,
    pollInterval,
    pollIntervalRewritten: rewritten,
  };
}

export class ManagedDwsAdapter {
  readonly settings: DwsSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly name: string;
  private readonly cwd: string;
  private readonly destinationKey: string;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedDwsAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly driver: ManagedChannelDriver<
    ManagedDwsPendingEvent,
    ManagedDwsOutboundSegment
  >;
  private store?: ManagedDwsStateStore;
  private state?: ManagedDwsState;
  private client?: ManagedDwsClient;
  private accountId?: string;
  private selfSenderIds = new Set<string>();
  private subscription?: DwsEventSubscription;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectInFlight?: Promise<void>;
  private streamRestartAttempts = 0;
  private lastStreamError?: DwsEventProcessError;
  private releaseLock?: () => Promise<void>;
  private connecting = false;
  private running = false;
  private ownershipLost = false;
  private connectInFlight?: Promise<void>;
  private disconnectInFlight?: Promise<void>;
  private loop?: Promise<void>;
  private activeTick?: Promise<void>;
  private abort?: AbortController;
  private loggedNoClaimSlot = false;
  private lastDropCause?: string;
  private loggedAcceptFailure = false;

  constructor(options: ManagedDwsAdapterOptions) {
    this.name = options.name;
    this.cwd = options.cwd;
    this.destinationKey = options.controlPlane.destinationKey ?? '';
    this.settings = dwsSettings(options.config);
    this.policy = resolveManagedPrivatePolicy('dws', options.config, 'DWS');
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed DWS pollInterval ${sanitizeLogText(String(options.config['pollInterval']), 80)} is not an integer in [${MANAGED_MIN_POLL_INTERVAL}, ${MANAGED_MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    this.pollLoop = options.pollLoop ?? true;
    this.driver = new ManagedChannelDriver({
      label: 'DWS',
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

  get stateFile(): string | undefined {
    return this.store?.file;
  }

  get generation(): number | undefined {
    return this.state?.generation;
  }

  get resolvedAccountId(): string | undefined {
    return this.accountId;
  }

  async connect(): Promise<void> {
    if (this.running || this.connecting || this.releaseLock) {
      throw new Error('Managed DWS adapter is already connected.');
    }
    const run = this.performConnect();
    this.connectInFlight = run;
    try {
      await run;
    } finally {
      if (this.connectInFlight === run) {
        this.connectInFlight = undefined;
      }
    }
  }

  private async performConnect(): Promise<void> {
    this.connecting = true;
    this.ownershipLost = false;
    this.abort = new AbortController();
    this.accountId = undefined;
    this.selfSenderIds.clear();
    this.loggedNoClaimSlot = false;
    this.lastDropCause = undefined;
    this.loggedAcceptFailure = false;
    this.streamRestartAttempts = 0;
    this.lastStreamError = undefined;
    this.driver.resetSessionState();

    try {
      // Resolve the authenticated profile first (read-only) so omitted-profile
      // and explicit-profile configs targeting the same DWS account share one
      // lock directory and one registration-scoped ledger.
      this.client = this.deps.createClient(this.settings);
      await this.client.assertCompatible?.(this.abort.signal);
      if (!this.connecting || this.abort.signal.aborted) {
        throw new Error('Managed DWS adapter stopped during connection.');
      }
      const identity = await this.client.assertAuthenticated(this.abort.signal);
      if (!this.connecting || this.abort.signal.aborted) {
        throw new Error('Managed DWS adapter stopped during connection.');
      }
      if (identity.profile?.includes(',')) {
        throw new Error(
          'DWS authenticated identity must resolve to exactly one profile.',
        );
      }
      const accountId = deriveDwsAccountId(identity, this.settings.profile);
      this.store = new ManagedDwsStateStore(
        this.name,
        this.cwd,
        accountId,
        this.destinationKey,
      );

      try {
        this.releaseLock = await this.deps.lock(this.store.directory, () => {
          this.ownershipLost = true;
          this.log(
            'Managed DWS state ownership was lost to another process; adapter stopped.',
          );
          this.stop();
        });
      } catch {
        throw new Error(
          'DWS state is owned by another process; managed adapter not started.',
        );
      }
      if (!this.connecting || this.ownershipLost || this.abort.signal.aborted) {
        throw new Error('Managed DWS adapter stopped during connection.');
      }

      this.state = this.store.load() ?? {
        version: 1,
        generation: 1,
        pending: [],
        outbound: [],
        recent: [],
      };
      const freshSelfSenderIds = [
        ...new Set(
          (identity.selfSenderIds ?? [])
            .map((id) => id.trim())
            .filter((id) => id.length > 0 && !hasDwsControlCharacters(id)),
        ),
      ].slice(-DWS_MAX_SELF_SENDER_IDS);
      const previousSelfSenderIds = this.state.selfSenderIds ?? [];
      const mergedSelfSenderIds =
        freshSelfSenderIds.length > 0
          ? [
              ...previousSelfSenderIds.filter(
                (id) => !freshSelfSenderIds.includes(id),
              ),
              ...freshSelfSenderIds,
            ].slice(-DWS_MAX_SELF_SENDER_IDS)
          : previousSelfSenderIds;

      // When direct messages are enabled, refuse to register or subscribe
      // without a trusted self sender ID for this profile so bot reply echoes
      // can never re-trigger turns.
      if (
        this.policy.senderPolicy !== 'disabled' &&
        mergedSelfSenderIds.length === 0
      ) {
        throw new Error(
          'DWS direct messages require the authenticated identity to expose an openDingTalkId.',
        );
      }

      this.selfSenderIds = new Set(mergedSelfSenderIds);
      if (freshSelfSenderIds.length > 0) {
        this.state.selfSenderIds = mergedSelfSenderIds;
      }
      this.accountId = accountId;
      this.driver.rearmStallIfHeld(this.state);
      this.persist();
      this.running = true;
      this.connecting = false;

      await this.driver.ensureRegistered(
        'dws',
        this.accountId,
        this.state.generation,
      );
      await this.driver.reportOrphanedOutbound(this.state);
      if (!this.running || this.ownershipLost) {
        throw new Error('Managed DWS adapter stopped during connection.');
      }

      if (this.policy.senderPolicy !== 'disabled') {
        await this.startImSubscription();
        if (!this.running || this.ownershipLost) {
          throw new Error('Managed DWS adapter stopped during connection.');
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
      const wasRegistered =
        !this.ownershipLost &&
        this.driver.registeredGeneration !== undefined &&
        this.driver.registeredGeneration > 0;
      this.driver.resetSessionState();
      if (wasRegistered && !this.ownershipLost) {
        await this.controlPlane.disconnect().catch(() => undefined);
      }
      await this.release();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (this.disconnectInFlight) {
      await this.disconnectInFlight;
      return;
    }
    const closing = this.performDisconnect();
    this.disconnectInFlight = closing;
    try {
      await closing;
    } finally {
      if (this.disconnectInFlight === closing) {
        this.disconnectInFlight = undefined;
      }
    }
  }

  private async performDisconnect(): Promise<void> {
    const closingSubscription = this.subscription?.closed;
    const pendingReconnect = this.reconnectInFlight;
    this.stop();
    if (this.connectInFlight) {
      await this.connectInFlight.catch(() => undefined);
    }
    await this.loop;
    if (this.activeTick) {
      await this.activeTick.catch(() => undefined);
    }
    if (pendingReconnect) {
      await pendingReconnect.catch(() => undefined);
    }
    if (closingSubscription) {
      await closingSubscription.catch(() => undefined);
    }
    // Evaluate registration and lock ownership only after any in-flight poll
    // tick (including a 409-triggered re-registration PUT) finishes, so an
    // in-flight PUT that restores registration before shutdown still
    // disconnects cleanly while unregistered or compromised instances never
    // deregister a shared row.
    const shouldDisconnect =
      !this.ownershipLost &&
      this.driver.registeredGeneration !== undefined &&
      this.driver.registeredGeneration > 0;
    this.driver.resetSessionState();
    if (shouldDisconnect && !this.ownershipLost) {
      await this.controlPlane.disconnect().catch(() => undefined);
    }
    await this.release();
  }

  /** One admission re-drive and one outbound pull, for callers that drive it. */
  async tick(): Promise<void> {
    if (this.activeTick) {
      await this.activeTick;
      return;
    }
    if (!this.running || this.ownershipLost || !this.state || !this.accountId) {
      return;
    }
    const run = this.runTick();
    this.activeTick = run;
    try {
      await run;
    } finally {
      if (this.activeTick === run) {
        this.activeTick = undefined;
      }
    }
  }

  private async runTick(): Promise<void> {
    if (!this.running || this.ownershipLost || !this.state || !this.accountId) {
      return;
    }
    await this.driver.ensureRegistered(
      'dws',
      this.accountId,
      this.state.generation,
    );
    if (!this.running || this.ownershipLost) return;
    // Retain persisted pending inbound work while private chats are disabled
    // (matching DWS disabled-source semantics) instead of dropping it, while
    // continuing to settle outbound receipts.
    if (this.policy.senderPolicy !== 'disabled') {
      await this.driver.resubmitPending(this.state);
    }
    if (!this.running || this.ownershipLost) return;
    await this.driver.reportOrphanedOutbound(this.state);
    if (!this.running || this.ownershipLost) return;
    await this.driver.pullOutbox<
      DwsReplyContext,
      { readonly messageId: string }
    >(this.state, {
      canClaim: () => this.running && !this.ownershipLost,
      canSendSegment: () => this.running && !this.ownershipLost,
      resolveTarget: (delivery) => {
        const context =
          delivery.replyContext as Partial<DwsReplyContext> | null;
        const senderId =
          typeof context?.senderId === 'string' ? context.senderId.trim() : '';
        const conversationId =
          typeof context?.conversationId === 'string'
            ? context.conversationId.trim()
            : '';
        const accountId =
          typeof context?.accountId === 'string'
            ? context.accountId.trim()
            : '';
        const replyMessageId =
          typeof context?.replyMessageId === 'string' &&
          context.replyMessageId.trim()
            ? context.replyMessageId.trim()
            : undefined;
        if (
          !senderId ||
          hasDwsControlCharacters(senderId) ||
          !this.accountId ||
          accountId !== this.accountId ||
          !isManagedSenderAllowed(this.policy, senderId)
        ) {
          return { ok: false };
        }
        return {
          ok: true,
          target: {
            conversationId: conversationId || senderId,
            senderId,
            accountId,
            ...(replyMessageId ? { replyMessageId } : {}),
          },
        };
      },
      prepareSegment: () => ({ messageId: randomUUID() }),
      sendSegment: async (_delivery, segment, target, prepared) => {
        if (!segment.text.trim()) {
          return { outcome: 'rejected' };
        }
        if (!this.running || this.ownershipLost || this.abort?.signal.aborted) {
          return { outcome: 'unknown' };
        }
        try {
          await this.deps.sendMessage(
            target,
            segment.text,
            prepared.messageId,
            this.abort?.signal,
          );
          return {
            outcome: 'accepted',
            ordinal: segment.ordinal,
            providerMessageId: prepared.messageId,
            acceptedAt: (this.deps.now ?? Date.now)(),
          };
        } catch (error) {
          return isDefinitiveDwsSendFailure(error)
            ? { outcome: 'rejected' }
            : { outcome: 'unknown' };
        }
      },
    });
  }

  private async startImSubscription(): Promise<void> {
    if (!this.client) {
      throw new Error('Managed DWS client is not initialized.');
    }
    const now = this.deps.now ?? Date.now;
    const subscription = await this.client.subscribeToIm(
      { kind: 'direct' },
      (message) => {
        this.lastStreamError = undefined;
        this.streamRestartAttempts = 0;
        this.onMessage(message);
      },
      (error) => {
        if (error instanceof DwsEventProcessError) {
          this.lastStreamError = error;
        }
        this.log(
          `Managed DWS direct event stream error: ${sanitizeLogText(error.message, 300)}`,
        );
      },
    );
    if (!this.running || this.ownershipLost) {
      try {
        subscription.stop();
      } catch {
        // Best-effort cleanup when disconnect raced with subscribeToIm.
      }
      return;
    }
    const readyAt = now();
    this.subscription = subscription;
    this.lastStreamError = undefined;
    void subscription.closed.then(() => {
      if (this.subscription !== subscription) return;
      this.subscription = undefined;
      if (now() - readyAt >= DWS_EVENT_STABLE_RESET_MS) {
        this.streamRestartAttempts = 0;
      }
      if (this.running && !this.ownershipLost) {
        this.scheduleReconnect(this.lastStreamError);
      }
    });
  }

  private scheduleReconnect(error?: DwsEventProcessError): void {
    if (
      this.policy.senderPolicy === 'disabled' ||
      !this.running ||
      this.ownershipLost ||
      this.reconnectTimer
    ) {
      return;
    }
    if (error?.retryable === false) {
      this.log(
        `Managed DWS direct event stream is permanently unavailable; not reconnecting: ${sanitizeLogText(error.message, 300)}`,
      );
      return;
    }
    const baseDelay = Math.max(
      this.deps.reconnectBaseDelayMs ?? DWS_EVENT_RESTART_DELAY_MS,
      error?.retryAfterMs ?? 0,
    );
    const maxDelay =
      this.deps.reconnectMaxDelayMs ?? DWS_EVENT_RESTART_MAX_DELAY_MS;
    const delayMs = Math.min(
      maxDelay,
      baseDelay * 2 ** Math.min(this.streamRestartAttempts, 8),
    );
    this.streamRestartAttempts += 1;
    this.log(
      `Managed DWS direct event stream disconnected; reconnecting in ${delayMs}ms.`,
    );
    const timer = setTimeout(() => {
      if (this.reconnectTimer !== timer) return;
      this.reconnectTimer = undefined;
      if (!this.running || this.ownershipLost) return;
      this.lastStreamError = undefined;
      const attempt = this.startImSubscription()
        .catch((reconnectError: unknown) => {
          const resolved =
            reconnectError instanceof Error
              ? reconnectError
              : new Error(String(reconnectError));
          this.log(
            `Managed DWS direct event stream reconnect failed: ${sanitizeLogText(resolved.message, 300)}`,
          );
          if (this.running && !this.ownershipLost) {
            this.scheduleReconnect(
              resolved instanceof DwsEventProcessError ? resolved : undefined,
            );
          }
        })
        .finally(() => {
          if (this.reconnectInFlight === attempt) {
            this.reconnectInFlight = undefined;
          }
        });
      this.reconnectInFlight = attempt;
    }, delayMs);
    timer.unref?.();
    this.reconnectTimer = timer;
  }

  private onMessage(raw: DwsImMessage): void {
    if (
      this.policy.senderPolicy === 'disabled' ||
      !this.running ||
      this.ownershipLost
    ) {
      return;
    }
    if (!raw || typeof raw !== 'object') {
      this.log('Managed DWS received a malformed event; skipped.');
      return;
    }

    const senderId =
      typeof raw.senderId === 'string' ? raw.senderId.trim() : '';
    const eventIdRaw =
      typeof raw.eventId === 'string' ? raw.eventId.trim() : '';
    const messageId =
      typeof raw.messageId === 'string' ? raw.messageId.trim() : '';
    const dedupeKey = eventIdRaw || messageId;

    if (senderId && this.selfSenderIds.has(senderId)) {
      this.log(
        `Managed DWS skipped self-sent message ${sanitizeLogText(dedupeKey || 'unknown', 120)} from ${sanitizeLogText(senderId, 120)}.`,
      );
      return;
    }

    if (!dedupeKey || hasDwsControlCharacters(dedupeKey)) {
      this.log(
        `Managed DWS event with missing or invalid eventId/messageId (${sanitizeLogText(dedupeKey || 'empty', 120)}); skipped.`,
      );
      return;
    }
    if (messageId && hasDwsControlCharacters(messageId)) {
      this.log(
        `Managed DWS event ${sanitizeLogText(dedupeKey, 120)} has invalid messageId; skipped.`,
      );
      return;
    }

    const tableFull =
      (this.state?.pending.length ?? 0) >= MANAGED_DWS_PENDING_LIMIT;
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
          `Managed DWS dropped message ${sanitizeLogText(dedupeKey, 120)}: ${cause}.`,
        );
      }
      return;
    }

    try {
      if (this.stageInbound(dedupeKey, messageId, senderId, raw)) {
        this.loggedNoClaimSlot = false;
        this.lastDropCause = undefined;
        this.loggedAcceptFailure = false;
      }
    } catch (error) {
      if (!this.loggedAcceptFailure) {
        this.loggedAcceptFailure = true;
        this.log(
          `Managed DWS could not durably accept message ${sanitizeLogText(dedupeKey, 120)}: ${sanitizeLogText(managedPersistErrorText(error), 300)}.`,
        );
      }
    }
  }

  private stageInbound(
    dedupeKey: string,
    messageId: string,
    senderId: string,
    raw: DwsImMessage,
  ): boolean {
    const state = this.state!;
    const type = typeof raw.type === 'string' ? raw.type.trim() : '';
    const conversationId =
      typeof raw.conversationId === 'string' ? raw.conversationId.trim() : '';
    const rawText = typeof raw.content === 'string' ? raw.content.trim() : '';
    const eventId = `dws:${dedupeKey}`;

    const skip = () => {
      state.recent = [...state.recent, eventId].slice(-RECENT_LIMIT);
      try {
        this.persist();
      } catch (error) {
        this.log(
          `Managed DWS could not record skipped message ${sanitizeLogText(eventId, 120)}: ${sanitizeLogText(managedPersistErrorText(error), 300)}; nothing was lost.`,
        );
      }
    };

    if (!isDwsDirectEventType(type)) {
      this.log(
        `Managed DWS non-direct event ${sanitizeLogText(dedupeKey, 120)} (type ${sanitizeLogText(type || 'unknown', 80)}) is skipped; the managed path serves private chats only.`,
      );
      skip();
      return false;
    }

    if (
      !senderId ||
      hasDwsControlCharacters(senderId) ||
      (conversationId && hasDwsControlCharacters(conversationId)) ||
      !rawText
    ) {
      const missing = [
        !senderId || hasDwsControlCharacters(senderId) ? 'senderId' : undefined,
        conversationId && hasDwsControlCharacters(conversationId)
          ? 'conversationId'
          : undefined,
        !rawText ? 'text' : undefined,
      ].filter((field): field is string => field !== undefined);
      this.log(
        `Managed DWS message ${sanitizeLogText(dedupeKey, 120)} is missing or invalid (${missing.join(', ')}); skipped.`,
      );
      skip();
      return false;
    }

    if (!isManagedSenderAllowed(this.policy, senderId)) {
      this.log(
        `Managed DWS sender ${sanitizeLogText(senderId, 120)} is not allowed; message ${sanitizeLogText(dedupeKey, 120)} skipped.`,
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

    const chatScopeId = conversationId || senderId;
    const text = fitInboundText(rawText);
    const replyContext: DwsReplyContext = {
      conversationId: chatScopeId,
      senderId,
      accountId: this.accountId!,
      ...(messageId ? { replyMessageId: messageId } : {}),
    };
    const event: ManagedInboundEvent = {
      accountGeneration: state.generation,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: chatScopeId,
        threadId: chatScopeId,
      },
      senderId,
      chatId: chatScopeId,
      threadId: chatScopeId,
      subject: null,
      text,
      attachments: [],
      replyContext,
    };

    const previousPending = state.pending;
    state.pending = [...state.pending, { eventId, event }].slice(
      -MANAGED_DWS_PENDING_LIMIT,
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
    if (this.ownershipLost || !this.releaseLock) return;
    if (this.store && this.state) this.store.save(this.state);
  }

  private stop(): void {
    this.connecting = false;
    this.running = false;
    this.abort?.abort();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const sub = this.subscription;
    this.subscription = undefined;
    if (sub) {
      try {
        sub.stop();
      } catch {
        // The subscription may already be closed; stopping is best-effort.
      }
    }
  }

  private async release(): Promise<void> {
    const releaseLock = this.releaseLock;
    this.releaseLock = undefined;
    if (releaseLock) await releaseLock().catch(() => undefined);
  }
}
