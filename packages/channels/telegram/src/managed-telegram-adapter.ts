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
  TELEGRAM_CHAT_ID_RE,
  TELEGRAM_PENDING_UPDATE_RETENTION_MS,
  TELEGRAM_UPDATE_CURSOR_TTL_MS,
  deriveTelegramBotIdentityKey,
  redactTelegramToken,
  type TelegramUpdate,
  type TelegramUser,
} from './telegram-protocol.js';
import {
  MANAGED_TELEGRAM_PENDING_LIMIT,
  ManagedTelegramStateStore,
  RECENT_LIMIT,
} from './managed-state.js';
import type {
  ManagedTelegramOutboundSegment,
  ManagedTelegramPendingEvent,
  ManagedTelegramState,
} from './managed-state.js';

export type { ManagedReceipt } from './managed-state.js';

// The managed Telegram adapter built directly on the shared ManagedLedgerStore
// + ManagedChannelDriver foundation: it never drives a model — an inbound
// private text update becomes one platform event staged atomically with
// lastUpdateId before control-plane admission, and each claimed reply segment
// goes out through Telegram Bot API with an explicit accepted/rejected/unknown
// receipt. The plaintext bot token is never used as accountId, directory key,
// log text, or state payload.

/** What a reply needs, committed with the input and echoed by the outbox. */
export interface TelegramReplyContext {
  chatId: string;
  senderId: string;
  botId: string;
}

export interface TelegramSettings {
  token: string;
  pollInterval: number;
  pollIntervalRewritten?: boolean;
}

/** The outcome of one Telegram message send, classified by the deps. */
export interface TelegramSendFailure extends Error {
  definitive?: boolean;
}

export interface TelegramSendResult {
  messageId?: string;
}

export interface ManagedTelegramAdapterDeps {
  readonly getMe: () => Promise<TelegramUser>;
  readonly getUpdates: (offset?: number) => Promise<TelegramUpdate[]>;
  readonly sendMessage: (
    chatId: string,
    text: string,
  ) => Promise<TelegramSendResult | void>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedTelegramAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedTelegramAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. */
  readonly pollLoop?: boolean;
}

export function telegramSettings(
  config: Readonly<Record<string, unknown>>,
): TelegramSettings {
  const token = config['token'];
  if (!isValidManagedCredential(token)) {
    throw new Error('Telegram channel requires a token.');
  }
  const { pollInterval, rewritten } = resolveManagedPollInterval(
    config['pollInterval'],
  );
  return {
    token: token.trim(),
    pollInterval,
    pollIntervalRewritten: rewritten,
  };
}

export class ManagedTelegramAdapter {
  readonly settings: TelegramSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly botIdentityKey: string;
  private readonly store: ManagedTelegramStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedTelegramAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly driver: ManagedChannelDriver<
    ManagedTelegramPendingEvent,
    ManagedTelegramOutboundSegment
  >;
  private botId: string;
  private state?: ManagedTelegramState;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private loggedPersistFailure = false;

