/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_SESSION_LIMITS,
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
} from './managed-session-records.js';
import type {
  ManagedSessionAppendOptions,
  ManagedSessionParsedTransaction,
} from './managed-session-storage.js';
import type { RecoveryImageTracker } from './http-managed-session-store-recovery-image.js';
import {
  ManagedSessionStoreHttpError,
  asArray,
  asRecord,
  corrupt,
  isBootLapsed,
  isUncertainStoreFailure,
  nullableDigest,
  safeCounter,
  sha256,
  string,
  type RestoreHead,
  type WriterGrant,
} from './http-managed-session-store-wire.js';

export interface CommitResource {
  readonly resourceId: string;
  readonly kind: string;
  readonly schemaVersion: number;
  readonly byteLength: number;
  readonly digest: string;
  readonly bytesBase64?: string;
}

export interface TransactionDescriptor {
  readonly transactionId: string;
  readonly operation: string;
  readonly commandId: string;
  readonly contentDigest: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly eventCount: number;
  readonly eventsDigest: string | null;
  readonly previousCommitDigest: string | null;
  readonly commitDigest: string | null;
  readonly activationEpoch: number;
  readonly latestCheckpointResourceId: string | null;
  readonly refs: ManagedSessionDurableRef[];
}

/** A commit the client holds until it can send it with the next one. */
interface HeldCommit {
  readonly body: {
    readonly recordBytes: Buffer;
    readonly descriptor: TransactionDescriptor;
    readonly commitResources: readonly CommitResource[];
    readonly commitBody: Readonly<Record<string, unknown>>;
  };
  readonly records: readonly unknown[];
  readonly parsed?: ManagedSessionParsedTransaction;
}

/**
 * The commit whose outcome the store could not observe. Its record digest
 * and the revision it was submitted against are kept so the next attempt
 * can ask the durable head whether it landed instead of assuming the log is
 * dead; a lapsed writer lease is re-acquirable, so the answer is knowable.
 */
export interface PendingAppend {
  readonly recordDigest: string;
  readonly baseRevision: number;
  readonly commitResources?: readonly CommitResource[];
  readonly descriptor?: TransactionDescriptor;
  /** Every commit of an unacknowledged batch, last one included. */
  readonly batch?: readonly HeldCommit[];
  /** The batch's last commit is the authority's own, resubmitted by it. */
  readonly batchCarriesAppend?: boolean;
}

/** What the batcher uses of the Session Store client. */
export interface CommitBatchClient {
  readonly sessionKey: ManagedSessionKey;
  readonly requestTimeoutMs: number;
  readonly resources: {
    releaseCommitted(resources: readonly CommitResource[]): void;
  };
  grant: WriterGrant | undefined;
  pendingAppend: PendingAppend | undefined;
  images: RecoveryImageTracker | undefined;
  requireGrant(): WriterGrant;
  json(
    path: string,
    method: 'GET' | 'POST',
    body?: Readonly<Record<string, unknown>>,
    contentionDeadline?: number,
  ): Promise<unknown>;
  settleAppend(): Promise<'landed' | 'absent'>;
  recordRevisionAnchor(firstSequence: number, journalRevision: number): void;
  adoptHead(head: RestoreHead): void;
}

/**
 * Commits the Store accepts in `transactions:commit-batch`: they take no lock
 * beyond the Session root.
 */
const BATCHABLE_OPERATIONS: ReadonlySet<string> = new Set([
  'commitMessage',
  'hostedModelAttempt',
  'hostedBatchPlan',
]);
const EXTENDED_BATCHABLE_OPERATIONS: ReadonlySet<string> = new Set([
  'commitHookRecord',
  'commitMcpRecord',
  'applyExtensions.apply.prepared',
  'applyExtensions.apply.committed',
]);
/**
 * Store requests that need no flush of the held commits: none resolves a
 * journal record a held commit changes. A skill grant query does walk the
 * committed `config_install` chain, but only back to its last `active`
 * record, and the one `config_install` record the Harness holds is
 * `apply.prepared`.
 */
const FLUSH_EXEMPT_STORE_PATHS: ReadonlySet<string> = new Set([
  '/memory:query',
  '/writers:renew',
  '/approval:query',
  '/skill-grants:query',
  '/model-config:query',
]);
const MAX_BATCH_TRANSACTIONS = 8;

function heldBytes(entry: HeldCommit): number {
  return entry.body.commitResources.reduce(
    (sum, resource) => sum + (resource.bytesBase64?.length ?? 0),
    entry.body.recordBytes.length,
  );
}

/**
 * Holds commits a caller marked `batchWithNext` and sends them, with the
 * commit that releases them, as one Store transaction (design
 * 2026-12-21-hosted-journal-commit-batching).
 */
export class CommitBatcher {
  /** Commits already applied by the authority and not yet sent. */
  private held: HeldCommit[] = [];
  /**
   * The batch, or activation renewal, on its way to the Store; nothing else
   * may overtake it.
   */
  private inFlight: Promise<void> | undefined;
  /** A refused batch: the authority is ahead of the log, so appends stop. */
  private failure: Error | undefined;

