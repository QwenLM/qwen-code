/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_EVENT_SUBTYPE,
  MANAGED_SESSION_HEADER_SUBTYPE,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  createManagedSessionEventInterner,
  managedSessionKeysEqual,
  parseManagedSessionCommitMarkerFromRecordJson,
  parseManagedSessionEventFromRecordJson,
  parseManagedSessionHeader,
  parseManagedSessionRecordJson,
  parsedManagedSessionCommitDigest,
  parsedManagedSessionEventsDigest,
  type ManagedSessionCommitMarker,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionEventInterner,
  type ManagedSessionHeader,
  type ManagedSessionKey,
} from './managed-session-records.js';

/** A durable store refused the transaction without appending any records. */
export class ManagedSessionCommitRejectedError extends ManagedSessionRecordError {
  constructor(cause: Error) {
    super(cause.message);
    this.cause = cause;
    this.name = 'ManagedSessionCommitRejectedError';
  }
}

/**
 * Store refused a commit because `(operation, commandId)` already exists in
 * the durable command index with a different envelope (e.g., when retrying a
 * command whose receipt was evicted from memory). The attempt was rolled back
 * without mutating the journal, so the authority can resolve replay vs conflict
 * via `lookupTransaction`.
 */
export class ManagedSessionIdempotencyConflictError extends ManagedSessionCommitRejectedError {
  constructor(cause: Error) {
    super(cause);
    this.name = 'ManagedSessionIdempotencyConflictError';
  }
}

export interface ManagedSessionCommitReceipt {
  readonly transactionId: string;
  readonly commandId: string;
  readonly operation: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly committedSequence: number;
  /** True when the original commit was returned instead of appending again. */
  readonly replayed: boolean;
}

export interface ManagedSessionActivationState {
  readonly activationId: string;
  readonly epoch: number;
  readonly workerId: string;
  readonly phase: string;
  /** The horizon the install recorded; a release restates it unchanged. */
  readonly expiresAt: number;
  /** Renewal count of the current activation; 0 for the install itself. */
  readonly renewalSeq: number;
  /** The install evidence a renewal must restate; null on old logs. */
  readonly installRef: ManagedSessionDurableRef | null;
}

export interface ManagedSessionActivationLease {
  readonly activationId: string;
  readonly epoch: number;
  readonly renewalSeq: number;
  readonly expiresAt: number;
}

export interface ManagedSessionCommittedTransaction {
  readonly receipt: ManagedSessionCommitReceipt;
  readonly contentDigest: string;
}

export interface ManagedSessionJournalScan {
  readonly header?: ManagedSessionHeader;
  readonly events: ManagedSessionEvent[];
  readonly transactions: Map<string, ManagedSessionCommittedTransaction>;
  readonly committed: number;
  readonly lastMarkerDigest: string | null;
  readonly lastRecordUuid: string | null;
  readonly activation: ManagedSessionActivationState | undefined;
  /** Byte length of the prefix ending at the last commit marker. */
  readonly committedBytes: number;
  /** Byte length through the Managed header. */
  readonly headerBytes: number;
  /** Byte length of records after the committed prefix. */
  readonly uncommittedBytes: number;
  readonly uncommitted: number;
  readonly foreignRecords: number;
  /** Engine ownership records written before the Managed header. */
  readonly engineRecords: number;
  /**
   * Set when an earlier eviction already removed events and receipts from
   * this scan, as in a recovery image: what it removed, which the authority's
   * own eviction merges instead of recomputing.
   */
  readonly evicted?: ManagedSessionEvictionFacts;
}

/** What eviction removed that the authority still needs. */
export interface ManagedSessionEvictionFacts {
  /** Some settled Turn's `message.delta` events were evicted. */
  readonly evictedDeltas: boolean;
  /** Some transaction receipts were evicted. */
  readonly evictedTransactions: boolean;
  /** The first streamed delta sequence of each message, evicted or not. */
  readonly streamedDeltaFirstSequence: ReadonlyMap<string, number>;
  /** The evicted `message.delta` with the highest sequence. */
  readonly latestEvictedDelta: ManagedSessionEvent | undefined;
  /** The activations an `installActivation` receipt installed. */
  readonly installedActivations: ReadonlySet<string>;
}

