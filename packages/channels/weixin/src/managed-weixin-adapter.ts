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
  sanitizeLogText,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelControlPlane,
  ManagedChannelPolicy,
  ManagedInboundEvent,
} from '@qwen-code/channel-base';
import { DEFAULT_BASE_URL, loadAccount, type AccountData } from './accounts.js';
import { WeixinApiError } from './api.js';
import {
  MessageType,
  type GetUpdatesResp,
  type WeixinMessage,
} from './types.js';
import {
  WEIXIN_POLL_TIMED_OUT,
  deriveWeixinAccountId,
  extractWeixinInboundText,
  isValidWeixinBaseUrl,
  isWeixinSessionExpiredResponse,
} from './weixin-protocol.js';
import {
  CONTEXT_TOKEN_LIMIT,
  MANAGED_WEIXIN_PENDING_LIMIT,
  ManagedWeixinStateStore,
  RECENT_LIMIT,
  type ManagedWeixinBatchProgress,
  type ManagedWeixinOutboundSegment,
  type ManagedWeixinPendingEvent,
  type ManagedWeixinState,
} from './managed-state.js';

export type { ManagedReceipt } from './managed-state.js';

// The managed Weixin adapter built directly on ManagedLedgerStore +
// ManagedChannelDriver: it never drives a model and never touches Legacy
// `cursor.txt` or the Legacy in-memory `contextTokens` Map. Every inbound batch
// stages pending events, context_token updates, and the new `get_updates_buf`
// cursor in one atomic persist() with full rollback on save failure; every
// claimed outbound segment persists before sending and reports an explicit
// accepted/rejected/unknown receipt.

// Keep the previous 16-delivery per-tick throughput ceiling while claiming and
// sending one delivery at a time so a mid-send -14 expiry leaves the rest
// planned server-side instead of claimed and abandoned.
const WEIXIN_CLAIM_PASSES_PER_TICK = 16;

/** What a reply needs, committed with the input and echoed by the outbox. */
export interface WeixinReplyContext {
  toUserId: string;
  contextToken: string;
}

export interface WeixinSettings {
  token: string;
  baseUrl: string;
  accountId: string;
  pollInterval: number;
  pollIntervalRewritten?: boolean;
}

/** The outcome of one Weixin message send, classified by the deps. */
export interface WeixinSendFailure extends Error {
  definitive?: boolean;
  sessionExpired?: boolean;
}

export interface ManagedWeixinAdapterDeps {
  readonly getUpdates: (
    cursor: string,
    signal?: AbortSignal,
  ) => Promise<GetUpdatesResp>;
  readonly sendMessage: (
    toUserId: string,
    text: string,
    messageId: string,
    contextToken: string,
  ) => Promise<void>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly loadAccount?: () => AccountData | null;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface ManagedWeixinAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedWeixinAdapterDeps;
  /** Pre-resolved settings (avoids a second `account.json` read when CLI already resolved them). */
  readonly settings?: WeixinSettings;
  /** Off, the caller drives `tick()` itself (tests); on by default. */
  readonly pollLoop?: boolean;
}

