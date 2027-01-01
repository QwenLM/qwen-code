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

// The managed Feishu adapter's own locked state: pending holds the full inbound
// events because the SDK WebSocket pushes each event once with no redelivery
// after the handler returns; outbound is the sent-but-unreceipted segment
// ledger. Every claim persists before its side effect, so a restart replays the
// same event or reports the same segment unknown, never a second input and
// never a second send.

export const MANAGED_FEISHU_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const RECENT_LIMIT = MANAGED_RECENT_LIMIT;

export interface ManagedFeishuPendingEvent {
  eventId: string;
  /**
   * The full admission, persisted because Feishu pushes each event once and
   * never redelivers after the WebSocket callback returns: after a restart the
   * claim re-drives this exact event, never a rebuilt one.
   */
  event: ManagedInboundEvent;
  inputId?: string;
  /**
   * Set while the instance-scoped stall holds this claim: the stall flag is
   * in-memory, so the marker is what re-arms it after a restart, and the claim
   * itself never drops while it is set.
   */
  held?: boolean;
}

export interface ManagedFeishuOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  /**
   * Set once the send resolved. A crash before the control plane's own answer
   * replays this receipt idempotently — never a uniform unknown — so a delivery
   * the server already settled still converges.
   */
  receipt?: ManagedReceipt;
}

export interface ManagedFeishuState {
  version: 1;
  generation: number;
  /**
   * Consecutive instance-scoped refusal verdicts. Persisted so a restart
   * resumes the episode instead of paying the first-occurrence sacrifice again:
   * only the held claim's own fresh admission proves the binding answers again
   * and resets it.
   */
  instanceRefusals?: number;
  pending: ManagedFeishuPendingEvent[];
  outbound: ManagedFeishuOutboundSegment[];
  recent: string[];
}

/**
 * Fail closed on any missing required field so the store refuses the file for
 * repair rather than loading a partial claim whose re-drive would drop or
 * reject silently. `held` must be boolean when present because the stall
 * re-arm checks truthiness while lift/probe require `=== true`.
 */
export function validManagedFeishuState(
  value: unknown,
): value is ManagedFeishuState {
  if (!value || typeof value !== 'object') return false;
  const state = value as ManagedFeishuState;
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_FEISHU_PENDING_LIMIT &&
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

export class ManagedFeishuStateStore extends ManagedLedgerStore<ManagedFeishuState> {
  // The entry lock serializes concurrent managed instances of the same Feishu
  // app within a workspace even across destinations. The Legacy Feishu channel
  // keeps no on-disk state and takes no lock, so this lock does not arbitrate
  // against it.
  constructor(name: string, cwd: string, clientId: string, identityKey = '') {
    super({
      directory: managedChannelEntryDir(cwd, 'feishu', [name, clientId]),
      identityKey,
      label: 'Feishu',
      validate: validManagedFeishuState,
    });
  }
}