export interface ManagedSessionJournalReader {
  readonly sessionKey: ManagedSessionKey;
  read(options?: {
    readonly maxBytes?: number;
  }): Promise<ManagedSessionJournalScan>;
}

/**
 * The commit position a writer pins when sealing a Managed journal: the last
 * committed sequence and the digest-chain head at that point. A takeover
 * authenticates the scanned log against this proof before advancing it.
 */
export interface ManagedSessionCommitProof {
  readonly lastCommitSequence: number;
  readonly committedPrefixHash: string;
}

export interface ManagedSessionParkedTurn {
  readonly promptId: string;
  readonly wakeAt: number;
  readonly approvalRevision?: number;
  /** A wake-started Turn, which only the wake-recovery scan can resume. */
  readonly owner?: 'wake';
}

/** What the wake pump would pick from the committed prefix at suspension. */
export interface ManagedSessionWakeStamp {
  /** Whether a deliverable wake input remains. */
  readonly pending: boolean;
  /** When the earliest deliverable wake input is due; 0 when one is due now. */
  readonly dueAt: number;
  /**
   * Whether every unsettled run and owed cleanup of this prefix is a verified
   * background hold. Only the writer can run that per-run evidence check, so
   * the seal certifies it for the control plane's recovery view.
   */
  readonly backgroundHeld?: boolean;
  readonly parkedTurn?: ManagedSessionParkedTurn;
}

/**
 * The bodies the authority parsed for a transaction it appends: the records
 * carry these same objects, so a store need not parse them again.
 */
export interface ManagedSessionParsedTransaction {
  readonly events: readonly ManagedSessionEvent[];
  readonly marker: ManagedSessionCommitMarker;
  readonly commitDigest: string;
}

export interface ManagedSessionAppendOptions {
  /**
   * The caller's next step is another commit, before anything outside the
   * Harness depends on this one: a store may send the two together
   * (design 2026-12-21-hosted-journal-commit-batching).
   */
  readonly batchWithNext?: boolean;
}

/**
 * Physical writer for one Managed Session journal.
 *
 * A semantic transaction is handed to the store as one batch. The local JSONL
 * adapter deliberately preserves its historical line-by-line crash behavior;
 * durable adapters may commit the same batch atomically.
 */
export interface ManagedSessionJournalHandle
  extends ManagedSessionJournalReader {
  appendTransaction(
    records: readonly unknown[],
    parsed?: ManagedSessionParsedTransaction,
    options?: ManagedSessionAppendOptions,
  ): Promise<void>;
  /** Sends commits held for a later one; resolves at once when there are none. */
  sendHeldCommits?(): Promise<void>;
  /** The last sequence the store confirmed; held commits are past it. */
  durableSequence?(): number | undefined;
  /**
   * Reads committed events after `afterSequence` (up to `limit`) directly from
   * the durable store. Present when the store can serve evicted events (such as
   * settled `message.delta` records) on demand.
   */
  readCommittedEvents?(options: {
    readonly afterSequence?: number;
    readonly limit?: number;
  }): Promise<readonly ManagedSessionEvent[]>;
  /**
   * Looks up one previously committed transaction by `(operation, commandId)`
   * from the durable store's canonical command index. Present when the
   * authority may bound ordinary in-memory transaction receipts.
   */
  lookupTransaction?(
    operation: string,
    commandId: string,
  ): Promise<ManagedSessionCommittedTransaction | undefined>;
  /**
   * The lease an activation claims while the writer's boot holds a boot
   * lease, which lets it take the longest lease; undefined otherwise.
   */
  bootLeaseDurationMs?(): number | undefined;
  /** Undefined means the store requires event-based activation renewal. */
  renewActivation?(request: {
    readonly activationId: string;
    readonly epoch: number;
    readonly renewalSeq: number;
    readonly leaseDurationMs: number;
  }): Promise<ManagedSessionActivationLease | undefined>;
  /**
   * Settles the append that last failed with an unknown outcome, by comparing
   * the durable head against the attempt it kept. `landed` means those exact
   * records are committed; `absent` means the head proves they never were.
   * Implemented only by stores whose head is authoritative and re-acquirable
   * after a lapsed writer lease; a local journal leaves an unknown outcome
   * permanently fenced.
   */
  settleAppend?(): Promise<'landed' | 'absent'>;
  blockRecovery?(request: {
    readonly status:
      | 'BLOCKED_RESOURCE'
      | 'BLOCKED_WORKSPACE'
      | 'BLOCKED_EXECUTION';
    readonly detailCode: string;
  }): Promise<void>;
  /**
   * `wake` is a clean suspension's wake projection of the committed prefix
   * it seals; a store that consumes it certifies that prefix's wake state.
   */
  seal(
    commit: ManagedSessionCommitProof,
    wake?: ManagedSessionWakeStamp,
  ): Promise<void>;
  /**
   * True once the seal committed. A `seal()` rejection before that point
   * left the writer open and still able to append, so durability decisions
   * must key on this outcome rather than on the call having been attempted.
   */
  readonly writerSealed: boolean;
  /**
   * The commit proof this handle took over from a sealed writer, when it did.
   * Durable stores keep the proof server-side and omit it here.
   */
  readonly takeoverCommitProof?: ManagedSessionCommitProof;
  /** Abandons an unsuccessful open without publishing a handoff boundary. */
  abort(): Promise<void>;
}