  constructor(options: ManagedTelegramAdapterOptions) {
    this.settings = telegramSettings(options.config);
    this.policy = resolveManagedPrivatePolicy(
      'telegram',
      options.config,
      'Telegram',
    );
    this.botIdentityKey = deriveTelegramBotIdentityKey(this.settings.token);
    this.botId = this.botIdentityKey;
    this.store = new ManagedTelegramStateStore(
      options.name,
      options.cwd,
      this.botIdentityKey,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed Telegram pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MANAGED_MIN_POLL_INTERVAL}, ${MANAGED_MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    this.pollLoop = options.pollLoop ?? true;
    this.driver = new ManagedChannelDriver({
      label: 'Telegram',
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
      throw new Error('Managed Telegram adapter is already connected.');
    }
    this.ownershipLost = false;
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory.
        // Stop, and stop persisting: an in-flight tick must not rewrite the
        // file the new owner now holds.
        this.ownershipLost = true;
        this.log(
          'Managed Telegram state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'Telegram state is owned by another process; managed adapter not started.',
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
      this.reconcileEntryCursor(this.state);
      this.driver.rearmStallIfHeld(this.state);
      this.persist();
      this.abort = new AbortController();
      this.running = true;
      this.loggedPersistFailure = false;
      this.driver.resetSessionState();
      const me = await this.deps.getMe();
      if (
        !me ||
        typeof me !== 'object' ||
        Array.isArray(me) ||
        typeof me.id !== 'number' ||
        !Number.isSafeInteger(me.id) ||
        me.id <= 0
      ) {
        throw new Error('Telegram getMe returned an invalid bot identity.');
      }
      this.botId = String(me.id);
      if (!this.running || this.ownershipLost) {
        throw new Error('Managed Telegram adapter stopped during connection.');
      }
      await this.driver.ensureRegistered(
        'telegram',
        this.botId,
        this.state.generation,
      );
      await this.driver.reportOrphanedOutbound(this.state);
      // A lock compromise can land during the awaits above. Re-check so
      // connect() rejects rather than resolving a healthy start for a stopped
      // adapter.
      if (!this.running || this.ownershipLost) {
        throw new Error('Managed Telegram adapter stopped during connection.');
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

  /** One admission re-drive, inbound poll, and outbound pull. */
  async tick(): Promise<void> {
    const state = this.state;
    if (!state || !this.running || this.ownershipLost) return;
    await this.driver.ensureRegistered(
      'telegram',
      this.botId,
      state.generation,
    );
    await this.driver.resubmitPending(state);
    await this.driver.reportOrphanedOutbound(state);
    if (
      this.running &&
      !this.ownershipLost &&
      this.driver.registeredGeneration === state.generation &&
      !this.driver.instanceStalled &&
      state.pending.length < MANAGED_TELEGRAM_PENDING_LIMIT
    ) {
      const staged = await this.pollInbound(state);
      if (
        staged &&
        this.running &&
        !this.ownershipLost &&
        this.driver.registeredGeneration === state.generation &&
        !this.driver.instanceStalled
      ) {
        await this.driver.resubmitPending(state);
      }
    }
    await this.driver.pullOutbox<string, { readonly messageId: string }>(
      state,
      {
        resolveTarget: (delivery) => {
          const context =
            delivery.replyContext &&
            typeof delivery.replyContext === 'object' &&
            !Array.isArray(delivery.replyContext)
              ? (delivery.replyContext as Partial<TelegramReplyContext>)
              : null;
          const chatId = context?.chatId;
          if (
            typeof chatId !== 'string' ||
            !chatId ||
            !TELEGRAM_CHAT_ID_RE.test(chatId) ||
            context?.botId !== this.botId ||
            !isManagedSenderAllowed(this.policy, context?.senderId ?? '')
          ) {
            return { ok: false };
          }
          return { ok: true, target: chatId };
        },
        prepareSegment: () => ({ messageId: randomUUID() }),
        sendSegment: async (_delivery, segment, chatId, prepared) => {
          try {
            const result = await this.deps.sendMessage(chatId, segment.text);
            const rawId = result?.messageId?.trim();
            const providerMessageId =
              rawId && rawId.length <= 512 ? rawId : prepared.messageId;
            return {
              outcome: 'accepted',
              ordinal: segment.ordinal,
              providerMessageId,
              acceptedAt: this.now(),
            };
          } catch (error) {
            const definitive = (error as TelegramSendFailure).definitive;
            return definitive
              ? { outcome: 'rejected' }
              : { outcome: 'unknown' };
          }
        },
      },
    );
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private reconcileEntryCursor(state: ManagedTelegramState): void {
    const now = this.now();
    const {
      cursor: siblingCursor,
      skipped,
      invalid,
    } = this.store.entryUpdateCursor(now);
    if (skipped.length > 0) {
      this.log(
        `Managed Telegram skipped ${skipped.length} unreadable sibling ledger(s) while checking the entry update cursor.`,
      );
    }
    if (invalid.length > 0) {
      this.log(
        `Managed Telegram ignored ${invalid.length} invalid sibling ledger(s) whose update progress cannot be verified.`,
      );
    }

    const ownFresh =
      state.lastUpdateId !== undefined &&
      state.lastUpdateExpiresAt !== undefined &&
      now < state.lastUpdateExpiresAt;

    if (!ownFresh) {
      if (siblingCursor) {
        state.lastUpdateId = siblingCursor.lastUpdateId;
        state.lastUpdateExpiresAt = siblingCursor.lastUpdateExpiresAt;
      } else {
        state.lastUpdateId = undefined;
        state.lastUpdateExpiresAt = undefined;
      }
      return;
    }

    if (
      siblingCursor &&
      (siblingCursor.lastUpdateExpiresAt > state.lastUpdateExpiresAt! ||
        (siblingCursor.lastUpdateExpiresAt === state.lastUpdateExpiresAt! &&
          siblingCursor.lastUpdateId > state.lastUpdateId!))
    ) {
      state.lastUpdateId = siblingCursor.lastUpdateId;
      state.lastUpdateExpiresAt = siblingCursor.lastUpdateExpiresAt;
    }
  }

  private async pollInbound(state: ManagedTelegramState): Promise<boolean> {
    const pollNow = this.now();
    const cursorExpired =
      state.lastUpdateId !== undefined &&
      (state.lastUpdateExpiresAt === undefined ||
        pollNow >= state.lastUpdateExpiresAt);
    const effectiveLastUpdateId = cursorExpired
      ? undefined
      : state.lastUpdateId;
    const offset =
      effectiveLastUpdateId !== undefined
        ? effectiveLastUpdateId + 1
        : undefined;
    let updates: TelegramUpdate[];
    try {
      updates = await this.deps.getUpdates(offset);
    } catch (error) {
      const detail = redactTelegramToken(
        error instanceof Error ? error.message : String(error),
        this.settings.token,
      );
      this.log(`Managed Telegram getUpdates failed: ${detail}`);
      return false;
    }
    if (!this.running || this.ownershipLost) return false;
    if (!Array.isArray(updates) || updates.length === 0) return false;

    const validUpdates: TelegramUpdate[] = [];
    for (const raw of updates) {
      if (
        !raw ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        typeof raw.update_id !== 'number' ||
        !Number.isSafeInteger(raw.update_id) ||
        raw.update_id < 0
      ) {
        this.log('Managed Telegram received a malformed update; skipped.');
        continue;
      }
      validUpdates.push(raw);
    }
    if (validUpdates.length === 0) return false;
    validUpdates.sort((a, b) => a.update_id - b.update_id);

    const previousLastUpdateId = state.lastUpdateId;
    const previousLastUpdateExpiresAt = state.lastUpdateExpiresAt;
    const previousPending = state.pending;

    // Anchor the cursor expiry to Telegram's own message timestamps rather
    // than the local poll time: Telegram decides when to re-randomize
    // `update_id` by how long the bot has had no NEW updates, and a queued
    // update may have waited up to the 24-hour retention window before this
    // poll. Clamp the anchor to `[pollNow - retention, pollNow]` so both a
    // backlog and forward clock skew stay bounded.
    const anchorFloorMs = pollNow - TELEGRAM_PENDING_UPDATE_RETENTION_MS;
    let latestServerMs = anchorFloorMs;
    for (const update of validUpdates) {
      const date = update.message?.date;
      if (typeof date === 'number' && Number.isSafeInteger(date) && date > 0) {
        latestServerMs = Math.max(latestServerMs, date * 1000);
      }
    }
    const cursorAnchorMs = Math.min(latestServerMs, pollNow);

    let nextLastUpdateId = effectiveLastUpdateId;
    let nextPending = state.pending;
    let changed = false;
    let stagedAny = false;

    for (const update of validUpdates) {
      if (nextPending.length >= MANAGED_TELEGRAM_PENDING_LIMIT) {
        // Stop before consuming further updates so unconsumed update_ids are
        // fetched again on the next tick once pending drains.
        break;
      }
      if (
        nextLastUpdateId !== undefined &&
        update.update_id <= nextLastUpdateId
      ) {
        continue;
      }

      const msg = update.message;
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        this.log(
          `Managed Telegram update ${update.update_id} has no message; skipped.`,
        );
        nextLastUpdateId = update.update_id;
        changed = true;
        continue;
      }

      if (
        msg.from?.is_bot === true ||
        (msg.from?.id !== undefined && String(msg.from.id) === this.botId)
      ) {
        this.log(
          `Managed Telegram update ${update.update_id} is from a bot; skipped.`,
        );
        nextLastUpdateId = update.update_id;
        changed = true;
        continue;
      }

      const chatType = typeof msg.chat?.type === 'string' ? msg.chat.type : '';
      if (chatType !== 'private') {
        this.log(
          `Managed Telegram update ${update.update_id} in ${chatType || 'unknown'} chat is skipped; the managed path serves private chats only.`,
        );
        nextLastUpdateId = update.update_id;
        changed = true;
        continue;
      }

      const senderId =
        typeof msg.from?.id === 'number' && Number.isSafeInteger(msg.from.id)
          ? String(msg.from.id)
          : '';
      const chatId =
        typeof msg.chat?.id === 'number' && Number.isSafeInteger(msg.chat.id)
          ? String(msg.chat.id)
          : '';
      const messageId =
        typeof msg.message_id === 'number' &&
        Number.isSafeInteger(msg.message_id) &&
        msg.message_id > 0
          ? String(msg.message_id)
          : '';
      const rawText =
        typeof msg.text === 'string' && msg.text.trim()
          ? msg.text.trim()
          : undefined;
      const text = rawText ? fitInboundText(rawText) : undefined;

      if (
        !senderId ||
        !chatId ||
        !TELEGRAM_CHAT_ID_RE.test(chatId) ||
        !messageId ||
        !text
      ) {
        const missing = [
          !senderId ? 'senderId' : undefined,
          !chatId || !TELEGRAM_CHAT_ID_RE.test(chatId) ? 'chatId' : undefined,
          !messageId ? 'messageId' : undefined,
          !text ? 'text' : undefined,
        ].filter((field): field is string => field !== undefined);
        this.log(
          `Managed Telegram update ${update.update_id} is missing ${missing.join(', ')}; skipped.`,
        );
        nextLastUpdateId = update.update_id;
        changed = true;
        continue;
      }

      if (!isManagedSenderAllowed(this.policy, senderId)) {
        this.log(
          `Managed Telegram sender ${senderId} is not allowed; update ${update.update_id} skipped.`,
        );
        nextLastUpdateId = update.update_id;
        changed = true;
        continue;
      }

      // Key the platform event by Telegram's stable per-chat message identity
      // rather than `update_id`: Telegram re-randomizes `update_id` after a
      // week without new updates, so a reused number would otherwise collide
      // with an already-admitted input and be dropped as a replay.
      const eventId = `telegram:${chatId}:${messageId}`;
      if (
        state.recent.includes(eventId) ||
        nextPending.some((entry) => entry.eventId === eventId)
      ) {
        nextLastUpdateId = update.update_id;
        changed = true;
        continue;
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
          botId: this.botId,
        } satisfies TelegramReplyContext,
      };
      nextPending = [...nextPending, { eventId, event }];
      nextLastUpdateId = update.update_id;
      changed = true;
      stagedAny = true;
    }

    if (!changed) return false;

    state.lastUpdateId = nextLastUpdateId;
    const computedExpiresAt =
      nextLastUpdateId !== undefined
        ? cursorAnchorMs + TELEGRAM_UPDATE_CURSOR_TTL_MS
        : undefined;
    // Advancing a still-valid cursor never shortens its expiry: a later
    // update can carry an earlier send time when chats drain independently,
    // and a shrunk expiry would let this ledger's larger cursor lose to a
    // sibling registration's smaller one and re-consume the newer update.
    state.lastUpdateExpiresAt =
      computedExpiresAt !== undefined &&
      effectiveLastUpdateId !== undefined &&
      nextLastUpdateId !== undefined &&
      nextLastUpdateId > effectiveLastUpdateId &&
      previousLastUpdateExpiresAt !== undefined &&
      previousLastUpdateExpiresAt > computedExpiresAt
        ? previousLastUpdateExpiresAt
        : computedExpiresAt;
    state.pending = nextPending;
    try {
      this.persist();
      this.loggedPersistFailure = false;
    } catch (error) {
      // Roll back every field touched by this poll batch so the next tick
      // re-fetches from the prior offset and loses zero messages.
      state.lastUpdateId = previousLastUpdateId;
      state.lastUpdateExpiresAt = previousLastUpdateExpiresAt;
      state.pending = previousPending;
      if (!this.loggedPersistFailure) {
        this.loggedPersistFailure = true;
        this.log(
          `Managed Telegram could not persist polled updates: ${managedPersistErrorText(error)}; cursor rolled back for retry on the next tick.`,
        );
      }
      return false;
    }
    return stagedAny;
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
  }

  private async release(): Promise<void> {
    const releaseLock = this.releaseLock;
    this.releaseLock = undefined;
    if (releaseLock) await releaseLock().catch(() => undefined);
  }
}
