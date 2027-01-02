/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { parseManagedToolStage } from './managed-tool-stage-record.js';
import {
  assertManagedConfigInstallSuccessor,
  isManagedExtensionConfig,
  managedConfigBinding,
  parseManagedConfigInstallContent,
  parseManagedConfigInstallRecord,
  type ManagedConfigBinding,
} from './managed-config-install.js';
import { assertManagedSessionDomainRecordContent } from './managed-skill-activation.js';
import type { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { acquireLocalManagedSessionWriter } from './local-managed-session-writer.js';
import {
  isDefinitionPinConsistent,
  isTerminalRunState,
  parseMonitorRun,
  parseOperationGrant,
  type ExtensionRun,
  type OperationGrant,
} from './managed-extension-record.js';
import {
  MANAGED_EXTENSION_RECORD_BODIES,
  managedExtensionRecordKey,
  managedTaskId,
  projectManagedTask,
  type ManagedExtensionRecordBody,
  type ManagedSessionTaskView,
} from './managed-extension-projection.js';
import {
  parseAutomationRunRecord,
  parseScheduleRecord,
} from './managed-automation-record.js';
import { automationRunId } from './managed-automation-operations.js';
import {
  parseHistoryMaintenance,
  type HistoryMaintenance,
} from './managed-history-maintenance-record.js';
import {
  authorizeParsedHarnessCheckpoint,
  parseHarnessCheckpointObject,
  HARNESS_MODEL_START_PHASES,
  tryParseHarnessCheckpointV1,
  type HarnessCheckpointV1,
  type HarnessCheckpointParseResult,
  type HarnessRunAuthorization,
} from './managed-harness-checkpoint.js';
import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_EVENT_SUBTYPE,
  MANAGED_SESSION_FORMAT_VERSION,
  MANAGED_SESSION_HEADER_SUBTYPE,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  ManagedSessionWritesStoppedError,
  assertManagedSessionChildContinuationEnabled,
  assertManagedSessionChildRunKindEnabled,
  assertManagedSessionChannelAdapterEnabled,
  assertManagedSessionDigest,
  assertManagedSessionDomainEnabled,
  isChildNotificationSource,
  assertManagedSessionScheduleSessionModeEnabled,
  assertManagedSessionEventActor,
  ManagedSessionAppendUnsettledError,
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  assertManagedSessionTransaction,
  boundedString,
  createManagedSessionEventInterner,
  managedSessionKeysEqual,
  managedSessionReaderFacingBody,
  parseManagedSessionCommitMarker,
  parseManagedSessionEvent,
  parseManagedSessionHeader,
  parseManagedSessionRecordJson,
  parsedManagedSessionCommitDigest,
  parsedManagedSessionEventsDigest,
  validateManagedReaderFacingRecord,
  type ManagedSessionActorClass,
  type ManagedSessionDomain,
  type ManagedSessionCommitMarker,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionEventInterner,
  type ManagedSessionJsonValue,
  type ManagedSessionEventKind,
  type ManagedSessionHeader,
  type ManagedSessionKey,
  type ManagedSessionSubject,
} from './managed-session-records.js';
import { readManagedBranchCheckpoint } from './managed-session-resources.js';
import {
  ManagedSessionEventLog,
  isOutlinedManagedSessionEvent,
  outlineManagedSessionEvent,
  type ManagedSessionEventOutline,
} from './managed-session-event-log.js';
import {
  MANAGED_SESSION_DEFAULT_MAX_ORDINARY_TRANSACTIONS,
  evictManagedSessionJournal,
} from './managed-session-journal-eviction.js';
import { ManagedCheckpointHistory } from './managed-checkpoint-history.js';
import { readManagedMessageBody } from './managed-message-chunks.js';
import {
  parseMcpConfiguration,
  parseMcpOperation,
} from './managed-mcp-record.js';
import {
  parseHookRegistration,
  parseHookExecution,
} from './managed-hook-record.js';
import {
  isChildSessionRun,
  parseChildRun,
  returnsAcceptedResult,
} from './managed-child-run-record.js';
import {
  parseChannelDelivery,
  parseChannelRoute,
} from './managed-channel-record.js';
import { decodeChannelPolicy } from './managed-channel-operations.js';
import {
  parseChildAcceptance,
  type ChildAcceptance,
} from './managed-child-acceptance-record.js';
import {
  parseSessionMessage,
  type SessionMessage,
} from './managed-session-message-record.js';
import {
  parseSessionCommand,
  type SessionCommand,
} from './managed-session-command-record.js';
import {
  MANAGED_TEAM_LEADER,
  parseTeamMessage,
  parseTeamPlan,
  parseTeamState,
  parseTeamTask,
} from './managed-team-record.js';
import {
  ManagedSessionCommitRejectedError,
  ManagedSessionIdempotencyConflictError,
  managedSessionActivationStateFrom,
  managedSessionCommandKey,
  type ManagedSessionActivationState,
  type ManagedSessionAppendOptions,
  type ManagedSessionCommitProof,
  type ManagedSessionCommitReceipt,
  type ManagedSessionCommittedTransaction,
  type ManagedSessionJournalHandle,
  type ManagedSessionJournalScan,
  type ManagedSessionParsedTransaction,
  type ManagedSessionResourceStore,
  type ManagedSessionWakeStamp,
} from './managed-session-storage.js';

export type {
  ManagedSessionActivationState,
  ManagedSessionCommitReceipt,
} from './managed-session-storage.js';

export type ManagedSessionRecordBody =
  | ManagedSessionHeader
  | ManagedSessionEvent
  | ManagedSessionCommitMarker;

export interface ManagedHistoryCompaction {
  readonly summaryRef: ManagedSessionDurableRef;
  readonly compactionId: string;
  readonly fromSequence: number;
  readonly toSequence: number;
  readonly replacedMessageIds: readonly string[];
}

export interface ManagedSessionCommand {
  readonly operation: string;
  readonly commandId: string;
  readonly sessionKey: ManagedSessionKey;
  readonly contentDigest: string;
  /** Required for execution commands; the caller's view of the log tail. */
  readonly expectedSequence?: number;
}

export interface ManagedSessionActor {
  readonly class: ManagedSessionActorClass;
  /** The activation the Harness holds; rejected once a later epoch exists. */
  readonly activation?: {
    readonly activationId: string;
    readonly epoch: number;
  };
}

/**
 * Storage-spec restore basis. `checkpoint` means a checkpoint resource exists,
 * not that a Harness may run; use `harnessRunAuthorization()` for that gate.
 * `blocked` is a real outcome, not an error path: execution continuation
 * depends on a checkpoint, so a session that has model or tool history but no
 * checkpoint must not silently restart from an older state or an empty history.
 */
export type ManagedSessionRestoreBasis = 'checkpoint' | 'initial' | 'blocked';

/**
 * Storage §2.2 closed set. `blocked` is a recovery status, not a basis;
 * a continuation without a checkpoint uses `restoreBasis=null`.
 */
export type ManagedSessionRestoreBundleBasis =
  | 'checkpoint'
  | 'initial'
  | 'history_rewind'
  | 'history_copy'
  | 'format_upgrade';

export type ManagedSessionRestoreRecoveryStatus = 'ok' | 'blocked';

export interface ManagedSessionRestoreBundle {
  readonly formatVersion: typeof MANAGED_SESSION_FORMAT_VERSION;
  readonly sessionKey: ManagedSessionKey;
  readonly engine: 'managed';
  readonly throughSequence: number;
  readonly checkpointRef: ManagedSessionDurableRef | null;
  readonly restoreBasis: ManagedSessionRestoreBundleBasis | null;
  readonly restoreProofRef: ManagedSessionDurableRef | null;
  readonly recoveryStatus: ManagedSessionRestoreRecoveryStatus;
}

export function assertManagedSessionRestoreBundle(
  bundle: ManagedSessionRestoreBundle,
): void {
  const hasCheckpoint = bundle.checkpointRef !== null;
  const hasProof = bundle.restoreProofRef !== null;
  const { restoreBasis, recoveryStatus } = bundle;

  if (restoreBasis === null) {
    if (recoveryStatus !== 'blocked' || hasCheckpoint || hasProof) {
      throw new ManagedSessionRecordError(
        'a restore bundle without restoreBasis must be blocked with both refs null.',
      );
    }
    return;
  }

  if (restoreBasis === 'checkpoint') {
    if (!hasCheckpoint || hasProof) {
      throw new ManagedSessionRecordError(
        'checkpoint restore requires checkpointRef and a null restoreProofRef.',
      );
    }
    return;
  }

  if (restoreBasis === 'initial') {
    if (hasCheckpoint || hasProof || recoveryStatus !== 'ok') {
      throw new ManagedSessionRecordError(
        'initial restore requires both refs null and is not a blocked downgrade.',
      );
    }
    return;
  }

  if (
    restoreBasis === 'history_rewind' ||
    restoreBasis === 'history_copy' ||
    restoreBasis === 'format_upgrade'
  ) {
    if (hasCheckpoint || !hasProof) {
      throw new ManagedSessionRecordError(
        `${restoreBasis} restore requires restoreProofRef and a null checkpointRef.`,
      );
    }
    return;
  }

  const _exhaustive: never = restoreBasis;
  throw new ManagedSessionRecordError(
    `unknown restoreBasis ${String(_exhaustive)}.`,
  );
}

export interface ManagedSessionCheckpoint {
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
  readonly stateRef: ManagedSessionDurableRef;
  readonly boundary: string | null;
}

export type ManagedSessionActionState =
  | 'requested'
  | 'decided'
  | 'cancelled'
  | 'expired';

export interface ManagedSessionAction {
  readonly requestId: string;
  readonly kind: string;
  readonly source: string;
  readonly inputRevision: number;
  readonly optionsRef: ManagedSessionDurableRef | null;
  readonly state: ManagedSessionActionState;
  readonly decisionRef: ManagedSessionDurableRef | null;
}

export interface ManagedSessionCheckpointReceipt {
  readonly receipt: ManagedSessionCommitReceipt;
  readonly checkpoint: ManagedSessionCheckpoint;
}

export interface ManagedSessionDomainReceipt {
  readonly receipt: ManagedSessionCommitReceipt;
  readonly recordRef: ManagedSessionDurableRef;
  readonly revision: number;
}

/** One committed revision of a Stage H record, as its chain holds it. */
export interface ManagedSessionExtensionRecord {
  readonly domain: ManagedSessionDomain;
  readonly recordId: string;
  readonly revision: number;
  /** The command that committed the first revision; stable for the record. */
  readonly operationId: string;
  readonly recordRef: ManagedSessionDurableRef;
  /** The closed record body, parsed and frozen. */
  readonly record: unknown;
  readonly run: ExtensionRun;
  readonly task: ManagedSessionTaskView | null;
}

export interface ManagedSessionExtensionReceipt {
  readonly receipt: ManagedSessionCommitReceipt;
  readonly domain: ManagedSessionDomain;
  readonly recordId: string;
  readonly taskId: string | null;
  readonly revision: number;
  readonly recordRef: ManagedSessionDurableRef;
}

/**
 * What an operation/command identity already landed: an extension record
 * revision, or the marker of an operation honored without one (decision
 * replay — the honored revision is named, nothing was revised).
 */
export type CommittedExtensionOperation =
  | {
      readonly kind: 'record';
      readonly result: ManagedSessionExtensionReceipt;
    }
  | {
      readonly kind: 'replayed';
      readonly receipt: ManagedSessionCommitReceipt;
      readonly domain: ManagedSessionDomain;
      readonly recordId: string;
      readonly revision: number;
      readonly recordRef: ManagedSessionDurableRef;
    };

export interface ManagedSessionInputRequest {
  readonly inputId: string;
  readonly turnId: string;
  readonly source: string;
  readonly contentRef: ManagedSessionDurableRef;
  readonly deadline: number | null;
  readonly admissionRef: ManagedSessionDurableRef;
  readonly wakeReason: string;
  /**
   * The earliest instant this input may start a turn (epoch ms), or null for
   * immediate delivery. The self-paced loop wakeup is the first producer; the
   * wake pump defers a not-yet-due input rather than polling. Distinct from
   * `deadline`, which is the absolute turn completion deadline.
   */
  readonly notBefore?: number | null;
}

export class ManagedSessionConflictError extends ManagedSessionRecordError {
  override readonly code = 'managed_session_conflict';

  constructor(message: string) {
    super(message);
    this.name = 'ManagedSessionConflictError';
  }
}

export class ManagedSessionTitleSupersededError extends ManagedSessionRecordError {
  override readonly code = 'managed_session_title_superseded';

  constructor() {
    super('A later Session title attempt has already committed.');
    this.name = 'ManagedSessionTitleSupersededError';
  }
}

/** The refusal for an activation ID the log already holds. */
export function activationAlreadyInstalledError(
  activationId: string,
): ManagedSessionConflictError {
  return new ManagedSessionConflictError(
    `activation ${activationId} was already installed.`,
  );
}

/** The digest-chain head of a log that has no commit marker yet. */
export const EMPTY_COMMIT_PREFIX_HASH = '0'.repeat(64);

/**
 * A crash between the last event and its commit marker. The remedy is to
 * truncate the tail under an exclusive writer, which needs a lease capability
 * that does not exist yet, so the authority stays blocked instead of reusing
 * the sequences the tail already consumed.
 */
export class ManagedSessionUncommittedTailError extends ManagedSessionRecordError {
  override readonly code = 'managed_session_uncommitted_tail';

  constructor(
    message: string,
    readonly uncommittedRecords: number,
  ) {
    super(message);
    this.name = 'ManagedSessionUncommittedTailError';
  }
}

export class ManagedSessionAlreadyExistsError extends ManagedSessionRecordError {
  override readonly code = 'managed_session_already_exists';

  constructor(readonly sessionId: string) {
    super(`Managed Session ${sessionId} already exists.`);
    this.name = 'ManagedSessionAlreadyExistsError';
  }
}

export class ManagedSessionNotFoundError extends ManagedSessionRecordError {
  override readonly code = 'managed_session_not_found';

  constructor(readonly sessionId: string) {
    super(`Managed Session ${sessionId} was not found.`);
    this.name = 'ManagedSessionNotFoundError';
  }
}

export interface OpenManagedSessionAuthorityOptions {
  readonly journal: ManagedSessionJournalHandle;
  readonly sessionKey: ManagedSessionKey;
  readonly cwd: string;
  readonly version: string;
  /** Supplied when creating a session; ignored once a header exists. */
  readonly create?: {
    readonly definitionRef: ManagedSessionDurableRef;
    readonly rootSnapshotRef: ManagedSessionDurableRef;
    readonly createdBy: string;
  };
  /** Reject an existing header instead of reopening it through a create path. */
  readonly requireNew?: boolean;
  readonly now?: () => number;
  /**
   * The commit proof the sealed predecessor pinned into its writer lock. When
   * supplied, the scanned log must match it exactly: a mismatch means the log
   * drifted after the seal, and the session stays blocked rather than
   * continuing from an unproven state.
   */
  readonly expectedCommitProof?: ManagedSessionCommitProof;
  /** Required only for domain records, whose bodies live in resources. */
  readonly resources?: ManagedSessionResourceStore;
  /**
   * Keeps the Stage H resources that opening verified until
   * `takeVerifiedExtensionResources()` takes them. Otherwise they are
   * released once the log is open.
   */
  readonly retainVerifiedResources?: boolean;
  /**
   * Optional bounded cache for recently settled `message.delta` events.
   * Defaults to the process-shared 32 MiB cache when the journal supports
   * on-demand event reads.
   */
  readonly recentDeltaCache?: ManagedRecentDeltaCache;
  /**
   * Optional cap on ordinary transaction receipts retained in memory when the
   * journal supports `lookupTransaction`. Defaults to 64.
   */
  readonly maxOrdinaryTransactions?: number;
}

/** How long resume waits for a settle answer before its one extra read. */
const UNSETTLED_RESUME_BUDGET_MS = 30_000;

const DEFAULT_RECENT_DELTA_CACHE_BYTES = 32 * 1024 * 1024;
const RECENT_DELTA_ENTRY_OVERHEAD_BYTES = 256;

interface AuthorityRecentDeltas {
  readonly entries: Map<
    number,
    { readonly event: ManagedSessionEvent; readonly bytes: number }
  >;
  bytes: number;
}

/**
 * Process-shared bounded cache of recently settled `message.delta` events.
 * Live `events/push` and SSE readers draining just behind `turn.settled` hit
 * this cache without querying the Store, while total settled-delta heap across
 * all resident sessions stays hard-capped.
 */
export class ManagedRecentDeltaCache {
  private readonly owners = new WeakMap<object, AuthorityRecentDeltas>();
  private readonly order = new Set<AuthorityRecentDeltas>();
  private readonly collected = new FinalizationRegistry<AuthorityRecentDeltas>(
    (bucket) => this.release(bucket),
  );
  private size = 0;

  constructor(private readonly limitBytes: number) {}

  get bytes(): number {
    return this.size;
  }

  put(owner: object, events: readonly ManagedSessionEvent[]): void {
    if (events.length === 0 || this.limitBytes <= 0) return;
    let bucket = this.owners.get(owner);
    if (bucket === undefined) {
      bucket = { entries: new Map(), bytes: 0 };
      this.owners.set(owner, bucket);
      this.collected.register(owner, bucket);
    }
    for (const event of events) {
      if (bucket.entries.has(event.sequence)) continue;
      const text = event.payload['text'];
      const cost =
        RECENT_DELTA_ENTRY_OVERHEAD_BYTES +
        (typeof text === 'string' ? text.length * 2 : 0);
      if (cost > this.limitBytes) continue;
      bucket.entries.set(event.sequence, { event, bytes: cost });
      bucket.bytes += cost;
      this.size += cost;
    }
    if (bucket.entries.size > 0) {
      this.order.delete(bucket);
      this.order.add(bucket);
      this.evict();
    }
  }

  get(owner: object, sequence: number): ManagedSessionEvent | undefined {
    const bucket = this.owners.get(owner);
    if (bucket === undefined) return undefined;
    const entry = bucket.entries.get(sequence);
    if (entry === undefined) return undefined;
    this.order.delete(bucket);
    this.order.add(bucket);
    return entry.event;
  }

  private evict(): void {
    for (const bucket of this.order) {
      if (this.size <= this.limitBytes) return;
      for (const [sequence, entry] of bucket.entries) {
        if (this.size <= this.limitBytes) break;
        bucket.entries.delete(sequence);
        bucket.bytes -= entry.bytes;
        this.size -= entry.bytes;
      }
      if (bucket.entries.size === 0) this.order.delete(bucket);
    }
  }

  private release(bucket: AuthorityRecentDeltas): void {
    this.order.delete(bucket);
    this.size -= bucket.bytes;
    bucket.entries.clear();
    bucket.bytes = 0;
  }
}

const sharedRecentDeltas = new ManagedRecentDeltaCache(
  DEFAULT_RECENT_DELTA_CACHE_BYTES,
);

/**
 * The semantic authority for one Managed Session. It validates complete
 * transactions, then gives them to one journal handle; the selected store owns
 * physical serialization, fencing and durability.
 */
export class LocalManagedSessionAuthority {
  private readonly checkpointHistory: ManagedCheckpointHistory | undefined;
  private readonly eventInterner: ManagedSessionEventInterner;
  private readonly canEvictDeltas: boolean;
  private readonly canEvictOrdinaryTransactions: boolean;
  private readonly maxOrdinaryTransactions: number;
  private readonly recentDeltas: ManagedRecentDeltaCache;
  private hasEvictedDeltas = false;
  private hasEvictedTransactions = false;
  private readonly streamedDeltaFirstSequence = new Map<string, number>();
  private readonly unsettledDeltasByTurn = new Map<
    string,
    Array<{
      readonly event: ManagedSessionEvent;
      readonly commandKey?: string;
    }>
  >();
  private readonly extensionTransactions = new Map<
    string,
    ManagedSessionCommittedTransaction
  >();
  private readonly extensionCommandIdToOperation = new Map<string, string>();
  private readonly installedActivations = new Set<string>();
  private constructor(
    private readonly journal: ManagedSessionJournalHandle,
    private readonly sessionKey: ManagedSessionKey,
    private readonly cwd: string,
    private readonly version: string,
    private readonly now: () => number,
    private readonly header: ManagedSessionHeader,
    initialEvents: readonly ManagedSessionEvent[],
    private readonly transactions: Map<
      string,
      ManagedSessionCommittedTransaction
    >,
    private committed: number,
    private lastMarkerDigest: string | null,
    private lastRecordUuid: string | null,
    private activation: ManagedSessionActivationState | undefined,
    private readonly resources: ManagedSessionResourceStore | undefined,
    recentDeltaCache: ManagedRecentDeltaCache = sharedRecentDeltas,
    maxOrdinaryTransactions: number = MANAGED_SESSION_DEFAULT_MAX_ORDINARY_TRANSACTIONS,
  ) {
    this.checkpointHistory =
      resources && new ManagedCheckpointHistory(resources);
    this.eventInterner = createManagedSessionEventInterner(sessionKey);
    this.canEvictDeltas = journal.readCommittedEvents !== undefined;
    this.canEvictOrdinaryTransactions = journal.lookupTransaction !== undefined;
    this.maxOrdinaryTransactions = Math.max(0, maxOrdinaryTransactions);
    this.recentDeltas = recentDeltaCache;
    this.log = new ManagedSessionEventLog(this.eventInterner);
    for (const event of initialEvents) this.log.push(event);
  }