export interface ManagedSessionJournalStore {
  open(request: {
    readonly sessionKey: ManagedSessionKey;
  }): Promise<ManagedSessionJournalHandle>;
}

export interface ManagedSessionResourceStore {
  /**
   * True when the store accepts oversized immutable bodies (such as
   * `managed-message` > 64 KiB) directly in external object storage without
   * splitting them into inline chunks.
   */
  readonly supportsExternalObjects?: boolean;
  /**
   * An explicit resourceId republishes bytes another owner already named
   * (a worker-owned delivery entry carries its complete refs); omitting it
   * mints a fresh identity.
   *
   * `nestedRefs`, when given, must be exactly the refs the commit closure
   * would read from `bytes`. A store may use them instead of parsing those
   * bytes, including when a later transaction commits the resource again, or
   * ignore them.
   */
  publish(
    kind: string,
    bytes: Buffer,
    resourceId?: string,
    nestedRefs?: readonly ManagedSessionDurableRef[],
  ): Promise<ManagedSessionDurableRef>;
  read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  readMessageBodies?(
    refs: readonly ManagedSessionDurableRef[],
  ): Promise<Buffer[]>;
}

export function managedSessionCommandKey(
  operation: string,
  commandId: string,
): string {
  return `${operation}\u0000${commandId}`;
}

export function managedSessionActivationStateFrom(
  event: ManagedSessionEvent,
): ManagedSessionActivationState {
  return {
    activationId: event.payload['activationId'] as string,
    epoch: event.payload['epoch'] as number,
    workerId: event.payload['workerId'] as string,
    phase: event.payload['phase'] as string,
    expiresAt: event.payload['expiresAt'] as number,
    renewalSeq: (event.payload['renewalSeq'] as number | undefined) ?? 0,
    installRef:
      (event.payload['installRef'] as ManagedSessionDurableRef | null) ?? null,
  };
}

export function emptyManagedSessionJournalScan(): ManagedSessionJournalScan {
  return {
    events: [],
    transactions: new Map(),
    committed: 0,
    lastMarkerDigest: null,
    lastRecordUuid: null,
    activation: undefined,
    committedBytes: 0,
    headerBytes: 0,
    uncommittedBytes: 0,
    uncommitted: 0,
    foreignRecords: 0,
    engineRecords: 0,
  };
}

/**
 * Parses the exact JSONL representation shared by local files and remote
 * journal exports. Corrupt committed content fails closed; only a final torn
 * line is classified as an uncommitted tail.
 */
export function scanManagedSessionJournal(
  bytes: Buffer,
  sessionKey: ManagedSessionKey,
  maxBytes?: number,
): ManagedSessionJournalScan {
  const text = (
    maxBytes === undefined || maxBytes >= bytes.byteLength
      ? bytes
      : bytes.subarray(0, maxBytes)
  ).toString('utf8');
  const lines = text.split('\n');
  const tornTail = lines[lines.length - 1] !== '' ? 1 : 0;
  lines.pop();
  const intern = createManagedSessionEventInterner(sessionKey);
  return scanJournalLines(
    lines.length,
    (index) => {
      const line = lines[index]!;
      if (line === '') {
        throw new ManagedSessionRecordError(
          `session log line ${index + 1} is blank.`,
        );
      }
      return decodeManagedSessionJournalLine(line, intern);
    },
    sessionKey,
    Buffer.byteLength(text, 'utf8'),
    tornTail,
  );
}

