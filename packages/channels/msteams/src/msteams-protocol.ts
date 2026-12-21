/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { validateTarget } from './activity.js';
import type {
  TeamsCredentials,
  TeamsInboundEvent,
  TeamsTarget,
} from './types.js';

/**
 * Shared Microsoft Teams protocol constants and pure helpers with zero
 * dependency on ChannelBase or TeamsChannel, reused by both the Legacy
 * TeamsChannel and the managed adapter path so the legacy 0.23.0 peer remains
 * importable.
 */

export const TEAMS_MAX_REPLY_BYTES = 64 * 1024;
export const TEAMS_CHUNK_BYTES = 12 * 1024;
export const TEAMS_MAX_WEBHOOK_BYTES = 1024 * 1024;

const MAX_WIRE_TEXT_CHARS = 32_000;
const ENVELOPE_BYTE_LIMIT = 64 * 1024;
const TEXT_ENVELOPE_OVERHEAD_BYTES = 4096;
const CHANNEL_INBOUND_TRUNCATION_NOTICE =
  '\n\n[Message truncated because it exceeded the channel input size limit.]';

function fitTeamsInboundText(text: string): string {
  const encodedBytes = (s: string): number =>
    Buffer.byteLength(JSON.stringify(s), 'utf8') - 2;
  const byteLimit = ENVELOPE_BYTE_LIMIT - TEXT_ENVELOPE_OVERHEAD_BYTES;
  const notice = CHANNEL_INBOUND_TRUNCATION_NOTICE;
  let bounded = text.slice(0, MAX_WIRE_TEXT_CHARS);
  if (/[\uD800-\uDBFF]$/.test(bounded)) bounded = bounded.slice(0, -1);
  if (bounded === text && encodedBytes(bounded) <= byteLimit) return text;
  const coreCharLimit = Math.max(0, MAX_WIRE_TEXT_CHARS - notice.length);
  const coreByteLimit = Math.max(0, byteLimit - encodedBytes(notice));
  let core = text.slice(0, coreCharLimit);
  if (/[\uD800-\uDBFF]$/.test(core)) core = core.slice(0, -1);
  if (encodedBytes(core) > coreByteLimit) {
    const chars = Array.from(core);
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (encodedBytes(chars.slice(0, mid).join('')) <= coreByteLimit) lo = mid;
      else hi = mid - 1;
    }
    core = chars.slice(0, lo).join('');
  }
  return core + notice;
}

export class TeamsDeliveryError extends Error {
  constructor(
    readonly state: 'known_failed' | 'unknown',
    options?: ErrorOptions,
  ) {
    super(`Teams delivery ${state}.`, options);
  }
}

export function splitTeamsText(text: string, sourceLabel?: string): string[] {
  if (Buffer.byteLength(text, 'utf8') > TEAMS_MAX_REPLY_BYTES) {
    throw new TeamsDeliveryError('known_failed');
  }
  const prefix = sourceLabel ? `${sourceLabel} ` : '';
  const limit = TEAMS_CHUNK_BYTES - Buffer.byteLength(prefix, 'utf8');
  const chunks: string[] = [];
  let current = '';
  let size = 0;
  for (const point of text) {
    const bytes = Buffer.byteLength(point, 'utf8');
    if (size + bytes > limit) {
      chunks.push(current);
      current = '';
      size = 0;
    }
    current += point;
    size += bytes;
  }
  if (current) chunks.push(current);
  return prefix ? chunks.map((chunk) => `${prefix}${chunk}`) : chunks;
}

export interface TeamsReplyContext {
  readonly eventId: string;
  readonly senderId: string;
  readonly isGroup: boolean;
  readonly target: TeamsTarget;
}

export interface TeamsManagedInboundEvent {
  accountGeneration: number;
  platformEventId: string;
  semanticRevision: 1;
  scope: {
    kind: 'chat_thread';
    senderId: null;
    chatId: string;
    threadId: string;
  };
  senderId: string;
  chatId: string;
  threadId: string;
  subject: string | null;
  text: string;
  attachments: Array<{
    fileName: string;
    mimeType: string;
    bytesBase64: string;
  }>;
  replyContext: TeamsReplyContext;
}