  private writeFailure: Error | undefined;
  private unsettledActivationRenewal?: {
    readonly activation: ManagedSessionActivationState;
    readonly leaseDurationMs: number;
    readonly renewalSeq: number;
  };
  /**
   * The transaction whose append outcome the journal has not settled yet.
   * While it is held the log is not dead: resume asks the journal whether
   * these exact bytes landed and, when the head has not moved, submits them
   * again under the same command. A writer lease that lapsed under an outage
   * can re-attest instead of fencing the Session for good.
   */
  private unsettledAppend:
    | {
        readonly key: string;
        readonly parsed: ManagedSessionParsedTransaction;
        readonly records: readonly unknown[];
        readonly branches: ReadonlySet<string>;
        readonly lastRecordUuid: string;
        readonly extension?: {
          readonly eventId: string;
          readonly apply: () => void;
        };
      }
    | undefined;
  private recoveryBlocked = false;
  private queue: Promise<unknown> = Promise.resolve();
  private retirementPreparation?: Promise<readonly unknown[]>;
  private readonly log: ManagedSessionEventLog;
  /** Outlines of the events `log` has compressed, in sequence order. */
  private readonly sealedOutlines: ManagedSessionEventOutline[] = [];
  private readonly latestByKind = new Map<
    ManagedSessionEventKind,
    ManagedSessionEvent
  >();
  /**
   * The sequence of the first committed `tool.receipt` per execution call.
   * Shell capture resolves a call's receipt on every accept; scanning the
   * whole log for it made each call O(history).
   */
  private readonly receiptsByExecutionCall = new Map<string, number>();
  private readonly checkpointSequences = new Map<string, number>();
  private checkpoint: ManagedSessionCheckpoint | undefined;
  private hasContinuation = false;
  private readonly hookOperationActivations = new Set<string>();
  private compactedThrough = 0;
  private readonly domainRecords = new Map<
    string,
    { revision: number; recordRef: ManagedSessionDurableRef }
  >();
  /**
   * The domain, revision and reference each committed domain record event
   * carried, by sequence: a command identity is unique per session, not per
   * domain, so the replay check compares the domain before answering.
   */
  private readonly domainEvents = new Map<
    number,
    { domain: string; revision: number; recordRef: ManagedSessionDurableRef }
  >();
  private readonly actions = new Map<string, ManagedSessionAction>();
  /** The latest revision of each Stage H record, by its chain key. */
  private readonly extensionRecords = new Map<
    string,
    ManagedSessionExtensionRecord
  >();
  /** The same records by domain, in the order each record first committed. */
  private readonly extensionDomains = new Map<
    ManagedSessionDomain,
    Map<string, ManagedSessionExtensionRecord>
  >();
  /**
   * What admission keeps unique, indexed as the Session store indexes it, so
   * checking a new record does not read every earlier one: the command that
   * opened each record, consumed once keys, each Hook occurrence's binding
   * and ordinals, and the digest each Hook catalog pin names.
   */
  private readonly openingOperations = new Map<
    string,
    { readonly domain: ManagedSessionDomain; readonly recordId: string }
  >();
  private readonly hookOnceKeys = new Set<string>();
  private readonly hookOccurrences = new Map<
    string,
    {
      readonly registrationId: string;
      readonly eventName: string;
      readonly planRef: string;
      readonly ordinals: Set<number>;
    }
  >();
  private readonly hookDefinitionPins = new Map<string, string>();
  /**
   * Each continued predecessor's latest continuation, by child run id (H4d).
   * The latest is the only one that can still hold the predecessor: another
   * opens only once it proved it never started. The Java store scans every
   * continuation instead and relies on the same invariant, so a second
   * release condition must change both.
   */
  private readonly childContinuations = new Map<string, string>();
  /**
   * The Stage H record resources an opened log replayed, and the resources
   * they reference, each read and verified once. Resources are immutable by
   * ID, so a later revision that names the same reference needs no second
   * read. Kept past the open only until a caller takes them.
   */
  private readonly verifiedResources = new Map<
    string,
    {
      readonly ref: ManagedSessionDurableRef;
      readonly verified: Promise<void>;
    }
  >();
  /** Which revision each committed Stage H event carried, by sequence. */
  private readonly extensionEvents = new Map<
    number,
    Omit<ManagedSessionExtensionReceipt, 'receipt'>
  >();

  /** Goes back to what the journal holds once a refusal stopped the writes. */
  get committedSequence(): number {
    return this.writesStopped ? this.durableSequence : this.committed;
  }

  /**
   * Highest sequence ever exposed by this authority. Stays monotonic when
   * `writesStopped` rewinds `committedSequence` to `durableSequence`, so
   * observation clients reconnecting with an earlier cursor get an empty read
   * instead of a 400.
   */
  get observedSequenceHighWater(): number {
    return Math.max(this.committed, this.committedSequence);
  }

  /** What the journal is known to hold; held commits are past it. */
  get durableSequence(): number {
    return this.journal.durableSequence?.() ?? this.committed;
  }

  /**
   * The highest sequence a compaction already claims to have replaced, so the
   * next one states a range that does not overlap an earlier claim.
   */
  get compactedThroughSequence(): number {
    return this.compactedThrough;
  }

  get activeHistoryMaintenance(): HistoryMaintenance | undefined {
    return this.extensionRecordsInDomain('history_maintenance')
      .map((entry) => parseHistoryMaintenance(entry.record))
      .find((record) => record.phase !== 'settled');
  }

  get sessionHeader(): ManagedSessionHeader {
    return this.header;
  }

  /** The envelope fields every record of this session states. */
  get recordEnvelope(): { readonly cwd: string; readonly version: string } {
    return { cwd: this.cwd, version: this.version };
  }

  /**
   * True after an append failed. Its records may already be on disk, so this
   * authority accepts no further writes and the Session needs recovery.
   */
  get writesStopped(): boolean {
    return this.writeFailure !== undefined;
  }

  /**
   * Whether the log records anything beyond activation bookkeeping, which is
   * all a Session that never received input ever writes.
   */
  get hasSessionContent(): boolean {
    return (
      this.compactedThrough > 0 ||
      this.hasEvictedDeltas ||
      this.log.sealedThrough > 0 ||
      this.log
        .range(1, this.committed)
        .some((event) => event.kind !== 'activation.changed')
    );
  }

  /** The highest activation epoch committed so far; 0 when none exists. */
  /** The activation the log currently records, if any. */
  get currentActivation(): ManagedSessionActivationState | undefined {
    return this.activation;
  }

  blockRecovery(request: {
    readonly status:
      | 'BLOCKED_RESOURCE'
      | 'BLOCKED_WORKSPACE'
      | 'BLOCKED_EXECUTION';
    readonly detailCode: string;
  }): Promise<void> {
    return this.runSerial(async () => {
      if (this.journal.blockRecovery === undefined) {
        throw new ManagedSessionRecordError(
          'the Managed Session journal cannot persist a recovery block.',
        );
      }
      await this.journal.blockRecovery(request);
      this.recoveryBlocked = true;
    });
  }

  static async open(
    options: OpenManagedSessionAuthorityOptions,
  ): Promise<LocalManagedSessionAuthority> {
    const now = options.now ?? (() => Date.now());
    const { journal } = options;
    const scan = await journal.read();
    if (options.expectedCommitProof !== undefined) {
      const expected = options.expectedCommitProof;
      const actualHash = scan.lastMarkerDigest ?? EMPTY_COMMIT_PREFIX_HASH;
      if (
        scan.committed !== expected.lastCommitSequence ||
        actualHash !== expected.committedPrefixHash
      ) {
        throw new ManagedSessionConflictError(
          `session log commit position ${scan.committed}/${actualHash} does not match the sealed writer proof ${expected.lastCommitSequence}/${expected.committedPrefixHash}.`,
        );
      }
    }
    if (scan.uncommitted > 0) {
      throw new ManagedSessionUncommittedTailError(
        `session log ends with ${scan.uncommitted} uncommitted record(s); truncation under an exclusive writer is required before appending.`,
        scan.uncommitted,
      );
    }
    if (options.requireNew === true && scan.header !== undefined) {
      throw new ManagedSessionAlreadyExistsError(options.sessionKey.sessionId);
    }
    let header = scan.header;
    let lastRecordUuid = scan.lastRecordUuid;
    if (header === undefined) {
      if (scan.foreignRecords > scan.engineRecords) {
        throw new ManagedSessionRecordError(
          'session log has existing records but no Managed header; history import is not supported yet.',
        );
      }
      if (options.create === undefined) {
        throw new ManagedSessionNotFoundError(options.sessionKey.sessionId);
      }
      header = parseManagedSessionHeader({
        formatVersion: MANAGED_SESSION_FORMAT_VERSION,
        sessionKey: options.sessionKey,
        engine: 'managed',
        definitionRef: options.create.definitionRef,
        rootSnapshotRef: options.create.rootSnapshotRef,
        createdBy: options.create.createdBy,
      });
      // Recorded before the header, in the container's own metadata shape, so
      // every existing execution-engine guard sees a Managed session instead of
      // defaulting to legacy and letting a legacy-only operation run on it.
      const records: unknown[] = [];
      if (scan.engineRecords === 0) {
        const engineUuid = randomUUID();
        records.push({
          uuid: engineUuid,
          parentUuid: lastRecordUuid,
          sessionId: options.sessionKey.sessionId,
          timestamp: new Date(now()).toISOString(),
          type: 'system',
          subtype: 'session_execution_engine',
          cwd: options.cwd,
          version: options.version,
          systemPayload: { version: 1, engine: 'managed' },
        });
        lastRecordUuid = engineUuid;
      }
      const uuid = randomUUID();
      records.push({
        uuid,
        parentUuid: lastRecordUuid,
        sessionId: options.sessionKey.sessionId,
        timestamp: new Date(now()).toISOString(),
        type: 'system',
        subtype: MANAGED_SESSION_HEADER_SUBTYPE,
        cwd: options.cwd,
        version: options.version,
        managedSession: header,
      });
      await journal.appendTransaction(records);
      lastRecordUuid = uuid;
    }
    const canEvictDeltas = journal.readCommittedEvents !== undefined;
    const canEvictOrdinaryTransactions =
      journal.lookupTransaction !== undefined;
    const maxOrdinaryTransactions = Math.max(
      0,
      options.maxOrdinaryTransactions ??
        MANAGED_SESSION_DEFAULT_MAX_ORDINARY_TRANSACTIONS,
    );
    const evicted = evictManagedSessionJournal(scan, {
      evictDeltas: canEvictDeltas,
      evictOrdinaryTransactions: canEvictOrdinaryTransactions,
      maxOrdinaryTransactions,
    });
    const initialEvents = evicted.events;
    const ordinaryTransactions = new Map<
      string,
      ManagedSessionCommittedTransaction
    >();
    for (const [key, tx] of evicted.transactions) {
      if (!evicted.extensionKeys.has(key)) ordinaryTransactions.set(key, tx);
    }
    let evictedAnyTransaction = evicted.facts.evictedTransactions;
    if (
      canEvictOrdinaryTransactions &&
      ordinaryTransactions.size > maxOrdinaryTransactions
    ) {
      let toDrop = ordinaryTransactions.size - maxOrdinaryTransactions;
      for (const key of ordinaryTransactions.keys()) {
        if (toDrop <= 0) break;
        ordinaryTransactions.delete(key);
        toDrop--;
        evictedAnyTransaction = true;
      }
    }

    const authority = new LocalManagedSessionAuthority(
      journal,
      options.sessionKey,
      options.cwd,
      options.version,
      now,
      header,
      initialEvents,
      ordinaryTransactions,
      scan.committed,
      scan.lastMarkerDigest,
      lastRecordUuid,
      scan.activation,
      options.resources,
      options.recentDeltaCache,
      maxOrdinaryTransactions,
    );
    for (const key of evicted.extensionKeys) {
      authority.extensionTransactions.set(key, evicted.transactions.get(key)!);
    }
    for (const [cmdId, op] of evicted.extensionCommandIdToOperation) {
      authority.extensionCommandIdToOperation.set(cmdId, op);
    }
    for (const activationId of evicted.facts.installedActivations) {
      authority.installedActivations.add(activationId);
    }
    authority.hasEvictedTransactions = evictedAnyTransaction;
    if (canEvictDeltas) {
      authority.hasEvictedDeltas = evicted.facts.evictedDeltas;
      for (const [messageId, seq] of evicted.facts.streamedDeltaFirstSequence) {
        authority.streamedDeltaFirstSequence.set(messageId, seq);
      }
      if (evicted.facts.latestEvictedDelta !== undefined) {
        authority.latestByKind.set(
          'message.delta',
          evicted.facts.latestEvictedDelta,
        );
      }
      const unsettledDeltaEvents = initialEvents.filter(
        (event) => event.kind === 'message.delta',
      );
      if (unsettledDeltaEvents.length > 0) {
        const singleEventKeyBySeq = new Map<number, string>();
        for (const [key, tx] of ordinaryTransactions) {
          if (tx.receipt.firstSequence === tx.receipt.lastSequence) {
            singleEventKeyBySeq.set(tx.receipt.firstSequence, key);
          }
        }
        for (const event of unsettledDeltaEvents) {
          const turnId = event.payload['turnId'];
          if (typeof turnId !== 'string') continue;
          let list = authority.unsettledDeltasByTurn.get(turnId);
          if (list === undefined) {
            list = [];
            authority.unsettledDeltasByTurn.set(turnId, list);
          }
          const commandKey = singleEventKeyBySeq.get(event.sequence);
          list.push(
            commandKey === undefined ? { event } : { event, commandKey },
          );
        }
      }
    }
    const branches = await authority.validateRecoveryFacts(initialEvents);
    for (const event of initialEvents) {
      if (event.kind === 'domain.committed') {
        authority.recordDomainEvent(event);
      }
      authority.recordRecoveryFacts(event, branches.has(event.eventId));
      authority.indexCommittedEvent(event);
    }
    await authority.rebuildExtensionRecords();
    if (options.retainVerifiedResources !== true)
      authority.verifiedResources.clear();
    return authority;
  }

  /**
   * Acquires the writer for a Managed session.
   *
   * Managed sessions leave a sealed lock behind on close rather than removing
   * it, so reacquiring one means taking over that seal. The certified takeover
   * verifies the sealed transcript proof against the live file, which is what
   * makes the barrier meaningful: a writer that never sealed cannot silently
   * adopt the log.
   */
  static acquireWriter(options: {
    runtimeBaseDir: string;
    sessionId: string;
    transcriptPath: string;
  }): Promise<SessionWriterLease> {
    return acquireLocalManagedSessionWriter(options);
  }

  /** The commit position the current log stands at, for sealing or proofs. */
  get commitProof(): ManagedSessionCommitProof {
    return {
      lastCommitSequence: this.committed,
      committedPrefixHash: this.lastMarkerDigest ?? EMPTY_COMMIT_PREFIX_HASH,
    };
  }

  /**
   * Seals the writer instead of releasing it.
   *
   * `release()` deletes the lock, which leaves a Managed transcript with no
   * barrier at all: any writer can then acquire it and append legacy records,
   * and the authority afterwards refuses to reopen the log at all. Sealing
   * keeps a lock that a default acquire declines, so the authoritative log
   * stays closed to writers that do not know how to take it over.
   */
  async close(wake?: ManagedSessionWakeStamp): Promise<void> {
    if (this.retirementPreparation) {
      throw new ManagedSessionConflictError(
        'original CSI retirement owns the final boundary.',
      );
    }
    await this.journal.seal(this.commitProof, wake);
  }

  /**
   * True once the writer seal committed. A close() rejection thrown before
   * that point left the writer open, so the Session is still usable.
   */
  get writerSealed(): boolean {
    return this.journal.writerSealed;
  }

  /**
   * Discards a tail that was appended without a commit marker, after proving
   * the retained prefix reads cleanly. Repair is explicit: opening a session
   * reports the tail and refuses to write, because a read-only owner or a
   * compatibility probe must never rewrite a transcript.
   */
  static async recoverUncommittedTail(options: {
    lease: SessionWriterLease;
    sessionKey: ManagedSessionKey;
  }): Promise<{ discardedBytes: number; diagnosticPath: string }> {
    return LocalJsonlManagedSessionJournalStore.fromLease(
      options.lease,
      options.sessionKey,
    ).recoverUncommittedTail();
  }

  /**
   * The newest committed event of a kind.
   *
   * Separate from the paged read on purpose: that one starts at the beginning
   * and caps at `maxReadEvents`, so a caller looking for the latest of
   * something would silently find nothing once the log outgrows a page.
   */
  lastEventOfKind(
    kind: ManagedSessionEventKind,
  ): ManagedSessionEvent | undefined {
    return this.latestByKind.get(kind);
  }

  hasCommittedEvent(eventId: string): boolean {
    return this.log.byId(eventId) !== undefined;
  }

  committedEvent(eventId: string): ManagedSessionEvent | undefined {
    return this.log.byId(eventId);
  }

  /**
   * The first committed `tool.receipt` for an execution call, in the same
   * order a scan from sequence 1 would return.
   */
  committedReceipt(executionCallId: string): ManagedSessionEvent | undefined {
    const sequence = this.receiptsByExecutionCall.get(executionCallId);
    return sequence === undefined ? undefined : this.eventAtSequence(sequence);
  }

  /** Whether the message had already streamed when this event committed. */
  hasMessageDeltaBefore(messageId: string, sequence: number): boolean {
    const first = this.streamedDeltaFirstSequence.get(messageId);
    return first !== undefined && first < sequence;
  }

  private indexCommittedEvent(event: ManagedSessionEvent): void {
    const previous = this.latestByKind.get(event.kind);
    if (previous === undefined || event.sequence >= previous.sequence) {
      this.latestByKind.set(event.kind, event);
    }
    if (event.kind === 'message.delta') {
      const messageId = event.payload['messageId'];
      if (
        typeof messageId === 'string' &&
        !this.streamedDeltaFirstSequence.has(messageId)
      ) {
        this.streamedDeltaFirstSequence.set(messageId, event.sequence);
      }
      return;
    }
    if (event.kind !== 'tool.receipt') return;
    const executionCallId = event.payload['executionCallId'];
    if (
      typeof executionCallId !== 'string' ||
      this.receiptsByExecutionCall.has(executionCallId)
    ) {
      return;
    }
    this.receiptsByExecutionCall.set(executionCallId, event.sequence);
  }

  /**
   * Message IDs that emitted at least one committed `message.delta` event at
   * or before `throughSequence`. Stays accurate after settled deltas are
   * evicted from memory and avoids rescanning the log on every read.
   */
  streamedDeltaMessageIds(throughSequence: number): Set<string> {
    const ids = new Set<string>();
    for (const [messageId, firstSequence] of this.streamedDeltaFirstSequence) {
      if (firstSequence <= throughSequence) ids.add(messageId);
    }
    return ids;
  }

  private eventAtSequence(sequence: number): ManagedSessionEvent | undefined {
    if (sequence < 1 || sequence > this.committed) return undefined;
    return this.log.range(sequence, sequence)[0];
  }

  /**
   * Every retained committed event in an inclusive sequence range.
   *
   * Same reason as {@link lastEventOfKind} for not going through the paged
   * read: a caller describing a range has to see all of it, and a page would
   * silently truncate the description. When the journal supports on-demand
   * event reads, settled turns' `message.delta` events may be evicted from
   * memory; all non-delta semantic events and unsettled turns' deltas remain.
   */
  eventsInSequenceRange(
    fromSequence: number,
    toSequence: number,
  ): readonly ManagedSessionEvent[] {
    if (!(fromSequence <= toSequence)) return [];
    const startSeq = Math.max(1, Math.ceil(fromSequence));
    const endSeq = Math.floor(toSequence);
    if (startSeq > endSeq) return [];
    return this.log.range(startSeq, endSeq);
  }

  /**
   * The committed prefix as every Turn reads it. Unlike
   * {@link eventsInSequenceRange} it never decodes compressed history, so a
   * read that runs on every Turn or tool call belongs here.
   */
  eventOutline(throughSequence: number): readonly ManagedSessionEventOutline[] {
    const { sealedThrough } = this.log;
    const sealed =
      throughSequence >= sealedThrough
        ? this.sealedOutlines
        : this.sealedOutlines.filter(
            (event) => event.sequence <= throughSequence,
          );
    return [
      ...sealed,
      ...this.log
        .range(sealedThrough + 1, throughSequence)
        .filter(isOutlinedManagedSessionEvent),
    ];
  }