declare const decodedLine: unique symbol;

/**
 * One complete journal line, decoded by `decodeManagedSessionJournalLine`.
 * Readers trust the typed values it carries, so nothing else can make one.
 */
export interface ManagedSessionJournalLine {
  readonly [decodedLine]: true;
  readonly record: unknown;
  readonly byteLength: number;
  /** Set exactly when the record is the Managed header. */
  readonly header?: ManagedSessionHeader;
  /** Set exactly when the record is a Managed event. */
  readonly event?: ManagedSessionEvent;
  /** Set, with its digest, exactly when the record is a commit marker. */
  readonly marker?: ManagedSessionCommitMarker;
  readonly commitDigest?: string;
}

/**
 * Decodes one journal line: the record JSON, then the typed body of a Managed
 * header, event or commit marker. Bodies of other subtypes stay unparsed.
 */
export function decodeManagedSessionJournalLine(
  text: string,
  intern: ManagedSessionEventInterner,
): ManagedSessionJournalLine {
  const byteLength = Buffer.byteLength(text, 'utf8');
  const record = parseManagedSessionRecordJson(
    text,
    MANAGED_SESSION_LIMITS.maxEventBytes,
  );
  const envelope =
    record !== null && typeof record === 'object' && !Array.isArray(record)
      ? record
      : undefined;
  const subtype = envelope?.['subtype'];
  const body = envelope?.['managedSession'];
  if (subtype === MANAGED_SESSION_HEADER_SUBTYPE) {
    // The line kind is only known after the generic parse, so the reader's
    // own stricter header cap applies here: the value is spec-pinned in
    // managed-session-record-foundation.md, but no shared contract or writer
    // enforces it.
    if (byteLength > MANAGED_SESSION_LIMITS.maxHeaderBytes) {
      throw new ManagedSessionRecordError(
        `record exceeds ${MANAGED_SESSION_LIMITS.maxHeaderBytes} UTF-8 bytes.`,
      );
    }
    return {
      record,
      byteLength,
      header: parseManagedSessionHeader(body),
    } as ManagedSessionJournalLine;
  }
  if (subtype === MANAGED_SESSION_EVENT_SUBTYPE) {
    return {
      record,
      byteLength,
      event: parseManagedSessionEventFromRecordJson(body, intern),
    } as ManagedSessionJournalLine;
  }
  if (subtype === MANAGED_SESSION_COMMIT_SUBTYPE) {
    const marker = parseManagedSessionCommitMarkerFromRecordJson(body);
    return {
      record,
      byteLength,
      marker,
      commitDigest: parsedManagedSessionCommitDigest(marker),
    } as ManagedSessionJournalLine;
  }
  return { record, byteLength } as ManagedSessionJournalLine;
}

/**
 * The same scan over complete lines a reader has already decoded, so a reader
 * that checked each transaction's records does not parse them again. With a
 * `base`, the lines continue that committed scan and keep its eviction facts.
 */
export function scanManagedSessionJournalLines(
  lines: readonly ManagedSessionJournalLine[],
  sessionKey: ManagedSessionKey,
  base?: ManagedSessionJournalScan,
): ManagedSessionJournalScan {
  let bytes = base?.committedBytes ?? 0;
  for (const line of lines) bytes += line.byteLength + 1;
  return scanJournalLines(
    lines.length,
    (index) => lines[index]!,
    sessionKey,
    bytes,
    0,
    base,
  );
}