export function teamsInboundToManagedEvent(
  name: string,
  event: TeamsInboundEvent,
  accountGeneration = 1,
): TeamsManagedInboundEvent {
  if (event.envelope.channelName !== name) {
    throw new Error('Microsoft Teams event does not belong to this channel.');
  }
  const threadId = event.envelope.threadId ?? event.envelope.chatId;
  return {
    accountGeneration,
    platformEventId: `msteams:${event.eventId}`,
    semanticRevision: 1,
    scope: {
      kind: 'chat_thread',
      senderId: null,
      chatId: event.envelope.chatId,
      threadId,
    },
    senderId: event.envelope.senderId,
    chatId: event.envelope.chatId,
    threadId,
    subject: null,
    text: fitTeamsInboundText(event.envelope.text),
    attachments: [],
    replyContext: {
      eventId: event.eventId,
      senderId: event.envelope.senderId,
      isGroup: event.envelope.isGroup,
      target: structuredClone(event.target),
    } satisfies TeamsReplyContext,
  };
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

const REPLY_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  'eventId',
  'senderId',
  'isGroup',
  'target',
]);
const TARGET_KEYS: ReadonlySet<string> = new Set([
  'chatId',
  'threadId',
  'reference',
]);
const REFERENCE_KEYS: ReadonlySet<string> = new Set([
  'activityId',
  'user',
  'locale',
  'agent',
  'conversation',
  'channelId',
  'serviceUrl',
]);
const CONVERSATION_KEYS: ReadonlySet<string> = new Set([
  'id',
  'conversationType',
  'tenantId',
  'isGroup',
  'name',
  'aadObjectId',
  'role',
  'properties',
]);
const ACCOUNT_KEYS: ReadonlySet<string> = new Set([
  'id',
  'name',
  'aadObjectId',
  'tenantId',
  'agenticUserId',
  'agenticAppId',
  'agenticAppBlueprintId',
  'role',
  'properties',
  'membershipSources',
]);

function optionalString(value: Record<string, unknown>, key: string): boolean {
  return value[key] === undefined || typeof value[key] === 'string';
}

function isValidAccount(value: unknown, requireId: boolean): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ACCOUNT_KEYS)) return false;
  if (requireId && (typeof value['id'] !== 'string' || !value['id']))
    return false;
  for (const key of [
    'id',
    'name',
    'aadObjectId',
    'tenantId',
    'agenticUserId',
    'agenticAppId',
    'agenticAppBlueprintId',
    'role',
  ]) {
    if (!optionalString(value, key)) return false;
  }
  return (
    value['membershipSources'] === undefined ||
    Array.isArray(value['membershipSources'])
  );
}

function isValidConversation(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, CONVERSATION_KEYS)) return false;
  if (typeof value['id'] !== 'string' || !value['id']) return false;
  for (const key of [
    'conversationType',
    'tenantId',
    'name',
    'aadObjectId',
    'role',
  ]) {
    if (!optionalString(value, key)) return false;
  }
  return (
    value['isGroup'] === undefined || typeof value['isGroup'] === 'boolean'
  );
}

function isValidConversationReference(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, REFERENCE_KEYS)) return false;
  if (value['channelId'] !== 'msteams') return false;
  if (
    typeof value['serviceUrl'] !== 'string' ||
    value['serviceUrl'].length === 0
  )
    return false;
  if (!isValidConversation(value['conversation'])) return false;
  if (!isValidAccount(value['agent'], true)) return false;
  if (!optionalString(value, 'activityId')) return false;
  if (!optionalString(value, 'locale')) return false;
  return value['user'] === undefined || isValidAccount(value['user'], false);
}

function isValidTeamsTarget(value: unknown): value is TeamsTarget {
  if (!isRecord(value) || !hasOnlyKeys(value, TARGET_KEYS)) return false;
  if (
    typeof value['chatId'] !== 'string' ||
    !value['chatId'].startsWith('msteams:')
  )
    return false;
  if (
    value['threadId'] !== undefined &&
    (typeof value['threadId'] !== 'string' || value['threadId'].length === 0)
  )
    return false;
  return isValidConversationReference(value['reference']);
}

export function isValidTeamsReplyContext(
  value: unknown,
): value is TeamsReplyContext {
  if (!isRecord(value) || !hasOnlyKeys(value, REPLY_CONTEXT_KEYS)) return false;
  if (typeof value['eventId'] !== 'string' || !value['eventId']) return false;
  if (typeof value['senderId'] !== 'string' || !value['senderId']) return false;
  if (typeof value['isGroup'] !== 'boolean') return false;
  return isValidTeamsTarget(value['target']);
}

export function validateTeamsTargetSnapshot(
  config: Pick<TeamsCredentials, 'appId' | 'tenantId'>,
  replyContext: unknown,
): replyContext is TeamsReplyContext {
  if (!isValidTeamsReplyContext(replyContext)) return false;
  try {
    validateTarget(config, replyContext.target);
    return true;
  } catch {
    return false;
  }
}
