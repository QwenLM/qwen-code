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

// H5d of #12827: the managed DingTalk adapter's own locked state. pending holds the
// full inbound events because an acked robot message is never redelivered; outbound
// is the sent-but-unreceipted segment ledger; webhooks caches the newest session
// webhook per conversation because a reply may arrive long after the message that
// carried it. Every claim persists before its side effect, so a restart replays the
// same event or reports the same segment unknown, never a second input and never a
// second send.

export const MANAGED_DINGTALK_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const RECENT_LIMIT = MANAGED_RECENT_LIMIT;
export const WEBHOOK_LIMIT = 256;
// H5e: bounded so a burst of deliveries cannot grow every ledger write without
// limit; the least-recently-touched entry is evicted, and an evicted delivery falls
// back to the text path rather than creating a second card.
export const MANAGED_CARD_PROGRESS_LIMIT = 64;

export interface ManagedDingtalkPendingEvent {
  eventId: string;
  /**
   * The full admission, persisted because the provider acks the frame on receipt and
   * never redelivers a SUCCESS-acked one: after a restart the claim re-drives this
   * exact event, never a rebuilt one.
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

export interface ManagedDingtalkOutboundSegment {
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

/**
 * H5e: the durable per-delivery card progress. `body` is the accumulated snapshot
 * the next segment edits onto, so a restart continues the same card instead of
 * creating a second one. `mode: 'text'` records an overflow fallback so later
 * segments stay on the text path; its body is dropped because nothing can render it
 * again (R3-1).
 *
 * `outTrackId` is re-derivable from the deliveryId, but persisting it keeps the
 * handle and the body it names in one atomic write.
 */
export interface ManagedDingtalkCardProgress {
  outTrackId: string;
  body: string;
  mode: 'card' | 'text';
}

export interface ManagedDingtalkState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  pending: ManagedDingtalkPendingEvent[];
  outbound: ManagedDingtalkOutboundSegment[];
  recent: string[];
  /** Newest session webhook per conversation, in least-recently-seen order. */
  webhooks: Record<string, string>;
  /** Absent on a text-only deployment, so its ledger keeps the pre-cards shape. */
  cards?: Record<string, ManagedDingtalkCardProgress>;
}

export function validManagedDingtalkState(
  value: unknown,
): value is ManagedDingtalkState {
  if (!value || typeof value !== 'object') return false;
  const state = value as ManagedDingtalkState;
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_DINGTALK_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        entry &&
        typeof entry.eventId === 'string' &&
        entry.eventId.length > 0 &&
        !!entry.event &&
        typeof entry.event === 'object' &&
        entry.event.platformEventId === entry.eventId &&
        typeof entry.event.text === 'string' &&
        (entry.inputId === undefined || typeof entry.inputId === 'string'),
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
    state.recent.every((entry) => typeof entry === 'string') &&
    !!state.webhooks &&
    typeof state.webhooks === 'object' &&
    !Array.isArray(state.webhooks) &&
    Object.keys(state.webhooks).length <= WEBHOOK_LIMIT &&
    Object.entries(state.webhooks).every(
      ([key, entry]) =>
        typeof key === 'string' &&
        key.length > 0 &&
        typeof entry === 'string' &&
        entry.length > 0,
    ) &&
    (state.cards === undefined ||
      (!!state.cards &&
        typeof state.cards === 'object' &&
        !Array.isArray(state.cards) &&
        Object.keys(state.cards).length <= MANAGED_CARD_PROGRESS_LIMIT &&
        Object.entries(state.cards).every(
          ([key, entry]) =>
            typeof key === 'string' &&
            key.length > 0 &&
            !!entry &&
            typeof entry === 'object' &&
            typeof entry.outTrackId === 'string' &&
            entry.outTrackId.length > 0 &&
            typeof entry.body === 'string' &&
            (entry.mode === 'card' || entry.mode === 'text'),
        )))
  );
}

export class ManagedDingtalkStateStore extends ManagedLedgerStore<ManagedDingtalkState> {
  // Two instances of the same robot app contend for one connection lock even across
  // destinations, or both would run concurrently and duplicate inbound processing.
  // The Legacy DingTalk channel keeps no on-disk state and takes no lock, so this
  // lock does not arbitrate against it.
  constructor(name: string, cwd: string, clientId: string, identityKey = '') {
    super({
      directory: managedChannelEntryDir(cwd, 'dingtalk', [name, clientId]),
      identityKey,
      label: 'DingTalk',
      validate: validManagedDingtalkState,
    });
  }

  strandedLegacyLedger():
    | { path: string; pending: number; outbound: number; readable: boolean }
    | undefined {
    const raw = this.readStrandedLegacy();
    if (!raw) return undefined;
    if (!raw.readable) {
      return { path: raw.path, pending: 0, outbound: 0, readable: false };
    }
    const value = raw.parsed as {
      pending?: unknown[];
      outbound?: unknown[];
    } | null;
    return {
      path: raw.path,
      pending: Array.isArray(value?.pending) ? value.pending.length : 0,
      outbound: Array.isArray(value?.outbound) ? value.outbound.length : 0,
      readable: true,
    };
  }
}