  /**
   * The newest committed event that matches. The search starts at the newest
   * event, so finding one of the current Turn decodes no compressed history.
   */
  findLastEvent(
    matches: (event: ManagedSessionEvent) => boolean,
  ): ManagedSessionEvent | undefined {
    return this.log.findLast(matches);
  }

  /**
   * Bounded read of the retained committed prefix. It never needs a live
   * Harness.
   */
  readEvents(
    options: { afterSequence?: number; limit?: number } = {},
  ): readonly ManagedSessionEvent[] {
    const after = options.afterSequence ?? 0;
    const limit = Math.min(
      options.limit ?? MANAGED_SESSION_LIMITS.defaultReadEvents,
      MANAGED_SESSION_LIMITS.maxReadEvents,
    );
    if (limit < 1) {
      throw new ManagedSessionRecordError('readEvents limit must be positive.');
    }
    const startSeq = Math.max(1, (Math.floor(after) || 0) + 1);
    return this.log.range(
      startSeq,
      this.committed,
      // A fractional limit has never bounded this read.
      Number.isInteger(limit) ? limit : undefined,
    );
  }

  /**
   * Bounded contiguous read of the committed prefix, transparently filling any
   * evicted `message.delta` gaps from the recent-delta cache or the durable
   * journal store.
   */
  async readCommittedEvents(
    options: { afterSequence?: number; limit?: number } = {},
  ): Promise<readonly ManagedSessionEvent[]> {
    const after = options.afterSequence ?? 0;
    const limit = Math.min(
      options.limit ?? MANAGED_SESSION_LIMITS.defaultReadEvents,
      MANAGED_SESSION_LIMITS.maxReadEvents,
    );
    if (limit < 1) {
      throw new ManagedSessionRecordError('readEvents limit must be positive.');
    }
    const startSeq = Math.max(1, (Math.floor(after) || 0) + 1);
    const endSeq = Math.min(this.committedSequence, startSeq + limit - 1);
    if (startSeq > endSeq) return [];
    const expectedCount = endSeq - startSeq + 1;
    const inMemory = this.log.range(startSeq, endSeq);
    if (inMemory.length === expectedCount) return inMemory;
    const merged: ManagedSessionEvent[] = [];
    let memIdx = 0;
    let missing = false;
    for (let seq = startSeq; seq <= endSeq; seq++) {
      const memEvent = inMemory[memIdx];
      if (memEvent !== undefined && memEvent.sequence === seq) {
        merged.push(memEvent);
        memIdx++;
        continue;
      }
      const cached = this.recentDeltas.get(this, seq);
      if (cached !== undefined) {
        merged.push(cached);
        continue;
      }
      missing = true;
      break;
    }
    if (!missing) return merged;
    if (this.journal.readCommittedEvents === undefined) {
      throw new ManagedSessionRecordError(
        'evicted session events require a store-backed event reader.',
      );
    }
    const fetched = await this.journal.readCommittedEvents({
      afterSequence: startSeq - 1,
      limit: expectedCount,
    });
    if (
      fetched.length !== expectedCount ||
      fetched[0]?.sequence !== startSeq ||
      fetched.at(-1)?.sequence !== endSeq
    ) {
      throw new ManagedSessionRecordError(
        `store returned incomplete committed events for sequences ${startSeq}..${endSeq}.`,
      );
    }
    return fetched;
  }

  /**
   * Persists the accepted input and the wake intent in one transaction.
   * With a `replacement`, the replaced input's turn settles `cancelled`
   * (model-free) in the SAME transaction that commits the new input — the
   * self-paced loop wakeup's single-unfired invariant: a re-arm must never
   * leave two unfired inputs pending, even across a crash between the
   * settle and the arm. The caller publishes the turn-result body
   * (`resultRef`) and owns the guard that the replaced turn never started;
   * the fixed `turn:<turnId>` event id here refuses a turn that already
   * settled.
   */
  submitInput(
    command: ManagedSessionCommand,
    input: ManagedSessionInputRequest,
    replacement?: {
      readonly turnId: string;
      readonly stopReason: string;
      readonly resultRef: ManagedSessionDurableRef;
    },
  ): Promise<ManagedSessionCommitReceipt> {
    return this.runSerial(() => {
      // Read inside the lock: the committed sequence moves as other
      // transactions commit.
      const occurredAt = this.now();
      if (replacement === undefined) {
        return this.commit(
          command,
          inputEvents(command, input, this.committed + 1, occurredAt),
          INPUT_ACTORS,
        );
      }
      const settle = {
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence: this.committed + 1,
        eventId: `turn:${replacement.turnId}`,
        sessionKey: command.sessionKey,
        kind: 'turn.settled',
        occurredAt,
        payload: {
          turnId: replacement.turnId,
          outcome: 'cancelled',
          stopReason: replacement.stopReason,
          resultRef: replacement.resultRef,
          usageRef: null,
          pendingOwnersRef: null,
        },
      };
      return this.commit(
        command,
        [
          settle,
          ...inputEvents(command, input, this.committed + 2, occurredAt),
        ],
        [{ class: 'authority' }, ...INPUT_ACTORS],
      );
    });
  }

  /**
   * Conditional append for one actor. The events must continue the committed
   * sequence exactly.
   */
  appendExecution(
    command: ManagedSessionCommand,
    events: readonly unknown[],
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCommitReceipt> {
    return this.runSerial(() =>
      this.commit(
        command,
        events,
        events.map(() => actor),
      ),
    );
  }

  appendExecutionEvent(
    command: ManagedSessionCommand,
    event: (sequence: number) => unknown,
    actor: ManagedSessionActor,
    options?: ManagedSessionAppendOptions,
  ): Promise<ManagedSessionCommitReceipt> {
    return this.runSerial(() =>
      this.commit(
        command,
        [event(this.committed + 1)],
        [actor],
        undefined,
        options,
      ),
    );
  }

  appendExecutionEvents(
    command: ManagedSessionCommand,
    events: (firstSequence: number) => readonly unknown[],
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCommitReceipt> {
    return this.runSerial(() => {
      const values = events(this.committed + 1);
      return this.commit(
        command,
        values,
        values.map(() => actor),
      );
    });
  }

  /** The latest committed action for this request, if any. */
  action(requestId: string): ManagedSessionAction | undefined {
    return this.actions.get(requestId);
  }

  /**
   * Harness-only: a tool_call permission ticket. Final decisions go through
   * {@link resolveAction} as the trusted arbiter, not this method.
   */
  requestToolAction(
    command: ManagedSessionCommand,
    request: {
      readonly requestId: string;
      readonly kind: string;
      readonly inputRevision: number;
      readonly optionsRef: ManagedSessionDurableRef | null;
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionAction> {
    return this.runSerial(async () => {
      const held = actor.activation;
      if (actor.class !== 'harness' || held === undefined) {
        throw new ManagedSessionConflictError(
          'only the current harness may request a tool_call action.',
        );
      }
      const existing = this.actions.get(request.requestId);
      if (existing !== undefined) {
        if (existing.state !== 'requested') {
          throw new ManagedSessionConflictError(
            `action ${request.requestId} is already ${existing.state}.`,
          );
        }
        return existing;
      }
      await this.commit(
        command,
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + 1,
            eventId: `action:${request.requestId}:requested`,
            sessionKey: command.sessionKey,
            kind: 'action.changed',
            occurredAt: this.now(),
            subject: {
              type: 'activation',
              scopeId: held.activationId,
              activationId: held.activationId,
              epoch: held.epoch,
            },
            payload: {
              requestId: request.requestId,
              kind: request.kind,
              source: 'tool_call',
              inputRevision: request.inputRevision,
              optionsRef: request.optionsRef,
              state: 'requested',
              decisionRef: null,
            },
          },
        ],
        [actor],
      );
      const committed = this.actions.get(request.requestId);
      if (committed === undefined) {
        throw new ManagedSessionRecordError(
          `action ${request.requestId} was requested but not recorded.`,
        );
      }
      return committed;
    });
  }

  /**
   * Arbiter-only final decision. A later conflicting outcome is rejected; the
   * same outcome is idempotent so a duplicate client response is safe. When
   * given, `admit` is asked inside the serial section just before a new
   * outcome is written, so a caller's own precondition cannot change while the
   * write waits its turn; refusing writes nothing.
   */
  resolveAction(
    command: ManagedSessionCommand,
    request: {
      readonly requestId: string;
      readonly state: Exclude<ManagedSessionActionState, 'requested'>;
      readonly decisionRef: ManagedSessionDurableRef | null;
    },
    admit?: () => boolean,
  ): Promise<ManagedSessionAction> {
    return this.runSerial(async () => {
      const existing = this.actions.get(request.requestId);
      if (existing === undefined) {
        throw new ManagedSessionConflictError(
          `action ${request.requestId} has not been requested.`,
        );
      }
      if (existing.state !== 'requested') {
        if (actionDecisionsMatch(existing, request)) {
          return existing;
        }
        throw new ManagedSessionConflictError(
          `action ${request.requestId} already ${existing.state}.`,
        );
      }
      if (admit && !admit()) {
        throw new ManagedSessionConflictError(
          `action ${request.requestId} was not admitted.`,
        );
      }
      await this.commit(
        command,
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + 1,
            eventId: `action:${request.requestId}:${request.state}`,
            sessionKey: command.sessionKey,
            kind: 'action.changed',
            occurredAt: this.now(),
            payload: {
              requestId: existing.requestId,
              kind: existing.kind,
              source: existing.source,
              inputRevision: existing.inputRevision,
              optionsRef: existing.optionsRef,
              state: request.state,
              decisionRef: request.decisionRef,
            },
          },
        ],
        [{ class: 'trusted_entry' }],
      );
      const committed = this.actions.get(request.requestId);
      if (committed === undefined) {
        throw new ManagedSessionRecordError(
          `action ${request.requestId} was resolved but not recorded.`,
        );
      }
      return committed;
    });
  }

  /** The newest committed checkpoint, if the session has one. */
  get latestCheckpoint(): ManagedSessionCheckpoint | undefined {
    return this.checkpoint;
  }

  /**
   * Storage-spec restore basis. The authority decides this; a Harness must not
   * pick a weaker basis for itself. Runnable authorization is a separate gate.
   */
  restoreBasis(): ManagedSessionRestoreBasis {
    if (this.checkpoint !== undefined) return 'checkpoint';
    return this.hasContinuation ? 'blocked' : 'initial';
  }

  /**
   * Storage §2.2 package. `restoreBasis()` still reports `blocked` when
   * continuation exists without a checkpoint; this bundle keeps that case as
   * `restoreBasis=null` plus `recoveryStatus=blocked` so it cannot be renamed
   * to `initial`. A stored checkpoint that fails authorization stays
   * `restoreBasis=checkpoint` with its original ref.
   */
  async restoreBundle(): Promise<ManagedSessionRestoreBundle> {
    const checkpoint = this.checkpoint;
    const identity: Pick<
      ManagedSessionRestoreBundle,
      'formatVersion' | 'sessionKey' | 'engine' | 'throughSequence'
    > = {
      formatVersion: MANAGED_SESSION_FORMAT_VERSION,
      sessionKey: this.sessionKey,
      engine: 'managed',
      throughSequence: this.committed,
    };
    if (checkpoint !== undefined) {
      const authorization = await this.harnessRunAuthorization();
      const bundle: ManagedSessionRestoreBundle = {
        ...identity,
        checkpointRef: checkpoint.stateRef,
        restoreBasis: 'checkpoint',
        restoreProofRef: null,
        recoveryStatus: authorization.status === 'runnable' ? 'ok' : 'blocked',
      };
      assertManagedSessionRestoreBundle(bundle);
      return bundle;
    }
    if (this.hasContinuation) {
      const bundle: ManagedSessionRestoreBundle = {
        ...identity,
        checkpointRef: null,
        restoreBasis: null,
        restoreProofRef: null,
        recoveryStatus: 'blocked',
      };
      assertManagedSessionRestoreBundle(bundle);
      return bundle;
    }
    const bundle: ManagedSessionRestoreBundle = {
      ...identity,
      checkpointRef: null,
      restoreBasis: 'initial',
      restoreProofRef: null,
      recoveryStatus: 'ok',
    };
    assertManagedSessionRestoreBundle(bundle);
    return bundle;
  }