export function weixinSettings(
  config: Readonly<Record<string, unknown>>,
  loadStoredAccount: () => AccountData | null = loadAccount,
): WeixinSettings {
  const rawConfigToken = config['token'];
  const hasConfigToken =
    rawConfigToken !== undefined &&
    rawConfigToken !== null &&
    rawConfigToken !== '';

  let token: string;
  let userId: string | undefined;
  let storedBaseUrl: string | undefined;
  const rawConfigUserId =
    typeof config['userId'] === 'string' && config['userId'].trim()
      ? config['userId'].trim()
      : undefined;

  if (hasConfigToken) {
    if (!isValidManagedCredential(rawConfigToken)) {
      throw new Error('Weixin channel requires a valid token.');
    }
    token = rawConfigToken.trim();
    userId = rawConfigUserId;
  } else {
    const stored = loadStoredAccount();
    if (!stored) {
      throw new Error(
        'WeChat account not configured. Run "qwen channel configure-weixin" first.',
      );
    }
    if (!isValidManagedCredential(stored.token)) {
      throw new Error(
        'WeChat stored account has an invalid token. Run "qwen channel configure-weixin" again.',
      );
    }
    token = stored.token.trim();
    userId =
      typeof stored.userId === 'string' && stored.userId.trim()
        ? stored.userId.trim()
        : rawConfigUserId;
    storedBaseUrl = stored.baseUrl;
  }

  const accountId = deriveWeixinAccountId({ userId, token });
  if (!accountId) {
    throw new Error(
      hasConfigToken
        ? 'Weixin channel with an explicit token requires a stable non-secret "userId" so credential rotation preserves channel identity and ledger state.'
        : 'WeChat stored account is missing a stable non-secret userId. Run "qwen channel configure-weixin" again or set "userId" in channel config.',
    );
  }

  const rawConfigBaseUrl = config['baseUrl'];
  const hasConfigBaseUrl =
    rawConfigBaseUrl !== undefined &&
    rawConfigBaseUrl !== null &&
    rawConfigBaseUrl !== '';

  let baseUrl: string;
  if (hasConfigBaseUrl) {
    if (!isValidWeixinBaseUrl(rawConfigBaseUrl)) {
      throw new Error(
        'Weixin channel baseUrl must be a valid http or https URL without embedded credentials.',
      );
    }
    baseUrl = rawConfigBaseUrl.trim().replace(/\/+$/, '');
  } else if (storedBaseUrl !== undefined && storedBaseUrl !== '') {
    if (!isValidWeixinBaseUrl(storedBaseUrl)) {
      throw new Error(
        'WeChat stored account has an invalid baseUrl. Run "qwen channel configure-weixin" again.',
      );
    }
    baseUrl = storedBaseUrl.trim().replace(/\/+$/, '');
  } else {
    baseUrl = DEFAULT_BASE_URL;
  }

  const { pollInterval, rewritten } = resolveManagedPollInterval(
    config['pollInterval'],
  );

  return {
    token,
    baseUrl,
    accountId,
    pollInterval,
    pollIntervalRewritten: rewritten,
  };
}

function readContextToken(
  tokens: Record<string, string>,
  userId: string,
): string | undefined {
  return Object.hasOwn(tokens, userId) ? tokens[userId] : undefined;
}

