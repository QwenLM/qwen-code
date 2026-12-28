/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { evictManagedSessionJournal } from './managed-session-journal-eviction.js';
import {
  ManagedSessionRecordError,
  assertManagedSessionDigest,
  assertManagedSessionKey,
  assertManagedSessionSequence,
  assertManagedSessionStableId,
  createManagedSessionEventInterner,
  managedSessionKeysEqual,
  parseManagedSessionEventFromRecordJson,
  parseManagedSessionHeader,
  type ManagedSessionEvent,
  type ManagedSessionJsonValue,
  type ManagedSessionKey,
} from './managed-session-records.js';
import {
  managedSessionActivationStateFrom,
  managedSessionCommandKey,
  type ManagedSessionActivationState,
  type ManagedSessionCommittedTransaction,
  type ManagedSessionJournalScan,
} from './managed-session-storage.js';

export const MANAGED_RECOVERY_IMAGE_FORMAT = 'qwen-managed-recovery-image';
/** Bump whenever eviction or the meaning of any image field changes. */
export const MANAGED_RECOVERY_IMAGE_SCHEMA_VERSION = 1;
/** The largest image the Store accepts, the same as one journal transaction. */
export const MANAGED_RECOVERY_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

/** The committed head an image covers, which the Store binds it to. */
export interface ManagedRecoveryImageBinding {
  readonly coveredJournalRevision: number;
  readonly committedSequence: number;
  readonly lastCommitDigest: string;
  readonly activationEpoch: number;
  readonly latestCheckpointResourceId: string | null;
}

/** Where each journal revision starts, so committed-event reads can seek. */
export interface ManagedRecoveryImageAnchor {
  readonly firstSequence: number;
  readonly journalRevision: number;
}

export interface ManagedRecoveryImage {
  readonly binding: ManagedRecoveryImageBinding;
  /** The receipt bound eviction applied; a smaller bound dropped receipts. */
  readonly maxOrdinaryTransactions: number;
  /** The evicted scan through the covered head, with its eviction facts. */
  readonly scan: ManagedSessionJournalScan & {
    readonly evicted: NonNullable<ManagedSessionJournalScan['evicted']>;
  };
  readonly anchors: readonly ManagedRecoveryImageAnchor[];
}

/**
 * Evicts a committed scan as restore would and serializes the result. The
 * scan may itself continue an earlier image.
 */
export function encodeManagedRecoveryImage(
  scan: ManagedSessionJournalScan,
  binding: ManagedRecoveryImageBinding,
  anchors: readonly ManagedRecoveryImageAnchor[],
  maxOrdinaryTransactions: number,
): Buffer {
  if (
    scan.header === undefined ||
    scan.uncommitted !== 0 ||
    scan.committed !== binding.committedSequence ||
    scan.lastMarkerDigest !== binding.lastCommitDigest ||
    (scan.activation?.epoch ?? 0) !== binding.activationEpoch
  ) {
    throw new ManagedSessionRecordError(
      'a recovery image needs a committed scan at its bound head.',
    );
  }
  const evicted = evictManagedSessionJournal(scan, {
    evictDeltas: true,
    evictOrdinaryTransactions: true,
    maxOrdinaryTransactions,
  });
  const { facts } = evicted;
  return Buffer.from(
    JSON.stringify({
      format: MANAGED_RECOVERY_IMAGE_FORMAT,
      schemaVersion: MANAGED_RECOVERY_IMAGE_SCHEMA_VERSION,
      sessionKey: scan.header.sessionKey,
      ...binding,
      maxOrdinaryTransactions,
      lastRecordUuid: scan.lastRecordUuid,
      committedBytes: scan.committedBytes,
      headerBytes: scan.headerBytes,
      foreignRecords: scan.foreignRecords,
      engineRecords: scan.engineRecords,
      header: scan.header,
      events: evicted.events,
      transactions: [...evicted.transactions.values()].map(
        ({ receipt, contentDigest }) => [
          receipt.operation,
          receipt.commandId,
          receipt.transactionId,
          receipt.firstSequence,
          receipt.lastSequence,
          contentDigest,
        ],
      ),
      evictedDeltas: facts.evictedDeltas,
      evictedTransactions: facts.evictedTransactions,
      streamedDeltaFirstSequence: [...facts.streamedDeltaFirstSequence],
      latestEvictedDelta: facts.latestEvictedDelta ?? null,
      installedActivations: [...facts.installedActivations],
      anchors: anchors.map((anchor) => [
        anchor.firstSequence,
        anchor.journalRevision,
      ]),
    }),
    'utf8',
  );
}

