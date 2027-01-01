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
import {
  DWS_MAX_SELF_SENDER_IDS,
  hasDwsControlCharacters,
} from './dws-protocol.js';

export type { ManagedReceipt };

export const MANAGED_DWS_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const RECENT_LIMIT = MANAGED_RECENT_LIMIT;

/** What a DWS managed reply needs, committed with the input and echoed by the outbox. */
export interface DwsReplyContext {
  conversationId: string;
  senderId: string;
  accountId: string;
  replyMessageId?: string;
}

export interface ManagedDwsPendingEvent {
  eventId: string;
  /**
   * Full inbound admission persisted before returning from the DWS event
   * stream handler so a restart re-drives this exact event rather than losing
   * it or rebuilding a divergent copy.
   */
  event: ManagedInboundEvent;
  inputId?: string;
  /**
   * Set while the instance-scoped stall holds this claim so a restart re-arms
   * the stall and probes this claim before dropping new events.
   */
  held?: boolean;
}

export interface ManagedDwsOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  receipt?: ManagedReceipt;
}

export interface ManagedDwsState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  selfSenderIds?: string[];
  pending: ManagedDwsPendingEvent[];
  outbound: ManagedDwsOutboundSegment[];
  recent: string[];
}

function validReplyContext(value: unknown): value is DwsReplyContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rc = value as Partial<DwsReplyContext>;
  return (
    typeof rc.conversationId === 'string' &&
    rc.conversationId.length > 0 &&
    typeof rc.senderId === 'string' &&
    rc.senderId.length > 0 &&
    typeof rc.accountId === 'string' &&
    rc.accountId.length > 0 &&
    (rc.replyMessageId === undefined ||
      (typeof rc.replyMessageId === 'string' && rc.replyMessageId.length > 0))
  );
}

/**
 * Fail closed on any missing or malformed required field so a corrupted or
 * partial ledger is refused for repair rather than silently dropping claims.
 * `held` must be a strict boolean when present.
 */
export function validManagedDwsState(value: unknown): value is ManagedDwsState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = value as ManagedDwsState;
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    (state.selfSenderIds === undefined ||
      (Array.isArray(state.selfSenderIds) &&
        state.selfSenderIds.length <= DWS_MAX_SELF_SENDER_IDS &&
        state.selfSenderIds.every(
          (id) =>
            typeof id === 'string' &&
            id.trim().length > 0 &&
            !hasDwsControlCharacters(id),
        ))) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_DWS_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        !!entry &&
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
        !Array.isArray(entry.event.scope) &&
        entry.event.scope.kind === 'chat_thread' &&
        entry.event.scope.senderId === null &&
        typeof entry.event.scope.chatId === 'string' &&
        entry.event.scope.chatId.length > 0 &&
        typeof entry.event.scope.threadId === 'string' &&
        entry.event.scope.threadId.length > 0 &&
        Array.isArray(entry.event.attachments) &&
        validReplyContext(entry.event.replyContext) &&
        (entry.inputId === undefined || typeof entry.inputId === 'string') &&
        (entry.held === undefined || typeof entry.held === 'boolean'),
    ) &&
    Array.isArray(state.outbound) &&
    state.outbound.length <= MANAGED_OUTBOUND_LIMIT &&
    state.outbound.every(
      (entry) =>
        !!entry &&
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

export class ManagedDwsStateStore extends ManagedLedgerStore<ManagedDwsState> {
  constructor(
    name: string,
    cwd: string,
    profileScope: string,
    identityKey = '',
  ) {
    super({
      directory: managedChannelEntryDir(cwd, 'dws', [name, profileScope]),
      identityKey,
      label: 'DWS',
      validate: validManagedDwsState,
    });
  }
}
