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

export const MANAGED_DINGTALK_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const RECENT_LIMIT = MANAGED_RECENT_LIMIT;
export const WEBHOOK_LIMIT = 256;
export const MANAGED_CARD_PROGRESS_LIMIT = 64;

export interface ManagedDingtalkPendingEvent {
  eventId: string;
  event: ManagedInboundEvent;
  inputId?: string;
  held?: boolean;
}

export interface ManagedDingtalkOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  receipt?: ManagedReceipt;
}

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
  webhooks: Record<string, string>;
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
