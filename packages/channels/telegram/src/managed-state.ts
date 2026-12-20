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

// The managed Telegram adapter's own locked state: pending holds full inbound
// events staged alongside lastUpdateId so polling advances only after atomic
// persistence succeeds, and outbound tracks sent-but-unreceipted segments.
// Every claim persists before its side effect so a restart replays the same
// event or reports the same segment unknown, never a second input and never a
// second send.

export const MANAGED_TELEGRAM_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const RECENT_LIMIT = MANAGED_RECENT_LIMIT;

export interface ManagedTelegramPendingEvent {
  eventId: string;
  event: ManagedInboundEvent;
  inputId?: string;
  /**
   * Set while the instance-scoped stall holds this claim: the stall flag is
   * in-memory, so the marker is what re-arms it after a restart, and the claim
   * itself never drops while it is set.
   */
  held?: boolean;
}

export interface ManagedTelegramOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  receipt?: ManagedReceipt;
}

export interface ManagedTelegramUpdateCursor {
  lastUpdateId: number;
  lastUpdateExpiresAt: number;
}

export interface ManagedTelegramState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  lastUpdateId?: number;
  lastUpdateExpiresAt?: number;
  pending: ManagedTelegramPendingEvent[];
  outbound: ManagedTelegramOutboundSegment[];
  recent: string[];
}

/**
 * Fail closed on any missing or malformed required field so the store refuses
 * the file for repair rather than loading a partial claim whose re-drive would
 * drop or reject silently. `held` must be boolean when present because the
 * stall re-arm checks truthiness while lift/probe require `=== true`.
 */
export function validManagedTelegramState(
  value: unknown,
): value is ManagedTelegramState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = value as ManagedTelegramState;
  const validCursor =
    (state.lastUpdateId === undefined &&
      state.lastUpdateExpiresAt === undefined) ||
    (typeof state.lastUpdateId === 'number' &&
      Number.isSafeInteger(state.lastUpdateId) &&
      state.lastUpdateId >= 0 &&
      typeof state.lastUpdateExpiresAt === 'number' &&
      Number.isSafeInteger(state.lastUpdateExpiresAt) &&
      state.lastUpdateExpiresAt >= 0);
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    validCursor &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_TELEGRAM_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        typeof entry.eventId === 'string' &&
        entry.eventId.length > 0 &&
        !!entry.event &&
        typeof entry.event === 'object' &&
        !Array.isArray(entry.event) &&
        entry.event.platformEventId === entry.eventId &&
        typeof entry.event.text === 'string' &&
        (entry.event.subject === null ||
          typeof entry.event.subject === 'string') &&
        typeof entry.event.senderId === 'string' &&
        entry.event.senderId.length > 0 &&
        typeof entry.event.chatId === 'string' &&
        entry.event.chatId.length > 0 &&
        typeof entry.event.threadId === 'string' &&
        entry.event.threadId.length > 0 &&
        Number.isSafeInteger(entry.event.accountGeneration) &&
        entry.event.accountGeneration >= 1 &&
        entry.event.semanticRevision === 1 &&
        !!entry.event.scope &&
        typeof entry.event.scope === 'object' &&
        entry.event.scope.kind === 'chat_thread' &&
        entry.event.scope.senderId === null &&
        typeof entry.event.scope.chatId === 'string' &&
        entry.event.scope.chatId.length > 0 &&
        typeof entry.event.scope.threadId === 'string' &&
        entry.event.scope.threadId.length > 0 &&
        Array.isArray(entry.event.attachments) &&
        !!entry.event.replyContext &&
        typeof entry.event.replyContext === 'object' &&
        !Array.isArray(entry.event.replyContext) &&
        typeof (entry.event.replyContext as { chatId?: unknown }).chatId ===
          'string' &&
        (entry.event.replyContext as { chatId: string }).chatId.length > 0 &&
        typeof (entry.event.replyContext as { senderId?: unknown }).senderId ===
          'string' &&
        (entry.event.replyContext as { senderId: string }).senderId.length >
          0 &&
        typeof (entry.event.replyContext as { botId?: unknown }).botId ===
          'string' &&
        (entry.event.replyContext as { botId: string }).botId.length > 0 &&
        (entry.inputId === undefined || typeof entry.inputId === 'string') &&
        (entry.held === undefined || typeof entry.held === 'boolean'),
    ) &&
    Array.isArray(state.outbound) &&
    state.outbound.length <= MANAGED_OUTBOUND_LIMIT &&
    state.outbound.every(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        typeof entry.deliveryId === 'string' &&
        entry.deliveryId.length > 0 &&
        Number.isSafeInteger(entry.ordinal) &&
        entry.ordinal >= 0 &&
        typeof entry.messageId === 'string' &&
        entry.messageId.length > 0 &&
        validManagedReceipt(entry.receipt),
    ) &&
    Array.isArray(state.recent) &&
    state.recent.length <= RECENT_LIMIT &&
    state.recent.every((entry) => typeof entry === 'string')
  );
}

export class ManagedTelegramStateStore extends ManagedLedgerStore<ManagedTelegramState> {
  // The entry lock serializes concurrent managed instances of the same Telegram
  // bot within a workspace even across destinations. botIdentityKey is a
  // non-secret bot ID (or truncated SHA-256 fallback), never the raw token.
  constructor(
    name: string,
    cwd: string,
    botIdentityKey: string,
    identityKey = '',
  ) {
    super({
      directory: managedChannelEntryDir(cwd, 'telegram', [
        name,
        botIdentityKey,
      ]),
      identityKey,
      label: 'Telegram',
      validate: validManagedTelegramState,
    });
  }

  /**
   * Scan every registration ledger beneath this entry lock for the freshest
   * unexpired Telegram update cursor. Telegram's `getUpdates` queue belongs to
   * the bot rather than the control-plane registration, so adopting the
   * entry's cursor prevents a registration switch (e.g. a new `--channel-id`)
   * from re-consuming an unconfirmed update while keeping `pending` and
   * `outbound` ledgers strictly isolated per registration.
   */
  entryUpdateCursor(now: number): {
    cursor?: ManagedTelegramUpdateCursor;
    skipped: string[];
  } {
    let best: ManagedTelegramUpdateCursor | undefined;
    const { skipped } = this.scanSiblingLedgers((parsed) => {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      const record = parsed as {
        lastUpdateId?: unknown;
        lastUpdateExpiresAt?: unknown;
      };
      if (
        typeof record.lastUpdateId !== 'number' ||
        !Number.isSafeInteger(record.lastUpdateId) ||
        record.lastUpdateId < 0 ||
        typeof record.lastUpdateExpiresAt !== 'number' ||
        !Number.isSafeInteger(record.lastUpdateExpiresAt) ||
        record.lastUpdateExpiresAt < 0
      ) {
        return;
      }
      if (now >= record.lastUpdateExpiresAt) {
        return;
      }
      if (
        !best ||
        record.lastUpdateExpiresAt > best.lastUpdateExpiresAt ||
        (record.lastUpdateExpiresAt === best.lastUpdateExpiresAt &&
          record.lastUpdateId > best.lastUpdateId)
      ) {
        best = {
          lastUpdateId: record.lastUpdateId,
          lastUpdateExpiresAt: record.lastUpdateExpiresAt,
        };
      }
    });
    return { cursor: best, skipped };
  }
}
