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
  ManagedReceipt,
  ManagedInboundEvent,
} from '@qwen-code/channel-base';

export type { ManagedReceipt };

// The managed WeCom adapter's own locked state, mirroring the DingTalk reference
// ledger: pending holds the full inbound events because the SDK pushes each frame
// once and never redelivers it; outbound is the sent-but-unreceipted segment ledger.
// Every claim persists before its side effect, so a restart replays the same event or
// reports the same segment unknown, never a second input and never a second send.
// There is no webhook cache — a reply is addressed by chatid over the live socket.

export const MANAGED_WECOM_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const RECENT_LIMIT = MANAGED_RECENT_LIMIT;

export interface ManagedWecomPendingEvent {
  eventId: string;
  /**
   * The full admission, persisted because the provider pushes the frame once and
   * never redelivers it: after a restart the claim re-drives this exact event, never
   * a rebuilt one.
   */
  event: ManagedInboundEvent;
  inputId?: string;
  /**
   * Set while the instance-scoped stall holds this claim: the stall flag is
   * in-memory, so the marker is what re-arms it after a restart, and the claim itself
   * never drops while it is set.
   */
  held?: boolean;
}

export interface ManagedWecomOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  /**
   * Set once the send resolved. A crash before the control plane's own answer
   * replays this receipt idempotently — never a uniform unknown — so a delivery the
   * server already settled still converges.
   */
  receipt?: ManagedReceipt;
}

export interface ManagedWecomState {
  version: 1;
  generation: number;
  /**
   * Consecutive instance-scoped refusal verdicts. Persisted so a restart resumes the
   * episode instead of paying the first-occurrence sacrifice again: only the held
   * claim's own fresh admission proves the binding answers again and resets it.
   */
  instanceRefusals?: number;
  pending: ManagedWecomPendingEvent[];
  outbound: ManagedWecomOutboundSegment[];
  recent: string[];
}

export function validManagedWecomState(
  value: unknown,
): value is ManagedWecomState {
  if (!value || typeof value !== 'object') return false;
  const state = value as ManagedWecomState;
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_WECOM_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        entry &&
        typeof entry.eventId === 'string' &&
        entry.eventId.length > 0 &&
        !!entry.event &&
        typeof entry.event === 'object' &&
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
        entry.event.scope.kind === 'chat_thread' &&
        entry.event.scope.senderId === null &&
        typeof entry.event.scope.chatId === 'string' &&
        entry.event.scope.chatId.length > 0 &&
        typeof entry.event.scope.threadId === 'string' &&
        entry.event.scope.threadId.length > 0 &&
        Array.isArray(entry.event.attachments) &&
        !!entry.event.replyContext &&
        typeof entry.event.replyContext === 'object' &&
        typeof (entry.event.replyContext as { chatId?: unknown }).chatId ===
          'string' &&
        (entry.event.replyContext as { chatId: string }).chatId.length > 0 &&
        typeof (entry.event.replyContext as { senderId?: unknown }).senderId ===
          'string' &&
        (entry.event.replyContext as { senderId: string }).senderId.length >
          0 &&
        (entry.inputId === undefined || typeof entry.inputId === 'string') &&
        (entry.held === undefined || typeof entry.held === 'boolean'),
    ) &&
    Array.isArray(state.outbound) &&
    state.outbound.length <= MANAGED_OUTBOUND_LIMIT &&
    state.outbound.every(
      (entry) =>
        entry &&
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

export class ManagedWecomStateStore extends ManagedLedgerStore<ManagedWecomState> {
  constructor(name: string, cwd: string, botId: string, identityKey = '') {
    super({
      directory: managedChannelEntryDir(cwd, 'wecom', [name, botId]),
      identityKey,
      label: 'WeCom',
      validate: validManagedWecomState,
    });
  }
}
