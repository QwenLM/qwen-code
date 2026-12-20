/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_OUTBOUND_LIMIT,
  MANAGED_PENDING_LIMIT,
  MANAGED_RECENT_LIMIT,
  ManagedLedgerStore,
  managedChannelEntryDir,
  validManagedReceipt,
} from '@qwen-code/channel-base';
import type {
  ManagedInboundEvent,
  ManagedReceipt,
} from '@qwen-code/channel-base';

export type { ManagedReceipt };

// The managed Weixin adapter's own locked state: cursor holds the persisted
// iLink `get_updates_buf` (never Legacy `cursor.txt`); contextTokens caches the
// newest `context_token` per `from_user_id` (never Legacy's in-memory Map);
// pending holds full inbound events committed atomically alongside the cursor;
// outbound is the sent-but-unreceipted segment ledger.

export const MANAGED_WEIXIN_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const RECENT_LIMIT = MANAGED_RECENT_LIMIT;
export const CONTEXT_TOKEN_LIMIT = 256;

export interface ManagedWeixinPendingEvent {
  eventId: string;
  event: ManagedInboundEvent;
  inputId?: string;
  held?: boolean;
}

export interface ManagedWeixinOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  receipt?: ManagedReceipt;
}

/**
 * Bounded O(1) intra-batch checkpoint saved when a single `getupdates` batch
 * hits `MANAGED_WEIXIN_PENDING_LIMIT` before the cursor can advance. Allows
 * batches larger than `PENDING_LIMIT + RECENT_LIMIT` (288) to drain without
 * replaying evicted `recent` items or livelocking.
 */
export interface ManagedWeixinBatchProgress {
  cursor: string;
  offset: number;
  anchorIndex: number;
  anchorEventId: string;
}

export interface ManagedWeixinState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  cursor?: string;
  batchProgress?: ManagedWeixinBatchProgress;
  /** Newest `context_token` per `from_user_id`, in least-recently-seen order. */
  contextTokens: Record<string, string>;
  pending: ManagedWeixinPendingEvent[];
  outbound: ManagedWeixinOutboundSegment[];
  recent: string[];
}

function validPendingEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const candidate = entry as ManagedWeixinPendingEvent;
  if (
    typeof candidate.eventId !== 'string' ||
    candidate.eventId.length === 0 ||
    !candidate.event ||
    typeof candidate.event !== 'object' ||
    Array.isArray(candidate.event)
  ) {
    return false;
  }
  const ev = candidate.event;
  const replyContext = ev.replyContext as {
    toUserId?: unknown;
    contextToken?: unknown;
  } | null;
  return (
    ev.platformEventId === candidate.eventId &&
    typeof ev.text === 'string' &&
    (ev.subject === null || typeof ev.subject === 'string') &&
    typeof ev.senderId === 'string' &&
    ev.senderId.length > 0 &&
    typeof ev.chatId === 'string' &&
    ev.chatId.length > 0 &&
    typeof ev.threadId === 'string' &&
    ev.threadId.length > 0 &&
    Number.isSafeInteger(ev.accountGeneration) &&
    ev.accountGeneration >= 1 &&
    ev.semanticRevision === 1 &&
    !!ev.scope &&
    typeof ev.scope === 'object' &&
    !Array.isArray(ev.scope) &&
    ev.scope.kind === 'chat_thread' &&
    ev.scope.senderId === null &&
    typeof ev.scope.chatId === 'string' &&
    ev.scope.chatId.length > 0 &&
    typeof ev.scope.threadId === 'string' &&
    ev.scope.threadId.length > 0 &&
    Array.isArray(ev.attachments) &&
    !!replyContext &&
    typeof replyContext === 'object' &&
    !Array.isArray(replyContext) &&
    typeof replyContext.toUserId === 'string' &&
    replyContext.toUserId.length > 0 &&
    typeof replyContext.contextToken === 'string' &&
    replyContext.contextToken.length > 0 &&
    (candidate.inputId === undefined ||
      typeof candidate.inputId === 'string') &&
    (candidate.held === undefined || typeof candidate.held === 'boolean')
  );
}

function validBatchProgress(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const bp = value as ManagedWeixinBatchProgress;
  return (
    typeof bp.cursor === 'string' &&
    Number.isSafeInteger(bp.offset) &&
    bp.offset >= 1 &&
    Number.isSafeInteger(bp.anchorIndex) &&
    bp.anchorIndex >= 0 &&
    bp.anchorIndex < bp.offset &&
    typeof bp.anchorEventId === 'string' &&
    bp.anchorEventId.length > 0
  );
}

/**
 * Fail closed on any missing or malformed field so the store refuses corrupt
 * ledgers for repair instead of silently dropping claims or replaying invalid
 * state. `held` must be strictly boolean when present.
 */
export function validManagedWeixinState(
  value: unknown,
): value is ManagedWeixinState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = value as ManagedWeixinState;
  if (
    state.version !== 1 ||
    !Number.isSafeInteger(state.generation) ||
    state.generation < 1 ||
    (state.instanceRefusals !== undefined &&
      (!Number.isSafeInteger(state.instanceRefusals) ||
        state.instanceRefusals < 0)) ||
    (state.cursor !== undefined && typeof state.cursor !== 'string') ||
    !validBatchProgress(state.batchProgress) ||
    !state.contextTokens ||
    typeof state.contextTokens !== 'object' ||
    Array.isArray(state.contextTokens) ||
    !Array.isArray(state.pending) ||
    state.pending.length > MANAGED_WEIXIN_PENDING_LIMIT ||
    !Array.isArray(state.outbound) ||
    state.outbound.length > MANAGED_OUTBOUND_LIMIT ||
    !Array.isArray(state.recent) ||
    state.recent.length > RECENT_LIMIT
  ) {
    return false;
  }

  const contextTokenEntries = Object.entries(state.contextTokens);
  if (contextTokenEntries.length > CONTEXT_TOKEN_LIMIT) return false;
  for (const [key, entry] of contextTokenEntries) {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      typeof entry !== 'string' ||
      entry.length === 0
    ) {
      return false;
    }
  }

  for (let i = 0; i < state.pending.length; i++) {
    if (!validPendingEntry(state.pending[i])) return false;
  }

  for (let i = 0; i < state.outbound.length; i++) {
    const entry = state.outbound[i];
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      typeof entry.deliveryId !== 'string' ||
      entry.deliveryId.length === 0 ||
      !Number.isSafeInteger(entry.ordinal) ||
      entry.ordinal < 0 ||
      typeof entry.messageId !== 'string' ||
      entry.messageId.length === 0 ||
      !validManagedReceipt(entry.receipt)
    ) {
      return false;
    }
  }

  for (let i = 0; i < state.recent.length; i++) {
    if (typeof state.recent[i] !== 'string') return false;
  }

  return true;
}

export class ManagedWeixinStateStore extends ManagedLedgerStore<ManagedWeixinState> {
  // The entry lock serializes concurrent managed instances of the same Weixin
  // account within a workspace even across destinations. The accountId is the
  // stable non-secret userId so credential rotation keeps the same directory
  // and ledger, and the plaintext token never enters the path.
  constructor(name: string, cwd: string, accountId: string, identityKey = '') {
    super({
      directory: managedChannelEntryDir(cwd, 'weixin', [name, accountId]),
      identityKey,
      label: 'Weixin',
      validate: validManagedWeixinState,
    });
  }
}
