/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
  asRecord,
  corrupt,
  decodeLines,
  digest,
  nullableString,
  safeCounter,
  sha256,
  string,
  type RestoreHead,
  type WriterGrant,
} from './http-managed-session-store-wire.js';
import {
  MANAGED_RECOVERY_IMAGE_FORMAT,
  MANAGED_RECOVERY_IMAGE_MAX_BYTES,
  MANAGED_RECOVERY_IMAGE_SCHEMA_VERSION,
  decodeManagedRecoveryImage,
  encodeManagedRecoveryImage,
  type ManagedRecoveryImage,
  type ManagedRecoveryImageAnchor,
  type ManagedRecoveryImageBinding,
} from './managed-recovery-image.js';
import {
  MANAGED_SESSION_DEFAULT_MAX_ORDINARY_TRANSACTIONS,
  evictManagedSessionJournal,
} from './managed-session-journal-eviction.js';
import {
  assertManagedSessionStableId,
  createManagedSessionEventInterner,
  type ManagedSessionCommitMarker,
  type ManagedSessionKey,
} from './managed-session-records.js';
import {
  managedSessionActivationStateFrom,
  managedSessionCommandKey,
  scanManagedSessionJournalLines,
  type ManagedSessionJournalScan,
  type ManagedSessionParsedTransaction,
} from './managed-session-storage.js';
import { ManagedSessionEventLog } from './managed-session-event-log.js';

const debugLogger = createDebugLogger('MANAGED_SESSION_STORE');

/** The parts of the Store client that recovery images use. */
export interface RecoveryImageClient {
  readonly sessionKey: ManagedSessionKey;
  readonly writerId: string;
  json(
    path: string,
    method: 'GET' | 'POST',
    body?: Readonly<Record<string, unknown>>,
    contentionDeadline?: number,
    budgetMs?: number,
  ): Promise<unknown>;
  replayJournal(
    head: RestoreHead,
    response: Record<string, unknown>,
    maxBytes: number | undefined,
    image?: ManagedRecoveryImage,
  ): Promise<ManagedSessionJournalScan>;
  readRecoveryImage(descriptor: RecoveryImageDescriptor): Promise<Buffer>;
}

/**
 * Restores the frozen head from its recovery image and the journal tail, or
 * by full replay. The image is derived from a journal that is still
 * complete, so an image that cannot be used falls back to a full replay of
 * the same head. Shadow mode restores both ways and keeps the full replay.
 */
export async function restoreWithRecoveryImage(
  client: RecoveryImageClient,
  mode: 'publish' | 'shadow' | 'read',
  head: RestoreHead,
  response: Record<string, unknown>,
): Promise<{ scan: ManagedSessionJournalScan; tracker: RecoveryImageTracker }> {
  const { sessionKey } = client;
  const offered =
    response['nativeSnapshot'] == null ? response['recoveryImage'] : null;
  let fromImage: ManagedSessionJournalScan | undefined;
  let coverage = 0;
  if (offered != null) {
    try {
      const descriptor = parseRecoveryImageDescriptor(offered, head);
      if (mode === 'publish') {
        coverage = descriptor.coveredJournalRevision;
      } else {
        const bytes = await client.readRecoveryImage(descriptor);
        if (
          bytes.byteLength !== descriptor.byteLength ||
          sha256(bytes) !== descriptor.sha256
        )
          throw corrupt('the recovery image does not match its descriptor.');
        const image = decodeManagedRecoveryImage(bytes, sessionKey, descriptor);
        if (
          image.maxOrdinaryTransactions !==
          MANAGED_SESSION_DEFAULT_MAX_ORDINARY_TRANSACTIONS
        )
          throw corrupt('the recovery image has another receipt bound.');
        fromImage = await client.replayJournal(
          head,
          response,
          undefined,
          image,
        );
        coverage = descriptor.coveredJournalRevision;
      }
    } catch (error) {
      if (
        error instanceof ManagedSessionStoreTransportError ||
        (error instanceof ManagedSessionStoreHttpError &&
          error.remoteCode !== 'managed_session_recovery_image_not_found')
      )
        throw error;
      debugLogger.warn(
        `recovery_image_rejected: session=${sessionKey.sessionId} reason=${error instanceof Error ? error.message : String(error)}`,
      );
      fromImage = undefined;
    }
  }
  let scan: ManagedSessionJournalScan;
  if (fromImage !== undefined && mode === 'read') {
    scan = fromImage;
  } else {
    scan = await client.replayJournal(head, response, undefined);
    if (fromImage !== undefined) {
      const mismatch = recoveryImageMismatch(scan, fromImage);
      if (mismatch === undefined)
        debugLogger.debug(
          `recovery_image_shadow_match: session=${sessionKey.sessionId} coverage=${coverage}`,
        );
      else
        debugLogger.warn(
          `recovery_image_shadow_mismatch: session=${sessionKey.sessionId} coverage=${coverage} field=${mismatch}`,
        );
    }
  }
  return {
    scan,
    tracker: new RecoveryImageTracker(sessionKey, scan, head, coverage),
  };
}

