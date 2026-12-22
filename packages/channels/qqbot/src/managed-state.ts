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
import { QQ_OPENID_RE } from './qq-protocol.js';

export type { ManagedReceipt };

// The managed QQ adapter's locked on-disk state: pending holds the full inbound
// events because the QQ Gateway WebSocket pushes each event once with no
// redelivery after dispatch; outbound is the sent-but-unreceipted segment
// ledger; replySeq tracks the bounded per-replyMsgId msg_seq counter so
// multi-segment replies never collide on QQ's (msg_id, msg_seq) deduplication
// across segments or restarts.

export const MANAGED_QQ_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const RECENT_LIMIT = MANAGED_RECENT_LIMIT;
export const MANAGED_QQ_REPLY_SEQ_LIMIT = 256;

export interface ManagedQqPendingEvent {
  eventId: string;
  event: ManagedInboundEvent;
  inputId?: string;
  held?: boolean;
}

export interface ManagedQqOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  receipt?: ManagedReceipt;
}

export interface ManagedQqState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  pending: ManagedQqPendingEvent[];
  outbound: ManagedQqOutboundSegment[];
  recent: string[];
  replySeq?: Record<string, number>;
}

function validReplySeq(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MANAGED_QQ_REPLY_SEQ_LIMIT) return false;
  return entries.every(
    ([msgId, seq]) =>
      msgId.length > 0 && Number.isSafeInteger(seq) && (seq as number) >= 1,
  );
}

/**
 * Fail closed on any missing or malformed required field so the store refuses
 * the file for repair rather than loading a partial claim whose re-drive would
 * drop or reject silently. `held` must be strictly boolean when present.
 */
export function validManagedQqState(value: unknown): value is ManagedQqState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = value as ManagedQqState;
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_QQ_PENDING_LIMIT &&
    state.pending.every((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return false;
      }
      const ev = entry.event;
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return false;
      const rc = ev.replyContext as {
        openId?: unknown;
        senderId?: unknown;
        appId?: unknown;
        replyMsgId?: unknown;
      } | null;
      return (
        typeof entry.eventId === 'string' &&
        entry.eventId.length > 0 &&
        ev.platformEventId === entry.eventId &&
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
        ev.scope.kind === 'chat_thread' &&
        ev.scope.senderId === null &&
        typeof ev.scope.chatId === 'string' &&
        ev.scope.chatId.length > 0 &&
        typeof ev.scope.threadId === 'string' &&
        ev.scope.threadId.length > 0 &&
        Array.isArray(ev.attachments) &&
        !!rc &&
        typeof rc === 'object' &&
        !Array.isArray(rc) &&
        typeof rc.openId === 'string' &&
        QQ_OPENID_RE.test(rc.openId) &&
        typeof rc.senderId === 'string' &&
        rc.senderId === rc.openId &&
        rc.senderId === ev.senderId &&
        typeof rc.appId === 'string' &&
        rc.appId.length > 0 &&
        (rc.replyMsgId === undefined ||
          (typeof rc.replyMsgId === 'string' &&
            rc.replyMsgId.trim().length > 0)) &&
        (entry.inputId === undefined || typeof entry.inputId === 'string') &&
        (entry.held === undefined || typeof entry.held === 'boolean')
      );
    }) &&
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
    state.recent.every((entry) => typeof entry === 'string') &&
    validReplySeq(state.replySeq)
  );
}

export class ManagedQqStateStore extends ManagedLedgerStore<ManagedQqState> {
  // Entry directory is keyed by channel name, appId, and sandbox/prod mode —
  // never appSecret or accessToken — so two managed instances of the same QQ
  // app within a workspace serialize on one lock even across destinations.
  constructor(
    name: string,
    cwd: string,
    appId: string,
    sandbox: boolean,
    identityKey = '',
  ) {
    super({
      directory: managedChannelEntryDir(cwd, 'qq', [
        name,
        appId,
        sandbox ? 'sandbox' : 'prod',
      ]),
      identityKey,
      label: 'QQ',
      validate: validManagedQqState,
    });
  }
}
