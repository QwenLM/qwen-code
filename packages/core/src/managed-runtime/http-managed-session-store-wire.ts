/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  ManagedSessionResourceUnreadableError,
  assertManagedSessionStableId,
  parseManagedSessionRecordJson,
  type ManagedSessionEventInterner,
} from './managed-session-records.js';
import {
  decodeManagedSessionJournalLine,
  type ManagedSessionActivationLease,
  type ManagedSessionJournalLine,
} from './managed-session-storage.js';

export interface WriterGrant {
  readonly activationLeaseRenewal: boolean;
  readonly wakeDispatch: boolean;
  readonly runtimeObservation: boolean;
  readonly actionParking: boolean;
  readonly backgroundActionParking: boolean;
  readonly wakeActionParking: boolean;
  readonly suspensionPlacementRelease: boolean;
  readonly stepHandOver: boolean;
  readonly shellEnvironment: boolean;
  /** The Store answers `turn-settings:query`. */
  readonly turnSettings: boolean;
  /** `turn-settings:query` also answers the Session's model. */
  readonly wakeModelSelection: boolean;
  readonly ephemeralTextDeltas: boolean;
  /** The Store binds recovery images published at seal. */
  readonly recoveryImages: boolean;
  /** The writer's boot holds a live boot lease, so the writer may take the longest lease. */
  readonly bootLease: boolean;
  /** The Store applies `transactions:commit-batch`. */
  readonly commitBatches?: boolean;
  /** The Store accepts pre-model hook, MCP and extension commits in `transactions:commit-batch`. */
  readonly extendedCommitBatches?: boolean;
  /** The Store externalizes oversized private Session resources to OSS. */
  readonly sessionResourceObjects: boolean;
  readonly actionParkIdleMs?: number;
  readonly activationLease?: ManagedSessionActivationLease;
  readonly writerGeneration: number;
  readonly leaseUntil: number;
  readonly journalRevision: number;
  readonly committedSequence: number;
  readonly lastCommitDigest: string | null;
  readonly activationEpoch: number;
}

export interface RestoreHead {
  readonly activationLease?: ManagedSessionActivationLease;
  readonly state: string;
  readonly writerGeneration: number;
  readonly journalRevision: number;
  readonly committedSequence: number;
  readonly lastCommitDigest: string | null;
  readonly activationEpoch: number;
  readonly latestCheckpointResourceId: string | null;
  readonly compactedThroughRevision: number;
  readonly recoveryStatus: string;
  readonly recoveryDetailCode: string | null;
}

export function parseWriterGrant(value: unknown): WriterGrant {
  const record = asRecord(value, 'writer grant');
  return {
    activationLeaseRenewal: record['activationLeaseRenewal'] === true,
    wakeDispatch: record['wakeDispatch'] === true,
    runtimeObservation: record['runtimeObservation'] === true,
    actionParking: record['actionParking'] === true,
    backgroundActionParking: record['backgroundActionParking'] === true,
    wakeActionParking: record['wakeActionParking'] === true,
    suspensionPlacementRelease: record['suspensionPlacementRelease'] === true,
    stepHandOver: record['stepHandOver'] === true,
    shellEnvironment: record['shellEnvironment'] === true,
    turnSettings: record['turnSettings'] === true,
    wakeModelSelection: record['wakeModelSelection'] === true,
    ephemeralTextDeltas: record['ephemeralTextDeltas'] === true,
    recoveryImages: record['recoveryImages'] === true,
    bootLease: record['bootLease'] === true,
    ...(record['commitBatches'] === true ? { commitBatches: true } : {}),
    ...(record['extendedCommitBatches'] === true
      ? { extendedCommitBatches: true }
      : {}),
    sessionResourceObjects: record['sessionResourceObjects'] === true,
    ...(typeof record['actionParkIdleMs'] === 'number' &&
    Number.isSafeInteger(record['actionParkIdleMs']) &&
    record['actionParkIdleMs'] > 0
      ? { actionParkIdleMs: record['actionParkIdleMs'] }
      : {}),
    ...(record['activationLease'] == null
      ? {}
      : { activationLease: parseActivationLease(record['activationLease']) }),
    writerGeneration: safeCounter(
      record['writerGeneration'],
      'writerGeneration',
    ),
    leaseUntil: safeCounter(record['leaseUntil'], 'leaseUntil'),
    journalRevision: safeCounter(record['journalRevision'], 'journalRevision'),
    committedSequence: safeCounter(
      record['committedSequence'],
      'committedSequence',
    ),
    lastCommitDigest: nullableDigest(
      record['lastCommitDigest'],
      'lastCommitDigest',
    ),
    activationEpoch: safeCounter(record['activationEpoch'], 'activationEpoch'),
  };
}

