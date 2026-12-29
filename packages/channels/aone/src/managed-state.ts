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

export const MANAGED_AONE_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const RECENT_LIMIT = MANAGED_RECENT_LIMIT;

export interface AoneReplyContext {
  repo: string;
  mrId: number;
  senderId: string;
  commentId: string;
}

export interface ManagedAonePendingEvent {
  eventId: string;
  event: ManagedInboundEvent;
  repo: string;
  held?: boolean;
}

export interface ManagedAoneOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  receipt?: ManagedReceipt;
}

export interface ManagedAoneCursor {
  baselineAt: string;
  repos: Record<string, number>;
  lastPoll?: Record<string, string>;
}

export interface ManagedAoneState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  cursor: ManagedAoneCursor;
  pending: ManagedAonePendingEvent[];
  outbound: ManagedAoneOutboundSegment[];
  recent: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isIsoDateString(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function validCursor(cursor: unknown): boolean {
  if (!isPlainObject(cursor)) return false;
  if (!isIsoDateString(cursor['baselineAt'])) return false;
  const repos = cursor['repos'];
  if (!isPlainObject(repos)) return false;
  for (const [key, value] of Object.entries(repos)) {
    if (
      key.length === 0 ||
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      return false;
    }
  }
  const lastPoll = cursor['lastPoll'];
  if (lastPoll !== undefined) {
    if (!isPlainObject(lastPoll)) return false;
    for (const [key, value] of Object.entries(lastPoll)) {
      if (key.length === 0 || !isIsoDateString(value)) return false;
    }
  }
  return true;
}

function validReplyContext(value: unknown): value is AoneReplyContext {
  if (!isPlainObject(value)) return false;
  const allowed = new Set(['repo', 'mrId', 'senderId', 'commentId']);
  if (!Object.keys(value).every((key) => allowed.has(key))) return false;
  return (
    isNonEmptyString(value['repo']) &&
    typeof value['mrId'] === 'number' &&
    Number.isSafeInteger(value['mrId']) &&
    value['mrId'] >= 1 &&
    isNonEmptyString(value['senderId']) &&
    isNonEmptyString(value['commentId'])
  );
}

function validPendingEvent(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  const eventId = entry['eventId'];
  const repo = entry['repo'];
  if (!isNonEmptyString(eventId) || !isNonEmptyString(repo)) return false;
  if (entry['held'] !== undefined && typeof entry['held'] !== 'boolean') {
    return false;
  }
  const event = entry['event'];
  if (!isPlainObject(event)) return false;
  if (event['platformEventId'] !== eventId) return false;
  if (event['semanticRevision'] !== 1) return false;
  if (
    typeof event['accountGeneration'] !== 'number' ||
    !Number.isSafeInteger(event['accountGeneration']) ||
    event['accountGeneration'] < 1
  ) {
    return false;
  }
  if (
    !isNonEmptyString(event['senderId']) ||
    !isNonEmptyString(event['chatId']) ||
    !isNonEmptyString(event['threadId']) ||
    event['chatId'] !== repo
  ) {
    return false;
  }
  if (event['subject'] !== null && typeof event['subject'] !== 'string') {
    return false;
  }
  if (typeof event['text'] !== 'string') return false;
  if (!Array.isArray(event['attachments'])) return false;
  const scope = event['scope'];
  if (
    !isPlainObject(scope) ||
    scope['kind'] !== 'chat_thread' ||
    scope['senderId'] !== null ||
    scope['chatId'] !== event['chatId'] ||
    scope['threadId'] !== event['threadId']
  ) {
    return false;
  }
  const replyContext = event['replyContext'];
  if (!validReplyContext(replyContext)) return false;
  return (
    replyContext.repo === repo &&
    event['threadId'] === `mr:${replyContext.mrId}`
  );
}

export function validManagedAoneState(
  value: unknown,
): value is ManagedAoneState {
  if (!isPlainObject(value)) return false;
  const generation = value['generation'];
  const refusals = value['instanceRefusals'];
  const pending = value['pending'];
  const outbound = value['outbound'];
  const recent = value['recent'];
  return (
    value['version'] === 1 &&
    typeof generation === 'number' &&
    Number.isSafeInteger(generation) &&
    generation >= 1 &&
    (refusals === undefined ||
      (typeof refusals === 'number' &&
        Number.isSafeInteger(refusals) &&
        refusals >= 0)) &&
    validCursor(value['cursor']) &&
    Array.isArray(pending) &&
    pending.length <= MANAGED_AONE_PENDING_LIMIT &&
    pending.every(validPendingEvent) &&
    Array.isArray(outbound) &&
    outbound.length <= MANAGED_OUTBOUND_LIMIT &&
    outbound.every(
      (entry) =>
        isPlainObject(entry) &&
        isNonEmptyString(entry['deliveryId']) &&
        typeof entry['ordinal'] === 'number' &&
        Number.isSafeInteger(entry['ordinal']) &&
        entry['ordinal'] >= 0 &&
        isNonEmptyString(entry['messageId']) &&
        validManagedReceipt(entry['receipt']),
    ) &&
    Array.isArray(recent) &&
    recent.length <= RECENT_LIMIT &&
    recent.every((entry) => isNonEmptyString(entry))
  );
}

/**
 * Durable ledger for the managed Aone adapter. The lock directory keys on
 * `[name, accountId]` (the a1-authenticated bot account, never a token); each
 * registration identity gets its own ledger file inside that directory.
 */
export class ManagedAoneStateStore extends ManagedLedgerStore<ManagedAoneState> {
  constructor(name: string, cwd: string, accountId: string, identityKey = '') {
    super({
      directory: managedChannelEntryDir(cwd, 'aone', [name, accountId]),
      identityKey,
      label: 'Aone',
      validate: validManagedAoneState,
    });
  }
}
