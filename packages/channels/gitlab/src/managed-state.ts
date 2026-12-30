/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  MANAGED_OUTBOUND_LIMIT,
  MANAGED_PENDING_LIMIT,
  ManagedLedgerStore,
  managedChannelEntryDir,
  validManagedReceipt,
  type ManagedInboundEvent,
  type ManagedReceipt,
} from '@qwen-code/channel-base';
import {
  isValidGitlabProjectPath,
  parseGitlabThreadId,
} from './gitlab-protocol.js';

export const MANAGED_GITLAB_PENDING_LIMIT = MANAGED_PENDING_LIMIT;
export const DISPATCHED_TODOS_LIMIT = 500;
export const SKIPPED_TODOS_LIMIT = 2000;

const SCAN_SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;

export function computeTodoScanSignature(items: readonly unknown[]): string {
  const ids = items.map((item) => {
    const id =
      item !== null && typeof item === 'object'
        ? (item as { id?: unknown }).id
        : undefined;
    return typeof id === 'number' || typeof id === 'string' ? id : null;
  });
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}

export interface ManagedGitlabPendingEvent {
  eventId: string;
  event: ManagedInboundEvent;
  inputId?: string;
  held?: boolean;
}

export interface ManagedGitlabOutboundSegment {
  deliveryId: string;
  ordinal: number;
  receipt?: ManagedReceipt;
}

export interface ManagedGitlabCursor {
  initialized: boolean;
  initialTodoId: number;
  lastTodoId: number;
  dispatchedTodos: string[];
  skippedTodos: number[];
  lastScanSignature?: string;
}

export interface ManagedGitlabState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  cursor: ManagedGitlabCursor;
  pending: ManagedGitlabPendingEvent[];
  outbound: ManagedGitlabOutboundSegment[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validPendingEvent(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  const eventId = entry['eventId'];
  if (typeof eventId !== 'string' || eventId.length === 0) return false;
  if (entry['inputId'] !== undefined && typeof entry['inputId'] !== 'string') {
    return false;
  }
  if (entry['held'] !== undefined && typeof entry['held'] !== 'boolean') {
    return false;
  }
  const event = entry['event'];
  if (!isPlainObject(event)) return false;
  if (event['platformEventId'] !== eventId) return false;
  const accountGeneration = event['accountGeneration'];
  if (
    typeof accountGeneration !== 'number' ||
    !Number.isSafeInteger(accountGeneration) ||
    accountGeneration < 1
  ) {
    return false;
  }
  if (event['semanticRevision'] !== 1) return false;
  if (
    typeof event['senderId'] !== 'string' ||
    event['senderId'].length === 0 ||
    typeof event['chatId'] !== 'string' ||
    event['chatId'].length === 0 ||
    typeof event['threadId'] !== 'string' ||
    parseGitlabThreadId(event['threadId']) === null ||
    typeof event['text'] !== 'string' ||
    (event['subject'] !== null && typeof event['subject'] !== 'string') ||
    !Array.isArray(event['attachments'])
  ) {
    return false;
  }
  const scope = event['scope'];
  if (
    !isPlainObject(scope) ||
    scope['kind'] !== 'chat_thread' ||
    scope['senderId'] !== null ||
    typeof scope['chatId'] !== 'string' ||
    scope['chatId'].length === 0 ||
    typeof scope['threadId'] !== 'string' ||
    parseGitlabThreadId(scope['threadId']) === null
  ) {
    return false;
  }
  const replyContext = event['replyContext'];
  if (!isPlainObject(replyContext)) return false;
  const projectPath = replyContext['projectPath'];
  const targetType = replyContext['targetType'];
  const iid = replyContext['iid'];
  const senderId = replyContext['senderId'];
  return (
    typeof projectPath === 'string' &&
    isValidGitlabProjectPath(projectPath) &&
    (targetType === 'issue' || targetType === 'mr') &&
    typeof iid === 'number' &&
    Number.isSafeInteger(iid) &&
    iid >= 1 &&
    typeof senderId === 'string' &&
    senderId.length > 0
  );
}

function validCursor(cursor: unknown): boolean {
  if (!isPlainObject(cursor)) return false;
  const initialized = cursor['initialized'];
  const initialTodoId = cursor['initialTodoId'];
  const lastTodoId = cursor['lastTodoId'];
  const dispatchedTodos = cursor['dispatchedTodos'];
  const skippedTodos = cursor['skippedTodos'];
  const lastScanSignature = cursor['lastScanSignature'];
  return (
    typeof initialized === 'boolean' &&
    typeof initialTodoId === 'number' &&
    Number.isSafeInteger(initialTodoId) &&
    initialTodoId >= 0 &&
    typeof lastTodoId === 'number' &&
    Number.isSafeInteger(lastTodoId) &&
    lastTodoId >= initialTodoId &&
    Array.isArray(dispatchedTodos) &&
    dispatchedTodos.length <= DISPATCHED_TODOS_LIMIT &&
    dispatchedTodos.every(
      (entry) => typeof entry === 'string' && entry.length > 0,
    ) &&
    Array.isArray(skippedTodos) &&
    skippedTodos.length <= SKIPPED_TODOS_LIMIT &&
    skippedTodos.every(
      (entry, index) =>
        typeof entry === 'number' &&
        Number.isSafeInteger(entry) &&
        entry >= 1 &&
        (index === 0 || entry > skippedTodos[index - 1]!),
    ) &&
    (lastScanSignature === undefined ||
      (typeof lastScanSignature === 'string' &&
        SCAN_SIGNATURE_PATTERN.test(lastScanSignature)))
  );
}

export function validManagedGitlabState(
  value: unknown,
): value is ManagedGitlabState {
  if (!isPlainObject(value)) return false;
  const generation = value['generation'];
  const refusals = value['instanceRefusals'];
  const pending = value['pending'];
  const outbound = value['outbound'];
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
    pending.length <= MANAGED_GITLAB_PENDING_LIMIT &&
    pending.every(validPendingEvent) &&
    Array.isArray(outbound) &&
    outbound.length <= MANAGED_OUTBOUND_LIMIT &&
    outbound.every(
      (entry) =>
        isPlainObject(entry) &&
        typeof entry['deliveryId'] === 'string' &&
        entry['deliveryId'].length > 0 &&
        typeof entry['ordinal'] === 'number' &&
        Number.isSafeInteger(entry['ordinal']) &&
        entry['ordinal'] >= 0 &&
        validManagedReceipt(entry['receipt']),
    )
  );
}

/**
 * Durable ledger for the managed GitLab adapter. The lock directory keys on
 * `[name, baseUrl]` (never on the PAT token), and each registration identity
 * gets its own ledger file inside that directory.
 */
export class ManagedGitlabStateStore extends ManagedLedgerStore<ManagedGitlabState> {
  constructor(name: string, cwd: string, baseUrl: string, identityKey = '') {
    super({
      directory: managedChannelEntryDir(cwd, 'gitlab', [name, baseUrl]),
      identityKey,
      label: 'GitLab',
      validate: validManagedGitlabState,
    });
  }
}