function scanJournalLines(
  count: number,
  lineAt: (index: number) => ManagedSessionJournalLine,
  sessionKey: ManagedSessionKey,
  textBytes: number,
  tornTail: number,
  base?: ManagedSessionJournalScan,
): ManagedSessionJournalScan {
  let header: ManagedSessionHeader | undefined = base?.header;
  const events: ManagedSessionEvent[] = base ? [...base.events] : [];
  const transactions = new Map<string, ManagedSessionCommittedTransaction>(
    base?.transactions,
  );
  let committed = base?.committed ?? 0;
  let lastMarkerDigest: string | null = base?.lastMarkerDigest ?? null;
  let lastRecordUuid: string | null = base?.lastRecordUuid ?? null;
  let activation: ManagedSessionActivationState | undefined = base?.activation;
  let scanned = base?.committedBytes ?? 0;
  let committedBytes = scanned;
  let headerBytes = base?.headerBytes ?? 0;
  let foreignRecords = base?.foreignRecords ?? 0;
  let engineRecords = base?.engineRecords ?? 0;
  let pending: ManagedSessionEvent[] = [];

  for (let index = 0; index < count; index++) {
    const line = lineAt(index);
    const { record, byteLength } = line;
    scanned += byteLength + 1;
    if (
      record === null ||
      typeof record !== 'object' ||
      Array.isArray(record)
    ) {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} is not a record object.`,
      );
    }
    const envelope = record as Record<string, unknown>;
    const subtype = envelope['subtype'];
    if (typeof envelope['uuid'] === 'string') {
      lastRecordUuid = envelope['uuid'];
    }
    if (
      subtype !== MANAGED_SESSION_HEADER_SUBTYPE &&
      subtype !== MANAGED_SESSION_EVENT_SUBTYPE &&
      subtype !== MANAGED_SESSION_COMMIT_SUBTYPE
    ) {
      if (header !== undefined) {
        throw new ManagedSessionRecordError(
          `session log line ${index + 1} has the unknown subtype ${String(subtype)} after the Managed header.`,
        );
      }
      foreignRecords++;
      if (subtype === 'session_execution_engine') engineRecords++;
      continue;
    }
    if (subtype === MANAGED_SESSION_HEADER_SUBTYPE) {
      if (header !== undefined) {
        throw new ManagedSessionRecordError(
          `session log line ${index + 1} repeats the Managed header.`,
        );
      }
      header = line.header!;
      headerBytes = scanned;
      if (!managedSessionKeysEqual(header.sessionKey, sessionKey)) {
        throw new ManagedSessionRecordError(
          'session log header belongs to a different session.',
        );
      }
      continue;
    }
    if (header === undefined) {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} precedes the Managed header.`,
      );
    }
    if (subtype === MANAGED_SESSION_EVENT_SUBTYPE) {
      const event = line.event!;
      if (!managedSessionKeysEqual(event.sessionKey, sessionKey)) {
        throw new ManagedSessionRecordError(
          `session log line ${index + 1} belongs to a different session.`,
        );
      }
      const expected = committed + pending.length + 1;
      if (event.sequence !== expected) {
        throw new ManagedSessionRecordError(
          `session log line ${index + 1} has sequence ${event.sequence} where ${expected} was expected.`,
        );
      }
      pending.push(event);
      continue;
    }
    const marker = line.marker!;
    if (marker.previousCommitDigest !== lastMarkerDigest) {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} does not chain to the previous commit.`,
      );
    }
    if (
      marker.eventCount !== pending.length ||
      marker.firstSequence !== committed + 1 ||
      marker.lastSequence !== committed + pending.length
    ) {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} does not cover the preceding events.`,
      );
    }
    if (marker.eventsDigest !== parsedManagedSessionEventsDigest(pending)) {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} does not match the preceding event content.`,
      );
    }
    for (const event of pending) {
      if (
        event.kind === 'checkpoint.committed' &&
        (event.payload['coveredSequence'] as number) > committed
      ) {
        throw new ManagedSessionRecordError(
          'checkpoint covers events not committed before its transaction.',
        );
      }
      events.push(event);
      if (event.kind === 'activation.changed') {
        activation = managedSessionActivationStateFrom(event);
      }
    }
    committed = marker.lastSequence;
    committedBytes = scanned;
    lastMarkerDigest = line.commitDigest!;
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
    pending = [];
  }

  return {
    header,
    events,
    transactions,
    committed,
    lastMarkerDigest,
    lastRecordUuid,
    activation,
    committedBytes,
    headerBytes,
    uncommittedBytes: textBytes - committedBytes,
    uncommitted: pending.length + tornTail,
    foreignRecords,
    engineRecords,
    ...(base?.evicted === undefined ? {} : { evicted: base.evicted }),
  };
}