export function parseRestoreHead(value: unknown): RestoreHead {
  const record = asRecord(value, 'restore head');
  return {
    ...(record['activationLease'] == null
      ? {}
      : { activationLease: parseActivationLease(record['activationLease']) }),
    state: string(record['state'], 'state'),
    writerGeneration: safeCounter(
      record['writerGeneration'],
      'writerGeneration',
    ),
    journalRevision: safeCounter(record['journalRevision'], 'journalRevision'),
    committedSequence: safeCounter(
      record['committedSequence'],
      'committedSequence',
    ),
    lastCommitDigest: nullableDigest(
      record['lastCommitDigest'],
      'lastCommitDigest',
    ),
    activationEpoch: safeCounter(record['activationEpoch'], 'activationEpoch'),
    latestCheckpointResourceId: nullableString(
      record['latestCheckpointResourceId'],
      'latestCheckpointResourceId',
    ),
    compactedThroughRevision: safeCounter(
      record['compactedThroughRevision'],
      'compactedThroughRevision',
    ),
    recoveryStatus: string(record['recoveryStatus'], 'recoveryStatus'),
    recoveryDetailCode: nullableString(
      record['recoveryDetailCode'],
      'recoveryDetailCode',
    ),
  };
}

function parseActivationLease(value: unknown): ManagedSessionActivationLease {
  const lease = asRecord(value, 'activation lease');
  return {
    activationId: assertManagedSessionStableId(
      string(lease['activationId'], 'activationId'),
      'activationId',
    ),
    epoch: safeCounter(lease['epoch'], 'activation epoch'),
    renewalSeq: safeCounter(lease['renewalSeq'], 'activation renewalSeq'),
    expiresAt: safeCounter(lease['expiresAt'], 'activation expiresAt'),
  };
}

export async function readHttpError(response: Response): Promise<{
  code: string;
  message: string;
  details?: Record<string, string | number | boolean>;
}> {
  try {
    const body = asRecord((await response.json()) as unknown, 'error response');
    const error = asRecord(body['error'], 'error');
    const details: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(error))
      if (
        key !== 'code' &&
        key !== 'message' &&
        (typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean')
      )
        details[key] = value;
    return {
      code: string(error['code'], 'error.code'),
      message: string(error['message'], 'error.message'),
      ...(Object.keys(details).length > 0 ? { details } : {}),
    };
  } catch {
    return {
      code: 'managed_session_store_http_error',
      message: `Managed Session Store returned HTTP ${response.status}.`,
    };
  }
}

export async function readBoundedStoreJson(
  response: Response,
  label: string,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw corrupt(`${label} response has no body.`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      length += item.value.byteLength;
      if (length > 4 * 1024 * 1024) {
        throw corrupt(`${label} response exceeds its byte limit.`);
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export function asRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw corrupt(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

export function asArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw corrupt(`${label} must be an array.`);
  return value;
}

export function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw corrupt(`${label} must be a non-empty string.`);
  }
  return value;
}

export function nullableString(value: unknown, label: string): string | null {
  return value === null || value === undefined ? null : string(value, label);
}

export function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw corrupt(`${label} must be boolean.`);
  return value;
}