/**
 * What the next recovery image is built from: the evicted scan the writer
 * restored, the transactions it committed since, and the newest image's
 * coverage. It stops when an append bypasses it and then publishes nothing.
 */
export class RecoveryImageTracker {
  private base!: Omit<ManagedSessionJournalScan, 'events'>;
  /** The events of `base` and `pending`, compressed as they age. */
  private events!: ManagedSessionEventLog;
  private pending: RecoveryImageAppend[] = [];
  private revision: number;
  private latestCheckpointResourceId: string | null;
  private stopped = false;

  constructor(
    private readonly sessionKey: ManagedSessionKey,
    scan: ManagedSessionJournalScan,
    head: RestoreHead,
    private coverage: number,
  ) {
    this.rebase(scan);
    this.revision = head.journalRevision;
    this.latestCheckpointResourceId = head.latestCheckpointResourceId;
  }

  private rebase(scan: ManagedSessionJournalScan): void {
    const { events, ...base } = evictedScan(scan);
    this.base = base;
    this.events = new ManagedSessionEventLog(
      createManagedSessionEventInterner(this.sessionKey),
    );
    for (const event of events) this.events.push(event);
    this.events.seal(Infinity);
    this.pending = [];
  }

  private scan(): ManagedSessionJournalScan {
    return continuedScan(
      { ...this.base, events: this.events.range(1, Infinity) },
      this.pending,
    );
  }

  /** Records a committed append. It never throws: the append has landed. */
  append(
    records: readonly unknown[],
    recordBytes: Buffer,
    descriptor: { readonly latestCheckpointResourceId: string | null },
    revision: number,
    parsed?: ManagedSessionParsedTransaction,
  ): void {
    if (this.stopped) return;
    try {
      this.appendCommitted(records, recordBytes, descriptor, revision, parsed);
    } catch (error) {
      debugLogger.warn(
        `recovery_image_tracker_stopped: session=${this.sessionKey.sessionId} reason=${error instanceof Error ? error.message : String(error)}`,
      );
      this.stopped = true;
    }
  }

  private appendCommitted(
    records: readonly unknown[],
    recordBytes: Buffer,
    descriptor: { readonly latestCheckpointResourceId: string | null },
    revision: number,
    parsed?: ManagedSessionParsedTransaction,
  ): void {
    // Only the header transaction that creates a Session comes unparsed, and
    // it is then the whole journal.
    if (revision !== this.revision + 1 || (!parsed && revision !== 1)) {
      this.stopped = true;
      return;
    }
    this.revision = revision;
    if (parsed === undefined) {
      const scan = scanManagedSessionJournalLines(
        decodeLines(
          recordBytes,
          createManagedSessionEventInterner(this.sessionKey),
        ),
        this.sessionKey,
      );
      // The header has no marker; the next marker counts its bytes.
      this.rebase({
        ...scan,
        committedBytes: recordBytes.byteLength,
        uncommittedBytes: 0,
      });
      return;
    }
    let lastRecordUuid: string | null = null;
    for (const record of records) {
      const uuid = (record as { uuid?: unknown }).uuid;
      if (typeof uuid === 'string') lastRecordUuid = uuid;
    }
    let activation: RecoveryImageAppend['activation'];
    for (const event of parsed.events) {
      this.events.push(event);
      if (event.kind === 'activation.changed')
        activation = managedSessionActivationStateFrom(event);
    }
    this.events.seal(Infinity);
    this.pending.push({
      activation,
      marker: parsed.marker,
      commitDigest: parsed.commitDigest,
      lastRecordUuid,
      byteLength: recordBytes.byteLength,
    });
    this.latestCheckpointResourceId =
      descriptor.latestCheckpointResourceId ?? this.latestCheckpointResourceId;
    // Folding bounds what a long-lived writer holds between seals.
    if (this.pending.length >= RECOVERY_IMAGE_FOLD_TRANSACTIONS) {
      this.rebase(this.scan());
    }
  }