  constructor(private readonly client: CommitBatchClient) {}

  throwIfFailed(): void {
    if (this.failure !== undefined) throw this.failure;
  }

  get pendingFlush(): Promise<void> | undefined {
    return this.inFlight;
  }

  /** The head the held commits will leave; the next commit extends it. */
  projectedGrant(): WriterGrant {
    const grant = this.client.requireGrant();
    const last = this.held.at(-1);
    if (last === undefined) return grant;
    return {
      ...grant,
      journalRevision: grant.journalRevision + this.held.length,
      committedSequence: last.body.descriptor.lastSequence,
      lastCommitDigest: last.body.descriptor.commitDigest,
      activationEpoch: last.body.descriptor.activationEpoch,
    };
  }

  /**
   * Holds the commit, or sends it with the held ones. False when the caller
   * must send it alone; any held ones have been sent by then.
   */
  offer(
    entry: HeldCommit,
    exclusive: boolean,
    options?: ManagedSessionAppendOptions,
  ): boolean | Promise<boolean> {
    // Building the body awaited: a Store request may have sent the held
    // commits meanwhile, and this commit must not overtake that batch.
    if (this.inFlight !== undefined)
      return this.inFlight.then(async () => {
        if (this.client.pendingAppend !== undefined)
          await this.client.settleAppend();
        return this.offer(entry, exclusive, options);
      });
    const operation = entry.body.descriptor.operation;
    const operationBatchable =
      BATCHABLE_OPERATIONS.has(operation) ||
      (this.client.grant?.extendedCommitBatches === true &&
        EXTENDED_BATCHABLE_OPERATIONS.has(operation));
    const batchable =
      this.client.grant?.commitBatches === true &&
      !exclusive &&
      operationBatchable &&
      this.held.reduce((sum, held) => sum + heldBytes(held), 0) +
        heldBytes(entry) <=
        MANAGED_SESSION_LIMITS.maxTransactionBytes;
    if (
      options?.batchWithNext === true &&
      batchable &&
      this.held.length < MAX_BATCH_TRANSACTIONS - 1
    ) {
      this.held.push(entry);
      return true;
    }
    if (this.held.length === 0) return false;
    if (batchable && this.held.length < MAX_BATCH_TRANSACTIONS)
      return this.send(entry).then(() => true);
    return this.sendHeld().then(() => false);
  }

  /**
   * Held commits reach the Store before any request that could read what
   * they write. `FLUSH_EXEMPT_STORE_PATHS`, claims and renewals do not need
   * a flush; a claim still waits for a held queued message, whose commit
   * consumes it. An unsettled append is resolved by the next commit first.
   */
  beforeRequest(path: string): Promise<void> | undefined {
    if (
      (this.held.length > 0 || this.inFlight !== undefined) &&
      this.client.pendingAppend === undefined &&
      !path.startsWith('/transactions:commit') &&
      !FLUSH_EXEMPT_STORE_PATHS.has(path) &&
      !(path === '/user-messages:claim' && !this.holdsQueuedInput())
    )
      return this.sendHeld();
    return undefined;
  }

  /** Sends the held commits, if any, and waits for a batch already on its way. */
  async sendHeld(): Promise<void> {
    while (this.inFlight !== undefined) await this.inFlight;
    if (this.held.length > 0) await this.send();
  }

  /** The batch did not land: hold its commits again, ahead of any held since. */
  restore(pending: PendingAppend): void {
    if (pending.batch === undefined) return;
    // The authority resubmits its own last commit.
    this.held = [
      ...(pending.batchCarriesAppend
        ? pending.batch.slice(0, -1)
        : pending.batch),
      ...this.held,
    ];
  }

  /** A batch lands whole or not at all; each of its commits must be stored. */
  async settleLanded(
    batch: readonly HeldCommit[],
    baseRevision: number,
    head: RestoreHead,
    parse: (row: unknown) => {
      readonly journalRevision: number;
      readonly recordDigest: string;
    },
  ): Promise<'landed'> {
    if (head.journalRevision !== baseRevision + batch.length) {
      throw new ManagedSessionJournalFencedError(
        `the journal advanced to revision ${head.journalRevision} past this writer's ${baseRevision} while its batch outcome was unknown; the Session needs a takeover.`,
      );
    }
    const page = asRecord(
      await this.client.json(
        `/transactions?workspaceId=${encodeURIComponent(this.client.sessionKey.workspaceId)}&afterRevision=${baseRevision}&limit=${batch.length}`,
        'GET',
      ),
      'transaction page',
    );
    const rows = asArray(page['transactions'], 'transactions');
    if (
      rows.length !== batch.length ||
      batch.some((entry, index) => {
        const stored = parse(rows[index]);
        return (
          stored.journalRevision !== baseRevision + index + 1 ||
          stored.recordDigest !== sha256(entry.body.recordBytes)
        );
      })
    ) {
      throw new ManagedSessionJournalFencedError(
        'the journal holds different transactions at this batch position; the Session needs a takeover.',
      );
    }
    for (const [index, entry] of batch.entries()) {
      this.client.resources.releaseCommitted(entry.body.commitResources);
      this.client.recordRevisionAnchor(
        entry.body.descriptor.firstSequence,
        baseRevision + index + 1,
      );
    }
    this.client.images = undefined;
    this.client.pendingAppend = undefined;
    this.client.adoptHead(head);
    return 'landed';
  }