  /**
   * Publishes the Harness state and commits the checkpoint that covers the log
   * up to this point. `boundary` is null for the first checkpoint a legitimate
   * initialisation establishes before any model request.
   */
  async commitCheckpoint(
    command:
      | ManagedSessionCommand
      | ((state: Buffer, coveredSequence: number) => ManagedSessionCommand),
    request: {
      state: Buffer | HarnessCheckpointV1;
      boundary: string | null;
      toolAction?: {
        readonly requestId: string;
        readonly kind: string;
        readonly inputRevision: number;
        readonly optionsRef: ManagedSessionDurableRef;
      };
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCheckpointReceipt> {
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to commit checkpoints.',
      );
    }
    const held = actor.activation;
    if (actor.class !== 'harness' || held === undefined) {
      throw new ManagedSessionConflictError(
        'only the current harness may commit a checkpoint.',
      );
    }
    return this.runSerial(async () => {
      const action = request.toolAction;
      if (action && this.actions.has(action.requestId)) {
        throw new ManagedSessionConflictError('The approval already exists.');
      }
      const previous = this.checkpoint;
      const checkpointId = `ckpt-${this.committed + (action ? 2 : 1)}`;
      const covered = this.committed;
      const previousCheckpointId = previous?.checkpointId ?? null;
      const parsed = Buffer.isBuffer(request.state)
        ? tryParseHarnessCheckpointV1(request.state)
        : {
            ok: true as const,
            checkpoint: parseHarnessCheckpointObject(
              request.state as unknown as ManagedSessionJsonValue,
            ),
          };
      const prepared = parsed.ok
        ? await this.checkpointHistory!.prepare(
            {
              ...parsed.checkpoint,
              identity: {
                ...parsed.checkpoint.identity,
                checkpointId,
                coveredSequence: covered,
                previousCheckpointId,
              },
              resume: { ...parsed.checkpoint.resume, throughSequence: covered },
            },
            previous?.stateRef,
          )
        : undefined;
      const state = prepared?.bytes ?? (request.state as Buffer);
      const assignedCommand =
        typeof command === 'function' ? command(state, covered) : command;
      const stateRef = await store.publish('managed-checkpoint', state);
      const receipt = await this.commit(
        assignedCommand,
        [
          ...(action
            ? [
                {
                  v: MANAGED_SESSION_FORMAT_VERSION,
                  sequence: this.committed + 1,
                  eventId: `action:${action.requestId}:requested`,
                  sessionKey: assignedCommand.sessionKey,
                  kind: 'action.changed',
                  occurredAt: this.now(),
                  subject: {
                    type: 'activation',
                    scopeId: held.activationId,
                    activationId: held.activationId,
                    epoch: held.epoch,
                  },
                  payload: {
                    ...action,
                    source: 'tool_call',
                    state: 'requested',
                    decisionRef: null,
                  },
                },
              ]
            : []),
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + (action ? 2 : 1),
            eventId: checkpointId,
            sessionKey: assignedCommand.sessionKey,
            kind: 'checkpoint.committed',
            occurredAt: this.now(),
            subject: {
              type: 'activation',
              scopeId: held.activationId,
              activationId: held.activationId,
              epoch: held.epoch,
            },
            payload: {
              checkpointId,
              coveredSequence: covered,
              previousCheckpointId,
              stateRef,
              boundary: request.boundary,
            },
          },
        ],
        action ? [actor, actor] : [actor],
      );
      const checkpoint = this.checkpoint;
      if (checkpoint === undefined) {
        throw new ManagedSessionRecordError(
          'checkpoint was committed but not recorded.',
        );
      }
      if (prepared) this.checkpointHistory!.remember(stateRef, prepared);
      return { receipt, checkpoint };
    });
  }

  /**
   * Safety point A/D: a finished turn with no pending Harness work. The
   * terminal `turn.settled` event and the next-turn-ready checkpoint land in
   * one transaction. Storage forbids covering events from this transaction, so
   * `coveredSequence` is the prefix already committed before this call; the
   * settle event is the atomic companion, not part of coverage.
   */
  async commitTurnComplete(
    command: ManagedSessionCommand,
    request: {
      readonly turn: {
        readonly turnId: string;
        readonly outcome: string;
        readonly stopReason: string | null;
        readonly resultRef: ManagedSessionDurableRef;
        readonly usageRef?: ManagedSessionDurableRef | null;
        readonly occurredAt: number;
        readonly eventId: string;
      };
      readonly boundary: string;
      readonly state: (
        identity: {
          readonly checkpointId: string;
          readonly coveredSequence: number;
          readonly previousCheckpointId: string | null;
        },
        previous: HarnessCheckpointV1,
      ) => Buffer | HarnessCheckpointV1;
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCheckpointReceipt> {
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to commit checkpoints.',
      );
    }
    const held = actor.activation;
    if (actor.class !== 'harness' || held === undefined) {
      throw new ManagedSessionConflictError(
        'only the current harness may commit a checkpoint.',
      );
    }
    return this.runSerial(async () => {
      const authorization = await this.harnessRunAuthorization();
      if (authorization.status !== 'runnable') {
        throw new ManagedSessionConflictError(
          'turn-complete checkpoint requires a runnable Harness checkpoint.',
        );
      }
      const previous = authorization.checkpoint;
      if (!HARNESS_MODEL_START_PHASES.has(previous.continuation.phase)) {
        throw new ManagedSessionConflictError(
          'turn-complete checkpoint requires no pending Harness work.',
        );
      }
      const covered = this.committed;
      const checkpointId = `ckpt-${covered + 2}`;
      const previousCheckpointId = this.checkpoint?.checkpointId ?? null;
      const state = request.state(
        {
          checkpointId,
          coveredSequence: covered,
          previousCheckpointId,
        },
        previous,
      );
      const parsed = Buffer.isBuffer(state)
        ? tryParseHarnessCheckpointV1(state)
        : {
            ok: true as const,
            checkpoint: parseHarnessCheckpointObject(
              state as unknown as ManagedSessionJsonValue,
            ),
          };
      if (!parsed.ok) {
        throw new ManagedSessionRecordError(
          parsed.message ?? 'turn-complete checkpoint state is not Harness v1.',
        );
      }
      if (
        parsed.checkpoint.identity.checkpointId !== checkpointId ||
        parsed.checkpoint.identity.coveredSequence !== covered ||
        parsed.checkpoint.identity.previousCheckpointId !==
          previousCheckpointId ||
        !managedSessionKeysEqual(
          parsed.checkpoint.identity.sessionKey,
          this.sessionKey,
        )
      ) {
        throw new ManagedSessionConflictError(
          'turn-complete checkpoint identity does not match the assigned coverage.',
        );
      }
      if (
        !HARNESS_MODEL_START_PHASES.has(parsed.checkpoint.continuation.phase)
      ) {
        throw new ManagedSessionConflictError(
          'turn-complete checkpoint requires no pending Harness work.',
        );
      }
      const prepared = await this.checkpointHistory!.prepare(
        parsed.checkpoint,
        this.checkpoint?.stateRef,
      );
      const stateRef = await store.publish(
        'managed-checkpoint',
        prepared.bytes,
      );
      const subject = {
        type: 'activation' as const,
        scopeId: held.activationId,
        activationId: held.activationId,
        epoch: held.epoch,
      };
      const receipt = await this.commit(
        command,
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: covered + 1,
            eventId: request.turn.eventId,
            sessionKey: command.sessionKey,
            kind: 'turn.settled',
            occurredAt: request.turn.occurredAt,
            subject,
            payload: {
              turnId: request.turn.turnId,
              outcome: request.turn.outcome,
              stopReason: request.turn.stopReason,
              resultRef: request.turn.resultRef,
              usageRef: request.turn.usageRef ?? null,
              pendingOwnersRef: null,
            },
          },
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: covered + 2,
            eventId: checkpointId,
            sessionKey: command.sessionKey,
            kind: 'checkpoint.committed',
            occurredAt: this.now(),
            subject,
            payload: {
              checkpointId,
              coveredSequence: covered,
              previousCheckpointId,
              stateRef,
              boundary: request.boundary,
            },
          },
        ],
        [actor, actor],
      );
      const checkpoint = this.checkpoint;
      if (checkpoint === undefined) {
        throw new ManagedSessionRecordError(
          'checkpoint was committed but not recorded.',
        );
      }
      this.checkpointHistory!.remember(stateRef, prepared);
      return { receipt, checkpoint };
    });
  }

  /**
   * Reads the physical bytes the newest checkpoint references. Paged roots are
   * not Harness v1; use readParsedCheckpointState for a logical Harness view.
   * A checkpoint whose body cannot be resolved is a blocked recovery, not an
   * empty one, so resource-store failures propagate.
   */
  async readCheckpointState(): Promise<Buffer | undefined> {
    const current = this.checkpoint;
    if (current === undefined) return undefined;
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to read checkpoints.',
      );
    }
    return store.read(current.stateRef);
  }

  async readParsedCheckpointState(): Promise<
    HarnessCheckpointParseResult | undefined
  > {
    const current = this.checkpoint;
    if (!current) return undefined;
    if (!this.checkpointHistory) {
      throw new ManagedSessionRecordError(
        'a resource store is required to read checkpoints.',
      );
    }
    return this.checkpointHistory.tryRead(current.stateRef);
  }

  /**
   * Whether a Harness may run from the current restore basis. A stored
   * checkpoint is not runnable until its nine-group v1 state parses and
   * matches this session; opaque historical blobs stay `restoreBasis=
   * checkpoint` but authorize as blocked.
   */
  async harnessRunAuthorization(): Promise<HarnessRunAuthorization> {
    const basis = this.restoreBasis();
    if (basis === 'initial') return { status: 'initial' };
    if (basis === 'blocked') {
      return { status: 'blocked', reason: 'missing_checkpoint' };
    }
    const expected = this.checkpoint;
    if (expected === undefined) {
      return { status: 'blocked', reason: 'missing_checkpoint' };
    }
    let parsed: HarnessCheckpointParseResult;
    try {
      const state = await this.readParsedCheckpointState();
      if (!state) return { status: 'blocked', reason: 'missing_state' };
      parsed = state;
    } catch (error) {
      if (error instanceof ManagedSessionRecordError) {
        return {
          status: 'blocked',
          reason: 'missing_state',
          message: error.message,
        };
      }
      throw error;
    }
    if (!parsed.ok) {
      return {
        status: 'blocked',
        reason: parsed.reason === 'opaque' ? 'opaque_state' : 'invalid_state',
        message: parsed.message,
      };
    }
    return authorizeParsedHarnessCheckpoint(parsed.checkpoint, {
      sessionKey: this.sessionKey,
      checkpointId: expected.checkpointId,
      coveredSequence: expected.coveredSequence,
    });
  }

  /**
   * Every domain may commit into any header this writer creates: readers
   * since #12837 parse them all, so nothing here distinguishes Sessions
   * by their minimumReader. Only the enablement list gates a domain.
   */
  private assertDomainAdmittable(domain: ManagedSessionDomain): void {
    assertManagedSessionDomainEnabled(domain);
  }

  /**
   * Commits one registered domain record. The body is published as a resource
   * first, because the event carries only a reference to it; the authority
   * composes the envelope so a caller cannot choose its own revision or break
   * the per-domain chain.
   */
  async commitDomainRecord(
    command: ManagedSessionCommand,
    request: {
      domain: ManagedSessionDomain;
      content: Readonly<Record<string, unknown>>;
      configBinding?: ManagedConfigBinding;
    },
    actor: ManagedSessionActor,
    options?: ManagedSessionAppendOptions,
  ): Promise<ManagedSessionDomainReceipt> {
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to commit domain records.',
      );
    }
    return this.runSerial(async () => {
      // A retry returns what it committed even if the domain was disabled
      // since.
      const replayed = this.replayedDomain(command, request.domain);
      if (replayed !== undefined) return replayed;
      assertExtensionActor(actor.class);
      assertCommandIdentity(command);
      this.assertDomainAdmittable(request.domain);
      // Refused before publishing, so a retry loop leaves no body behind.
      this.assertCommandWritable(command);
      this.assertExpectedSequence(command);
      assertManagedSessionDomainRecordContent(
        request.domain,
        request.content,
        this.sessionKey.sessionId,
      );
      const previous = this.domainRecords.get(request.domain);
      if (request.domain === 'config_install') {
        if (isManagedExtensionConfig(request.content)) {
          const content = parseManagedConfigInstallContent(request.content);
          const saved = previous
            ? JSON.parse(
                (await store.read(previous.recordRef)).toString('utf8'),
              )
            : undefined;
          const previousRecord = isManagedExtensionConfig(saved)
            ? parseManagedConfigInstallRecord(saved)
            : undefined;
          let activeRecord:
            | ReturnType<typeof parseManagedConfigInstallRecord>
            | undefined;
          if (previousRecord?.phase === 'failed') {
            let cursor:
              | ReturnType<typeof parseManagedConfigInstallRecord>
              | undefined = previousRecord;
            for (
              let step = 0;
              step < 4096 && cursor && cursor.phase !== 'active';
              step++
            ) {
              if (!cursor.previousRecordRef) {
                cursor = undefined;
                break;
              }
              const prior = JSON.parse(
                (await store.read(cursor.previousRecordRef)).toString('utf8'),
              );
              cursor = isManagedExtensionConfig(prior)
                ? parseManagedConfigInstallRecord(prior)
                : undefined;
            }
            if (cursor?.phase === 'active') activeRecord = cursor;
          }
          assertManagedConfigInstallSuccessor(
            previousRecord,
            content,
            activeRecord,
          );
          if (
            content.command.operationId !== command.commandId ||
            (content.phase === 'committed'
              ? JSON.stringify(request.configBinding) !==
                JSON.stringify(managedConfigBinding(content))
              : request.configBinding !== undefined)
          )
            throw new ManagedSessionConflictError(
              'Extension configuration binding conflicts.',
            );
        } else {
          const saved = previous
            ? JSON.parse(
                (await store.read(previous.recordRef)).toString('utf8'),
              )
            : undefined;
          const commandBody = request.content['command'];
          if (
            isManagedExtensionConfig(saved) ||
            request.content['kind'] !== 'hosted-mcp-settings' ||
            !commandBody ||
            typeof commandBody !== 'object' ||
            !('expectedRevision' in commandBody) ||
            commandBody.expectedRevision !== (previous?.revision ?? 0) ||
            request.configBinding !== undefined
          ) {
            throw new ManagedSessionConflictError(
              'MCP settings revision conflicts.',
            );
          }
        }
      } else if (request.configBinding !== undefined) {
        throw new ManagedSessionConflictError(
          'Only an extension configuration install may bind configuration.',
        );
      }
      let content = request.content;
      const incomingTitleRevision = content['managedRenameRevision'];
      if (
        request.domain === 'session_metadata' &&
        incomingTitleRevision !== undefined &&
        (typeof incomingTitleRevision !== 'string' ||
          !/^[1-9][0-9]{0,18}$/u.test(incomingTitleRevision) ||
          BigInt(incomingTitleRevision) > 9223372036854775807n)
      ) {
        throw new ManagedSessionRecordError('Invalid Session title revision.');
      }
      if (request.domain === 'session_metadata' && previous !== undefined) {
        const saved = JSON.parse(
          (await store.read(previous.recordRef)).toString('utf8'),
        ) as Record<string, unknown>;
        const savedRevision = saved['managedRenameRevision'];
        const requestedRevision = content['managedRenameRevision'];
        if (savedRevision !== undefined) {
          if (
            typeof savedRevision !== 'string' ||
            !/^[1-9][0-9]*$/u.test(savedRevision)
          ) {
            throw new ManagedSessionRecordError(
              'Invalid persisted Session title revision.',
            );
          }
          if (
            requestedRevision !== undefined &&
            (typeof requestedRevision !== 'string' ||
              !/^[1-9][0-9]*$/u.test(requestedRevision) ||
              BigInt(requestedRevision) <= BigInt(savedRevision))
          ) {
            throw new ManagedSessionTitleSupersededError();
          }
          // Local/manual title writers retain the hosted ordering watermark.
          content = {
            ...content,
            managedRenameRevision: requestedRevision ?? savedRevision,
          };
        }
      }
      const revision = (previous?.revision ?? 0) + 1;
      const recordRef = await store.publish(
        `managed-${request.domain}`,
        Buffer.from(
          // The envelope comes last so a content key can never overwrite the
          // operationId/revision/previousRecordRef this method composes.
          JSON.stringify({
            ...content,
            operationId: command.commandId,
            revision,
            previousRecordRef: previous?.recordRef ?? null,
          }),
          'utf8',
        ),
      );
      const receipt = await this.commit(
        command,
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + 1,
            eventId: `${request.domain}:${revision}`,
            sessionKey: command.sessionKey,
            kind: 'domain.committed',
            occurredAt: this.now(),
            payload: {
              domain: request.domain,
              version: MANAGED_SESSION_FORMAT_VERSION,
              operationId: command.commandId,
              recordRef,
            },
          },
          ...(request.configBinding
            ? [
                {
                  v: MANAGED_SESSION_FORMAT_VERSION,
                  sequence: this.committed + 2,
                  eventId: `config-bound:${request.configBinding.revision}`,
                  sessionKey: command.sessionKey,
                  kind: 'config.bound' as const,
                  occurredAt: this.now(),
                  payload: { ...request.configBinding },
                },
              ]
            : []),
        ],
        request.configBinding ? [actor, actor] : [actor],
        undefined,
        options,
      );
      if (receipt.replayed) {
        throw new ManagedSessionConflictError(
          `command ${command.commandId} was committed without a domain record.`,
        );
      }
      return { receipt, recordRef, revision };
    });
  }

  /**
   * Commits one revision of a Stage H record (managed-extension-record/1).
   * The resource holds exactly the closed body; its revision chain is keyed
   * by the record's own identity and follows the journal, so the first
   * revision must open its run and each later one must be a successor of the
   * one before. An input commits in the same transaction, together with the
   * wake the authority generates for it. The Store refuses both events inside
   * a commit batch and a refusal stops this writer's appends, so a commit
   * carrying an input must never be marked `batchWithNext`.
   */
  async commitExtensionRecord(
    command: ManagedSessionCommand,
    request: {
      readonly domain: ManagedSessionDomain;
      readonly record: unknown;
      readonly input?: ManagedSessionInputRequest;
    },
    actor: ManagedSessionActor,
    options?: ManagedSessionAppendOptions,
  ): Promise<ManagedSessionExtensionReceipt> {
    return this.commitExtensionRecordWithCompaction(
      command,
      request,
      actor,
      undefined,
      undefined,
      options,
    );
  }

  commitHistoryMaintenance(
    command: ManagedSessionCommand,
    request: {
      readonly record: HistoryMaintenance;
      readonly compaction?: ManagedHistoryCompaction;
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionExtensionReceipt> {
    if (actor.class !== 'harness' || actor.activation === undefined)
      return Promise.reject(
        new ManagedSessionConflictError(
          'History maintenance requires the current Harness.',
        ),
      );
    return this.commitExtensionRecordWithCompaction(
      command,
      { domain: 'history_maintenance', record: request.record },
      { class: 'trusted_entry' },
      request.compaction && { ...request.compaction, actor },
      actor,
    );
  }

  private async commitExtensionRecordWithCompaction(
    command: ManagedSessionCommand,
    request: {
      readonly domain: ManagedSessionDomain;
      readonly record: unknown;
      readonly input?: ManagedSessionInputRequest;
    },
    actor: ManagedSessionActor,
    compaction?: ManagedHistoryCompaction & {
      readonly actor: ManagedSessionActor;
    },
    maintenanceActor?: ManagedSessionActor,
    options?: ManagedSessionAppendOptions,
  ): Promise<ManagedSessionExtensionReceipt> {
    const body = MANAGED_EXTENSION_RECORD_BODIES[request.domain];
    if (body === undefined) {
      throw new ManagedSessionRecordError(
        `domain ${request.domain} has no Stage H record body.`,
      );
    }
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to commit domain records.',
      );
    }
    return this.runSerial(async () => {
      // A retry returns what it committed even if the domain was disabled
      // since.
      const replayed = this.replayedExtension(command);
      if (replayed !== undefined) return replayed;
      if (request.domain === 'history_maintenance') {
        const held = maintenanceActor?.activation;
        const active = this.currentActivation;
        if (
          !held ||
          active?.phase !== 'active' ||
          active.activationId !== held.activationId ||
          active.epoch !== held.epoch
        )
          throw new ManagedSessionConflictError(
            'History maintenance requires the current Harness activation.',
          );
      }
      // Every refusal the caller decides runs before any body publishes.
      assertExtensionActor(actor.class);
      assertCommandIdentity(command);
      if (request.input !== undefined) {
        const preflight = inputEvents(
          command,
          request.input,
          this.committed + 2,
          this.now(),
        );
        preflight.forEach((event, index) => {
          const parsed = parseManagedSessionEvent(event);
          assertManagedSessionEventActor(parsed, INPUT_ACTORS[index]!.class);
          if (this.hasCommittedEvent(parsed.eventId)) {
            throw new ManagedSessionConflictError(
              `event id ${parsed.eventId} is already committed.`,
            );
          }
        });
      }
      if (request.domain !== 'child_run') {
        this.assertDomainAdmittable(request.domain);
      }
      const incoming = compaction
        ? {
            ...(request.record as HistoryMaintenance),
            compactionRevision: this.committed + 1,
          }
        : request.record;
      const parsed = body.parse(incoming);
      if (request.domain === 'history_maintenance') {
        const maintenance = parseHistoryMaintenance(parsed.record);
        const active = this.activeHistoryMaintenance;
        if (active && active.operationId !== maintenance.operationId)
          throw new ManagedSessionConflictError(
            'Session history maintenance is active.',
          );
        if (
          (this.lastEventOfKind('context.compacted')?.sequence ?? 0) !==
          maintenance.expectedCompactionRevision
        )
          throw new ManagedSessionConflictError(
            'The history compaction revision changed.',
          );
        if (maintenance.phase === 'admitted') {
          const events = this.log.range(1, this.committed);
          const settled = new Set(
            events
              .filter((event) => event.kind === 'turn.settled')
              .map((event) => event.payload['turnId']),
          );
          const now = this.now();
          if (
            maintenance.historyCutSequence > this.committed ||
            events.some(
              (event) =>
                (event.kind === 'message.committed' &&
                  event.sequence > maintenance.historyCutSequence) ||
                (event.kind === 'input.accepted' &&
                  !settled.has(event.payload['turnId']) &&
                  // A not-yet-due loop wakeup is deferred, not about to run:
                  // it must not hold compaction for its whole delay window.
                  // Its continuation re-reads guidance after a compaction, so
                  // compacting beneath it is safe. A due loop input still blocks.
                  !(
                    event.payload['source'] === 'loop' &&
                    typeof event.payload['notBefore'] === 'number' &&
                    event.payload['notBefore'] > now
                  )),
            )
          )
            throw new ManagedSessionConflictError(
              'Session history changed or has pending input.',
            );
        }
        if (
          (maintenance.outcome === 'compressed') !==
          (compaction !== undefined)
        )
          throw new ManagedSessionConflictError(
            'A compressed outcome commits together with its context snapshot.',
          );
        if (
          compaction &&
          (compaction.compactionId !== maintenance.operationId ||
            compaction.toSequence !== maintenance.historyCutSequence ||
            compaction.fromSequence !== this.compactedThroughSequence + 1 ||
            (this.lastEventOfKind('context.compacted')?.sequence ?? 0) !==
              maintenance.expectedCompactionRevision)
        )
          throw new ManagedSessionConflictError(
            'The history compaction basis changed.',
          );
      }
      if (request.domain === 'child_run') {
        // The one domain carries two capabilities with independent gates
        // (H3's shell, H4's child agent), so its admission is per kind,
        // decided from the parsed body.
        const child = parseChildRun(parsed.record);
        assertManagedSessionChildRunKindEnabled(child.kind);
        if (isChildSessionRun(child) && child.predecessorChildRunId !== null) {
          assertManagedSessionChildContinuationEnabled();
        }
      }
      await this.verifyExtensionResources(request.domain, parsed.record);
      await this.assertChannelRouteAdmittable(request.domain, parsed);
      this.assertExtensionRevision(
        request.domain,
        body,
        parsed,
        command.commandId,
        (message) => {
          throw new ManagedSessionConflictError(message);
        },
      );
      if (request.domain === 'session_message') {
        // H4d: a receipt and the input that carries its message are one
        // fact, so a redelivery that finds the receipt can never add a
        // second input. Checked after the chain rules, so a different
        // message under a taken id answers as the conflict it is.
        const message = parseSessionMessage(parsed.record);
        const opening =
          message.direction === 'inbound' &&
          this.extensionRecord(request.domain, parsed.recordId) === undefined;
        if (
          opening
            ? request.input?.inputId !== message.inputId
            : request.input !== undefined
        ) {
          throw new ManagedSessionConflictError(
            'An inbound session message opens together with its input, and no other revision carries one.',
          );
        }
      }
      if (request.domain === 'session_command' && request.input !== undefined) {
        // H4e-b3: a command is answered by the leader, never by waking a
        // model, so no revision of it ever carries an input.
        throw new ManagedSessionConflictError(
          'A session command never carries an input.',
        );
      }
      // Refused before publishing, so a retry loop leaves no body behind.
      this.assertCommandWritable(command);
      this.assertExpectedSequence(command);
      const recordRef = await store.publish(
        `managed-${request.domain}`,
        Buffer.from(JSON.stringify(parsed.record), 'utf8'),
      );
      const sequence = this.committed + (compaction ? 2 : 1);
      const occurredAt = this.now();
      const eventId = `${request.domain}:${
        (this.domainRecords.get(request.domain)?.revision ?? 0) + 1
      }`;
      const values: unknown[] = [
        {
          v: MANAGED_SESSION_FORMAT_VERSION,
          sequence,
          eventId,
          sessionKey: command.sessionKey,
          kind: 'domain.committed',
          occurredAt,
          payload: {
            domain: request.domain,
            version: MANAGED_SESSION_FORMAT_VERSION,
            operationId: command.commandId,
            recordRef,
          },
        },
      ];
      const actors = [actor];
      if (compaction) {
        const held = compaction.actor.activation!;
        values.unshift({
          v: MANAGED_SESSION_FORMAT_VERSION,
          sequence: sequence - 1,
          eventId: `compaction:${compaction.compactionId}`,
          sessionKey: command.sessionKey,
          kind: 'context.compacted',
          occurredAt,
          subject: { type: 'activation', scopeId: held.activationId, ...held },
          payload: {
            compactionId: compaction.compactionId,
            fromSequence: compaction.fromSequence,
            toSequence: compaction.toSequence,
            summaryRef: compaction.summaryRef,
            replacedMessageIds: [...compaction.replacedMessageIds],
            tokenCountsRef: null,
          },
        });
        actors.unshift(compaction.actor);
      }
      if (request.input !== undefined) {
        values.push(
          ...inputEvents(command, request.input, sequence + 1, occurredAt),
        );
        actors.push(...INPUT_ACTORS);
      }
      let applied = undefined as
        | Omit<ManagedSessionExtensionReceipt, 'receipt'>
        | undefined;
      const receipt = await this.commit(
        command,
        values,
        actors,
        {
          eventId,
          // Applied with the rest of the transaction's state, so no reader
          // sees the event committed and the record not.
          apply: () => {
            applied = this.applyExtensionRevision(
              sequence,
              occurredAt,
              command.commandId,
              request.domain,
              parsed,
              recordRef,
            );
          },
        },
        options,
      );
      if (applied === undefined) {
        // The command key named another transaction, which the replay
        // check above refuses before anything is published.
        throw new ManagedSessionConflictError(
          `command ${command.commandId} was committed without a Stage H record.`,
        );
      }
      return { receipt, ...applied };
    });
  }

  /** The latest committed revision of a Stage H record, if any. */
  extensionRecord(
    domain: ManagedSessionDomain,
    recordId: string,
  ): ManagedSessionExtensionRecord | undefined {
    return this.extensionRecords.get(
      managedExtensionRecordKey(this.sessionKey.sessionId, domain, recordId),
    );
  }

  extensionRecordsInDomain(
    domain: ManagedSessionDomain,
  ): readonly ManagedSessionExtensionRecord[] {
    return [...(this.extensionDomains.get(domain)?.values() ?? [])];
  }

  /**
   * The extension commit an earlier `commitExtensionRecord` or
   * `commitOperationReplayed` landed under this operation/command identity,
   * without the content comparison the commit path applies: a caller
   * answering a relayed operation's retry with its original result must
   * never rebuild the revision first (the rebuilt body would not
   * digest-match the committed one).
   */
  committedExtensionOperation(
    operation: string,
    commandId: string,
  ): CommittedExtensionOperation | undefined {
    const previous = this.extensionTransactions.get(
      managedSessionCommandKey(operation, commandId),
    );
    if (previous === undefined) {
      return undefined;
    }
    return this.operationFromTransaction(previous);
  }

  /**
   * The same lookup without the operation-name key: an idempotency key is
   * one operation on the public surface, so a retry under a different
   * operation kind must find the landing and conflict, not slip past into
   * a second commit. The transactions map is rebuilt from the journal on
   * reopen, so the check survives the control plane losing its own row.
   */
  committedExtensionOperationByCommandId(commandId: string):
    | {
        readonly operation: string;
        readonly result: CommittedExtensionOperation;
      }
    | undefined {
    const operation = this.extensionCommandIdToOperation.get(commandId);
    if (operation === undefined) {
      return undefined;
    }
    const previous = this.extensionTransactions.get(
      managedSessionCommandKey(operation, commandId),
    );
    if (previous === undefined) {
      return undefined;
    }
    const result = this.operationFromTransaction(previous);
    return result === undefined ? undefined : { operation, result };
  }

  private operationFromTransaction(
    previous: ManagedSessionCommittedTransaction,
  ): CommittedExtensionOperation | undefined {
    for (
      let sequence = previous.receipt.firstSequence;
      sequence <= previous.receipt.lastSequence;
      sequence++
    ) {
      const committed = this.extensionEvents.get(sequence);
      if (committed !== undefined) {
        return {
          kind: 'record',
          result: {
            receipt: {
              ...previous.receipt,
              committedSequence: this.committed,
              replayed: true,
            },
            ...committed,
          },
        };
      }
      const event = this.eventAtSequence(sequence);
      if (event?.kind === 'operation.replayed') {
        return {
          kind: 'replayed',
          receipt: {
            ...previous.receipt,
            committedSequence: this.committed,
            replayed: true,
          },
          domain: event.payload['domain'] as ManagedSessionDomain,
          recordId: event.payload['recordId'] as string,
          revision: event.payload['revision'] as number,
          recordRef: event.payload[
            'recordRef'
          ] as unknown as ManagedSessionDurableRef,
        };
      }
    }
    return undefined;
  }

  /**
   * Commits the decision to honor one extension-record operation without a
   * revision: an unchanged mutation's outcome must survive the caller's
   * answer the way a revision would, or its retry — after a lost answer —
   * would apply its content over a revision another request committed
   * meanwhile. The marker names the extension record revision it honored;
   * it revises nothing itself.
   */
  async commitOperationReplayed(
    command: ManagedSessionCommand,
    request: {
      readonly domain: ManagedSessionDomain;
      readonly recordId: string;
      readonly revision: number;
      readonly recordRef: ManagedSessionDurableRef;
    },
    actor: ManagedSessionActor,
  ): Promise<ManagedSessionCommitReceipt> {
    return this.runSerial(async () => {
      // The replay answer belongs to this Session's own command log: a
      // command keyed to another Session falls through to
      // assertCommandWritable's fence, the way the sibling replay paths
      // (replayedDomain, replayedExtension) already do.
      const replayed = managedSessionKeysEqual(
        command.sessionKey,
        this.sessionKey,
      )
        ? this.committedExtensionOperation(command.operation, command.commandId)
        : undefined;
      if (replayed !== undefined) {
        return replayed.kind === 'record'
          ? replayed.result.receipt
          : replayed.receipt;
      }
      assertExtensionActor(actor.class);
      assertCommandIdentity(command);
      const record = this.extensionRecord(request.domain, request.recordId);
      if (
        record === undefined ||
        record.revision !== request.revision ||
        record.recordRef.resourceId !== request.recordRef.resourceId ||
        record.recordRef.digest !== request.recordRef.digest
      ) {
        throw new ManagedSessionConflictError(
          `operation replay of ${request.domain}/${request.recordId} at revision ${request.revision} names no committed revision.`,
        );
      }
      // Refused before publishing, so a retry loop leaves no body behind.
      this.assertCommandWritable(command);
      this.assertExpectedSequence(command);
      const receipt = await this.commit(
        command,
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + 1,
            eventId: `operation.replayed:${command.commandId}`,
            sessionKey: command.sessionKey,
            kind: 'operation.replayed',
            occurredAt: this.now(),
            payload: {
              domain: request.domain,
              recordId: request.recordId,
              revision: request.revision,
              // The authoritative ref of the honored revision, not the
              // caller's: the guard above proves resourceId and digest,
              // and the marker must answer the ref the record carries.
              recordRef: record.recordRef,
            },
          },
        ],
        [actor],
      );
      return receipt;
    });
  }

  /**
   * The Stage H resources read and verified when this log was opened, by
   * resource ID: each record, together with every resource its body
   * references. A caller verifying a wider closure can skip them, still
   * checking that no other reference names the same ID differently, and must
   * itself descend into what those referenced resources reference in turn.
   * Only a log opened with `retainVerifiedResources` keeps them, and only
   * until the first call takes them; a later call returns none.
   */
  async takeVerifiedExtensionResources(): Promise<
    ReadonlyMap<string, ManagedSessionDurableRef>
  > {
    const verified = new Map<string, ManagedSessionDurableRef>();
    for (const [resourceId, entry] of this.verifiedResources) {
      await entry.verified;
      verified.set(resourceId, entry.ref);
    }
    this.verifiedResources.clear();
    return verified;
  }

  /**
   * The Session's task list, rebuilt from the committed records: newest
   * first, then by task ID, both descending.
   */
  taskViews(): readonly ManagedSessionTaskView[] {
    return [...this.extensionRecords.values()]
      .map((record) => record.task)
      .filter((task): task is ManagedSessionTaskView => task !== null)
      .sort((left, right) =>
        left.createdAt !== right.createdAt
          ? right.createdAt - left.createdAt
          : left.taskId < right.taskId
            ? 1
            : -1,
      );
  }

  /**
   * Issues an OperationGrant for the owner of a committed record, so it can
   * finish the listed phases without a model activation. The operation, the
   * revision and the plan come from committed facts: the command that opened
   * the record, its current revision and that revision's resource. The
   * owner, the Workspace generation and the phases are the caller's, and the
   * slices that register phases add their checks. Nothing is journaled, so
   * issuing again later renews the grant, and the Runtime's gate accepts
   * another owner or scope only under a new revision of the record.
   */
  issueOperationGrant(request: {
    readonly domain: ManagedSessionDomain;
    readonly recordId: string;
    readonly ownerId: string;
    readonly workspaceGeneration: string;
    readonly phases: readonly string[];
    readonly leaseDurationMs: number;
  }): OperationGrant {
    const record = this.extensionRecord(request.domain, request.recordId);
    if (record === undefined) {
      throw new ManagedSessionConflictError(
        `no ${request.domain} record ${request.recordId} is committed.`,
      );
    }
    return parseOperationGrant({
      sessionKey: this.sessionKey,
      operationId: record.operationId,
      domain: request.domain,
      operationRevision: record.revision,
      ownerId: request.ownerId,
      workspaceGeneration: request.workspaceGeneration,
      resourceScope: {
        recordRef: record.recordRef,
        phases: [...request.phases],
      },
      leaseDurationMs: request.leaseDurationMs,
      expiresAt: this.now() + request.leaseDurationMs,
    });
  }

  private findInMemoryTransaction(
    key: string,
  ): ManagedSessionCommittedTransaction | undefined {
    return this.extensionTransactions.get(key) ?? this.transactions.get(key);
  }

  /**
   * A retried command returns what it committed, before anything is
   * published again.
   */
  private replayedDomain(
    command: ManagedSessionCommand,
    domain: ManagedSessionDomain,
  ): ManagedSessionDomainReceipt | undefined {
    const previous = this.findInMemoryTransaction(
      managedSessionCommandKey(command.operation, command.commandId),
    );
    if (
      previous === undefined ||
      !managedSessionKeysEqual(command.sessionKey, this.sessionKey)
    ) {
      return undefined;
    }
    if (previous.contentDigest !== command.contentDigest) {
      throw new ManagedSessionConflictError(
        `command ${command.commandId} was already committed with different content.`,
      );
    }
    for (
      let sequence = previous.receipt.firstSequence;
      sequence <= previous.receipt.lastSequence;
      sequence++
    ) {
      const committed = this.domainEvents.get(sequence);
      // A retry naming another domain falls through to the conflict below
      // rather than resolving with the record its own domain committed.
      if (committed !== undefined && committed.domain === domain) {
        return {
          receipt: {
            ...previous.receipt,
            committedSequence: this.committed,
            replayed: true,
          },
          revision: committed.revision,
          recordRef: committed.recordRef,
        };
      }
    }
    throw new ManagedSessionConflictError(
      `command ${command.commandId} was committed without a domain record.`,
    );
  }

  /**
   * A retried command returns what it committed, before anything is
   * published again.
   */
  private replayedExtension(
    command: ManagedSessionCommand,
  ): ManagedSessionExtensionReceipt | undefined {
    const previous = this.findInMemoryTransaction(
      managedSessionCommandKey(command.operation, command.commandId),
    );
    if (
      previous === undefined ||
      !managedSessionKeysEqual(command.sessionKey, this.sessionKey)
    ) {
      return undefined;
    }
    if (previous.contentDigest !== command.contentDigest) {
      throw new ManagedSessionConflictError(
        `command ${command.commandId} was already committed with different content.`,
      );
    }
    for (
      let sequence = previous.receipt.firstSequence;
      sequence <= previous.receipt.lastSequence;
      sequence++
    ) {
      const committed = this.extensionEvents.get(sequence);
      if (committed !== undefined) {
        return {
          receipt: {
            ...previous.receipt,
            committedSequence: this.committed,
            replayed: true,
          },
          ...committed,
        };
      }
    }
    throw new ManagedSessionConflictError(
      `command ${command.commandId} was committed without a Stage H record.`,
    );
  }

  /**
   * H5b: a route chain opens and rebinds only for an enabled adapter. The
   * committed policy names the adapter, so the gate reads the policy the
   * closure just verified; a rebind may change the policyRef, so the gate
   * runs on every channel route revision, not only the opening one.
   */
  private async assertChannelRouteAdmittable(
    domain: ManagedSessionDomain,
    parsed: ReturnType<ManagedExtensionRecordBody['parse']>,
  ): Promise<void> {
    if (domain !== 'channel_route') return;
    const policy = decodeChannelPolicy(
      await this.resources!.read(parseChannelRoute(parsed.record).policyRef),
    );
    assertManagedSessionChannelAdapterEnabled(policy.adapter);
  }

  /**
   * `operationId` is the command that commits the revision. The command that
   * opens a record becomes its operation, so it may open no other record.
   */
  private assertExtensionRevision(
    domain: ManagedSessionDomain,
    body: ManagedExtensionRecordBody,
    parsed: ReturnType<ManagedExtensionRecordBody['parse']>,
    operationId: string,
    reject: (message: string) => never,
  ): void {
    const previous = this.extensionRecord(domain, parsed.recordId);
    if (domain === 'schedule') {
      // H6b: a definition lives in its target Session, and only the modes
      // the mode gate names open a chain (decisions 1 and 13).
      // Every revision passes the mode gate: the mode is not a fixed key of
      // the chain, so a later revision could otherwise name a mode no
      // first revision may open.
      const schedule = parseScheduleRecord(parsed.record);
      assertManagedSessionScheduleSessionModeEnabled(schedule.sessionMode);
      if (
        schedule.sessionMode === 'persistent' &&
        schedule.targetSessionId !== this.sessionKey.sessionId
      ) {
        reject(
          'Schedule targetSessionId must be this Session for a persistent definition.',
        );
      }
    }
    if (domain === 'automation_run' && previous === undefined) {
      // H6b: a run binds to its live definition at the current revision,
      // and its id is the derivation of its own occurrence, so a second
      // claim of one occurrence meets the committed run (decisions 2, 3).
      const run = parseAutomationRunRecord(parsed.record);
      const target = this.extensionRecord('schedule', run.scheduleId);
      const schedule =
        target === undefined ? undefined : parseScheduleRecord(target.record);
      if (
        schedule === undefined ||
        isTerminalRunState(schedule.run.state) ||
        schedule.definitionRevision !== run.definitionRevision ||
        schedule.sessionMode !== run.sessionMode ||
        schedule.targetSessionId !== run.targetSessionId
      ) {
        reject(
          'Automation run must bind to its live definition at the current revision.',
        );
      }
      if (
        run.automationRunId !==
        automationRunId(run.scheduleId, run.occurrenceKey)
      ) {
        reject(
          'Automation run id must be derived from its definition and occurrence.',
        );
      }
    }
    if (domain === 'automation_run' && previous !== undefined) {
      // A claim-shaped revision against a run the chain already holds is a
      // second claim of that occurrence: the committed run answers it, not
      // a no-op revision that shifts every later step's number (decision
      // 2). Generic replay by command id never reaches this branch.
      const run = parseAutomationRunRecord(parsed.record);
      if (run.run.state === 'admitted') {
        reject('A second claim of one occurrence meets the committed run.');
      }
    }
    if (domain === 'channel_delivery' && previous === undefined) {
      // H5c: a delivery goes out through a committed, live binding at the
      // revision it was planned against — never through a retired route or
      // one re-keyed since the plan.
      const delivery = parseChannelDelivery(parsed.record);
      const route = this.extensionRecord('channel_route', delivery.routeId);
      const binding =
        route === undefined ? undefined : parseChannelRoute(route.record);
      if (
        binding === undefined ||
        binding.routeRevision !== delivery.routeRevision ||
        isTerminalRunState(binding.run.state)
      ) {
        reject(
          'Channel delivery must bind to its committed route at the pinned revision.',
        );
      }
    }
    if (domain === 'mcp_configuration') {
      for (const configuration of this.extensionRecordsInDomain(domain)) {
        if (
          !isDefinitionPinConsistent(
            configuration.run.definition,
            parsed.run.definition,
          )
        ) {
          reject('An MCP server revision cannot name two definition digests.');
        }
      }
    }
    if (domain === 'hook_registration') {
      // Every committed registration of a pin names the same digest, so the
      // indexed one decides as all of them would.
      const pin = parsed.run.definition!;
      const digest = this.hookDefinitionPins.get(hookDefinitionPinKey(pin));
      if (digest !== undefined && digest !== pin.definitionDigest) {
        reject('A Hook catalog revision cannot name two definition digests.');
      }
    }
    if (domain === 'hook_execution' && previous === undefined) {
      const execution = parseHookExecution(parsed.record);
      const registration = this.extensionRecord(
        'hook_registration',
        execution.registrationId,
      );
      if (
        registration?.run.state !== 'settled' ||
        JSON.stringify(registration.run.definition) !==
          JSON.stringify(execution.run.definition)
      ) {
        reject(
          'Hook execution must bind to its settled committed registration.',
        );
      }
      if (
        execution.onceKey !== null &&
        this.hookOnceKeys.has(execution.onceKey)
      ) {
        reject('Hook onceKey is already consumed in this Session.');
      }
      const occurrence = this.hookOccurrences.get(execution.occurrenceId);
      if (
        occurrence !== undefined &&
        (occurrence.ordinals.has(execution.ordinal) ||
          occurrence.registrationId !== execution.registrationId ||
          occurrence.eventName !== execution.eventName ||
          occurrence.planRef !== JSON.stringify(execution.planRef))
      ) {
        reject(
          'Hook occurrence must keep its registration, event and plan, with unique ordinals.',
        );
      }
    }
    if (domain === 'mcp_operation' && previous === undefined) {
      const operation = parseMcpOperation(parsed.record);
      const configuration = this.extensionRecord(
        'mcp_configuration',
        operation.configurationId,
      );
      const config =
        configuration === undefined
          ? undefined
          : parseMcpConfiguration(configuration.record);
      if (
        config === undefined ||
        config.releaseState !== 'active' ||
        config.run.state !== 'settled' ||
        config.serverId !== operation.serverId ||
        config.serverRevision !== operation.serverRevision ||
        config.configRevision !== operation.configRevision ||
        config.catalogRevision !== operation.catalogRevision ||
        config.connectionGeneration !== operation.connectionGeneration ||
        config.run.definition?.definitionDigest !==
          operation.run.definition?.definitionDigest
      ) {
        reject(
          'MCP operation must bind to its active committed configuration.',
        );
      }
    }
    if (domain === 'child_run') {
      const child = parseChildRun(parsed.record);
      if (
        isChildSessionRun(child) &&
        child.depth === 1 &&
        child.rootSessionId !== this.sessionKey.sessionId
      ) {
        reject(
          'Child run rootSessionId must be this Session for a first-level child.',
        );
      }
    }
    if (domain === 'child_acceptance') {
      const acceptance = parsed.record as ChildAcceptance;
      const target = this.extensionRecord('child_run', acceptance.childRunId);
      const child =
        target === undefined ? undefined : parseChildRun(target.record);
      if (child === undefined || !returnsAcceptedResult(child)) {
        reject(
          'Child acceptance must name a child Session run of this Session.',
        );
      }
      if (child.run.state !== 'settled' || child.stopReason !== 'completed') {
        reject(
          'Child acceptance must name a run that ended with its result committed.',
        );
      }
      if (
        child.ownerScopeId !== acceptance.parentScopeId ||
        child.resultVersion !== acceptance.resultVersion
      ) {
        reject(
          'Child acceptance must match its child run scope and result version.',
        );
      }
      const expectedCall =
        child.completion === 'tool' ? child.run.executionCallId : null;
      if (acceptance.parentExecutionCallId !== expectedCall) {
        reject(
          'Child acceptance must attach the completion call its child run names.',
        );
      }
      if (
        child.resultRef === null ||
        acceptance.contentDigest !== child.resultRef.digest ||
        child.terminalReceiptRef === null ||
        acceptance.terminalReceiptRef.digest !== child.terminalReceiptRef.digest
      ) {
        reject(
          'Child acceptance must bind the result and receipt its child run committed.',
        );
      }
    }
    if (domain === 'child_run') {
      // The reverse check of the acceptance's cross-record one (H4b
      // decision 7): the acceptance record is authoritative, so the run's
      // delivery may reach accepted/consumed only after the acceptance
      // chain exists, and may never retract to unknown/rejected once it
      // does. Before any acceptance, accepting → unknown stays legal as
      // the relay's retry vocabulary.
      const child = parseChildRun(parsed.record);
      if (returnsAcceptedResult(child)) {
        const delivery = child.run.delivery!.state;
        const acceptance = this.extensionRecord(
          'child_acceptance',
          child.childRunId,
        );
        if (
          (delivery === 'accepted' || delivery === 'consumed') &&
          acceptance === undefined
        ) {
          reject(
            'Child run delivery reaches accepted or consumed only with its acceptance record.',
          );
        }
        if (
          (delivery === 'unknown' || delivery === 'rejected') &&
          acceptance !== undefined
        ) {
          reject(
            'Child run delivery cannot go unknown or rejected after its acceptance record.',
          );
        }
      }
    }
    if (domain === 'child_run' && previous === undefined) {
      // H4d's continueChildRun: a continuation opens a new run after a
      // completed one of this Session, in its scope, tree, workspace and
      // definition, and a predecessor is continued at most once, so the
      // chain stays linear. A continuation proven never to have started
      // left the predecessor untouched, so it releases it.
      const child = parseChildRun(parsed.record);
      if (isChildSessionRun(child) && child.predecessorChildRunId !== null) {
        const named = this.extensionRecord(
          'child_run',
          child.predecessorChildRunId,
        );
        const predecessor =
          named === undefined ? undefined : parseChildRun(named.record);
        if (predecessor === undefined || predecessor.kind !== child.kind) {
          reject(
            'Child continuation must name a child run of this Session of its own kind.',
          );
        }
        if (predecessor.stopReason !== 'completed') {
          reject(
            'Child continuation must follow a run that completed with its result.',
          );
        }
        if (predecessor.stopRequested) {
          reject(
            'Child continuation cannot revive a run whose stop was requested.',
          );
        }
        if (
          predecessor.ownerScopeId !== child.ownerScopeId ||
          predecessor.rootSessionId !== child.rootSessionId ||
          predecessor.depth !== child.depth ||
          predecessor.workspaceMode !== child.workspaceMode ||
          predecessor.workingDirectory !== child.workingDirectory ||
          JSON.stringify(predecessor.run.definition) !==
            JSON.stringify(child.run.definition)
        ) {
          reject(
            "Child continuation must keep its predecessor's scope, tree, workspace and definition.",
          );
        }
        const continued = this.childContinuations.get(
          child.predecessorChildRunId,
        );
        const sibling =
          continued === undefined
            ? undefined
            : this.extensionRecord('child_run', continued)!.run;
        if (
          sibling !== undefined &&
          sibling.execution !== 'not_started_proven'
        ) {
          reject(
            'Child continuation must name a predecessor no other run continues.',
          );
        }
      }
    }
    if (domain === 'session_message') {
      // H4d: each journal proves what it holds. The records in the parent's
      // journal bind to its child run; a child's own lineage lives with the
      // control plane, whose store checks the other two routes.
      const message = parsed.record as SessionMessage;
      const self = this.sessionKey.sessionId;
      if (
        message.direction === 'outbound' &&
        message.senderSessionId !== self
      ) {
        reject('Outbound session message must be sent by this Session.');
      }
      if (message.direction === 'inbound' && message.targetSessionId !== self) {
        reject('Inbound session message must be addressed to this Session.');
      }
      if (
        (message.direction === 'outbound') ===
        (message.route === 'to_child')
      ) {
        const named = this.extensionRecord('child_run', message.childRunId);
        const child =
          named === undefined ? undefined : parseChildRun(named.record);
        if (child === undefined || !isChildSessionRun(child)) {
          reject(
            'Session message must name a child Session run of this Session.',
          );
        }
        if (message.direction === 'inbound') {
          // Before the attach the parent cannot tell its child's Session
          // yet: the delivery waits, it is not a forgery.
          if (child.childSessionId === null) {
            reject(
              'Session message from a child arrives only once its run attached.',
            );
          }
          if (message.senderSessionId !== child.childSessionId) {
            reject(
              'Session message from a child must come from the Session its run attached.',
            );
          }
        } else {
          if (previous === undefined && isTerminalRunState(child.run.state)) {
            reject(
              'Session message to a child must name a run that has not ended.',
            );
          }
          if (
            message.targetSessionId !== null &&
            message.targetSessionId !== child.childSessionId
          ) {
            reject(
              'Session message to a child must target the Session its run attached.',
            );
          }
        }
      }
    }
    if (domain === 'session_command') {
      // H4e-b3: each journal proves what it holds. The leader's receipt
      // binds to a child run of its own journal; a member's own lineage
      // lives with the control plane, whose store checks the outbound side.
      const command = parsed.record as SessionCommand;
      const self = this.sessionKey.sessionId;
      if (
        command.direction === 'outbound' &&
        command.senderSessionId !== self
      ) {
        reject('Outbound session command must be sent by this Session.');
      }
      if (command.direction === 'inbound') {
        if (command.targetSessionId !== self) {
          reject('Inbound session command must be addressed to this Session.');
        }
        const named = this.extensionRecord('child_run', command.childRunId);
        const child =
          named === undefined ? undefined : parseChildRun(named.record);
        if (child === undefined || !isChildSessionRun(child)) {
          reject(
            'Session command must name a child Session run of this Session.',
          );
        }
        if (child.childSessionId === null) {
          reject(
            'Session command from a child arrives only once its run attached.',
          );
        }
        if (command.senderSessionId !== child.childSessionId) {
          reject(
            'Session command from a child must come from the Session its run attached.',
          );
        }
      }
    }
    if (domain === 'team_state') {
      // H4e: a team lives in its lead's journal, and each member joins as a
      // live child Session run of the lead that no other team lists.
      const team = parseTeamState(parsed.record);
      if (team.leadSessionId !== this.sessionKey.sessionId) {
        reject('Team must be led by this Session.');
      }
      const before =
        previous === undefined ? [] : parseTeamState(previous.record).members;
      for (const member of team.members) {
        if (before.some((each) => each.childRunId === member.childRunId)) {
          continue;
        }
        const named = this.extensionRecord('child_run', member.childRunId);
        const child =
          named === undefined ? undefined : parseChildRun(named.record);
        if (
          child === undefined ||
          !isChildSessionRun(child) ||
          isTerminalRunState(child.run.state)
        ) {
          reject(
            'Team member must join as a child Session run of this Session that has not ended.',
          );
        }
        if (
          this.extensionRecordsInDomain('team_state').some(
            (other) =>
              other.recordId !== team.teamId &&
              parseTeamState(other.record).members.some(
                (each) => each.childRunId === member.childRunId,
              ),
          )
        ) {
          reject("Team member's child run must belong to no other team.");
        }
      }
    }
    if (
      domain === 'team_task' ||
      domain === 'team_message' ||
      domain === 'team_plan'
    ) {
      // H4e: every team record belongs to a team of this journal, and only
      // an active team takes new ones, so a closing team drains.
      const { teamId } = parsed.record as { teamId: string };
      const named = this.extensionRecord('team_state', teamId);
      const team =
        named === undefined ? undefined : parseTeamState(named.record);
      if (
        team === undefined ||
        (previous === undefined && team.lifecycle !== 'active')
      ) {
        reject('Team record must open in an active team of this Session.');
      }
      const takesPart = (name: string) =>
        name === MANAGED_TEAM_LEADER ||
        team.members.some((member) => member.name === name);
      if (domain === 'team_task') {
        const task = parseTeamTask(parsed.record);
        const earlier =
          previous === undefined ? undefined : parseTeamTask(previous.record);
        if (
          earlier === undefined &&
          this.extensionRecordsInDomain('team_task').some((other) => {
            const each = parseTeamTask(other.record);
            return each.teamId === teamId && each.number === task.number;
          })
        ) {
          reject('Team task number must be unique in its team.');
        }
        if (
          task.owner !== null &&
          task.owner !== earlier?.owner &&
          !takesPart(task.owner)
        ) {
          reject('Team task owner must be the leader or a member of its team.');
        }
        const added = task.blockedBy.filter(
          (blocker) => !earlier?.blockedBy.includes(blocker),
        );
        for (const blocker of added) {
          const other = this.extensionRecord('team_task', blocker);
          if (
            other === undefined ||
            parseTeamTask(other.record).teamId !== teamId
          ) {
            reject('Team task must be blocked only by tasks of its team.');
          }
        }
        // Only the new edges can close a cycle: one does exactly when this
        // task is reachable from a new blocker.
        const pending = [...added];
        const seen = new Set<string>();
        while (pending.length > 0) {
          const next = pending.pop()!;
          if (next === task.taskId) {
            reject('Team task dependencies must not form a cycle.');
          }
          if (seen.has(next)) continue;
          seen.add(next);
          pending.push(
            ...parseTeamTask(this.extensionRecord('team_task', next)!.record)
              .blockedBy,
          );
        }
      }
      if (domain === 'team_message') {
        const message = parseTeamMessage(parsed.record);
        // Every revision, not only the opening: the roster only grows, so a
        // lawful successor always passes, while one that readdresses the
        // message is refused before its recipient is looked up below.
        if (!takesPart(message.from) || !takesPart(message.to)) {
          reject(
            'Team message must travel between the leader and members of its team.',
          );
        }
        if (message.targetSessionId !== null) {
          // The leader is this Session; a member is the Session its run
          // attached, so a message to one not attached yet stays planned.
          let target: string | null = this.sessionKey.sessionId;
          if (message.to !== MANAGED_TEAM_LEADER) {
            const member = team.members.find(
              (each) => each.name === message.to,
            )!;
            const child = parseChildRun(
              this.extensionRecord('child_run', member.childRunId)!.record,
            );
            target = isChildSessionRun(child) ? child.childSessionId : null;
          }
          if (message.targetSessionId !== target) {
            reject('Team message must target the Session of its recipient.');
          }
        }
      }
      if (domain === 'team_plan' && previous === undefined) {
        const plan = parseTeamPlan(parsed.record);
        if (
          !team.members.some(
            (member) => member.name === plan.member && member.planModeRequired,
          )
        ) {
          reject(
            'Team plan must come from a member of its team that requires plan mode.',
          );
        }
      }
    }
    if (previous === undefined) {
      if (!body.isStart(parsed.record)) {
        reject(
          `the first revision of ${domain} record ${parsed.recordId} must open its run.`,
        );
      }
      const opened = this.openingOperations.get(operationId);
      if (opened !== undefined) {
        reject(
          `command ${operationId} already opened ${opened.domain} record ${opened.recordId}.`,
        );
      }
      return;
    }
    if (!body.isSuccessor(previous.record, parsed.record)) {
      reject(
        `${domain} record ${parsed.recordId} cannot follow its revision ${previous.revision}.`,
      );
    }
  }

  private applyExtensionRevision(
    sequence: number,
    occurredAt: number,
    operationId: string,
    domain: ManagedSessionDomain,
    parsed: ReturnType<ManagedExtensionRecordBody['parse']>,
    recordRef: ManagedSessionDurableRef,
  ): Omit<ManagedSessionExtensionReceipt, 'receipt'> {
    const sessionId = this.sessionKey.sessionId;
    const key = managedExtensionRecordKey(sessionId, domain, parsed.recordId);
    const previous = this.extensionRecords.get(key);
    const taskKind = MANAGED_EXTENSION_RECORD_BODIES[domain]!.taskKindOf(
      parsed.record,
    );
    const taskId = taskKind === null ? null : managedTaskId(key);
    const record: ManagedSessionExtensionRecord = Object.freeze({
      domain,
      recordId: parsed.recordId,
      revision: (previous?.revision ?? 0) + 1,
      operationId: previous?.operationId ?? operationId,
      recordRef,
      record: parsed.record,
      run: parsed.run,
      task:
        taskKind === null
          ? null
          : Object.freeze({
              taskId: taskId!,
              sessionId,
              kind: taskKind,
              ...projectManagedTask(
                previous?.task ?? null,
                parsed.run,
                occurredAt,
                domain === 'child_run'
                  ? parseChildRun(parsed.record).stopRequested
                  : false,
              ),
            }),
    });
    this.extensionRecords.set(key, record);
    let inDomain = this.extensionDomains.get(domain);
    if (inDomain === undefined) {
      inDomain = new Map();
      this.extensionDomains.set(domain, inDomain);
    }
    inDomain.set(key, record);
    // What admission indexes never changes across a record's revisions.
    if (previous === undefined) {
      this.openingOperations.set(operationId, {
        domain,
        recordId: parsed.recordId,
      });
      if (domain === 'hook_execution') {
        const execution = parseHookExecution(parsed.record);
        if (execution.onceKey !== null)
          this.hookOnceKeys.add(execution.onceKey);
        let occurrence = this.hookOccurrences.get(execution.occurrenceId);
        if (occurrence === undefined) {
          occurrence = {
            registrationId: execution.registrationId,
            eventName: execution.eventName,
            planRef: JSON.stringify(execution.planRef),
            ordinals: new Set(),
          };
          this.hookOccurrences.set(execution.occurrenceId, occurrence);
        }
        occurrence.ordinals.add(execution.ordinal);
      }
      if (domain === 'hook_registration') {
        const pin = parsed.run.definition!;
        this.hookDefinitionPins.set(
          hookDefinitionPinKey(pin),
          pin.definitionDigest,
        );
      }
      if (domain === 'child_run') {
        const child = parseChildRun(parsed.record);
        if (isChildSessionRun(child) && child.predecessorChildRunId !== null) {
          this.childContinuations.set(
            child.predecessorChildRunId,
            child.childRunId,
          );
        }
      }
    }
    const committed = Object.freeze({
      domain,
      recordId: record.recordId,
      taskId,
      revision: record.revision,
      recordRef,
    });
    this.extensionEvents.set(sequence, committed);
    return committed;
  }

  /**
   * Replays the Stage H records a reopened log holds. Every revision was
   * checked when it committed, so one that no longer reads or chains means
   * the log or its resources are corrupt, and opening fails.
   */
  private async rebuildExtensionRecords(): Promise<void> {
    const events = this.log
      .range(1, this.committed)
      .filter(
        (event) =>
          event.kind === 'domain.committed' &&
          MANAGED_EXTENSION_RECORD_BODIES[
            event.payload['domain'] as ManagedSessionDomain
          ] !== undefined,
      );
    if (events.length > 0 && this.resources === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to read Stage H records.',
      );
    }
    // Reading and verifying run a bounded window ahead; the chain checks
    // and the state they build still follow the journal order.
    const loads: Array<Promise<LoadedExtensionRevision | null>> = [];
    let started = 0;
    try {
      for (const event of events) {
        while (started < events.length && loads.length < REBUILD_READ_AHEAD) {
          const load = this.loadExtensionRevision(events[started++]!);
          // Awaited in its turn; an earlier failure must not leave it
          // unhandled.
          load.catch(() => undefined);
          loads.push(load);
        }
        const loaded = await loads.shift()!;
        if (loaded === null) {
          continue;
        }
        const { domain, body, parsed, recordRef } = loaded;
        this.assertExtensionRevision(
          domain,
          body,
          parsed,
          event.payload['operationId'] as string,
          (message) => {
            throw new ManagedSessionRecordError(
              `session log is corrupt: ${message}`,
            );
          },
        );
        this.applyExtensionRevision(
          event.sequence,
          event.occurredAt,
          event.payload['operationId'] as string,
          domain,
          parsed,
          recordRef,
        );
      }
    } catch (error) {
      // No read started ahead outlives the failed open.
      await Promise.allSettled(loads);
      throw error;
    }
  }

  /** Reads one committed revision and verifies what it references. */
  private async loadExtensionRevision(
    event: ManagedSessionEvent,
  ): Promise<LoadedExtensionRevision | null> {
    const domain = event.payload['domain'] as ManagedSessionDomain;
    const body = MANAGED_EXTENSION_RECORD_BODIES[domain]!;
    const recordRef = event.payload[
      'recordRef'
    ] as unknown as ManagedSessionDurableRef;
    const bytes = await this.resources!.read(recordRef);
    const value = parseManagedSessionRecordJson(
      bytes.toString('utf8'),
      MANAGED_SESSION_LIMITS.maxEventBytes,
    );
    // A record an envelope domain committed before its body was registered
    // is not a Stage H body; a body that once passed the closed-key rule
    // cannot parse one, so it is skipped intact.
    if (isPreRegistrationEnvelope(value)) {
      return null;
    }
    const parsed = body.parse(value);
    await this.verifyExtensionResources(domain, parsed.record, true);
    // The record and what it references are verified; nothing reads it again.
    await this.verifyResource(recordRef, bytes);
    return { domain, body, parsed, recordRef };
  }

  /**
   * Reads the resources a record references. A commit reads each of them,
   * as the Session store would refuse a missing one; replaying an opened
   * log reads each distinct resource once.
   */
  private async verifyExtensionResources(
    domain: ManagedSessionDomain,
    record: unknown,
    replay = false,
  ): Promise<void> {
    let refs: ReadonlyArray<ManagedSessionDurableRef | null> = [];
    if (domain === 'tool_stage') {
      const stage = parseManagedToolStage(record);
      refs = [stage.inputRef, stage.permissionRef, stage.resultRef];
    } else if (domain === 'mcp_configuration') {
      refs = [parseMcpConfiguration(record).catalogRef];
    } else if (domain === 'mcp_operation') {
      const operation = parseMcpOperation(record);
      refs = [operation.argsRef, operation.resultRef];
    } else if (domain === 'hook_registration') {
      refs = [parseHookRegistration(record).catalogRef];
    } else if (domain === 'hook_execution') {
      const execution = parseHookExecution(record);
      refs = [execution.planRef, execution.inputRef, execution.resultRef];
    } else if (domain === 'child_run') {
      const child = parseChildRun(record);
      refs =
        child.kind === 'shell'
          ? [child.commandRef, child.startReceiptRef, child.outputRef]
          : [child.inputRef, child.resultRef, child.terminalReceiptRef];
    } else if (domain === 'child_acceptance') {
      const acceptance = parseChildAcceptance(record);
      refs = [acceptance.contentRef, acceptance.terminalReceiptRef];
    } else if (domain === 'session_message') {
      refs = [parseSessionMessage(record).contentRef];
    } else if (domain === 'session_command') {
      const command = parseSessionCommand(record);
      refs = [command.argsRef, command.replyRef];
    } else if (domain === 'history_maintenance') {
      const maintenance = parseHistoryMaintenance(record);
      refs = [
        maintenance.requestRef,
        maintenance.candidateRef,
        ...(maintenance.schemaVersion === 1 ? [] : [maintenance.modelStatsRef]),
      ];
    } else if (domain === 'team_task') {
      const task = parseTeamTask(record);
      refs = [task.descriptionRef, task.metadataRef];
    } else if (domain === 'team_message') {
      refs = [parseTeamMessage(record).contentRef];
    } else if (domain === 'team_plan') {
      const plan = parseTeamPlan(record);
      refs = [plan.planRef, plan.feedbackRef];
    } else if (domain === 'schedule') {
      refs = [parseScheduleRecord(record).promptRef];
    } else if (domain === 'automation_run') {
      refs = [parseAutomationRunRecord(record).gateOutputRef];
    } else if (domain === 'monitor_run') {
      const monitor = parseMonitorRun(record);
      refs = [
        monitor.commandRef,
        monitor.startReceiptRef,
        monitor.outputRef,
        monitor.lastObservationRef,
      ];
    } else if (domain === 'channel_route') {
      refs = [parseChannelRoute(record).policyRef];
    } else if (domain === 'channel_delivery') {
      const delivery = parseChannelDelivery(record);
      refs = [
        delivery.contentRef,
        ...delivery.segments.flatMap((segment) => [
          segment.contentRef,
          segment.receipt?.proofRef ?? null,
        ]),
      ];
    }
    // Every read settles before a failure is reported, so none outlives
    // the commit or the open it belongs to.
    const results = await Promise.allSettled(
      refs.map((ref) =>
        ref === null
          ? undefined
          : replay
            ? this.verifyResource(ref)
            : this.resources!.read(ref),
      ),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  /**
   * Reads a resource once while a log is replayed: a later reference that
   * names the same resource reuses the verification. A reference that
   * describes the ID differently is read again, so the store judges it as
   * it judged the first.
   */
  private async verifyResource(
    ref: ManagedSessionDurableRef,
    bytes?: Buffer,
  ): Promise<void> {
    const existing = this.verifiedResources.get(ref.resourceId);
    if (existing !== undefined) {
      if (
        existing.ref.kind === ref.kind &&
        existing.ref.schemaVersion === ref.schemaVersion &&
        existing.ref.byteLength === ref.byteLength &&
        existing.ref.digest === ref.digest
      )
        return existing.verified;
      if (bytes === undefined) await this.resources!.read(ref);
      return;
    }
    const entry = {
      ref: Object.freeze({
        resourceId: ref.resourceId,
        kind: ref.kind,
        schemaVersion: ref.schemaVersion,
        byteLength: ref.byteLength,
        digest: ref.digest,
      }),
      verified:
        bytes === undefined
          ? this.resources!.read(ref).then(() => undefined)
          : Promise.resolve(),
    };
    this.verifiedResources.set(ref.resourceId, entry);
    entry.verified.catch(() => {
      if (this.verifiedResources.get(ref.resourceId) === entry)
        this.verifiedResources.delete(ref.resourceId);
    });
    return entry.verified;
  }

  /**
   * One transaction at a time. The writer lease serialises individual lines,
   * which is not enough: concurrent transactions would interleave their event
   * records around each other's commit markers.
   */
  /**
   * Settles a pending append for a caller that reads replay state or
   * publishes a body before it commits. The work rides the serial queue, so
   * a landed transaction is applied before the caller's read.
   */
  settlePendingAppend(): Promise<void> {
    return this.runSerial(async () => undefined);
  }

  /**
   * Sends commits the store holds for a later one. A caller about to act
   * outside the Harness on what it committed calls this first.
   */
  async sendHeldCommits(): Promise<void> {
    await this.journal.sendHeldCommits?.();
  }

  private runSerial<T>(operation: () => Promise<T>): Promise<T> {
    if (this.retirementPreparation) {
      return Promise.reject(
        new ManagedSessionConflictError(
          'original CSI retirement admission is closed.',
        ),
      );
    }
    const run = async () => {
      // Settle before the operation reads replay state or publishes the body
      // it would rebuild: a landed-but-unacknowledged attempt must be applied
      // first, or the retry answers with the wrong record reference (or no
      // extension record) while the commit itself replays.
      if (this.unsettledAppend !== undefined)
        await this.settleUnsettledAppend();
      if (this.unsettledActivationRenewal !== undefined)
        await this.settleActivationRenewal();
      return operation();
    };
    const pending = this.queue.then(run, run);
    this.queue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private assertCommandWritable(command: ManagedSessionCommand): void {
    if (this.writeFailure !== undefined) {
      throw new ManagedSessionWritesStoppedError(this.writeFailure);
    }
    if (!managedSessionKeysEqual(command.sessionKey, this.sessionKey)) {
      throw new ManagedSessionConflictError(
        'command session key does not match this session.',
      );
    }
  }

  private assertExpectedSequence(command: ManagedSessionCommand): void {
    if (
      command.expectedSequence !== undefined &&
      command.expectedSequence !== this.committed
    ) {
      throw new ManagedSessionConflictError(
        `expectedSequence ${command.expectedSequence} does not match the committed sequence ${this.committed}; re-read before retrying.`,
      );
    }
  }

  private replayOrConflict(
    command: ManagedSessionCommand,
    previous: ManagedSessionCommittedTransaction,
  ): ManagedSessionCommitReceipt {
    if (previous.contentDigest !== command.contentDigest) {
      throw new ManagedSessionConflictError(
        `command ${command.commandId} was already committed with different content.`,
      );
    }
    return {
      ...previous.receipt,
      committedSequence: this.committed,
      replayed: true,
    };
  }

  private async lookupEvictedTransaction(
    command: ManagedSessionCommand,
  ): Promise<ManagedSessionCommittedTransaction | undefined> {
    if (
      !this.hasEvictedTransactions ||
      this.journal.lookupTransaction === undefined
    ) {
      return undefined;
    }
    return this.journal.lookupTransaction(command.operation, command.commandId);
  }

  /**
   * `extension` names the one Stage H record event the caller prepared and
   * applies its revision once the transaction commits; any other event of a
   * domain with a record body is refused, so no path commits one around its
   * revision chain, and so is any other event that takes an ID of the form
   * those events use, so none can block them.
   */
  private async commit(
    command: ManagedSessionCommand,
    values: readonly unknown[],
    actors: readonly ManagedSessionActor[],
    extension?: { readonly eventId: string; readonly apply: () => void },
    options?: ManagedSessionAppendOptions,
  ): Promise<ManagedSessionCommitReceipt> {
    this.assertCommandWritable(command);
    const key = managedSessionCommandKey(command.operation, command.commandId);
    const previous = this.findInMemoryTransaction(key);
    if (previous !== undefined) {
      return this.replayOrConflict(command, previous);
    }
    if (
      command.expectedSequence !== undefined &&
      command.expectedSequence !== this.committed
    ) {
      const lookedUp = await this.lookupEvictedTransaction(command);
      if (lookedUp !== undefined) {
        return this.replayOrConflict(command, lookedUp);
      }
    }
    this.assertExpectedSequence(command);

    const parsedEvents = values.map((value) =>
      parseManagedSessionEvent(value, this.eventInterner),
    );
    if (
      this.hasEvictedTransactions &&
      this.journal.lookupTransaction !== undefined &&
      parsedEvents.some((event) => this.hasCommittedEvent(event.eventId))
    ) {
      const lookedUp = await this.journal.lookupTransaction(
        command.operation,
        command.commandId,
      );
      if (lookedUp !== undefined) {
        return this.replayOrConflict(command, lookedUp);
      }
    }

    const events = parsedEvents.map((event, index) => {
      const maintenance = this.activeHistoryMaintenance;
      if (maintenance) {
        const source = event.payload['source'];
        if (
          event.kind === 'message.committed' ||
          event.kind === 'checkpoint.committed' ||
          event.kind === 'turn.settled' ||
          (event.kind === 'context.compacted' &&
            (!extension ||
              event.payload['compactionId'] !== maintenance.operationId)) ||
          // A wake source is admitted during maintenance: the pump defers
          // its turn until compaction settles, so refusing it would stall a
          // delivery every sibling source parks instead.
          (event.kind === 'input.accepted' &&
            !isChildNotificationSource(source) &&
            ![
              'monitor',
              'automation',
              'channel',
              'session_message',
              'loop',
              'pr_event',
            ].includes(String(source)))
        )
          throw new ManagedSessionConflictError(
            'Session history maintenance is active.',
          );
      }
      const actor = actors[index];
      assertManagedSessionEventActor(event, actor.class);
      if (!managedSessionKeysEqual(event.sessionKey, this.sessionKey)) {
        throw new ManagedSessionConflictError(
          'event session key does not match this session.',
        );
      }
      this.assertActorFence(event, actor);
      if (event.kind === 'activation.changed') {
        this.assertActivationEpoch(event);
      }
      if (
        event.kind === 'domain.committed' &&
        MANAGED_EXTENSION_RECORD_BODIES[
          event.payload['domain'] as ManagedSessionDomain
        ] !== undefined &&
        event.eventId !== extension?.eventId
      ) {
        throw new ManagedSessionConflictError(
          `${event.payload['domain']} records commit only through commitExtensionRecord.`,
        );
      }
      // Only an enabled domain commits records, whatever the path: the
      // generic appends would otherwise take any name in the index. The
      // child_run gate is per capability kind; this commit already passed
      // it in commitExtensionRecord, which is the only path a child_run
      // event may take (the check right above).
      if (event.kind === 'domain.committed') {
        const domain = event.payload['domain'] as ManagedSessionDomain;
        if (domain !== 'child_run') {
          this.assertDomainAdmittable(domain);
        }
      }
      if (
        event.eventId !== extension?.eventId &&
        EXTENSION_EVENT_ID.test(event.eventId)
      ) {
        throw new ManagedSessionConflictError(
          `event id ${event.eventId} is reserved for Stage H records.`,
        );
      }
      if (this.hasCommittedEvent(event.eventId)) {
        throw new ManagedSessionConflictError(
          `event id ${event.eventId} is already committed.`,
        );
      }
      return event;
    });
    if (events.length === 0) {
      throw new ManagedSessionRecordError(
        'a transaction must contain at least one event.',
      );
    }
    if (new Set(events.map((event) => event.eventId)).size !== events.length) {
      throw new ManagedSessionConflictError(
        'a transaction must not repeat an event id.',
      );
    }
    if (events[0].sequence !== this.committed + 1) {
      throw new ManagedSessionConflictError(
        `transaction starts at sequence ${events[0].sequence} but the committed sequence is ${this.committed}.`,
      );
    }
    const encoded = events.map((event) => JSON.stringify(event));
    encoded.forEach((line, index) => {
      if (
        Buffer.byteLength(line, 'utf8') > MANAGED_SESSION_LIMITS.maxEventBytes
      ) {
        throw new ManagedSessionRecordError(
          `event ${events[index].eventId} exceeds ${MANAGED_SESSION_LIMITS.maxEventBytes} bytes.`,
        );
      }
    });
    assertManagedSessionTransaction(
      events,
      encoded.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8'), 0),
    );

    const { marker, commitDigest, records, lastRecordUuid } =
      this.encodeTransaction(command, events);
    const parsed = { events, marker, commitDigest };

    for (const event of events) {
      await this.assertReaderFacingBody(event);
    }

    const branches = await this.validateRecoveryFacts(events);

    // Events first, marker last: a crash before the marker leaves the
    // transaction invisible rather than half applied.
    try {
      await this.journal.appendTransaction(records, parsed, options);
      this.lastRecordUuid = lastRecordUuid;
    } catch (cause) {
      if (
        cause instanceof ManagedSessionIdempotencyConflictError &&
        this.journal.lookupTransaction !== undefined
      ) {
        const lookedUp = await this.journal.lookupTransaction(
          command.operation,
          command.commandId,
        );
        if (lookedUp !== undefined) {
          return this.replayOrConflict(command, lookedUp);
        }
        throw new ManagedSessionConflictError(
          `command ${command.commandId} was already committed with different content.`,
        );
      }
      if (cause instanceof ManagedSessionCommitRejectedError) throw cause;
      if (
        cause instanceof ManagedSessionAppendUnsettledError &&
        this.journal.settleAppend !== undefined
      ) {
        // The store can prove the outcome from its durable head, so keep the
        // exact bytes. Resume submits them again when the head has not moved;
        // re-encoding would mint a new record digest and conflict with a
        // commit that lands after this acknowledgement was lost.
        this.unsettledAppend = {
          key,
          parsed,
          records,
          branches,
          lastRecordUuid,
          ...(extension === undefined ? {} : { extension }),
        };
        return await this.resumeUnsettledAppend();
      }
      // Records may already be on disk, so the sequences this transaction
      // claimed are spent whether or not the marker landed.
      this.writeFailure =
        cause instanceof Error ? cause : new Error(String(cause));
      throw cause;
    }

    return this.applyCommitted(
      key,
      parsed,
      branches,
      lastRecordUuid,
      extension,
    );
  }

  /**
   * Applies one committed transaction to the in-memory authority. The normal
   * append and the settlement of an append whose acknowledgement was lost both
   * come through here, so the two advance the log identically.
   */
  private applyCommitted(
    key: string,
    { events, marker, commitDigest }: ManagedSessionParsedTransaction,
    branches: ReadonlySet<string>,
    lastRecordUuid: string,
    extension?: { readonly eventId: string; readonly apply: () => void },
  ): ManagedSessionCommitReceipt {
    this.lastRecordUuid = lastRecordUuid;
    for (const event of events) {
      this.log.push(event);
      this.indexCommittedEvent(event);
      if (event.kind === 'activation.changed') {
        this.activation = managedSessionActivationStateFrom(event);
      }
      if (event.kind === 'domain.committed') {
        this.recordDomainEvent(event);
      }
      this.recordRecoveryFacts(event, branches.has(event.eventId));
    }
    this.committed = marker.lastSequence;
    this.lastMarkerDigest = commitDigest;
    const receipt: ManagedSessionCommitReceipt = {
      transactionId: marker.transactionId,
      commandId: marker.commandId,
      operation: marker.operation,
      firstSequence: marker.firstSequence,
      lastSequence: marker.lastSequence,
      committedSequence: this.committed,
      replayed: false,
    };
    const txEntry: ManagedSessionCommittedTransaction = {
      receipt,
      contentDigest: marker.contentDigest,
    };
    if (
      marker.operation === 'installActivation' &&
      marker.commandId.endsWith(':active')
    ) {
      this.installedActivations.add(
        marker.commandId.slice(0, -':active'.length),
      );
    }
    const isExtensionTx = events.some(
      (event) =>
        event.kind === 'domain.committed' ||
        event.kind === 'operation.replayed',
    );
    const isStageHOrReplayedTx = events.some(
      (event) =>
        event.kind === 'operation.replayed' ||
        (event.kind === 'domain.committed' &&
          MANAGED_EXTENSION_RECORD_BODIES[
            event.payload['domain'] as ManagedSessionDomain
          ] !== undefined),
    );
    if (isExtensionTx) {
      this.extensionTransactions.set(key, txEntry);
      if (
        isStageHOrReplayedTx &&
        !this.extensionCommandIdToOperation.has(marker.commandId)
      ) {
        this.extensionCommandIdToOperation.set(
          marker.commandId,
          marker.operation,
        );
      }
    } else {
      this.transactions.set(key, txEntry);
    }
    if (this.canEvictDeltas) {
      const singleEventCommandKey =
        !isExtensionTx && events.length === 1 ? key : undefined;
      for (const event of events) {
        if (event.kind === 'message.delta') {
          const turnId = event.payload['turnId'];
          if (typeof turnId === 'string') {
            let list = this.unsettledDeltasByTurn.get(turnId);
            if (list === undefined) {
              list = [];
              this.unsettledDeltasByTurn.set(turnId, list);
            }
            list.push(
              singleEventCommandKey === undefined
                ? { event }
                : { event, commandKey: singleEventCommandKey },
            );
          }
        } else if (event.kind === 'turn.settled') {
          const turnId = event.payload['turnId'];
          if (typeof turnId === 'string') {
            this.evictSettledTurnDeltas(turnId);
          }
        }
      }
      if (events.some((event) => event.kind === 'turn.settled')) {
        this.sealSettledHistory();
      }
    }
    if (
      !isExtensionTx &&
      this.canEvictOrdinaryTransactions &&
      this.transactions.size > this.maxOrdinaryTransactions
    ) {
      let toDrop = this.transactions.size - this.maxOrdinaryTransactions;
      for (const oldestKey of this.transactions.keys()) {
        if (toDrop <= 0) break;
        this.transactions.delete(oldestKey);
        toDrop--;
        this.hasEvictedTransactions = true;
      }
    }
    extension?.apply();
    return receipt;
  }

  /**
   * Compresses older history once a Turn settles, so a Turn never compresses
   * its own events and a recovery that scans the whole log runs before any
   * compression. Deltas of an unsettled Turn still have to be evicted, so
   * nothing from the first of them on is compressed.
   */
  private sealSettledHistory(): void {
    let before = Infinity;
    for (const [first] of this.unsettledDeltasByTurn.values()) {
      if (first !== undefined) before = Math.min(before, first.event.sequence);
    }
    for (const event of this.log.seal(before)) {
      if (isOutlinedManagedSessionEvent(event)) {
        this.sealedOutlines.push(outlineManagedSessionEvent(event));
      }
    }
  }

  private evictSettledTurnDeltas(turnId: string): void {
    const settled = this.unsettledDeltasByTurn.get(turnId);
    if (settled === undefined || settled.length === 0) return;
    this.unsettledDeltasByTurn.delete(turnId);
    const evictedEvents: ManagedSessionEvent[] = [];
    for (const entry of settled) {
      evictedEvents.push(entry.event);
      if (entry.commandKey !== undefined) {
        if (this.transactions.delete(entry.commandKey)) {
          this.hasEvictedTransactions = true;
        }
      }
    }
    this.recentDeltas.put(this, evictedEvents);
    this.log.remove(evictedEvents);
    this.hasEvictedDeltas = true;
  }

  /**
   * Resolves the append the journal could not acknowledge. `landed` applies
   * those records here. `absent` submits the same bytes once: the head not
   * having moved is not proof the holder rolled back, and dropping the batch
   * would fence the next commit if that holder then lands. An unsettled
   * answer keeps the attempt so the next append asks again. A definite
   * rejection drops the batch without stopping the writer. Other failures
   * prove the log cannot be trusted and fence it for good.
   */
  private async settleUnsettledAppend(): Promise<void> {
    if (this.unsettledAppend === undefined) return;
    try {
      await this.resumeUnsettledAppend();
    } catch (cause) {
      if (!(cause instanceof ManagedSessionCommitRejectedError)) throw cause;
    }
  }

  private async resumeUnsettledAppend(): Promise<ManagedSessionCommitReceipt> {
    const pending = this.unsettledAppend;
    if (pending === undefined || this.journal.settleAppend === undefined) {
      throw new ManagedSessionRecordError('no unsettled append to resume.');
    }
    const deadline = this.now() + UNSETTLED_RESUME_BUDGET_MS;
    let outcome: 'landed' | 'absent';
    try {
      outcome = await this.settleUntilKnown(deadline);
    } catch (cause) {
      if (cause instanceof ManagedSessionAppendUnsettledError) throw cause;
      this.unsettledAppend = undefined;
      this.writeFailure =
        cause instanceof Error ? cause : new Error(String(cause));
      throw cause;
    }
    if (outcome === 'absent') {
      try {
        await this.journal.appendTransaction(pending.records, pending.parsed);
      } catch (cause) {
        if (cause instanceof ManagedSessionAppendUnsettledError) throw cause;
        this.unsettledAppend = undefined;
        if (cause instanceof ManagedSessionCommitRejectedError) throw cause;
        this.writeFailure =
          cause instanceof Error ? cause : new Error(String(cause));
        throw cause;
      }
    }
    this.unsettledAppend = undefined;
    return this.applyCommitted(
      pending.key,
      pending.parsed,
      pending.branches,
      pending.lastRecordUuid,
      pending.extension,
    );
  }

  private async settleUntilKnown(
    deadline: number,
  ): Promise<'landed' | 'absent'> {
    let extraRead = true;
    for (;;) {
      try {
        return await this.journal.settleAppend!();
      } catch (cause) {
        if (!(cause instanceof ManagedSessionAppendUnsettledError)) {
          throw cause;
        }
        if (this.now() >= deadline) {
          if (!extraRead) throw cause;
          extraRead = false;
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  /**
   * Installs a new activation, which is what allows a Harness to append at all.
   *
   * The epoch is the authority's to assign, so the caller supplies an identity
   * and gets back the activation to present on every later append. Only a
   * coordinator may record the transition, so the actor is not a parameter.
   */
  async installActivation(input: {
    readonly activationId: string;
    readonly workerId: string;
    /**
     * How long the install claims the activation stays live. The format
     * requires a horizon; a reader compares it against the writer lock to judge
     * whether the holder is still there.
     */
    readonly leaseDurationMs: number;
    readonly subject?: ManagedSessionSubject;
  }): Promise<{ activationId: string; epoch: number }> {
    // Settlement can land a pending install and advance the epoch; settle
    // first so the epoch assigned below is the one the log will expect.
    if (
      this.unsettledAppend !== undefined ||
      this.unsettledActivationRenewal !== undefined
    ) {
      await this.settlePendingAppend();
    }
    // The install's command identity is its activation ID, so a repeated ID
    // would replay the earlier receipt without appending, and the epoch below
    // would name an activation the log never recorded. Refuse it before the
    // body is published; the replay check covers a concurrent repeat.
    if (this.hasInstalledActivation(input.activationId)) {
      throw activationAlreadyInstalledError(input.activationId);
    }
    const epoch = (this.activation?.epoch ?? 0) + 1;
    const installRef = await this.publishActivationBody(
      'managed-activation-install',
      {
        version: 1,
        activationId: input.activationId,
        epoch,
        workerId: input.workerId,
        leaseDurationMs: input.leaseDurationMs,
        ...(input.subject ? { subject: input.subject } : {}),
      },
    );
    const receipt = await this.commitActivation({
      activationId: input.activationId,
      epoch,
      workerId: input.workerId,
      phase: 'active',
      leaseDurationMs: input.leaseDurationMs,
      expiresAt: this.now() + input.leaseDurationMs,
      installRef,
      boundaryRef: null,
      operation: 'installActivation',
      subject: input.subject,
    });
    if (receipt === undefined) {
      // Unreachable: install passes no in-queue hold.
      throw new ManagedSessionRecordError(
        'the activation install was not committed.',
      );
    }
    if (receipt.replayed) {
      throw activationAlreadyInstalledError(input.activationId);
    }
    return { activationId: input.activationId, epoch };
  }

  /** Whether the log already holds an install of this activation ID. */
  hasInstalledActivation(activationId: string): boolean {
    return this.installedActivations.has(activationId);
  }

  /**
   * Extends the current activation's horizon without changing its identity.
   *
   * The install stamps a fixed horizon, so a long-lived worker must renew or a
   * reader eventually sees an expired activation behind a live writer lock.
   * Renewal keeps the activation's id and epoch — it is not a handoff — and a
   * released or missing activation has nothing left to renew.
   */
  async renewActivation(input: {
    readonly leaseDurationMs: number;
  }): Promise<ManagedSessionActivationState | undefined> {
    if (this.recoveryBlocked) return undefined;
    const current = this.activation;
    if (current === undefined || current.phase !== 'active') {
      return undefined;
    }
    const renewalSeq = current.renewalSeq + 1;
    if (this.journal.renewActivation) {
      const renewed = await this.runSerial(async () => {
        const live = this.activation;
        if (
          this.recoveryBlocked ||
          !live ||
          live.phase !== 'active' ||
          live.activationId !== current.activationId ||
          live.epoch !== current.epoch
        )
          return { supported: true };
        if (this.writeFailure)
          throw new ManagedSessionWritesStoppedError(this.writeFailure);
        // Settling a lost acknowledgement can already have renewed this identity.
        if (live.renewalSeq !== current.renewalSeq)
          return { supported: true, activation: live };
        this.unsettledActivationRenewal = {
          activation: live,
          leaseDurationMs: input.leaseDurationMs,
          renewalSeq,
        };
        const supported = await this.settleActivationRenewal();
        return {
          supported,
          activation: supported ? this.activation : undefined,
        };
      });
      if (renewed.supported) return renewed.activation;
    }
    const receipt = await this.commitActivation({
      activationId: current.activationId,
      epoch: current.epoch,
      workerId: current.workerId,
      phase: 'active',
      leaseDurationMs: input.leaseDurationMs,
      expiresAt: this.now() + input.leaseDurationMs,
      installRef: current.installRef,
      boundaryRef: null,
      operation: 'renewActivation',
      subject: this.currentActivationSubject,
      renewalSeq,
      // The checks above ran before this renewal waited its turn, so a
      // release, a recovery block, or another renewal can have landed
      // meanwhile; a same-epoch 'active' event here would revive the
      // activation the release just ended or write behind the block.
      hold: (live) =>
        !this.recoveryBlocked &&
        live !== undefined &&
        live.phase === 'active' &&
        live.activationId === current.activationId &&
        live.epoch === current.epoch &&
        live.renewalSeq === current.renewalSeq,
    });
    return receipt === undefined ? undefined : this.activation;
  }

  private async settleActivationRenewal(): Promise<boolean> {
    const pending = this.unsettledActivationRenewal!;
    const current = pending.activation;
    try {
      const lease = await this.journal.renewActivation!({
        activationId: current.activationId,
        epoch: current.epoch,
        renewalSeq: pending.renewalSeq,
        leaseDurationMs: pending.leaseDurationMs,
      });
      if (!lease) {
        this.unsettledActivationRenewal = undefined;
        return false;
      }
      if (
        lease.activationId !== current.activationId ||
        lease.epoch !== current.epoch ||
        lease.renewalSeq !== pending.renewalSeq ||
        !Number.isSafeInteger(lease.expiresAt) ||
        lease.expiresAt < current.expiresAt
      )
        throw new ManagedSessionRecordError(
          'invalid activation lease receipt.',
        );
      this.activation = { ...current, ...lease };
      this.unsettledActivationRenewal = undefined;
      return true;
    } catch (error) {
      if (error instanceof ManagedSessionCommitRejectedError) {
        this.unsettledActivationRenewal = undefined;
        throw error;
      }
      if (!(error instanceof ManagedSessionAppendUnsettledError)) {
        this.unsettledActivationRenewal = undefined;
        this.writeFailure =
          error instanceof Error ? error : new Error(String(error));
        await this.journal.abort().catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * Records that the current activation stopped advancing the session.
   *
   * Without it a reader cannot tell a holder that finished from one that
   * vanished, so the boundary is what recovery reads. Releasing an activation
   * that is already gone is not an error: there is nothing left to fence.
   */
  async releaseActivation(): Promise<void> {
    if (
      this.unsettledAppend !== undefined ||
      this.unsettledActivationRenewal !== undefined
    ) {
      await this.settlePendingAppend();
    }
    if (this.recoveryBlocked) return;
    const current = this.activation;
    if (
      current === undefined ||
      current.phase === 'released' ||
      current.phase === 'revoked'
    ) {
      return;
    }
    const boundaryRef = await this.publishActivationBody(
      'managed-activation-boundary',
      {
        version: 1,
        activationId: current.activationId,
        epoch: current.epoch,
        committedSequence: this.committed,
        lastRecordUuid: this.lastRecordUuid,
      },
    );
    await this.commitActivation({
      activationId: current.activationId,
      epoch: current.epoch,
      workerId: current.workerId,
      phase: 'released',
      leaseDurationMs: null,
      expiresAt: current.expiresAt,
      installRef: null,
      boundaryRef,
      operation: 'releaseActivation',
      subject: this.currentActivationSubject,
      // The pre-queue check ran before the boundary publish awaited, so a
      // recovery block or a successor install can have landed meanwhile; a
      // release that lost the queue to either is skipped, not rejected —
      // there is nothing left of this activation to fence. Identity-only
      // conjuncts keep a same-identity release admissible, so the double
      // release in stopAdvancing still resolves via the replay path.
      hold: (live) =>
        !this.recoveryBlocked &&
        live !== undefined &&
        live.activationId === current.activationId &&
        live.epoch === current.epoch,
    });
  }

  /** Stages one original release without appending or applying it locally. */
  prepareOriginalCsiRelease(): Promise<readonly unknown[]> {
    if (this.retirementPreparation) return this.retirementPreparation;
    const prepared = this.queue.then(async () => {
      if (this.unsettledAppend !== undefined)
        await this.settleUnsettledAppend();
      if (this.unsettledActivationRenewal !== undefined)
        await this.settleActivationRenewal();
      const current = this.activation;
      if (
        this.writeFailure ||
        this.recoveryBlocked ||
        this.compactedThrough !== 0 ||
        this.header.createdBy !== 'hosted-harness' ||
        !this.resources ||
        !current ||
        current.phase !== 'active' ||
        current.epoch !== 1 ||
        current.expiresAt === null ||
        current.expiresAt <= this.now()
      ) {
        throw new ManagedSessionConflictError(
          'original CSI activation cannot prepare retirement.',
        );
      }
      const boundaryRef = await this.publishActivationBody(
        'managed-activation-boundary',
        {
          version: 1,
          activationId: current.activationId,
          epoch: current.epoch,
          committedSequence: this.committed,
          lastRecordUuid: this.lastRecordUuid,
        },
      );
      const command = {
        operation: 'releaseActivation',
        commandId: `${current.activationId}:released`,
        sessionKey: this.sessionKey,
        contentDigest: this.header.definitionRef.digest,
      };
      const event = parseManagedSessionEvent({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence: this.committed + 1,
        eventId: `activation:${current.activationId}:released`,
        sessionKey: this.sessionKey,
        kind: 'activation.changed',
        occurredAt: this.now(),
        payload: {
          activationId: current.activationId,
          epoch: current.epoch,
          workerId: current.workerId,
          subject: this.currentActivationSubject,
          phase: 'released',
          leaseDurationMs: null,
          expiresAt: current.expiresAt,
          installRef: null,
          boundaryRef,
        },
      });
      return this.encodeTransaction(command, [event]).records;
    });
    this.retirementPreparation = prepared;
    return prepared;
  }

  private async publishActivationBody(
    kind: string,
    body: Record<string, unknown>,
  ): Promise<ManagedSessionDurableRef> {
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        'a resource store is required to change the activation.',
      );
    }
    return store.publish(kind, Buffer.from(JSON.stringify(body), 'utf8'));
  }

  get currentActivationSubject(): ManagedSessionSubject | undefined {
    return this.lastEventOfKind('activation.changed')?.payload['subject'] as
      | ManagedSessionSubject
      | undefined;
  }

  private async commitActivation(input: {
    readonly activationId: string;
    readonly epoch: number;
    readonly workerId: string;
    readonly phase: string;
    readonly leaseDurationMs: number | null;
    readonly expiresAt: number | null;
    readonly installRef: ManagedSessionDurableRef | null;
    readonly boundaryRef: ManagedSessionDurableRef | null;
    readonly operation: string;
    readonly renewalSeq?: number;
    readonly subject?: ManagedSessionSubject;
    /**
     * Re-checked inside the serial queue against the live activation before
     * any append; a false verdict writes nothing and resolves undefined.
     */
    readonly hold?: (
      current: ManagedSessionActivationState | undefined,
    ) => boolean;
  }): Promise<ManagedSessionCommitReceipt | undefined> {
    // A renewal repeats the install's phase under the same activation, so it
    // needs its own command and event identity or the log's idempotency and
    // event-id uniqueness would reject it as a duplicate of the install.
    const renewalSuffix =
      input.renewalSeq === undefined ? '' : `:renewal:${input.renewalSeq}`;
    return this.runSerial(async () => {
      if (input.hold !== undefined && !input.hold(this.activation)) {
        return undefined;
      }
      return this.commit(
        {
          operation: input.operation,
          commandId: `${input.activationId}:${input.phase}${renewalSuffix}`,
          sessionKey: this.sessionKey,
          contentDigest: this.header.definitionRef.digest,
        },
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: this.committed + 1,
            eventId: `activation:${input.activationId}:${input.phase}${renewalSuffix}`,
            sessionKey: this.sessionKey,
            kind: 'activation.changed',
            occurredAt: this.now(),
            payload: {
              activationId: input.activationId,
              epoch: input.epoch,
              workerId: input.workerId,
              subject: input.subject ?? {
                type: 'activation',
                scopeId: input.activationId,
                activationId: input.activationId,
                epoch: input.epoch,
              },
              phase: input.phase,
              leaseDurationMs: input.leaseDurationMs,
              expiresAt: input.expiresAt,
              installRef: input.installRef,
              boundaryRef: input.boundaryRef,
              ...(input.renewalSeq === undefined
                ? {}
                : { renewalSeq: input.renewalSeq }),
            },
          },
        ],
        [{ class: 'coordinator' }],
      );
    });
  }

  /**
   * Reads back the record an event's reader-facing channel commits, the way
   * the cold projection will read it: a body that is not a reader-facing
   * record fails the whole session at restore, so no writer of the event may
   * commit one. The channel list and the acceptance predicate are the
   * projection's own, so a channel the reader learns is fenced here the same
   * day and the two cannot drift.
   */
  private async assertReaderFacingBody(
    event: ManagedSessionEvent,
  ): Promise<void> {
    const carried = managedSessionReaderFacingBody(event);
    if (carried === undefined) return;
    const noun =
      event.kind === 'turn.settled' ? 'turn result' : `${event.kind} record`;
    const store = this.resources;
    if (store === undefined) {
      throw new ManagedSessionRecordError(
        `a resource store is required to commit ${event.kind}.`,
      );
    }
    if (carried.ref === null) {
      throw new ManagedSessionRecordError(
        `a ${noun} resource reference is required to commit ${event.kind}.`,
      );
    }
    const ref = assertManagedSessionDurableRef(
      carried.ref,
      `${event.kind} event ${event.eventId} ref`,
    );
    const body = await readManagedMessageBody(
      (bodyRef) => store.read(bodyRef),
      ref,
    ).catch((cause: unknown) => {
      throw new ManagedSessionRecordError(
        `${noun} is unreadable: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    });
    let value: unknown;
    try {
      // Decode the way the cold reader does: plain JSON.parse, with no wire
      // strictness the reader lacks. A fence stricter than its reader
      // refuses a body the reader accepts, and the refusal latches the
      // session writer off.
      value = JSON.parse(body.toString('utf8'));
    } catch {
      throw new ManagedSessionRecordError(
        `${noun} resource ${ref.resourceId} contains an invalid reader-facing record: record is not valid JSON.`,
      );
    }
    const validated = validateManagedReaderFacingRecord(
      carried.inDomainEnvelope
        ? value !== null && typeof value === 'object'
          ? (value as { readonly record?: unknown }).record
          : undefined
        : value,
      this.sessionKey.sessionId,
    );
    if ('error' in validated) {
      throw new ManagedSessionRecordError(
        `${noun} resource ${ref.resourceId} contains an invalid reader-facing record: ${validated.error}`,
      );
    }
  }

  /**
   * Classifies the checkpoints a transaction or a cold log carries. It runs
   * before the first physical append, so a checkpoint whose state cannot be
   * verified never reaches the log or the recovery facts.
   */
  private async validateRecoveryFacts(
    events: readonly ManagedSessionEvent[],
  ): Promise<Set<string>> {
    const branches = new Set<string>();
    const pendingCheckpoints = new Map<string, number>();
    for (const event of events) {
      const branch = await readManagedBranchCheckpoint(
        event,
        this.resources,
        (id) => pendingCheckpoints.get(id) ?? this.checkpointSequences.get(id),
        this.committed,
      );
      if (branch !== undefined) branches.add(event.eventId);
      if (event.kind === 'checkpoint.committed') {
        pendingCheckpoints.set(
          event.payload['checkpointId'] as string,
          event.sequence,
        );
      }
    }
    return branches;
  }

  private recordRecoveryFacts(
    event: ManagedSessionEvent,
    branch: boolean,
  ): void {
    if (
      event.kind === 'activation.changed' &&
      (event.payload['subject'] as ManagedSessionSubject).type ===
        'hook_operation'
    ) {
      this.hookOperationActivations.add(
        event.payload['activationId'] as string,
      );
    }
    if (event.kind === 'checkpoint.committed') {
      this.checkpointSequences.set(
        event.payload['checkpointId'] as string,
        event.sequence,
      );
    }
    if (branch) {
      this.hasContinuation = true;
      return;
    }
    if (event.kind === 'context.compacted') {
      this.compactedThrough = event.payload['toSequence'] as number;
      this.hasContinuation = true;
      return;
    }
    if (event.kind === 'checkpoint.committed') {
      this.checkpoint = {
        checkpointId: event.payload['checkpointId'] as string,
        coveredSequence: event.payload['coveredSequence'] as number,
        previousCheckpointId: event.payload['previousCheckpointId'] as
          | string
          | null,
        stateRef: event.payload[
          'stateRef'
        ] as unknown as ManagedSessionDurableRef,
        boundary: event.payload['boundary'] as string | null,
      };
      return;
    }
    if (event.kind === 'action.changed') {
      this.actions.set(event.payload['requestId'] as string, {
        requestId: event.payload['requestId'] as string,
        kind: event.payload['kind'] as string,
        source: event.payload['source'] as string,
        inputRevision: event.payload['inputRevision'] as number,
        optionsRef: event.payload[
          'optionsRef'
        ] as ManagedSessionDurableRef | null,
        state: event.payload['state'] as ManagedSessionActionState,
        decisionRef: event.payload[
          'decisionRef'
        ] as ManagedSessionDurableRef | null,
      });
      return;
    }
    if (event.kind === 'turn.settled') {
      // A turn that settled before the Harness committed anything -- one
      // cancelled or failed ahead of its first checkpoint -- left nothing a
      // later run has to resume, so a session without a checkpoint stays
      // initial instead of blocking every later turn.
      if (this.checkpoint !== undefined) this.hasContinuation = true;
      return;
    }
    if (
      (event.kind === 'model.attempt' &&
        !(
          event.subject?.type === 'activation' &&
          this.hookOperationActivations.has(event.subject.activationId)
        )) ||
      event.kind === 'tool.intent' ||
      event.kind === 'tool.receipt' ||
      (event.kind === 'message.committed' &&
        (event.payload['role'] === 'assistant' ||
          event.payload['role'] === 'tool_result'))
    ) {
      this.hasContinuation = true;
    }
  }

  private recordDomainEvent(event: ManagedSessionEvent): void {
    const domain = event.payload['domain'] as string;
    const previous = this.domainRecords.get(domain);
    const committed = {
      revision: (previous?.revision ?? 0) + 1,
      recordRef: event.payload[
        'recordRef'
      ] as unknown as ManagedSessionDurableRef,
    };
    this.domainRecords.set(domain, committed);
    this.domainEvents.set(event.sequence, { domain, ...committed });
  }

  /** The latest committed record for a registered domain, if any. */
  domainRecord(
    domain: ManagedSessionDomain,
  ): { revision: number; recordRef: ManagedSessionDurableRef } | undefined {
    return this.domainRecords.get(domain);
  }

  private assertActivationEpoch(event: ManagedSessionEvent): void {
    const next = managedSessionActivationStateFrom(event);
    const current = this.activation;
    if (current === undefined || next.activationId !== current.activationId) {
      const expected = (current?.epoch ?? 0) + 1;
      if (next.epoch !== expected) {
        throw new ManagedSessionConflictError(
          `activation ${next.activationId} must use epoch ${expected}, not ${next.epoch}.`,
        );
      }
      return;
    }
    if (next.epoch !== current.epoch) {
      throw new ManagedSessionConflictError(
        `activation ${next.activationId} is at epoch ${current.epoch} and cannot change to ${next.epoch}.`,
      );
    }
  }

  private assertActorFence(
    event: ManagedSessionEvent,
    actor: ManagedSessionActor,
  ): void {
    if (actor.class !== 'harness') return;
    const held = actor.activation;
    if (held === undefined) {
      throw new ManagedSessionConflictError(
        'a harness append must present the activation it holds.',
      );
    }
    const current = this.activation;
    if (current === undefined) {
      throw new ManagedSessionConflictError(
        'no activation is committed for this session, so no harness may append.',
      );
    }
    if (
      held.activationId !== current.activationId ||
      held.epoch !== current.epoch
    ) {
      throw new ManagedSessionConflictError(
        `activation ${held.activationId}/${held.epoch} is not the committed activation ${current.activationId}/${current.epoch}.`,
      );
    }
    if (current.phase !== 'installing' && current.phase !== 'active') {
      throw new ManagedSessionConflictError(
        `activation ${current.activationId} is ${current.phase} and may not append.`,
      );
    }
    const subject = event.subject;
    if (
      subject?.type !== 'activation' ||
      subject.activationId !== held.activationId ||
      subject.epoch !== held.epoch
    ) {
      throw new ManagedSessionConflictError(
        'event subject does not match the activation the harness holds.',
      );
    }
  }

  private encodeTransaction(
    command: ManagedSessionCommand,
    events: readonly ManagedSessionEvent[],
  ) {
    const marker = parseManagedSessionCommitMarker({
      transactionId: randomUUID(),
      commandId: command.commandId,
      operation: command.operation,
      contentDigest: command.contentDigest,
      firstSequence: events[0].sequence,
      lastSequence: events[events.length - 1].sequence,
      eventCount: events.length,
      eventsDigest: parsedManagedSessionEventsDigest(events),
      previousCommitDigest: this.lastMarkerDigest,
    });
    const markerLine = JSON.stringify(marker);
    if (
      Buffer.byteLength(markerLine, 'utf8') >
      MANAGED_SESSION_LIMITS.maxCommitMarkerBytes
    ) {
      throw new ManagedSessionRecordError(
        `commit marker exceeds ${MANAGED_SESSION_LIMITS.maxCommitMarkerBytes} bytes.`,
      );
    }

    const commitDigest = parsedManagedSessionCommitDigest(marker);

    const records: unknown[] = [];
    let lastRecordUuid = this.lastRecordUuid;
    for (const event of events) {
      const next = this.createRecord(
        MANAGED_SESSION_EVENT_SUBTYPE,
        event,
        lastRecordUuid,
      );
      records.push(next.record);
      lastRecordUuid = next.uuid;
    }
    const final = this.createRecord(
      MANAGED_SESSION_COMMIT_SUBTYPE,
      marker,
      lastRecordUuid,
    );
    records.push(final.record);
    return { marker, commitDigest, records, lastRecordUuid: final.uuid };
  }

  private createRecord(
    subtype:
      | typeof MANAGED_SESSION_EVENT_SUBTYPE
      | typeof MANAGED_SESSION_COMMIT_SUBTYPE,
    body: ManagedSessionRecordBody,
    parentUuid: string | null,
  ): { readonly uuid: string; readonly record: unknown } {
    const uuid = randomUUID();
    return {
      uuid,
      record: {
        uuid,
        parentUuid,
        sessionId: this.sessionKey.sessionId,
        timestamp: new Date(this.now()).toISOString(),
        type: 'system',
        subtype,
        cwd: this.cwd,
        version: this.version,
        managedSession: body,
      },
    };
  }
}

/** The event IDs `commitExtensionRecord` assigns, `<domain>:<count>`. */
const EXTENSION_EVENT_ID = new RegExp(
  `^(?:${Object.keys(MANAGED_EXTENSION_RECORD_BODIES).join('|')}):[0-9]+$`,
);

const INPUT_ACTORS: readonly ManagedSessionActor[] = [
  { class: 'trusted_entry' },
  { class: 'authority' },
];

/**
 * The actor-class rule of a domain record commit, run before the body is
 * published so a refusal leaves no orphan behind. The commit checks it
 * again.
 */
function assertExtensionActor(actorClass: ManagedSessionActorClass): void {
  assertManagedSessionEventActor(
    { kind: 'domain.committed' } as ManagedSessionEvent,
    actorClass,
  );
}

/**
 * The identity rules the commit marker will apply to the command, run
 * before the body is published so a malformed command leaves no orphan
 * behind. The labels name the command because it has no marker yet.
 */
function assertCommandIdentity(command: ManagedSessionCommand): void {
  assertManagedSessionStableId(command.commandId, 'command.commandId');
  boundedString(
    command.operation,
    'command.operation',
    MANAGED_SESSION_LIMITS.maxTextBytes,
  );
  assertManagedSessionDigest(command.contentDigest, 'command.contentDigest');
}

/** Stage H revisions read ahead of the replay when a log is reopened. */
const REBUILD_READ_AHEAD = 32;

interface LoadedExtensionRevision {
  readonly domain: ManagedSessionDomain;
  readonly body: ManagedExtensionRecordBody;
  readonly parsed: ReturnType<ManagedExtensionRecordBody['parse']>;
  readonly recordRef: ManagedSessionDurableRef;
}

/**
 * The envelope `commitDomainRecord` publishes: exactly the three keys every
 * closed Stage H body rejects. A body that carries them is a record of an
 * envelope domain committed before its body was registered, not a Stage H
 * body, and replaying an opened log skips it.
 */
function isPreRegistrationEnvelope(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'operationId' in value &&
    'revision' in value &&
    'previousRecordRef' in value
  );
}

/** Hook catalog pins that must name one digest share this key. */
function hookDefinitionPinKey(pin: {
  readonly definitionId: string;
  readonly definitionRevision: number;
}): string {
  return `${pin.definitionId}\u0000${pin.definitionRevision}`;
}

/**
 * An accepted input and the wake the authority generates for it. The wake
 * fact is generated here because an entry may request a wake but must not
 * author it.
 */
function inputEvents(
  command: ManagedSessionCommand,
  input: ManagedSessionInputRequest,
  sequence: number,
  occurredAt: number,
): readonly unknown[] {
  return [
    {
      v: MANAGED_SESSION_FORMAT_VERSION,
      sequence,
      eventId: `${input.inputId}:accepted`,
      sessionKey: command.sessionKey,
      kind: 'input.accepted',
      occurredAt,
      payload: {
        inputId: input.inputId,
        turnId: input.turnId,
        source: input.source,
        contentRef: input.contentRef,
        deadline: input.deadline,
        admissionRef: input.admissionRef,
        // Omit the field unless a concrete fire time is set: closed readers
        // (the CSI native-activation proof, older parsers) require exactly
        // the six legacy fields, so even an explicit null would break
        // ordinary input admission with the loop feature off. An absent
        // field and a null both mean immediate delivery to the wake pump.
        ...(typeof input.notBefore === 'number'
          ? { notBefore: input.notBefore }
          : {}),
      },
    },
    {
      v: MANAGED_SESSION_FORMAT_VERSION,
      sequence: sequence + 1,
      eventId: `${input.inputId}:wake`,
      sessionKey: command.sessionKey,
      kind: 'wake.requested',
      occurredAt,
      payload: {
        wakeId: `${input.inputId}:wake`,
        reason: input.wakeReason,
        subject: { type: 'turn', turnId: input.turnId },
        sourceEventId: `${input.inputId}:accepted`,
        requiredSequence: sequence,
      },
    },
  ];
}

function actionDecisionsMatch(
  existing: ManagedSessionAction,
  request: {
    readonly state: ManagedSessionActionState;
    readonly decisionRef: ManagedSessionDurableRef | null;
  },
): boolean {
  if (existing.state !== request.state) return false;
  const left = existing.decisionRef;
  const right = request.decisionRef;
  if (left === null || right === null) return left === right;
  return left.digest === right.digest && left.byteLength === right.byteLength;
}

/**
 * Reads the complete committed prefix. A corrupt line inside the prefix fails
 * the scan rather than being skipped, because skipping it would resume
 * execution from an incomplete state.
 *
 * `maxBytes` bounds the scan to a frozen snapshot: a reader that already froze
 * a byte length has to keep answering from it, or a page it serves would mix in
 * records appended after the cursor was issued.
 */
export async function readManagedSessionLog(options: {
  readonly transcriptPath: string;
  readonly runtimeBaseDir: string;
  readonly sessionKey: ManagedSessionKey;
  readonly maxBytes?: number;
}): Promise<ManagedSessionJournalScan> {
  return LocalJsonlManagedSessionJournalStore.read(options);
}