export function safeCounter(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw corrupt(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

export function digest(value: unknown, label: string): string {
  const result = string(value, label);
  if (!/^[0-9a-f]{64}$/.test(result)) {
    throw corrupt(`${label} must be a lowercase SHA-256 digest.`);
  }
  return result;
}

export function nullableDigest(value: unknown, label: string): string | null {
  return value === null || value === undefined ? null : digest(value, label);
}

export function decodeBase64(value: string, label: string): Buffer {
  if (
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value,
    )
  ) {
    throw corrupt(`${label} must be canonical Base64.`);
  }
  return Buffer.from(value, 'base64');
}

export function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function corrupt(message: string): ManagedSessionRecordError {
  return new ManagedSessionRecordError(`Managed Session Store: ${message}`);
}

export function unreadableResource(
  message: string,
): ManagedSessionResourceUnreadableError {
  return new ManagedSessionResourceUnreadableError(
    `Managed Session Store: ${message}`,
  );
}

/** What became of a dispatched delegation; asking again answers the same. */
export type ManagedDelegationAnswer =
  | {
      readonly state: 'dispatched';
      readonly targetSessionId: string;
      readonly targetTurnId: string;
    }
  | {
      readonly state: 'refused' | 'cancelled';
      readonly code: string;
      readonly message: string;
    };

export function parseDelegationAnswer(value: unknown): ManagedDelegationAnswer {
  const record = asRecord(value, 'delegation answer');
  const { state, targetSessionId, targetTurnId, code, message } = record;
  if (state === 'dispatched')
    return {
      state,
      targetSessionId: string(targetSessionId, 'targetSessionId'),
      targetTurnId: string(targetTurnId, 'targetTurnId'),
    };
  if (state === 'refused' || state === 'cancelled') {
    const reason = string(code, 'code');
    return {
      state,
      code: reason,
      message: typeof message === 'string' ? message : reason,
    };
  }
  throw corrupt('invalid delegation answer.');
}

export class ManagedSessionStoreHttpError extends ManagedSessionRecordError {
  constructor(
    readonly status: number,
    readonly remoteCode: string,
    message: string,
    readonly contentionExhausted?: boolean,
    // The envelope's other scalar fields, such as the limit a refusal names.
    readonly details?: Readonly<Record<string, string | number | boolean>>,
    // The refusing store route ("POST /writers:renew", "GET /restore", …).
    // The public message is shared across server predicates (review
    // #14522), so the route travels in its own field.
    readonly route?: string,
  ) {
    super(message);
    this.name = 'ManagedSessionStoreHttpError';
  }
  // Sanitized writer-vs-store-head pairing captured at the moment of the
  // refusal (review #14522), when the refusal carried that context.
  writerRefusalContext?: string;
}

export class ManagedSessionStoreTransportError extends ManagedSessionRecordError {}

export function decodeRecords(bytes: Buffer): unknown[] {
  return transactionLines(bytes).map((line) =>
    parseManagedSessionRecordJson(line, MANAGED_SESSION_LIMITS.maxEventBytes),
  );
}

export function decodeLines(
  bytes: Buffer,
  intern: ManagedSessionEventInterner,
): ManagedSessionJournalLine[] {
  return transactionLines(bytes).map((line) =>
    decodeManagedSessionJournalLine(line, intern),
  );
}

function transactionLines(bytes: Buffer): string[] {
  const text = bytes.toString('utf8');
  if (!text.endsWith('\n')) throw corrupt('transaction is not complete JSONL.');
  return text.slice(0, -1).split('\n');
}

/** Reads a response body, refusing one longer than `limit` bytes. */
export async function readBoundedBody(
  response: Response,
  limit: number,
  label: string,
  onCorrupt: (message: string) => ManagedSessionRecordError = corrupt,
): Promise<Buffer> {
  if (!response.body) throw onCorrupt(`${label} response has no body.`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (error instanceof TypeError || error instanceof DOMException) {
          throw new ManagedSessionStoreTransportError(
            `Managed Session Store response failed: ${error.message}.`,
          );
        }
        throw error;
      }
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw onCorrupt(`${label} response exceeds its declared length.`);
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** The Store refused this writer only because its boot's lease lapsed. */
export function isBootLapsed(error: unknown): boolean {
  return (
    error instanceof ManagedSessionStoreHttpError &&
    error.status === 409 &&
    error.remoteCode === 'managed_session_writer_boot_lapsed'
  );
}

/**
 * Failures that leave the commit's outcome unknown: the request may have
 * reached the store. A retry is safe only against a proved head, which the
 * writer re-establishes after its lease lapses.
 */
export function isUncertainStoreFailure(error: unknown): boolean {
  return (
    (error instanceof ManagedSessionStoreHttpError &&
      (error.status === 429 || error.status >= 500)) ||
    error instanceof ManagedSessionStoreTransportError ||
    error instanceof TypeError ||
    (error instanceof DOMException &&
      ['AbortError', 'TimeoutError'].includes(error.name))
  );
}
