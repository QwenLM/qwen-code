# Multi-Replica Background Scan Deduplication

[English](2026-12-03-managed-multi-replica-scan-dedup.md) | [简体中文](2026-12-03-managed-multi-replica-scan-dedup.zh-CN.md)

Status: Implemented (2026-12-03)
Related issue: [#18945](https://github.com/QwenLM/qwen-code/issues/18945)

## 1. Problem

When multiple `managed-agent-server` control-plane replicas share one SQL database, two background scanners still keep coordination state only in process memory:

1. **`HostedCleanupRetryCoordinator`:** Each replica scans `ma_resource_ref` (`owner_kind = 'HOSTED_CLEANUP'`) every second and paces retries only in a process-local `attempts` map. Across `N` replicas, every due cleanup debt is attempted by all `N` replicas concurrently and on independent backoff schedules, amplifying unnecessary cleanup-only Harness loads and writer-lease churn.
2. **`JdbcWakeRecoveryStore`:** `WakeRecovery.scan()` already fences concurrent claims via `ma_session_head.wake_retry_at` (`FOR UPDATE`), so two replicas do not race within the same 30-second claim window. However, when an unstamped Session either spans more than `PROOF_PAGES` (32) journal revisions or holds a deferred future `loop` wakeup (`notBefore > now`), `pendingProofs` is process-local. When the next 30-second claim lands on a different replica (or after a replica restart), that replica restarts verification from revision `0`, causing repeated journal scans across replicas.

Separately, per-service `Semaphore` limits (archive streaming, workspace file/upload I/O, runtime skill import, package preparation, artifact downloads, tool publication verification) were audited and intentionally remain process-local.

## 2. Goals and Non-Goals

### Goals

- Deduplicate `HostedCleanupRetryCoordinator` execution and share its exponential backoff ladder (`10s -> 20s -> 40s -> 80s -> 160s -> 300s`) across all control-plane replicas in database time via `ma_hosted_cleanup_retry`, using deadlock-free InnoDB claim SQL.
- Persist bounded (`<= 256 KiB`) partial and deferred `JdbcWakeRecoveryStore` proof checkpoints in `ma_wake_recovery_proof` so another replica (or a restarted replica) resumes multi-page and deferred-loop journal proofs without re-reading earlier revisions, while keeping zero SQL write overhead for normal short journals (`<= 32` revisions, non-deferred).
- Clean up both coordination tables on debt confirmation, proof completion/corruption/head advance, and Session retirement so neither table leaks rows.

### Non-Goals

- **Distributed semaphores for local Pod I/O limits:** Process-local `Semaphore` guards in `ManagedExtensionArchiveStore`, `WorkspaceFileStore`, `WorkspaceFileUploadStore`, `ManagedRuntimeSkillImportService`, `ManagedExtensionPackageService`, `ToolPublicationController`, `ToolPublicationVerifier`, and `ManagedArtifactService` protect per-JVM heap, file descriptors, temp disk, and outbound connection concurrency. Keeping them per-Pod is intentional so horizontal scaling increases cluster throughput while bounding each Pod's local resource envelope.
- **Changing `WakeRecovery` claim cadence or stamped-head semantics:** `ma_session_head.wake_retry_at` and seal-time wake stamps remain unchanged.
- **Persisting complete positive/negative wake proofs to SQL:** Only incomplete (`scanned_revision < target_journal_revision`) and deferred-only proofs are checkpointed in `ma_wake_recovery_proof`. Normal single-pass completions remain strictly verified against the committed journal and delete any prior checkpoint row.

## 3. Design

### 3.1 Shared Hosted Cleanup Retry Lease (`ma_hosted_cleanup_retry`)

A dedicated coordination table stores one lease/backoff row per `(tenant_id, owner_ref)` alongside `session_id` (indexed for bounded retirement cleanup):

- `claim_lease_until BIGINT UNSIGNED NOT NULL`: DB epoch-ms timestamp before which no replica may scan or claim the debt.
- `failure_count INT UNSIGNED NOT NULL DEFAULT 0`: shared consecutive failure count (capped at 8) driving the existing `10s, 20s, 40s, 80s, 160s, 300s` ladder.

Key operations in `JdbcHostedCleanupDebtStore`:

1. **`findOwed(limit, afterCreate, afterOwnerKey)`:** Adds `AND NOT EXISTS (SELECT 1 FROM ma_hosted_cleanup_retry c WHERE c.tenant_id = r.tenant_id AND c.owner_ref = r.owner_ref AND c.claim_lease_until > <SQL_NOW>)`, so leased or backing-off debts are skipped directly in SQL and never consume page slots or starve due debts.
2. **`claim(debt, leaseMillis)` (30-second execution lease):** Deadlock-free InnoDB pattern:
   - Non-locking `SELECT claim_lease_until, <SQL_NOW> FROM ma_hosted_cleanup_retry WHERE tenant_id = ? AND owner_ref = ?`.
   - If absent: `INSERT IGNORE INTO ma_hosted_cleanup_retry (...) VALUES (..., <SQL_NOW> + ?, 0, <SQL_NOW>, <SQL_NOW>)` and return `inserted == 1` (zero S-to-X lock upgrade on cold-start races).
   - If present and `claim_lease_until > now`: return `false` without taking row locks.
   - If present and `claim_lease_until <= now`: single-row conditional `UPDATE ... SET session_id = ?, claim_lease_until = <SQL_NOW> + ?, gmt_modified = <SQL_NOW> WHERE tenant_id = ? AND owner_ref = ? AND claim_lease_until <= <SQL_NOW>` and return `updated == 1`.
3. **`recordAccepted(debt, delayMillis)`:** Updates the existing row (`claim_lease_until = <SQL_NOW> + delayMillis, failure_count = 0`); does not re-insert if the row was already deleted by concurrent confirmation.
4. **`recordFailure(debt, initialDelayMillis, maxDelayMillis)`:** Locks the existing row with `FOR UPDATE`; if absent (already confirmed), returns `0`; otherwise increments `failure_count = Math.min(current + 1, 8)`, computes `delay = Math.min(maxDelayMillis, initialDelayMillis << Math.min(failures - 1, 5))`, updates `claim_lease_until = <SQL_NOW> + delay`, and returns `failures`.
5. **Cleanup:** `HostedCleanupReferences.apply(...)` deletes the matching `(tenant_id, owner_ref)` row in the same transaction as `"confirmed"` reference removal; `ManagedSessionRetirementStore.deleteOwnerBatch(...)` removes any residual rows by `(tenant_id, session_id)` in bounded batches.

`HostedCleanupRetryCoordinator` acquires `store.claim(debt, 30_000)` on the worker thread before invoking `harness.recheckRecoveryCleanup(...)`, records acceptance or failure back to SQL, and keeps its local `attempts` map synchronized with the SQL failure count as a secondary guard against transient DB errors.

### 3.2 Shared Wake-Recovery Partial & Deferred Proof Checkpoints (`ma_wake_recovery_proof`)

A dedicated table stores at most one checkpoint row per `(tenant_id, session_id)`:

- Fencing columns: `workspace_id`, `target_journal_revision`, `target_committed_sequence`.
- Progress columns: `scanned_revision`, `scanned_sequence`, `proof_json` (`{"pending":[...],"settled":[...],"deferredTurns":[...]}`), `deferred_until` (nullable `BIGINT UNSIGNED`, `NULL` unless deferred).

Semantics in `JdbcWakeRecoveryStore`:

1. **Read on local cache miss:** When `pendingProofs` does not hold `candidate`, load from `ma_wake_recovery_proof`. If the stored `(workspace_id, target_journal_revision, target_committed_sequence)` does not match `candidate`, or the stored progress/JSON is malformed, delete the stale row and start fresh at revision `0` (never certifying consumption).
2. **Deferred expiry:** If `proof.deferred && nowMillis.getAsLong() >= proof.deferredUntil`, delete the checkpoint row and restart from revision `0` so the now-due `loop` input is counted.
3. **Corruption handling:** If journal verification throws `corrupt()`, delete any checkpoint row for `(tenant_id, session_id)` before rethrowing so subsequent scans restart from revision `0`.
4. **Completion cleanup:** When a proof reaches `candidate.journalRevision()` and resolves to `Optional.of(true)` or `Optional.of(false)` (or when `recordPending(candidate, false)` clears the hint), delete any existing checkpoint row. Single-pass short journals never write to `ma_wake_recovery_proof`.
5. **Monotonic deadlock-free checkpoint save:** When returning `Optional.empty()` (partial or deferred-only proof) and the proof either was not loaded from SQL or advanced its `scanned_revision`, serialize `proof_json`. If UTF-8 size exceeds `262_144` bytes (256 KiB), skip SQL persistence (deleting any stale row) and rely on the local cache. Otherwise perform a non-locking existence probe followed by either `INSERT IGNORE` (when absent) or a monotonic conditional `UPDATE` fenced by `target_journal_revision < ? OR (target_journal_revision = ? AND scanned_revision <= ?)` so a slower replica can never regress a newer checkpoint.
6. **Retirement cleanup:** `ManagedSessionRetirementStore.deleteOwnerBatch(...)` deletes any row for `(tenant_id, session_id)`.

## 4. Risks and Mitigations

- **Deadlocks under multi-replica contention:** Both new write paths avoid locking missing rows (`SELECT` without lock -> `INSERT IGNORE` without follow-up X-lock; existing rows updated via single-row unique-key predicates), verified under concurrent worker threads on real MySQL 8.4.
- **Unbounded JSON growth on pathological journals:** Enforced 256 KiB cap on `proof_json` falls back gracefully to in-memory continuation without breaking recovery or bloating SQL storage.
- **Stale checkpoints after head advance or corruption:** Every checkpoint is strictly fenced by `(workspace_id, target_journal_revision, target_committed_sequence)` and deleted on mismatch, corruption, completion, or retirement.

## 5. Validation Plan

- Schema contract gates: `ManagedSchemaTest`, `ManagedSchemaTimeContractTest`, `ManagedSchemaCatalogTest`, `ManagedSchemaMySqlIT`, `ManagedSchemaIdentityColumnsMySqlIT`.
- Cleanup retry unit & store tests: `HostedCleanupDebtStoreTest`, `HostedCleanupRetryCoordinatorTest`, `HostedCleanupRetentionTest`, plus real MySQL 8.4 multi-thread claim/backoff/confirmation tests (`CleanupDebtStoreMySqlIT`).
- Wake-recovery unit & MySQL tests: `WakeRecoveryStoreTest`, `WakeRecoveryStampedHeadsTest`, `WakeRecoveryTest`, and `WakeRecoveryMySqlIT` covering cross-replica partial proof continuation, cross-replica deferred-loop reuse without re-reading the journal, head-advance invalidation, and corruption discard.
- `ClassSizeRatchetTest`, `ModuleArchitectureTest`, Checkstyle, and SpotBugs across the `packages/managed-agent-server` Maven reactor.
