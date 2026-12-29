# Managed Agent Lock Reduction (Batches 1–3)

[English](2026-12-03-managed-agent-lock-reduction.md) | [简体中文](2026-12-03-managed-agent-lock-reduction.zh-CN.md)

## Status and scope

- **Status**: Implemented — Batches 1–3 and follow-up hardening landed in `#19102` (`d775674d632`), `#19103` (`b630844e150`), `#19104` (`0e76d723e1f`), and `#19140` (`380535ad424`), tracked in [`QwenLM/qwen-code#19075`](https://github.com/QwenLM/qwen-code/issues/19075) (closed).
- **Date**: 2026-12-03.
- **Follow-up**: `#20047` answers empty user-message claims without a transaction; see [the last section](#follow-up-empty-user-message-claims-without-a-transaction-20047).
- **Follow-up**: `#20962` item 1 removes transactions and repeated reads that only add statements; see [Follow-up: single-statement writes and repeated queue reads](#follow-up-single-statement-writes-and-repeated-queue-reads-20962).
- **Follow-up**: `#20962` candidate 1 lets Harness event ingest run without the Session row lock; see [Follow-up: Harness event ingest without the Session row lock](#follow-up-harness-event-ingest-without-the-session-row-lock-20962-candidate-1).
- **Scope**: `packages/managed-agent-server` (`contracts`, `persistence`, `control-plane`, `runtime-broker`, `runtime-local`, `runtime-ssh`, `adapters`, `server`, `verification`), covering MySQL/H2 SQL row/gap/tenant-guard locks and Java synchronization/lock objects.
- **Related work**: [lock inventory](2026-11-12-managed-agent-lock-inventory.md), [lock scope](2026-11-04-managed-lock-scope.md), [remaining lock optimization](2026-11-05-managed-remaining-lock-optimization.md), [binding control tenant guards](2026-11-06-managed-binding-control-tenant-guards.md), [publication tenant guards](2026-11-04-managed-publication-tenant-guards.md), `#19063` (listenerless pull-mode Hosted Harness), and `#19074` (`READ_COMMITTED` Session writes and deadlock victim retry).

## Reconciled audit against `main`

Before turning #19075 into PRs, every candidate from the initial codebase scan was re-checked against `main` (`c7d73149246`), including the Triage review feedback on #19075:

1. **Already resolved on `main` (dropped from scope)**:
   - `JdbcRuntimeStageStore.stageBatch` already locks `ma_session` → `ma_session_head` via `lockSessionAndHead` (no AB-BA inversion).
   - `ToolPublicationAdmissionStore.commitReceipt` already follows `placement` → (guarded) `tenant` → `root` → `publication` (`publication-tenant-guards` C2).
   - Pull-mode Hosted Harness (`#19063`) removed push `assign`, `quiesce`, and `takeover` from `JdbcHarnessPlacementStore` and removed discovery/HTTP pollers from `HarnessPoolConnector`.
   - Concurrent Session write `READ_COMMITTED` + deadlock retry (`#19074`) is already landed for journal commits, turn claims, and publications.
2. **Confirmed actionable across three batches**:
   - Java carrier-thread pinning under JDK 21 virtual threads (`synchronized` across I/O/waits in `HarnessPoolConnector`, `SshConnectionManager`, `SessionWorktreeService`, `ManagedLoopSkill`, `MacOsHostIdentity`, `TerminalRelayHandler`), unbounded `Map<Path, ReentrantLock>` growth (`LocalRuntimeStore.LOCKS`), no-op `context.lock()` calls in `RuntimeBrokerService` / `RuntimeExecutionReconciler` / `SharedDispatchWait`, and `@Transactional` + `synchronized` double-locking (`JdbcManagedUserMessageStore.retireClosed`).
   - Blocking OSS I/O held inside active SQL transactions and row locks (`JdbcSessionResourceObjects` + `ManagedSessionStoreController`, `ManagedSideQueryStore`).
   - Missing composite indexes causing full-tenant `FOR UPDATE` scans (`ma_session(tenant_id, parent_session_id, parent_child_run_id)`, `ma_session(tenant_id, workspace_id, session_id)`, `ma_runtime_binding(tenant_id, workspace_id, binding_state, binding_id)`) plus full-table scan lookups on `ma_tool_result_publication` and `ma_operation` that ignored leading `scope_ref` index columns.
   - Redundant duplicate locks within the same transaction, unnecessary `output_publication` tenant guard in non-CSI paths (`ToolPublicationRetentionStore.put`, collectors), empty-table `FOR UPDATE` gap scans on retirement/GC, overly strict `FOR UPDATE` on read-only fence/parent checks, implicit `isActualTransactionActive()` locking helpers, eager `ma_event_stream` locking in `AgentStoreRows.requireSessionForUpdate`, and two-step `SELECT FOR UPDATE` + `UPDATE`/`INSERT` transitions.

## Goals and non-goals

### Goals

- Eliminate JDK 21 virtual-thread carrier pinning on hot connector, SSH, worktree, relay, and wake-proof paths.
- Keep object storage and external network I/O outside database transactions and row locks.
- Add covering indexes first before narrowing or downgrading wide `FOR UPDATE` scans (`(tenant_id, workspace_id)` on `ma_session` / `ma_runtime_binding`, `(tenant_id, parent_session_id, parent_child_run_id)` on `ma_session`).
- Downgrade read-only SQL fence/parent locks from exclusive `FOR UPDATE` to shared `FOR SHARE` on MySQL (falling back to `FOR UPDATE` on H2) without causing S→X lock-upgrade deadlocks.
- Convert eligible single-row transitions, heartbeats, probes, and idempotent inserts to optimistic CAS `UPDATE`, `SKIP LOCKED`, or probe-first `DuplicateKeyException` handling while preserving `REPEATABLE READ` `ReadView` correctness.
- Deliver the work in three independently reviewable, revertable PRs that preserve existing lock-order gate contracts.

### Non-goals

- Removing core architectural invariants: `runtime_placement` on `findOrCreate`, `compareAndSet`, `lockBindingControl(root=false)`, `JdbcRuntimeRetention.visit`; `lockDrainRoot` (`UPDATE`); or CSI `output_publication` / retention-root serialization.
- Changing failure codes, HTTP status contracts, or wire protocols.

## Three-batch design

### Batch 1 — Java lock cleanup, read-path fixes, and zero-contract SQL deduplication

**Code-only surface across `persistence`, `control-plane`, `runtime-broker`, `runtime-local`, `runtime-ssh`, `adapters`**:

1. **AB-BA SQL order and read-only path fixes**:
   - `JdbcChildWorkspaceStore.requestFinish`: lock `ma_operation` before `ma_workspace` to match `transition` / `retry`.
   - `ToolPublicationAdmissionStore.commitReceipt`: drop nested duplicate `require` / `lockTenant` when already inside the transaction's guard scope.
   - `WorkspaceCreationStore.directories()`: use read-only `verifiedRoot` lookup instead of taking an exclusive lock.
2. **Duplicate / dead SQL lock elimination (zero contract changes)**:
   - `LocalStorageOwners.requireNonOverlapping`: drop cross-tenant `FOR UPDATE` host scan after `WorkspaceStorageKindGuard.lockDomain("local-storage-host/" + hostId)` already serializes host mutations.
   - Collector `lockTenant` deduplication (`ToolPublicationCollector`, `SessionResourceCollectionCollector`, `ManagedProjectionResourceCollector`) and non-locking/narrowed empty `retry` / `admit` / `findActive` / `authenticateEventIngest` / `listStagedDeliveries` probes.
   - Collapse duplicate `ma_session` / `ma_tool_execution` / `ma_operation` / `ma_storage` `FOR UPDATE` queries within single transactions (`JdbcHarnessPlacementStore.lockEligible`/`recordDemand`, `JdbcToolExecutionRepository.claimValidatedDispatch`, `JdbcRuntimeStageStore`, `AgentExecutionOperations`, `AgentLifecycleOperations`, `AgentTurnExecution`, `AgentMessageProjection`, `AgentSessionPolicies`, `JdbcRuntimeBindingRepository`, `ExternalWorkspaceRetirementService`, `JournalFencing`).
   - Run `JdbcManagedUserMessageStore.retireClosed` under `@Transactional(isolation = READ_COMMITTED)` and remove its redundant method-level `synchronized` monitor.
3. **Java lock & pinning optimizations**:
   - `HarnessPoolConnector`: replace per-owner `Object` monitor in `channelLocks` with reference-counted `ChannelLock(ReentrantLock)` so channel negotiation never pins virtual-thread carriers and entries are reclaimed.
   - `SshConnectionManager`: use `ConcurrentHashMap.compute` for lightweight pool lookup/reclaim without holding coarse monitors over SSH dials, plus bounded retry/eviction.
   - `LocalRuntimeStore`: replace unbounded static `Map<Path, ReentrantLock>` leak with bounded `ConcurrentHashMap.newKeySet()` reservation tracking + `LockSupport` / lock-free coordination.
   - `JdbcWakeRecoveryStore`: replace coarse `synchronized` on `hasPendingInput` proof cache with `ReentrantLock` acquired only around in-memory `LinkedHashMap` lookups/updates, releasing before DB checkpoint / pack I/O (`canResume`).
   - `TerminalRelayHandler`, `SessionWorktreeService`, `ManagedLoopSkill`, `MacOsHostIdentity`, `HarnessRequestChannel`, `SessionEventHub`, `RuntimeExecutionDispatcher`: replace `synchronized` across I/O or lock chains with `ReentrantLock`, lock-free `Atomic*`/`ConcurrentHashMap`, or per-session fine-grained locks, and drop no-op `context.lock()` acquisitions in `RuntimeBrokerService`, `RuntimeExecutionReconciler`, `SharedDispatchWait`, and `RuntimeBindingRegistry`.

### Batch 2 — Moving OSS I/O off DB locks, covering indexes, and GC/publication contention

1. **Move OSS/object I/O out of DB transactions**:
   - `JdbcSessionResourceObjects` + `ManagedSessionStoreController`: remove `@Transactional` from `upload` and `finalize` HTTP controller wrappers (`uploadResource`, `uploadResourceJson`, `finalizeResource`) so `putIfAbsent` and full-stream SHA-256 verification execute outside connection #1; preserve short `ISOLATION_READ_COMMITTED` transactions for metadata `allocate` and `finalizeTx` (`ALLOCATED` → `PUBLISHED` verification, checking existing state before OSS write).
   - `ManagedSideQueryStore`: split transaction creation/receipt lookup (`transaction(...)`) from external artifact byte loading so OSS streams are opened outside DB locks.
2. **Add covering indexes in `V1__managed_schema.sql`**:
   - `ma_session`: add `idx_ma_session_parent_child_run (tenant_id, parent_session_id, parent_child_run_id)` and `idx_ma_session_workspace (tenant_id, workspace_id, session_id)`.
   - `ma_runtime_binding`: add `idx_ma_runtime_workspace (tenant_id, workspace_id, binding_state, binding_id)`.
3. **Unique-key point lookups and dropping non-CSI publication tenant guard**:
   - `JdbcManagedToolResultStore` & `ToolPublicationDataStore`: include leading `scope_ref` (`ToolPublicationDataStore.scope(...)`) on `ma_output_capture` and `ma_tool_result_publication` queries to avoid full-table scans under `FOR UPDATE`.
   - `ToolPublicationRetentionStore.put` and collectors (`ToolPublicationCollector`, `SessionResourceCollectionCollector`): drop unnecessary `ma_tenant_guard('output_publication')` on non-CSI paths (`READ_COMMITTED` row locks + `scope_ref` point keys already isolate concurrent producers/collectors).
   - `ManagedSessionRetirementStore` & `SessionResourceCollectionCollector`: remove 17 `FOR UPDATE` gap-locking pre-checks before `DELETE` / empty-range scans.

### Batch 3 — `FOR SHARE` downgrade, explicit `LockMode`, lazy stream locks, and optimistic CAS

1. **Shared H2/MySQL `JdbcLockClauses` helper & safe `FOR SHARE` downgrade**:
   - Introduce `JdbcLockClauses` (`LockMode.NONE`, `LockMode.SHARE`, `LockMode.UPDATE`) with a lock-free `volatile WeakReference<DataSource>` fast path backed by `WeakHashMap<DataSource, Boolean>`: emits `" FOR SHARE"` on MySQL and falls back to `" FOR UPDATE"` on H2.
   - Downgrade verified read-only fences/parents (no subsequent `UPDATE`/`DELETE` on the same row in the same transaction):
     - `ExecutionAdmissionPlacement.lockEntry` (`ma_session` root `SHARE`, `lockDrainRoot` stays `UPDATE`); add `freeForSession` + `lockSessionEntry` so `JdbcRuntimeBindingRepository.admitSession` skips tenant `runtime_placement` when the `ma_session` root exists.
     - `JdbcRuntimeBindingRepository` (`admitSession`, `admitExecution`, `authorizeDispatch`) and `JdbcRuntimeSessionRepository.findByIdForUpdate` (`SHARE`).
     - `RuntimeAdmissionFences.requirePhysicalStorageAdmission` (merge two `ma_storage` queries into one `FOR SHARE` + `ma_storage_owner FOR SHARE`, keeping `localStorageOwnerKey` `FOR UPDATE`) and `requireHarnessAdmission`.
     - `WorkspaceMigrationAdmission` (`requireOpen` merged into single `ma_storage` query + `*ForAdmission` callers using `FOR SHARE` while preserving `requireOpen` where storage mutations follow).
     - Read-only checks in `JdbcManagedWorkspaceRegistry`, `JdbcManagedAgentDefinitionStore.latestForUpdate`, `JdbcManagedExtensionRecordStore.reconcileNeverStartedVerdict`, `ExternalWorkspaceRetirementService`, `ExternalRuntimeBindingSettlement`, `JdbcExternalWorkspaceOwnership`, and `WorkspaceProfileLifecycleVerifier` (also adding `scope_ref` on `ma_output_capture`, while keeping `ma_operation`, `ma_storage_owner`, `requireSoleMember`, and capture rows followed by `retire()` on `FOR UPDATE` to prevent S→X lock-upgrade deadlocks).
2. **Explicit `LockMode` on implicit-transaction storage helpers & duplicate lock removal**:
   - Add `LockMode` overloads to `JdbcSshWorkspaceStore.physicalKey`, `LocalStorageOwners.key`, and `StorageOwnerMembership.membersAllowed` (retaining legacy `UPDATE`-in-tx defaults for pinned `StorageRowLockOrderMySqlIT`).
   - Merge `JdbcWorkspaceExecutionStore.storageKey` into one `ma_storage` read, pass `LockMode.NONE` when `ma_storage_owner` is already locked (`directoryAdmits`, `canStopDrained`), merge `JdbcSshWorkspaceStore.fail` into one conditional `CASE WHEN result_json IS NOT NULL` `UPDATE`, and fold `is_rewind_pending = FALSE` into `JdbcWorkspaceExecutionStore.release` `UPDATE`.
   - `RuntimeBindingSessionRelease`: skip redundant outer `lockPlacementDomain` when `external == true`, pass `LockMode.NONE` after locking `ma_storage_owner`, and remove redundant `FOR UPDATE` in `clearStoppedMember`.
3. **Defer `ma_event_stream` lock in `AgentStoreRows`**:
   - Split `requireSessionForUpdate` (locks `ma_session` only, plain read on `ma_event_stream`) from `requireSessionWithStreamForUpdate` (locks both). Route stream mutators (`requireSessionTurnForUpdate`, `AgentSessionCommands.beginSessionMutation`, `AgentMessageProjection.advanceReplayFloor` / `materializeNextBatch`) to `requireSessionWithStreamForUpdate`, sparing 30+ non-stream callers from contending on `ma_event_stream`.
4. **Optimistic CAS `UPDATE`, `SKIP LOCKED`, and probe-first inserts**:
   - Single conditional `UPDATE` CAS (no prior `SELECT FOR UPDATE`) on `JdbcRuntimeSessionRepository.compareAndSet` (falling back to non-locking `SELECT` on 0 rows only to distinguish reactivation error), `JdbcToolExecutionRepository` (`compareAndSet` when `!authorizing`, `renewDispatch`, `requestCancel`, `settlePrepared`), `JdbcToolExecutionObservations`, `JdbcRuntimeStageStore.claimBindingPuller` / `renewBindingPuller`, and `JdbcHarnessPlacementStore.recordDemand`.
   - `READ_COMMITTED` + `FOR UPDATE SKIP LOCKED` in `JdbcHarnessRequestStore.sweep` and `JdbcManagedUserMessageStore.startNext`, plus a non-locking `tryReadSnapshot` fast path in `JdbcManagedUserMessageStore.queryMessages`.
   - Non-locking probes + `DuplicateKeyException` fallback (`FOR SHARE` current read on MySQL / `FOR UPDATE` fallback on H2 for `REPEATABLE READ` safety on read-only verification) in `JournalStoreRows.storedResource`, `JournalResourceReads.readResource`, `JournalWriterLifecycle.releaseOwnership`, `JournalResourceWrites` (`publishAgentResource`, `publishToolResult`, `insertResource`), `WorkspaceEvidenceResources.publish`, and `ManagedReceipts.find` callers (`ExternalStorageRegistrationStore`, `ExternalWorkspaceMaterializationStore`, `AgentLifecycleOperations.unarchiveWorkspaceSession`).

## Preserved contracts and explicitly skipped sites

- **`JdbcRuntimeRetention.visit`**: keeps `runtime_placement` (`CleanupRetentionMySqlIT`) and keeps `FOR UPDATE` on `executions`/`sessions` because `candidate()` starts a `REPEATABLE READ` snapshot before `visit` deletes rows.
- **`JdbcWakeRecoveryStore.claim`**: keeps blocking `FOR UPDATE` (`WakeRecoveryMySqlIT` pins wait semantics rather than `SKIP LOCKED`).
- **`JournalWriterLifecycle.hasLiveWriter`**: keeps `FOR UPDATE` (`WorkspaceSessionCloseMySqlIT` requires `close` live-writer checks to wait for an uncommitted `renewWriter` transaction before evaluating lease expiry).
- **`WorkspaceFileUploadStore.admitOnce`**: keeps `FOR UPDATE` following its preceding plain read so MySQL `REPEATABLE READ` does not evaluate stale snapshots.
- **`JdbcToolExecutionRepository.authorizeDispatch` & `RuntimeDispatchAdmissionTest`**: `authorizing == true` keeps `FOR UPDATE`, and H2 evaluates `LockMode.SHARE` as `FOR UPDATE`, preserving the 3 `FOR UPDATE` queries with `queryTimeout == 10`.
- **No S→X lock-upgrade paths**: every `FOR SHARE` target was audited across its full transaction call graph; rows subsequently updated in the same transaction (`requireDrainMembers`, `requireSoleMember`, `localStorageOwnerKey`, `lockDrainRoot`, `WorkspaceProfileLifecycleVerifier` capture/op rows on `DELETE`, `admitSession` `ma_runtime_session`) retain `FOR UPDATE`.

## Risks and rollback plan

- **MySQL 8.4 `REPEATABLE READ` / `FOR SHARE` behavior**: `H2` has no `FOR SHARE` syntax and runs unit tests in PostgreSQL/H2-compatible mode (`FOR UPDATE` fallback). Real MySQL 8.4 concurrency, `SKIP LOCKED`, and index plans (`EXPLAIN`) run on CI (`mysql-integration`); standard Connector/J `found-rows` semantics apply to single-row CAS `UPDATE` paths such as `claimBindingPuller` and `renewBindingPuller`.
- **PR independence / revertability**:
  - PR 1 (`Batch 1 + design doc`) has zero schema or lock-contract changes.
  - PR 2 (`Batch 2`) isolates schema indexes (`V1__managed_schema.sql`), OSS I/O extraction, and collector/publication narrowing.
  - PR 3 (`Batch 3`) isolates `FOR SHARE` downgrades, `LockMode`, `ma_event_stream` decoupling, and CAS conversions.
  - Any single PR can be reverted independently without unwinding the others' design boundaries.

## Validation plan and gate-test matrix

| Batch | Key unit & architecture gates (H2 / Mockito)                                                                                                                                                                                                                                                                                                                                                                                     | MySQL integration gates (CI `mysql-integration`)                                                                                                                                    |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| All   | `ClassSizeRatchetTest`, `ManagedStoreDecompositionTest`, `ManagedSchemaTest`, Checkstyle, SpotBugs                                                                                                                                                                                                                                                                                                                               | Full `mysql-integration` suite + `ManagedSqlPerformanceMySqlIT`                                                                                                                     |
| PR 1  | `HarnessPoolConnectorTest`, `HarnessPlacementStoreTest`, `LocalRuntimeStoreTest`, `SshConnectionManagerTest`, `TerminalRelayHandlerTest`, `SessionEventHubTest`, `ManagedUserMessageStoreTest`, `RuntimeBrokerServiceTest`                                                                                                                                                                                                       | `WakeRecoveryMySqlIT`, `ManagedUserMessageMySqlIT`, `ManagedSessionConcurrencyMySqlIT`                                                                                              |
| PR 2  | `SessionResourceObjectsTest`, `ManagedSideQueryStoreTest`, `ManagedSessionStoreControllerTest`, `ToolPublicationCollectorTest`, `ToolPublicationStoreTest`, `ManagedSessionRetirementStoreTest`                                                                                                                                                                                                                                  | `ManagedSchemaTest`, `ManagedSessionGuardConvoyIT`, `O4MySqlGate`, publication & GC MySQL ITs                                                                                       |
| PR 3  | `AgentLockContractTest`, `JournalLockContractTest`, `RuntimeDispatchAdmissionTest`, `ExecutionControlTenantGuardsTest`, `JdbcPhysicalStorageReleaseTest`, `HostedCleanupRetentionTest`, `WorkspaceCreationAdmissionLockTest`, `WorkspaceMigrationAdmissionTest`, `ExternalWorkspaceOwnershipTest`, `ExternalWorkspaceRetirementServiceTest`, `WorkspaceProfileLifecycleTest`, `RuntimeStageStoreTest`, `HarnessRequestStoreTest` | `StorageRowLockOrderMySqlIT`, `AgentLockContractTest`, `CleanupRetentionMySqlIT`, `HostedCleanupRetentionMySqlIT`, `JdbcRuntimeBrokerMySqlIT`, `ManagedSessionStoreIntegrationTest` |

Acceptance criteria:

- Zero Checkstyle and SpotBugs violations across all 14 Maven modules, and `ClassSizeRatchetTest` + `ManagedStoreDecompositionTest` + `ManagedSchemaTest` pass.
- All pure-Java unit suites in the matrix pass locally; `mysql-integration` and JS-dependent integration tests (`ManagedSessionStoreIntegrationTest.acceptsClientBuiltCensusAfterTheDefinitionIsCommitted`) pass on GitHub Actions CI before merge.

## Follow-up: empty user-message claims without a transaction (`#20047`)

The user-message claim route used to open a `READ_COMMITTED` transaction for every Harness claim, lock the Session root and head, and authorize the writer, only to find nothing to claim. Nearly every claim of a Hosted Turn finds nothing.

- **What runs without a transaction.** The route carries no `@Transactional`. It first runs the lock-free ordinary authorization snapshot that the read-only authorization routes use since `#19926`, extended with the Session status and whether any message is in a claimable state. When the Session is `ACTIVE` and no message is claimable, the route answers an empty list from that one auto-commit statement. The Harness work-poll reads (`findPendingBoots`, `hasPendingUnaddressed`) use `SUPPORTS`, so they open no transaction of their own.
- **What stays locked.** Every other claim calls `JdbcManagedUserMessageStore.claimAuthorized`, which opens the `READ_COMMITTED` transaction and runs the writer authorization inside it, so the authorization's Session lock still covers the claim.
- **Refusal parity.** The fast path refuses exactly as the locked path does: credential, placement, version-2 lifecycle claim, blocked configuration, head scope and writer fencing are checked by the same snapshot ladder before the queue predicate counts. A missing or non-`ACTIVE` Session falls through to the locked path, so its refusals are unchanged.
- **Why an empty snapshot answer is safe.** The locked claim also answers empty, without side effects, when the Session is `ACTIVE` and nothing is queued or claimed. A message that becomes visible after the snapshot would equally have been missed by a locked claim that ran just before it; it stays queued in SQL and is claimed later or started as the next Turn, as before. The claimable states are one shared constant, so the snapshot and the locked claim agree on which messages count.
- **Tradeoff.** An empty claim no longer registers an unregistered Session root for publication retention, the same tradeoff as `#19926`. Non-empty claims and journal commits still register it.
- **Pinned by.** `JournalLockContractTest.emptyClaimCheckReadsOneStatementWithoutATransaction` and the refusal walk in the same class; `JournalLockContractMySqlIT.readOnlyAuthorizationApprovalAndEmptyClaimCheckDoNotWaitOnLockedSessionHeadOrConfigRows`; `ManagedUserMessageMySqlIT.authorizedEmptyClaimKeepsSessionRowLockedAgainstConcurrentSubmit`, which calls `claimAuthorized` itself; and `ManagedSessionStoreControllerTest`, which checks the fallback to the locked claim, that its messages are returned, and that the route has no transaction attribute.

## Follow-up: single-statement writes and repeated queue reads (`#20962`)

[`#20962`](https://github.com/QwenLM/qwen-code/issues/20962) sorts the remaining per-Turn lock candidates by whether a load test must justify them. This follow-up takes the ones it does not need: each keeps the same rows, locks and results and only drops statements.

- **Single-statement writes run auto-commit.** `renewTurn`, `releaseTurnLease`, `markSubmissionAttempted`, the Harness request `reply` and the dispatcher's `attempted` each run one UPDATE matched by a unique key. An auto-committed statement is atomic, so the transaction only added `SET autocommit` and `COMMIT` round trips, plus the isolation switch and its reset for the READ COMMITTED ones, because the server default is REPEATABLE READ. Each UPDATE matches its row by a unique-key equality and holds its record lock only for the statement, so the adjacent-Session range-lock concern of `#18793` does not arise. `claimTurn` keeps its transaction: its UPDATE carries a `NOT EXISTS` subquery and is followed by a read of the claimed row.
- **The user-message query opens a transaction only to reconcile.** Its lock-free fast path read committed rows statement by statement inside a READ COMMITTED transaction, which is what auto-commit reads give, so it now runs without one. Only the fallback that locks the Session row, reconciles and snapshots opens a READ COMMITTED transaction.
- **Queue commands read their Session row once.** The command's locking read now also returns `context_revision` and `tool_profile`; only the lock holder can change them, so the later reads returned the same values. The queue snapshot reads `is_paused` and `queue_revision` in one statement. Every caller of the snapshot holds the Session row, which every queue writer locks first.
- **Pinned by.** `ManagedStoreDecompositionTest` (the three facade entries have no transaction attribute); `AgentLockContractTest.singleRowCasDoesNotAcquirePublicSessionOrStream` (renew, release and submission run as one auto-committed UPDATE with no `BEGIN`); `ManagedSessionConcurrencyMySqlIT.adjacentSessionsClaimTurnsWithoutRangeLocksOrDeadlocks` (concurrent renew and release on adjacent Sessions, now without a transaction, hold no range lock and deadlock nothing); `ManagedUserMessageStoreTest.queueQueriesOpenATransactionOnlyToReconcile` and `queueCommandsLockTheirSessionBeforeReconcilingTurns` (one Session read, the locking one).

## Follow-up: Harness event ingest without the Session row lock (`#20962` candidate 1)

**Status: implemented. A MySQL race covers ordinary batches against retraction and message projection. Cancellation and failure take Session → Turn → stream, and journal commits share no row with ordinary batches; those rest on the audit and the contract tests. The before/after load test is still pending.** The `updatedAt` decision below was made on 2026-12-17. The audit reads `main` at `d05f710ba2`.

### Problem

Every Harness event batch (`AgentTurnExecution.recordHarnessEvents`) locks the Session row (`ma_session ... FOR UPDATE`). Then, when the batch appends public events, it locks the Session event stream row (`ma_event_stream`, stream kind `SESSION`). Then it locks the Turn row. It also writes the Session row once per batch: `harness_event_epoch`, `harness_last_event_id`, `gmt_modified` and `version + 1`.

The write is cheap. In the `#20962` load test on `93a7bbdb7732`, W1 at 200 Sessions ran 71,943 of these updates for 2,557 Turns, about 28 per Turn. They took 40 s of the 2,192 s of MySQL statement time (1.8%). The cost is the lock. Ingest queues behind every holder of the Session row, such as journal commits, Session commands and lifecycle work, and they queue behind ingest. W5, which held Session rows `FOR UPDATE` from another connection, showed streaming stalls of about 5 s on the held Sessions. W3 showed stalls when work overlaps on one Session.

### Current state

- **What ingest needs from the Session row.** Nothing it reads: it takes `last_sequence` from the stream row. The per-batch write is the only reason it locks the row.
  - The epoch it writes always equals the Turn's, because ingest refuses an event epoch that differs from the Turn's. Admission (`recordAdmission`) sets it on both rows.
- **Who reads what the write changes.**
  - `gmt_modified` is the public Session `updatedAt`. The server never sorts or filters Sessions by it; the Session list orders by `gmt_create`. Web Shell shows it as relative time and can sort its overview by it. The sidebar sorts by `recencyAt ?? updatedAt`, and the Managed API sends no `recencyAt`, so Hosted Sessions sort by `updatedAt`.
  - No client uses the Session `version` to detect changes.
  - The Session-level `harness_last_event_id` is only copied into the workspace migration source snapshot. Every event cursor reader uses the Turn's.
  - The Session-level `harness_event_epoch` is compared at recovery admission and checked for presence by Session recovery. Ingest never changes it.
- **Sequence allocation.** `AgentEventJournal.appendEvents` and `appendEvent` both lock the stream row before they read `last_sequence`. Removing the Session row from ingest cannot allocate a sequence twice.
- **Lock order.**
  - `AgentStoreRows.requireSessionTurnForUpdate(…, true)` locks Session → stream → Turn. Its callers are ingest, `retractContinuationOutput` and `retractHarnessTurnOutput`.
  - Cancellation (`insertCancelCommand`), failure (`settleFailedTurn`, `failWorktreeInitialTurns`) and admission (`recordAdmission`) lock Session → Turn → stream: they update the Turn, then append an event.
  - The two orders are safe today only because every one of these paths takes the Session row first.
- **Paths that hold the stream row without the Session row.** Message projection (`materializeNextBatch`) runs at READ COMMITTED, and its `ma_turn` access is a consistent-read subquery. The wake claim (`claimWake`) updates only the stream row. The replay-floor advance (`advanceReplayFloor`) takes Session and stream and reads `ma_turn` without locking. None locks a Turn after the stream.
- **Journal commit.** It locks the Session row and head, reads `ma_turn` without locks, and does not touch the Session stream. Once ingest stops locking the Session row, the two no longer share a row.
- **Action parking.** Parking a Turn for an action (`AgentActionParking.parkTurnForAction`) locks Session → head → Turn. Unparking after a decision (`unparkActionTurns`, called from `JdbcManagedActionStore.admit`) locks the Session's parked Turns `FOR UPDATE` after the Session. Neither touches the stream.
- **No path locks a Turn and then the Session row.** The single-statement Turn updates that a static scan flagged read other tables in subqueries.
- **Paths that end a Turn.**
  - `completeHarnessTurn` handles the terminal event in ingest.
  - The server ends Turns in `cancelBeforeAdmission`, `failWorktreeInitialTurns` and `settleFailedTurn` (also reached from `failTurn` and `failRecoveryBlockedTurn`). These three hold the Session row and do not write it today.
  - A cancellation request only moves a Turn to `CANCELLING`.

### Decision: `updatedAt` refreshes when a Turn starts and ends

| Option                             | Session writes per Turn | Can ingest drop the Session row?                                                                                             | Visible effect                                            |
| ---------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| (a) Refresh on every batch (today) | about 28                | No: it writes the row on every batch                                                                                         | None                                                      |
| (b) Throttle                       | depends on the window   | Not fully: it still writes periodically, and at REPEATABLE READ even a conditional UPDATE that changes nothing locks the row | `updatedAt` lags by up to one window                      |
| (c) Refresh at Turn start and end  | about 2                 | Yes                                                                                                                          | During a long Turn, `updatedAt` stays at the Turn's start |

Option (c) was chosen on 2026-12-17. While a Turn runs, Web Shell shows the time since it started, and the Hosted sidebar ranks the Session by that time rather than by its latest output. A read-side `recencyAt` for Managed Sessions, computed from the active Turn's latest event, is deferred.

### Change

1. **One lock order: Session → Turn → Session stream.** `requireSessionTurnForUpdate(…, true)` locks the Session row, then the Turn, then re-reads the held Session row with its stream locked, so the stream counters it returns come from under the stream lock. This changes the two retract paths and ingest's terminal batch. Each of them holds the Session row first, so reordering the two rows below it is safe. The single order is what lets ingest leave the Session row out.
2. **Ingest.**
   - A batch that contains a terminal event keeps the Session row and locks Session → Turn → stream. It writes the Session row once: `gmt_modified`, `version + 1` and `harness_last_event_id`. Ingest knows whether a batch carries a terminal event from the events themselves, before it takes any lock. A replayed terminal event takes the Session row without needing it, which is harmless.
   - Every other batch locks the Turn, then the stream if it appends public events (`AgentStoreRows.requireIngestTurnForUpdate`). It does not read or write the Session row.
   - A missing Session stream still fails with `Session stream is unavailable.`
3. **Turn ends.** Appending a Turn's terminal event writes `gmt_modified` and `version + 1` on the Session row. The batch path (`appendEvents`) also writes `harness_last_event_id`; the single-event path (`appendEvent`) covers the server-side ends (`cancelBeforeAdmission`, `failWorktreeInitialTurns`, `settleFailedTurn`). Every writer of a Turn's terminal event already holds the Session row. A deletion's Session-level terminal event carries no Turn and does not count.
4. **Turn start is unchanged.** `recordAdmission` and `recordRecoveryAdmission` keep their Session write.
5. No schema, protocol or public API shape changes.

### Risks

- **Deadlocks.** These would occur if a path locked the stream and then a Turn without the Session row. The audit found none. The shared helper fixes the order for its callers, and the MySQL races below check the rest.
- **`updatedAt` meaning.** It now reflects Session changes plus Turn starts and ends, not streamed output. Accepted with option (c).
- **Session `version`.** It increments far less often. No consumer depends on per-batch increments.
- **Workspace migration snapshot.** Its Session `harness_last_event_id` may lag inside a Turn. Nothing reads it.
- **Ordering that ingest no longer gets.** Lifecycle completion, deletion and archive do not stop ingest through the Session row today, because ingest does not read the Session status. Ingest accepts a batch only while the Turn's dispatch owner, lease and epoch match, so whatever stops a Turn's ingest changes the Turn row, which ingest still locks.

### Validation plan and acceptance criteria

- **H2 and unit tests.**
  - A non-terminal batch leaves the Session `gmt_modified` and `version` unchanged.
  - Admission, a terminal batch and each server-side Turn end change them.
  - A terminal batch writes the Session row once.
- **MySQL integration tests.**
  - While another connection holds the Session row `FOR UPDATE`, a non-terminal ingest batch completes, and a terminal batch waits.
  - Non-terminal ingest runs concurrently with retraction, cancellation, server-side failure, a journal commit and message projection on the same Session. The InnoDB deadlock counter does not move, and the Session stream sequences stay contiguous and unique.
  - The existing Session concurrency, user-message and Hosted suites stay green.
- **Load test before and after**, in the next lab run.
  - W1: Session updates per Turn drop to about 2, and statements per Turn drop accordingly.
  - W3 and W5: the streaming stall on a Session whose row another connection holds disappears for non-terminal batches.
  - The decision rule for candidate 1 in `#20962` applies.

- **Pinned by.** `AgentLockContractTest`: `pairedEntriesKeepTheirExecutedOrder` (Session, then Turn, then stream for the retract paths and the terminal batch), `ordinaryBatchLocksItsTurnThenTheStreamWithoutTheSessionRow` and `aTurnsEndMovesTheSessionOnce`. `RecoverySettlementStoreMySqlIT.ordinaryBatchesDoNotWaitForAHeldSessionRowButTheTurnsEndDoes`, and `ordinaryBatchesRaceRetractionAndProjectionWithoutDeadlocks`, which deadlocks when the retract helper locks the stream before the Turn. `ManagedAgentEventSequenceConcurrencyTest` and its MySQL subclass: a batch that waited on the Turn row still appends after the committed sequence, and a missing stream keeps its error.

### Open questions

- A read-side `recencyAt` for Managed Sessions, so a long-running Turn sorts by its latest output (deferred).
- Whether to describe the `updatedAt` meaning in the OpenAPI contract. That is a contract file change and needs the Web Shell types regenerated.

## Follow-up: writer re-acquisition without the tenant guards (`#20962` candidate 2)

**Status: implemented. MySQL races cover re-acquisition against Session retirement in both orders and against external Workspace membership; the W4 rerun is still pending.** The [audit](https://github.com/QwenLM/qwen-code/issues/20962#issuecomment-7900115797) reads `main` at `a4ec243455`.

### Problem

Every `writers:acquire` locked the tenant's placement and publication guard rows until it committed, so idle-released Sessions of one tenant that wake together queue on two rows. The 2026-12-18 lab rerun measured a single-tenant acquire p99 5.9–10.6× that of the multi-tenant control at the same K in W4, where every input had a SEALED head.

### Decision

An acquisition skips both guards when it has no lifecycle authority, the Session already has a `MANAGED_SESSION` head, and the Session's storage is not EXTERNAL or EPHEMERAL. Every other acquisition keeps the guards before the Session root, as before.

- **Why the head check can run before any lock.** No path deletes a head row, and `head_kind` only changes from `HARNESS` to `MANAGED_SESSION`, inside `acquire` itself.
- **Why the guards' old reasons no longer apply.** The transaction runs at READ COMMITTED, so the drain check takes no gap lock and needs no snapshot pinned after a guard wait. A head-missing acquisition keeps the publication guard, which is still its only ordering point against an in-flight delete.
- **What orders a guard-free re-acquisition.** Lifecycle operations, retirement and delete lock the Session root or head before they read or change writer ownership. The migration fence is a column on the `ma_storage` alias row that the acquisition share-locks; maintenance writes the owner row it share-locks. External Workspace retirement share-locks every member's Session row.
- **Why external storage keeps the guards.** External Workspace execution membership (`JdbcWorkspaceExecutionStore.external`) takes placement, locks the `ma_storage_owner` row exclusively, then share-locks the Session row. A guard-free acquisition holds the Session row and share-locks the same owner row, so the two deadlock on one Session. No such path was found for LOCAL storage or Sessions without storage.

### Risks

- **A deeper lock-order inversion the audit missed.** Mitigated by the MySQL races below and the deadlock counter in the W4 rerun.
- **Queue order behind a retirement.** A queued re-acquisition and a queued retirement now both wait on the Session root rather than on a guard. Either order commits one serial outcome: a retired Session refuses the writer, or a live writer refuses the retirement.
- **A storage-kind change between the pre-lock read and the locks** can at worst cause a deadlock that InnoDB detects; rows, not the guards, provide the ordering.

### Validation and acceptance

- **Pinned by.** `WriterReacquisitionGuardsMySqlIT`: `reacquisitionQueuedBehindARetirementIsRefused`, `retirementQueuedBehindAReacquisitionSeesTheWriter`, and `externalStorageReacquisitionWaitsForMembershipInsteadOfDeadlocking`, which deadlocks on the owner row when the storage exclusion is removed. `ManagedSessionGuardConvoyIT.heldTenantGuardsDoNotWedgeUnrelatedSessions`: a re-acquisition completes while both guards are held, and a first acquisition still answers `tenant_guard_contended`. `writerAcquisitionOrdersPlacementBeforeTheDrainFence` now runs its held-placement step on a first acquisition.
- **W4 rerun, pending.** Single-tenant and K-tenant cold wakes at K = 20, 50, 100 and 200: the acquire p99 ratio falls below the 2× gate, with zero deadlocks and zero `tenant_guard_contended`; record each Session's storage kind.