  private holdsQueuedInput(): boolean {
    return this.held.some((entry) =>
      entry.parsed?.events.some(
        (event) =>
          event.kind === 'message.committed' &&
          event.payload['role'] === 'user' &&
          String(event.payload['messageId']).startsWith('umsg_'),
      ),
    );
  }

  /**
   * Runs `run` once nothing is on its way to the Store, and holds back
   * batches until it answers. An activation renewal runs here: its reply is
   * checked against the head it started from, which a batch landing
   * meanwhile would move (#21802).
   */
  async alone<T>(run: () => Promise<T>): Promise<T> {
    while (this.inFlight !== undefined) await this.inFlight;
    const result = run();
    const tracked = result.then(
      () => undefined,
      () => undefined,
    );
    this.inFlight = tracked;
    try {
      return await result;
    } finally {
      if (this.inFlight === tracked) this.inFlight = undefined;
    }
  }

  private send(last?: HeldCommit): Promise<void> {
    return this.alone(async () => {
      if (this.client.pendingAppend !== undefined)
        await this.client.settleAppend();
      const entries = last === undefined ? this.held : [...this.held, last];
      this.held = [];
      await this.post(entries, last !== undefined);
    });
  }

  /**
   * The authority has already applied every held commit, so a definite
   * refusal stops this writer's appends and the Session recovers from the
   * durable log; an unknown outcome is settled from the head like a single
   * commit.
   */
  private async post(
    entries: readonly HeldCommit[],
    carriesAppend: boolean,
  ): Promise<void> {
    const grant = this.client.requireGrant();
    const body = {
      transactions: entries.map((entry) => entry.body.commitBody),
    };
    const contentionDeadline = Date.now() + this.client.requestTimeoutMs;
    let committed: unknown;
    for (let attempt = 0; ; attempt++) {
      try {
        committed = await this.client.json(
          '/transactions:commit-batch',
          'POST',
          body,
          contentionDeadline,
        );
        break;
      } catch (error) {
        // No head probe as for a single commit: it is a Store request, and
        // Store requests wait for this very batch.
        if (isUncertainStoreFailure(error) && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        const cause = error instanceof Error ? error : new Error(String(error));
        if (
          isUncertainStoreFailure(error) ||
          ((grant.leaseUntil <= Date.now() || isBootLapsed(error)) &&
            error instanceof ManagedSessionStoreHttpError &&
            error.status === 409)
        ) {
          const last = entries.at(-1)!.body;
          this.client.pendingAppend = {
            recordDigest: sha256(last.recordBytes),
            baseRevision: grant.journalRevision,
            commitResources: last.commitResources,
            descriptor: last.descriptor,
            batch: entries,
            batchCarriesAppend: carriesAppend,
          };
          throw new ManagedSessionAppendUnsettledError(cause);
        }
        this.failure = new ManagedSessionRecordError(
          `the Store refused a commit batch: ${cause.message}${
            error instanceof ManagedSessionStoreHttpError
              ? ` (${error.remoteCode})`
              : ''
          }`,
        );
        throw this.failure;
      }
    }
    const receipts = asArray(committed, 'commit batch receipts');
    if (receipts.length !== entries.length)
      throw corrupt('commit batch receipts do not match the batch.');
    for (const [index, entry] of entries.entries()) {
      const { descriptor, recordBytes, commitResources } = entry.body;
      const receipt = asRecord(receipts[index], 'commit receipt');
      const revision = safeCounter(
        receipt['journalRevision'],
        'journalRevision',
      );
      if (
        revision !== this.client.requireGrant().journalRevision + 1 ||
        string(receipt['transactionId'], 'transactionId') !==
          descriptor.transactionId ||
        string(receipt['commandId'], 'commandId') !== descriptor.commandId ||
        string(receipt['operation'], 'operation') !== descriptor.operation ||
        safeCounter(receipt['firstSequence'], 'firstSequence') !==
          descriptor.firstSequence ||
        safeCounter(receipt['lastSequence'], 'lastSequence') !==
          descriptor.lastSequence ||
        safeCounter(receipt['committedSequence'], 'committedSequence') !==
          descriptor.lastSequence ||
        nullableDigest(receipt['commitDigest'], 'commitDigest') !==
          descriptor.commitDigest
      )
        throw corrupt('commit receipt does not match the submitted batch.');
      this.client.grant = {
        ...this.client.requireGrant(),
        journalRevision: revision,
        committedSequence: descriptor.lastSequence,
        lastCommitDigest: descriptor.commitDigest,
        activationEpoch: descriptor.activationEpoch,
      };
      this.client.recordRevisionAnchor(descriptor.firstSequence, revision);
      this.client.images?.append(
        entry.records,
        recordBytes,
        descriptor,
        revision,
        entry.parsed,
      );
      this.client.resources.releaseCommitted(commitResources);
    }
  }
}
