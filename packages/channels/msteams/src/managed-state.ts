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
import { isValidTeamsReplyContext } from './msteams-protocol.js';

export type { ManagedReceipt };

// The managed Microsoft Teams adapter's own locked state: pending holds the
// full inbound events because an authenticated Teams Activity is acknowledged
// only after durably staging it; outbound is the sent-but-unreceipted segment
// ledger. Every claim persists before its side effect so a restart replays the
// same event or reports the same segment unknown, never a second admission and
// never a second send.

export const MANAGED_TEAMS_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const RECENT_LIMIT = MANAGED_RECENT_LIMIT;

export interface ManagedTeamsPendingEvent {
  eventId: string;
  event: ManagedInboundEvent;
  held?: boolean;
}

export interface ManagedTeamsOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId?: string;
  receipt?: ManagedReceipt;
}

export interface ManagedTeamsState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  pending: ManagedTeamsPendingEvent[];
  outbound: ManagedTeamsOutboundSegment[];
  recent: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

const STATE_KEYS: ReadonlySet<string> = new Set([
  'version',
  'generation',
  'instanceRefusals',
  'pending',
  'outbound',
  'recent',
]);
const PENDING_KEYS: ReadonlySet<string> = new Set(['eventId', 'event', 'held']);
const EVENT_KEYS: ReadonlySet<string> = new Set([
  'accountGeneration',
  'platformEventId',
  'semanticRevision',
  'scope',
  'senderId',
  'chatId',
  'threadId',
  'subject',
  'text',
  'attachments',
  'replyContext',
]);
const SCOPE_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'senderId',
  'chatId',
  'threadId',
]);
const ATTACHMENT_KEYS: ReadonlySet<string> = new Set([
  'fileName',
  'mimeType',
  'bytesBase64',
]);
const OUTBOUND_KEYS: ReadonlySet<string> = new Set([
  'deliveryId',
  'ordinal',
  'messageId',
  'receipt',
]);

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isValidAttachment(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ATTACHMENT_KEYS)) return false;
  return (
    typeof value['fileName'] === 'string' &&
    typeof value['mimeType'] === 'string' &&
    typeof value['bytesBase64'] === 'string'
  );
}

function isValidInboundEvent(
  value: unknown,
  eventId: string,
): value is ManagedInboundEvent {
  if (!isRecord(value) || !hasOnlyKeys(value, EVENT_KEYS)) return false;
  if (value['platformEventId'] !== eventId) return false;
  if (
    !Number.isSafeInteger(value['accountGeneration']) ||
    (value['accountGeneration'] as number) < 1
  )
    return false;
  if (value['semanticRevision'] !== 1) return false;
  const scope = value['scope'];
  if (!isRecord(scope) || !hasOnlyKeys(scope, SCOPE_KEYS)) return false;
  if (
    scope['kind'] !== 'chat_thread' ||
    scope['senderId'] !== null ||
    !nonEmptyString(scope['chatId']) ||
    !nonEmptyString(scope['threadId'])
  )
    return false;
  if (!nonEmptyString(value['senderId'])) return false;
  if (!nonEmptyString(value['chatId'])) return false;
  if (!nonEmptyString(value['threadId'])) return false;
  if (value['subject'] !== null && typeof value['subject'] !== 'string')
    return false;
  if (typeof value['text'] !== 'string') return false;
  const attachments = value['attachments'];
  if (!Array.isArray(attachments) || !attachments.every(isValidAttachment))
    return false;
  const replyContext = value['replyContext'];
  if (!isValidTeamsReplyContext(replyContext)) return false;
  if (scope['chatId'] !== value['chatId']) return false;
  if (scope['threadId'] !== value['threadId']) return false;
  if (replyContext.senderId !== value['senderId']) return false;
  if (replyContext.target.chatId !== value['chatId']) return false;
  return value['platformEventId'] === `msteams:${replyContext.eventId}`;
}

/**
 * Fail closed on any missing required field so the store refuses the file for
 * repair rather than loading a partial claim whose re-drive would drop or
 * reject silently. `held` must be boolean when present because the stall
 * re-arm checks truthiness while lift/probe require `=== true`.
 */
export function validManagedTeamsState(
  value: unknown,
): value is ManagedTeamsState {
  if (!isRecord(value) || !hasOnlyKeys(value, STATE_KEYS)) return false;
  const state = value as unknown as ManagedTeamsState;
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_TEAMS_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        isRecord(entry) &&
        hasOnlyKeys(entry, PENDING_KEYS) &&
        nonEmptyString(entry['eventId']) &&
        isValidInboundEvent(entry['event'], entry['eventId']) &&
        (entry['held'] === undefined || typeof entry['held'] === 'boolean'),
    ) &&
    Array.isArray(state.outbound) &&
    state.outbound.length <= MANAGED_OUTBOUND_LIMIT &&
    state.outbound.every(
      (entry) =>
        isRecord(entry) &&
        hasOnlyKeys(entry, OUTBOUND_KEYS) &&
        nonEmptyString(entry['deliveryId']) &&
        Number.isSafeInteger(entry['ordinal']) &&
        (entry['ordinal'] as number) >= 0 &&
        (entry['messageId'] === undefined ||
          nonEmptyString(entry['messageId'])) &&
        validManagedReceipt(entry['receipt']),
    ) &&
    Array.isArray(state.recent) &&
    state.recent.length <= RECENT_LIMIT &&
    state.recent.every((entry) => typeof entry === 'string')
  );
}

export class ManagedTeamsStateStore extends ManagedLedgerStore<ManagedTeamsState> {
  // The entry lock serializes concurrent managed instances of the same Teams
  // bot within a workspace even across destinations. Credentials never define
  // identity: appPassword is never part of the directory key.
  constructor(
    name: string,
    cwd: string,
    appId: string,
    tenantId: string,
    identityKey = '',
  ) {
    super({
      directory: managedChannelEntryDir(cwd, 'msteams', [
        name,
        appId,
        tenantId.toLowerCase(),
      ]),
      identityKey,
      label: 'Microsoft Teams',
      validate: validManagedTeamsState,
    });
  }
}