/**
 * Parses an image whose bytes already matched the descriptor's digest. Every
 * event goes through the journal's event parser; the result must agree with
 * the binding the Store recorded.
 */
export function decodeManagedRecoveryImage(
  bytes: Buffer,
  sessionKey: ManagedSessionKey,
  binding: ManagedRecoveryImageBinding,
): ManagedRecoveryImage {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    invalid('is not JSON');
  }
  const image = record(value, 'image');
  if (
    image['format'] !== MANAGED_RECOVERY_IMAGE_FORMAT ||
    image['schemaVersion'] !== MANAGED_RECOVERY_IMAGE_SCHEMA_VERSION
  ) {
    invalid('has an unsupported format');
  }
  if (
    !managedSessionKeysEqual(
      assertManagedSessionKey(image['sessionKey'] as ManagedSessionJsonValue),
      sessionKey,
    ) ||
    image['coveredJournalRevision'] !== binding.coveredJournalRevision ||
    image['committedSequence'] !== binding.committedSequence ||
    image['lastCommitDigest'] !== binding.lastCommitDigest ||
    image['activationEpoch'] !== binding.activationEpoch ||
    image['latestCheckpointResourceId'] !== binding.latestCheckpointResourceId
  ) {
    invalid('does not match its descriptor');
  }
  const committed = binding.committedSequence;
  const header = parseManagedSessionHeader(image['header']);
  if (!managedSessionKeysEqual(header.sessionKey, sessionKey)) {
    invalid('has a header of another Session');
  }
  const intern = createManagedSessionEventInterner(sessionKey);
  const parseEvent = (body: unknown): ManagedSessionEvent => {
    const event = parseManagedSessionEventFromRecordJson(body, intern);
    if (
      !managedSessionKeysEqual(event.sessionKey, sessionKey) ||
      event.sequence > committed
    ) {
      invalid('has an event outside its committed history');
    }
    return event;
  };
  const events: ManagedSessionEvent[] = [];
  let activation: ManagedSessionActivationState | undefined;
  for (const body of array(image['events'], 'events')) {
    const event = parseEvent(body);
    if (event.sequence <= (events.at(-1)?.sequence ?? 0)) {
      invalid('has events out of sequence order');
    }
    if (event.kind === 'activation.changed') {
      activation = managedSessionActivationStateFrom(event);
    }
    events.push(event);
  }
  if ((activation?.epoch ?? 0) !== binding.activationEpoch) {
    invalid('does not end at its activation epoch');
  }
  const transactions = new Map<string, ManagedSessionCommittedTransaction>();
  for (const entry of array(image['transactions'], 'transactions')) {
    const fields = array(entry, 'transaction');
    const operation = id(fields[0], 'operation');
    const commandId = id(fields[1], 'commandId');
    const firstSequence = sequence(fields[3], 'firstSequence');
    const lastSequence = sequence(fields[4], 'lastSequence');
    const key = managedSessionCommandKey(operation, commandId);
    if (
      fields.length !== 6 ||
      firstSequence < 1 ||
      lastSequence < firstSequence ||
      lastSequence > committed ||
      transactions.has(key)
    ) {
      invalid('has an invalid transaction receipt');
    }
    transactions.set(key, {
      contentDigest: digest(fields[5], 'contentDigest'),
      receipt: {
        transactionId: id(fields[2], 'transactionId'),
        commandId,
        operation,
        firstSequence,
        lastSequence,
        committedSequence: lastSequence,
        replayed: false,
      },
    });
  }
  const streamedDeltaFirstSequence = new Map<string, number>();
  for (const entry of array(
    image['streamedDeltaFirstSequence'],
    'streamedDeltaFirstSequence',
  )) {
    const pair = array(entry, 'streamed delta');
    const [messageId, first] = pair;
    const at = sequence(first, 'streamed delta sequence');
    if (
      pair.length !== 2 ||
      typeof messageId !== 'string' ||
      at < 1 ||
      at > committed
    ) {
      invalid('has an invalid streamed delta');
    }
    streamedDeltaFirstSequence.set(messageId, at);
  }
  const latestEvictedDelta =
    image['latestEvictedDelta'] === null
      ? undefined
      : parseEvent(image['latestEvictedDelta']);
  if (
    latestEvictedDelta !== undefined &&
    latestEvictedDelta.kind !== 'message.delta'
  ) {
    invalid('has an invalid evicted delta');
  }
  const installedActivations = new Set(
    array(image['installedActivations'], 'installedActivations').map((entry) =>
      id(entry, 'installed activation'),
    ),
  );
  const anchors: ManagedRecoveryImageAnchor[] = [];
  for (const entry of array(image['anchors'], 'anchors')) {
    const pair = array(entry, 'anchor');
    if (pair.length !== 2) invalid('has invalid revision anchors');
    const anchor = {
      firstSequence: sequence(pair[0], 'anchor sequence'),
      journalRevision: sequence(pair[1], 'anchor revision'),
    };
    const previous = anchors.at(-1);
    if (
      anchor.firstSequence < 1 ||
      anchor.firstSequence > committed ||
      anchor.journalRevision < 1 ||
      anchor.journalRevision > binding.coveredJournalRevision ||
      (previous !== undefined &&
        (anchor.journalRevision <= previous.journalRevision ||
          anchor.firstSequence <= previous.firstSequence))
    ) {
      invalid('has invalid revision anchors');
    }
    anchors.push(anchor);
  }
  const lastRecordUuid = image['lastRecordUuid'];
  if (typeof lastRecordUuid !== 'string') invalid('has no last record');
  const evictedDeltas = image['evictedDeltas'];
  const evictedTransactions = image['evictedTransactions'];
  if (
    typeof evictedDeltas !== 'boolean' ||
    typeof evictedTransactions !== 'boolean'
  ) {
    invalid('has invalid eviction flags');
  }
  const committedBytes = sequence(image['committedBytes'], 'committedBytes');
  return {
    binding,
    maxOrdinaryTransactions: sequence(
      image['maxOrdinaryTransactions'],
      'maxOrdinaryTransactions',
    ),
    scan: {
      header,
      events,
      transactions,
      committed,
      lastMarkerDigest: binding.lastCommitDigest,
      lastRecordUuid,
      activation,
      committedBytes,
      headerBytes: sequence(image['headerBytes'], 'headerBytes'),
      uncommittedBytes: 0,
      uncommitted: 0,
      foreignRecords: sequence(image['foreignRecords'], 'foreignRecords'),
      engineRecords: sequence(image['engineRecords'], 'engineRecords'),
      evicted: {
        evictedDeltas,
        evictedTransactions,
        streamedDeltaFirstSequence,
        latestEvictedDelta,
        installedActivations,
      },
    },
    anchors,
  };
}

function invalid(reason: string): never {
  throw new ManagedSessionRecordError(`the recovery image ${reason}.`);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) invalid(`${label} is not a list`);
  return value;
}

function id(value: unknown, label: string): string {
  return assertManagedSessionStableId(
    value as ManagedSessionJsonValue,
    `recovery image ${label}`,
  );
}

function sequence(value: unknown, label: string): number {
  return assertManagedSessionSequence(
    value as ManagedSessionJsonValue,
    `recovery image ${label}`,
  );
}

function digest(value: unknown, label: string): string {
  return assertManagedSessionDigest(
    value as ManagedSessionJsonValue,
    `recovery image ${label}`,
  );
}