  /**
   * Binds an image of the writer's head once enough transactions committed
   * since the newest image. Best effort: on any failure the Session restores
   * from its older image or by full replay.
   */
  async publish(
    client: RecoveryImageClient,
    grant: WriterGrant | undefined,
    anchors: readonly ManagedRecoveryImageAnchor[],
  ): Promise<void> {
    if (
      this.stopped ||
      grant === undefined ||
      !grant.recoveryImages ||
      grant.lastCommitDigest === null ||
      grant.leaseUntil <= Date.now() ||
      this.revision !== grant.journalRevision ||
      this.revision - this.coverage < RECOVERY_IMAGE_MIN_TAIL_TRANSACTIONS
    )
      return;
    const revision = this.revision;
    try {
      const bytes = encodeManagedRecoveryImage(
        this.scan(),
        {
          coveredJournalRevision: revision,
          committedSequence: grant.committedSequence,
          lastCommitDigest: grant.lastCommitDigest,
          activationEpoch: grant.activationEpoch,
          latestCheckpointResourceId: this.latestCheckpointResourceId,
        },
        anchors,
        MANAGED_SESSION_DEFAULT_MAX_ORDINARY_TRANSACTIONS,
      );
      if (bytes.byteLength > MANAGED_RECOVERY_IMAGE_MAX_BYTES) {
        this.coverage = revision;
        debugLogger.debug(
          `recovery_image_skipped: session=${this.sessionKey.sessionId} bytes=${bytes.byteLength}`,
        );
        return;
      }
      const body = {
        workspaceId: this.sessionKey.workspaceId,
        writerId: client.writerId,
        writerGeneration: grant.writerGeneration,
        imageId: randomUUID(),
        expectedJournalRevision: revision,
        expectedCommittedSequence: grant.committedSequence,
        expectedLastCommitDigest: grant.lastCommitDigest,
        expectedActivationEpoch: grant.activationEpoch,
        expectedLatestCheckpointResourceId: this.latestCheckpointResourceId,
        format: MANAGED_RECOVERY_IMAGE_FORMAT,
        schemaVersion: MANAGED_RECOVERY_IMAGE_SCHEMA_VERSION,
        byteLength: bytes.byteLength,
        sha256: sha256(bytes),
        bytesBase64: bytes.toString('base64'),
      };
      await client.json(
        '/recovery-images:publish',
        'POST',
        body,
        undefined,
        RECOVERY_IMAGE_PUBLISH_BUDGET_MS +
          Math.ceil(bytes.byteLength / RECOVERY_IMAGE_PUBLISH_BYTES_PER_MS),
      );
      this.coverage = revision;
    } catch (error) {
      debugLogger.warn(
        `recovery_image_publish_failed: session=${this.sessionKey.sessionId} reason=${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** Recovery images are published at seal after this many transactions. */
const RECOVERY_IMAGE_MIN_TAIL_TRANSACTIONS = 64;
const RECOVERY_IMAGE_FOLD_TRANSACTIONS = 1_024;
/**
 * The seal waits for publication, so publication gives up long before the
 * Store request timeout: 2 s plus 1 ms per 2 KiB, about a third of the
 * throughput measured at P95, which gives an image at the 8 MiB cap about
 * 6 s. A publication the Store still commits after that covers the head the
 * seal closes; one it reads after the seal is refused.
 */
const RECOVERY_IMAGE_PUBLISH_BUDGET_MS = 2_000;
const RECOVERY_IMAGE_PUBLISH_BYTES_PER_MS = 2_048;

interface RecoveryImageAppend {
  /** The state the transaction's last activation change left, if any. */
  readonly activation: ManagedSessionJournalScan['activation'];
  readonly marker: ManagedSessionCommitMarker;
  readonly commitDigest: string;
  /** Null when no record of the transaction carries one. */
  readonly lastRecordUuid: string | null;
  readonly byteLength: number;
}

export interface RecoveryImageDescriptor extends ManagedRecoveryImageBinding {
  readonly imageId: string;
  readonly byteLength: number;
  readonly sha256: string;
}

function parseRecoveryImageDescriptor(
  value: unknown,
  head: RestoreHead,
): RecoveryImageDescriptor {
  const record = asRecord(value, 'recovery image descriptor');
  const descriptor: RecoveryImageDescriptor = {
    imageId: assertManagedSessionStableId(
      string(record['imageId'], 'imageId'),
      'imageId',
    ),
    coveredJournalRevision: safeCounter(
      record['coveredJournalRevision'],
      'coveredJournalRevision',
    ),
    committedSequence: safeCounter(
      record['committedSequence'],
      'committedSequence',
    ),
    lastCommitDigest: digest(record['lastCommitDigest'], 'lastCommitDigest'),
    activationEpoch: safeCounter(record['activationEpoch'], 'activationEpoch'),
    latestCheckpointResourceId: nullableString(
      record['latestCheckpointResourceId'],
      'latestCheckpointResourceId',
    ),
    byteLength: safeCounter(record['byteLength'], 'byteLength'),
    sha256: digest(record['sha256'], 'sha256'),
  };
  if (
    record['format'] !== MANAGED_RECOVERY_IMAGE_FORMAT ||
    record['schemaVersion'] !== MANAGED_RECOVERY_IMAGE_SCHEMA_VERSION
  )
    throw corrupt('the recovery image format is not supported.');
  if (
    descriptor.coveredJournalRevision < 1 ||
    descriptor.coveredJournalRevision > head.journalRevision ||
    descriptor.committedSequence > head.committedSequence ||
    descriptor.activationEpoch > head.activationEpoch ||
    descriptor.byteLength > MANAGED_RECOVERY_IMAGE_MAX_BYTES
  )
    throw corrupt('the recovery image does not lie within the restore head.');
  return descriptor;
}

/** The scan after restore-time eviction, with the facts it recorded. */
function evictedScan(
  scan: ManagedSessionJournalScan,
): ManagedSessionJournalScan {
  const evicted = evictManagedSessionJournal(scan, {
    evictDeltas: true,
    evictOrdinaryTransactions: true,
    maxOrdinaryTransactions: MANAGED_SESSION_DEFAULT_MAX_ORDINARY_TRANSACTIONS,
  });
  return {
    ...scan,
    events: evicted.events,
    transactions: evicted.transactions,
    evicted: evicted.facts,
  };
}

/**
 * A committed scan whose `events` already hold those of the transactions this
 * writer appended, with the rest of the scan continued by them.
 */
function continuedScan(
  base: ManagedSessionJournalScan,
  appended: readonly RecoveryImageAppend[],
): ManagedSessionJournalScan {
  const last = appended.at(-1);
  if (last === undefined) return base;
  const transactions = new Map(base.transactions);
  let { activation, committedBytes, lastRecordUuid } = base;
  for (const append of appended) {
    const { marker, byteLength } = append;
    lastRecordUuid = append.lastRecordUuid ?? lastRecordUuid;
    activation = append.activation ?? activation;
    transactions.set(
      managedSessionCommandKey(marker.operation, marker.commandId),
      {
        contentDigest: marker.contentDigest,
        receipt: {
          transactionId: marker.transactionId,
          commandId: marker.commandId,
          operation: marker.operation,
          firstSequence: marker.firstSequence,
          lastSequence: marker.lastSequence,
          committedSequence: marker.lastSequence,
          replayed: false,
        },
      },
    );
    committedBytes += byteLength;
  }
  return {
    ...base,
    transactions,
    committed: last.marker.lastSequence,
    lastMarkerDigest: last.commitDigest,
    lastRecordUuid,
    activation,
    committedBytes,
  };
}

/**
 * The first part of the evicted state on which a full replay and an image
 * restore disagree, or undefined when they agree.
 */
function recoveryImageMismatch(
  full: ManagedSessionJournalScan,
  image: ManagedSessionJournalScan,
): string | undefined {
  const parts = (scan: ManagedSessionJournalScan) => {
    const evicted = evictedScan(scan);
    const facts = evicted.evicted!;
    return {
      header: evicted.header,
      events: evicted.events,
      transactions: [...evicted.transactions],
      committed: evicted.committed,
      lastMarkerDigest: evicted.lastMarkerDigest,
      lastRecordUuid: evicted.lastRecordUuid,
      activation: evicted.activation,
      committedBytes: evicted.committedBytes,
      headerBytes: evicted.headerBytes,
      foreignRecords: evicted.foreignRecords,
      engineRecords: evicted.engineRecords,
      evictedDeltas: facts.evictedDeltas,
      evictedTransactions: facts.evictedTransactions,
      streamedDeltaFirstSequence: facts.streamedDeltaFirstSequence,
      latestEvictedDelta: facts.latestEvictedDelta,
      installedActivations: facts.installedActivations,
    };
  };
  const expected = parts(full);
  const actual = parts(image);
  return (Object.keys(expected) as Array<keyof typeof expected>).find(
    (key) => !isDeepStrictEqual(expected[key], actual[key]),
  );
}