function cloneContextTokens(
  tokens: Record<string, string>,
): Record<string, string> {
  const copy: Record<string, string> = {};
  for (const key of Object.keys(tokens)) {
    Object.defineProperty(copy, key, {
      value: tokens[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

function setContextToken(
  tokens: Record<string, string>,
  userId: string,
  token: string,
): void {
  delete tokens[userId];
  Object.defineProperty(tokens, userId, {
    value: token,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const keys = Object.keys(tokens);
  while (keys.length > CONTEXT_TOKEN_LIMIT) {
    const oldest = keys.shift()!;
    delete tokens[oldest];
  }
}

function extractMessageId(msg: WeixinMessage): string | undefined {
  if (
    typeof msg.message_id === 'number' &&
    Number.isSafeInteger(msg.message_id) &&
    msg.message_id > 0
  ) {
    return String(msg.message_id);
  }
  const raw = msg.message_id as unknown;
  if (
    typeof raw === 'string' &&
    raw.trim().length > 0 &&
    !/[\r\n\0]/.test(raw)
  ) {
    return raw.trim();
  }
  return undefined;
}

function eventIdOfMessage(msg: WeixinMessage | undefined): string | undefined {
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.message_type !== MessageType.USER) return undefined;
  const id = extractMessageId(msg);
  return id ? `weixin:${id}` : undefined;
}

function resolveBatchStartIndex(
  msgs: readonly WeixinMessage[],
  batchProgress: ManagedWeixinBatchProgress | undefined,
  currentCursor: string,
): number {
  if (!batchProgress || batchProgress.cursor !== currentCursor) return 0;
  if (
    batchProgress.anchorIndex < msgs.length &&
    eventIdOfMessage(msgs[batchProgress.anchorIndex]) ===
      batchProgress.anchorEventId
  ) {
    // Re-examine everything after the anchor instead of jumping straight to
    // `offset`: if non-user items after the anchor (such as bot echoes) changed
    // position on replay, the old offset could skip an unprocessed message.
    // Already staged/settled messages re-dedupe via pending/recent.
    return batchProgress.anchorIndex + 1;
  }
  for (let i = 0; i < msgs.length; i++) {
    if (eventIdOfMessage(msgs[i]) === batchProgress.anchorEventId) {
      return i + 1;
    }
  }
  return 0;
}

export class ManagedWeixinAdapter {
  readonly settings: WeixinSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly store: ManagedWeixinStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedWeixinAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private readonly driver: ManagedChannelDriver<
    ManagedWeixinPendingEvent,
    ManagedWeixinOutboundSegment
  >;
  private state?: ManagedWeixinState;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private sessionExpired = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private loggedNoClaimSlot = false;
  private loggedSessionExpired = false;
  private loggedPollPersistFailure = false;
  private loggedNoContextToken = false;

  constructor(options: ManagedWeixinAdapterOptions) {
    this.settings =
      options.settings ??
      weixinSettings(options.config, options.deps.loadAccount);
    this.policy = resolveManagedPrivatePolicy(
      'weixin',
      options.config,
      'Weixin',
    );
    this.store = new ManagedWeixinStateStore(
      options.name,
      options.cwd,
      this.settings.accountId,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed Weixin pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MANAGED_MIN_POLL_INTERVAL}, ${MANAGED_MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    this.pollLoop = options.pollLoop ?? true;
    this.driver = new ManagedChannelDriver({
      label: 'Weixin',
      controlPlane: this.controlPlane,
      policy: this.policy,
      log: this.log,
      isRunning: () => this.running,
      persist: () => this.persist(),
      recentLimit: RECENT_LIMIT,
      claimBatchSize: 1,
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
      throw new Error('Managed Weixin adapter is already connected.');
    }
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory.
        // Stop, and stop persisting: an in-flight tick must not rewrite the
        // file the new owner now holds.
        this.ownershipLost = true;
        this.log(
          'Managed Weixin state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'Weixin state is owned by another process; managed adapter not started.',
      );
    }
    try {
      this.state = this.store.load() ?? {
        version: 1,
        generation: 1,
        contextTokens: {},
        pending: [],
        outbound: [],
        recent: [],
      };
      this.driver.rearmStallIfHeld(this.state);
      this.persist();
      this.abort = new AbortController();
      this.running = true;
      this.sessionExpired = false;
      this.loggedNoClaimSlot = false;
      this.loggedSessionExpired = false;
      this.loggedPollPersistFailure = false;
      this.loggedNoContextToken = false;
      this.driver.resetSessionState();
      await this.driver.ensureRegistered(
        'weixin',
        this.settings.accountId,
        this.state.generation,
      );
      await this.driver.reportOrphanedOutbound(this.state);
      if (!this.running || this.ownershipLost) {
        throw new Error('Managed Weixin adapter stopped during connection.');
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

  /** One full managed cycle: register -> pending -> orphans -> inbound poll -> outbox. */
  async tick(): Promise<void> {
    await this.driver.ensureRegistered(
      'weixin',
      this.settings.accountId,
      this.state!.generation,
    );
    await this.driver.resubmitPending(this.state);
    await this.driver.reportOrphanedOutbound(this.state);
    const staged = await this.pollInbound();
    if (staged > 0) {
      await this.driver.resubmitPending(this.state);
    }
    await this.pullOutbox();
  }

  private async pollInbound(): Promise<number> {
    const state = this.state;
    if (
      !state ||
      !this.running ||
      this.ownershipLost ||
      this.driver.registeredGeneration !== state.generation ||
      this.driver.instanceStalled
    ) {
      return 0;
    }
    if (state.pending.length >= MANAGED_WEIXIN_PENDING_LIMIT) {
      if (!this.loggedNoClaimSlot) {
        this.loggedNoClaimSlot = true;
        this.log(
          'Managed Weixin pending queue is full; polling is paused until slots free up (cursor preserved).',
        );
      }
      return 0;
    }
    this.loggedNoClaimSlot = false;

    let resp: GetUpdatesResp;
    const currentCursor = state.cursor ?? '';
    try {
      resp = await this.deps.getUpdates(currentCursor, this.abort?.signal);
    } catch (error) {
      if (this.abort?.signal.aborted || !this.running || this.ownershipLost) {
        return 0;
      }
      if (
        error instanceof WeixinApiError &&
        isWeixinSessionExpiredResponse(error)
      ) {
        this.markSessionExpired();
        return 0;
      }
      const detail =
        error instanceof WeixinApiError
          ? `HTTP ${error.status}, ret=${String(error.ret)}, errcode=${String(error.errcode)}`
          : sanitizeLogText(
              error instanceof Error ? error.message : String(error),
              160,
            );
      this.log(
        `Managed Weixin getUpdates failed (${detail}); cursor preserved.`,
      );
      return 0;
    }

    if (!this.running || this.ownershipLost) return 0;
    if (!resp || typeof resp !== 'object' || Array.isArray(resp)) {
      this.log(
        'Managed Weixin getUpdates returned a malformed payload; cursor preserved.',
      );
      return 0;
    }
    if (isWeixinSessionExpiredResponse(resp)) {
      this.markSessionExpired();
      return 0;
    }
    if (
      (resp.ret !== undefined && resp.ret !== 0) ||
      (resp.errcode !== undefined && resp.errcode !== 0)
    ) {
      this.log(
        `Managed Weixin getUpdates returned error ret=${String(resp.ret)} errcode=${String(resp.errcode)}; cursor preserved.`,
      );
      return 0;
    }
    const timedOutLocally =
      (resp as Record<symbol, unknown>)[WEIXIN_POLL_TIMED_OUT] === true;
    if (timedOutLocally) {
      // A client-side poll timeout yields a synthesized empty response; never
      // treat it as a server-confirmed healthy session or empty batch (doing so
      // would prematurely clear sessionExpired or an in-progress batchProgress).
      return 0;
    }
    this.sessionExpired = false;
    this.loggedSessionExpired = false;

    const previousPending = state.pending;
    const previousRecent = state.recent;
    const previousContextTokens = cloneContextTokens(state.contextTokens);
    const previousCursor = state.cursor;
    const previousBatchProgress = state.batchProgress;

    const nextPending = [...state.pending];
    let nextRecent = [...state.recent];
    const nextContextTokens = cloneContextTokens(state.contextTokens);
    let nextCursor = state.cursor;
    let nextBatchProgress = state.batchProgress;

    let staged = 0;
    let stateChanged = false;
    let batchExhaustedCapacity = false;
    const msgs = Array.isArray(resp.msgs) ? resp.msgs : [];
    if (
      msgs.length === 0 &&
      state.batchProgress !== undefined &&
      state.batchProgress.cursor === currentCursor
    ) {
      // A healthy empty page cannot prove an in-progress batch checkpoint is
      // stale: keep both the cursor and checkpoint so clearing it would not
      // restart at index 0 and replay evicted recent ids if the server resumes
      // the backlog later.
      return 0;
    }
    const startIndex = resolveBatchStartIndex(
      msgs,
      state.batchProgress,
      currentCursor,
    );
    let lastAnchor: { index: number; eventId: string } | undefined;
    if (startIndex > 0) {
      const priorEventId = eventIdOfMessage(msgs[startIndex - 1]);
      if (priorEventId) {
        lastAnchor = { index: startIndex - 1, eventId: priorEventId };
      } else if (
        state.batchProgress &&
        state.batchProgress.anchorIndex < startIndex &&
        eventIdOfMessage(msgs[state.batchProgress.anchorIndex]) ===
          state.batchProgress.anchorEventId
      ) {
        lastAnchor = {
          index: state.batchProgress.anchorIndex,
          eventId: state.batchProgress.anchorEventId,
        };
      }
    }

    for (let i = startIndex; i < msgs.length; i++) {
      const msg = msgs[i];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.message_type !== MessageType.USER) continue;

      const fromUserId =
        typeof msg.from_user_id === 'string' ? msg.from_user_id.trim() : '';
      if (!fromUserId) {
        this.log(
          'Managed Weixin inbound message is missing from_user_id; skipped.',
        );
        continue;
      }

      const messageId = extractMessageId(msg);
      const eventId = messageId ? `weixin:${messageId}` : undefined;

      // Evaluate the sender policy before touching contextTokens so disallowed
      // senders cannot evict allowed users from the bounded cache.
      if (!isManagedSenderAllowed(this.policy, fromUserId)) {
        if (!eventId || !nextRecent.includes(eventId)) {
          this.log(
            `Managed Weixin sender ${sanitizeLogText(fromUserId, 120)} is not allowed; message skipped.`,
          );
          if (eventId) {
            nextRecent = [...nextRecent, eventId].slice(-RECENT_LIMIT);
            stateChanged = true;
          }
        }
        if (eventId) lastAnchor = { index: i, eventId };
        continue;
      }

      const incomingToken =
        typeof msg.context_token === 'string' ? msg.context_token.trim() : '';

      if (!messageId || !eventId) {
        this.log(
          `Managed Weixin message from ${sanitizeLogText(fromUserId, 120)} is missing a valid message_id; skipped.`,
        );
        continue;
      }

      if (
        nextRecent.includes(eventId) ||
        nextPending.some((entry) => entry.eventId === eventId)
      ) {
        lastAnchor = { index: i, eventId };
        continue;
      }

      const rawText = extractWeixinInboundText(msg).trim();
      if (!rawText) {
        if (incomingToken) {
          setContextToken(nextContextTokens, fromUserId, incomingToken);
        }
        this.log(
          `Managed Weixin message ${sanitizeLogText(messageId, 120)} has no text content; skipped.`,
        );
        nextRecent = [...nextRecent, eventId].slice(-RECENT_LIMIT);
        lastAnchor = { index: i, eventId };
        stateChanged = true;
        continue;
      }

      const effectiveContextToken =
        incomingToken || readContextToken(nextContextTokens, fromUserId);
      if (!effectiveContextToken) {
        if (!this.loggedNoContextToken) {
          this.loggedNoContextToken = true;
          this.log(
            `Managed Weixin message ${sanitizeLogText(messageId, 120)} has no context_token and none cached for user ${sanitizeLogText(fromUserId, 120)}; skipped.`,
          );
        }
        nextRecent = [...nextRecent, eventId].slice(-RECENT_LIMIT);
        lastAnchor = { index: i, eventId };
        stateChanged = true;
        continue;
      }

      if (nextPending.length >= MANAGED_WEIXIN_PENDING_LIMIT) {
        // Leave the cursor unchanged and persist an O(1) intra-batch checkpoint
        // so batches larger than PENDING_LIMIT + RECENT_LIMIT (288) drain
        // monotonically without replaying evicted recent entries.
        batchExhaustedCapacity = true;
        if (lastAnchor && i >= 1 && lastAnchor.index < i) {
          nextBatchProgress = {
            cursor: currentCursor,
            offset: i,
            anchorIndex: lastAnchor.index,
            anchorEventId: lastAnchor.eventId,
          };
          stateChanged = true;
        }
        if (!this.loggedNoClaimSlot) {
          this.loggedNoClaimSlot = true;
          this.log(
            'Managed Weixin pending queue reached capacity mid-batch; cursor preserved for remaining messages.',
          );
        }
        break;
      }

      setContextToken(nextContextTokens, fromUserId, effectiveContextToken);

      const event: ManagedInboundEvent = {
        accountGeneration: state.generation,
        platformEventId: eventId,
        semanticRevision: 1,
        scope: {
          kind: 'chat_thread',
          senderId: null,
          chatId: fromUserId,
          threadId: fromUserId,
        },
        senderId: fromUserId,
        chatId: fromUserId,
        threadId: fromUserId,
        subject: null,
        text: fitInboundText(rawText),
        attachments: [],
        replyContext: {
          toUserId: fromUserId,
          contextToken: effectiveContextToken,
        } satisfies WeixinReplyContext,
      };
      nextPending.push({ eventId, event });
      lastAnchor = { index: i, eventId };
      staged += 1;
      stateChanged = true;
      this.loggedNoContextToken = false;
    }

    if (!batchExhaustedCapacity) {
      if (nextBatchProgress !== undefined) {
        nextBatchProgress = undefined;
        stateChanged = true;
      }
      if (
        typeof resp.get_updates_buf === 'string' &&
        resp.get_updates_buf.length > 0 &&
        resp.get_updates_buf !== state.cursor
      ) {
        nextCursor = resp.get_updates_buf;
        stateChanged = true;
      }
    }

    if (!stateChanged) return 0;

    state.pending = nextPending;
    state.recent = nextRecent;
    state.contextTokens = nextContextTokens;
    state.cursor = nextCursor;
    state.batchProgress = nextBatchProgress;
    try {
      this.persist();
      this.loggedPollPersistFailure = false;
    } catch (error) {
      // Atomic rollback: restore pending, recent, contextTokens, cursor, and
      // batchProgress so the next tick re-polls from the previous checkpoint
      // without losing events.
      state.pending = previousPending;
      state.recent = previousRecent;
      state.contextTokens = previousContextTokens;
      state.cursor = previousCursor;
      state.batchProgress = previousBatchProgress;
      if (!this.loggedPollPersistFailure) {
        this.loggedPollPersistFailure = true;
        this.log(
          `Managed Weixin could not persist polled inbound batch: ${managedPersistErrorText(error)}; cursor rolled back for retry.`,
        );
      }
      return 0;
    }

    return staged;
  }

  private async pullOutbox(): Promise<void> {
    const state = this.state;
    if (!state) return;
    const canClaim = () =>
      this.running &&
      !this.ownershipLost &&
      !this.sessionExpired &&
      this.driver.registeredGeneration === state.generation;
    for (
      let pass = 0;
      pass < WEIXIN_CLAIM_PASSES_PER_TICK && canClaim();
      pass++
    ) {
      let lastOutcome: 'accepted' | 'rejected' | 'unknown' | undefined;
      let lastSegmentReceiptReported = false;
      const claimed = await this.driver.pullOutbox<
        { readonly toUserId: string; readonly contextToken: string },
        { readonly messageId: string }
      >(state, {
        canClaim,
        canSendSegment: () => !this.sessionExpired,
        onDeliveryRejected: () => {
          lastOutcome = 'rejected';
        },
        resolveTarget: (delivery) => {
          const context =
            delivery.replyContext as Partial<WeixinReplyContext> | null;
          const toUserId =
            typeof context?.toUserId === 'string'
              ? context.toUserId.trim()
              : '';
          if (!toUserId || !isManagedSenderAllowed(this.policy, toUserId)) {
            return { ok: false };
          }
          const latestToken = readContextToken(state.contextTokens, toUserId);
          const snapshotToken =
            typeof context?.contextToken === 'string'
              ? context.contextToken.trim()
              : '';
          const contextToken = latestToken || snapshotToken;
          if (!contextToken) {
            return { ok: false };
          }
          return { ok: true, target: { toUserId, contextToken } };
        },
        prepareSegment: () => ({ messageId: randomUUID() }),
        sendSegment: async (_delivery, segment, target, prepared) => {
          try {
            await this.deps.sendMessage(
              target.toUserId,
              segment.text,
              prepared.messageId,
              target.contextToken,
            );
            return {
              outcome: 'accepted',
              ordinal: segment.ordinal,
              providerMessageId: prepared.messageId,
              acceptedAt: (this.deps.now ?? Date.now)(),
            };
          } catch (error) {
            const failure = error as WeixinSendFailure;
            if (failure.sessionExpired) {
              this.markSessionExpired();
            }
            return failure.definitive
              ? { outcome: 'rejected' }
              : { outcome: 'unknown' };
          }
        },
        onSegmentOutcome: (_delivery, _segment, outcome) => {
          lastOutcome = outcome.outcome;
          lastSegmentReceiptReported = false;
        },
        onSegmentReported: () => {
          lastSegmentReceiptReported = true;
        },
      });
      if (claimed === 0 || this.sessionExpired) return;
      if (lastOutcome !== undefined && lastOutcome !== 'accepted') return;
      if (!lastSegmentReceiptReported) return;
    }
  }

  private markSessionExpired(): void {
    this.sessionExpired = true;
    if (!this.loggedSessionExpired) {
      this.loggedSessionExpired = true;
      this.log(
        'Managed Weixin session expired (errcode -14); pausing outbound claims until session recovers. Run "qwen channel configure-weixin" to re-authenticate. Cursor is preserved.',
      );
    }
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
