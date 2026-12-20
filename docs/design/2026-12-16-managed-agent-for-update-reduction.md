# Managed Agent Explicit `FOR UPDATE` Lock Reduction (Follow-up Batch)

[English](2026-12-16-managed-agent-for-update-reduction.md) | [简体中文](2026-12-16-managed-agent-for-update-reduction.zh-CN.md)

## Status and Scope

- **Status**: Implemented and verified locally on H2/static gates (12 focused unit test suites totaling 257 tests, both Checkstyle executions, SpotBugs, and `ClassSizeRatchetTest` / `ModuleArchitectureTest` passed); real MySQL 8.4 integration gates remain pending CI (local Homebrew `mysqld` is unavailable due to a missing `libprotobuf-lite` shared library).
- **Date**: 2026-12-16 (baseline `origin/main@d863a12870db`).
- **Scope**: `packages/managed-agent-server/persistence` and `packages/managed-agent-server/verification`.
- **Related Designs**: [Managed Agent Lock Reduction (Batch 1–3)](2026-12-03-managed-agent-lock-reduction.md), [Managed Agent Lock Inventory](2026-11-12-managed-agent-lock-inventory.md), [Remaining Lock Optimization](2026-11-05-managed-remaining-lock-optimization.md).

## Problem Statement

Following the Batch 1–3 lock reduction (`#19102`–`#19140`), an audit of the remaining 221 literal `FOR UPDATE` sites on `origin/main@d863a12870db` identified a focused set of post-Batch-3 additions and missed read-only current reads that still acquire redundant exclusive locks or exclusive gap locks without modifying the locked rows:

1. **Redundant `ma_session ... FOR UPDATE` re-reads inside already-locked Session transactions**:
   - `AgentSessionPolicies.requireMcpManagementIdle` re-queried `SELECT is_plan_enabled FROM ma_session ... FOR UPDATE` even though all four callers (`requireMcpManagement`, `requireMcpSettingsCommit`, `requireExtensionManagement`, `requireConfigurationCommit`) had already locked the same `ma_session` row via `AgentStoreRows.requireSessionForUpdate` using `ManagedSchemaProjection.SESSION` (which already projects `is_plan_enabled`).
   - `ManagedExtensionAgentLaunch.require` re-queried `SELECT COALESCE(selected_approval_mode, approval_mode), approval_revision FROM ma_session ... FOR UPDATE` even though its sole caller `ChildSessionAdmissions.insertChildSession` had already locked the parent `ma_session` row using the same projection.
2. **Read-only current-read fences still using exclusive `FOR UPDATE`**:
   - `ManagedConfigStore.blocked` / `requireOpen` (called across 10 read-only admission, authorization, recovery, and verification paths) acquired `FOR UPDATE` on `ma_session_record (domain='config_install')`.
   - `ManagedExtensionAgentLaunch.requireRuntimeOwner` acquired `FOR UPDATE` on `ma_runtime_binding JOIN ma_runtime_slot` while only verifying parent binding readiness.
   - `AgentSessionPolicies` acquired `FOR UPDATE` on `ma_turn`, `ma_session_record`, `ma_operation`, and `ma_request_receipt` for read-only bootstrap and MCP/extension idle checks.
   - `ExternalWorkspaceRetirementService.requireIdle` still held `FOR UPDATE` on `ma_session_head`, `ma_turn`, and `ma_session_record` alongside sibling queries already downgraded to `FOR SHARE`, and called `JdbcWorkspaceLifecycleStore.requireIdleJournalForRetirement`, which also locked `ma_session_head` and `ma_session_journal_tx` with `FOR UPDATE`.
   - `JdbcSessionResourceObjects.replayAllocation` and `findAllocation` acquired `FOR UPDATE` during read-only post-contention verification (`DuplicateKeyException` replay in `allocate` and `updated == 0` re-read in `finalize`).
3. **Exclusive gap lock on absent `ma_resource` rows during Side Query staging**:
   - `ManagedSideQueryStore.stage` locked `ma_resource ... FOR UPDATE` before inserting new staged resources, acquiring InnoDB gap locks on the normal insert path.

## Goals and Non-Goals

### Goals

- Eliminate duplicate `ma_session ... FOR UPDATE` round trips by returning the already-projected policy columns from `AgentStoreRows.requireSessionPolicyForUpdate`.
- Downgrade pure read-only current-read fences to MySQL `FOR SHARE` (falling back to `FOR UPDATE` on H2 via `JdbcLockClauses`) while preventing any S→X lock upgrade deadlock within the same transaction.
- Remove the `FOR UPDATE` gap lock on `ma_resource` in `ManagedSideQueryStore.stage` via lockless probe + `DuplicateKeyException` catch + `FOR SHARE` current-read verification.
- Keep class sizes within and below `class-size-ratchet.properties` ceilings.

### Non-Goals

- Do not alter lock ordering contracts (`ma_session -> ma_event_stream -> ma_turn`, `ma_tenant_guard -> root -> head`), HTTP/API contracts, or V1 schema DDL.
- Do not change `JdbcHostedCleanupDebtStore.recordFailure` (cold backoff path whose `int` return value still requires reading `failure_count`, so rewriting into dialect-specific SQL arithmetic adds complexity without saving a round trip or reducing lock contention).
- Do not add a pre-read to `ManagedAcpStore.assignControlRequestEventId` (every production caller in `ManagedAcpController` already short-circuits when `emittedEventId != null`, so an internal pre-read would add an extra query on the normal assignment path).
- Do not modify tenant-level `runtime_placement` guard placement or the `ma_session_head` lifecycle claim mirror tracked separately in the lock inventory.

## Design Decisions and Rationale

1. **Single-query locked Session policy projection (`AgentStoreRows.LockedSessionPolicy`)**:
   - `AgentStoreRows.requireSessionPolicyForUpdate` reuses the existing `SELECT ManagedSchemaProjection.SESSION ... FROM ma_session ... FOR UPDATE` statement and reads `is_plan_enabled`, `selected_approval_mode` / `approval_mode`, and `approval_revision` from the locked row.
   - This eliminates two redundant `ma_session` round trips without exposing any `REPEATABLE READ` stale-snapshot risk (unlike a plain non-locking `SELECT` after `requireSessionForUpdate`). The 5-argument `ManagedExtensionAgentLaunch.require` overload delegates to the 7-argument method with `null` policy fields so its `FOR SHARE` fallback query runs at the exact original validation point (preserving `session_config_recovery_required` and earlier refusal priority).
2. **S→X lock upgrade prevention across callers**:
   - **`ManagedConfigStore`**: Uses `JdbcLockClauses.share(jdbc)` across all 10 call sites. The sole writer of `domain='config_install'` (`ManagedMcpSettingsProjection.project` inside `JournalCommit`) never calls `ManagedConfigStore`, so no caller performs an S→X upgrade on that row.
   - **`ExternalWorkspaceRetirementService` + `JdbcWorkspaceLifecycleStore`**: Downgrading `ExternalWorkspaceRetirementService.requireIdle`'s `ma_session_head` read to `FOR SHARE` requires its callee `JdbcWorkspaceLifecycleStore.requireIdleJournalForRetirement` (and the fallback `ma_session_journal_tx` scan when invoked for retirement) to also use `LockMode.SHARE`, preventing an S→X upgrade on `ma_session_head`. All lifecycle close/delete/archive callers of `requireIdleJournal` retain `LockMode.UPDATE`. `ma_operation` in `requireIdle` keeps `FOR UPDATE` because `retire()` inserts a `WORKSPACE_RETIREMENT` operation later in the same transaction.
   - **`AgentSessionPolicies`**: `requireMcpManagement` and `requireExtensionManagement` run in read-only admission transactions, and `requireConfigurationCommit` / `requireMcpSettingsCommit` (inside `JournalCommit`) only write `domain='config_install'` in `ma_session_record` — never `ma_turn`, `ma_operation`, `ma_request_receipt`, `domain='child_run'`, or `record_kind='ACTION'` — while already serializing per Session on `ma_session FOR UPDATE`.
   - **`JdbcSessionResourceObjects` & `ManagedExtensionAgentLaunch.requireRuntimeOwner`**: Neither path mutates the read rows afterward.
3. **Gap-lock-free `ManagedSideQueryStore.stage`**:
   - Probes `ma_resource` without a lock, checks quota totals, and inserts `ma_resource` + `ma_resource_ref` in one path.
   - On an existing row or `DuplicateKeyException`, performs `FOR SHARE` current reads on `ma_resource_ref` and `ma_resource` to ensure `REPEATABLE READ` transactions observe concurrently committed rows and enforce identical `409 side_query_resource_conflict` semantics.

## Constraints and Risks

- **MySQL 8.4 `FOR SHARE` and InnoDB gap-lock behavior**: H2 has no native `FOR SHARE` syntax and falls back to `FOR UPDATE` through `JdbcLockClauses`. Local tests verify MySQL SQL emission using a `MySqlEmulatingDataSource` proxy plus full H2 execution, but actual InnoDB lock compatibility and zero-deadlock guarantees require MySQL 8.4 CI (`mysql-integration`).
- **Ratchet discipline**: Lowered `AgentSessionPolicies` ceiling from `797` to `793` and `ManagedSideQueryStore` ceiling from `798` to `796` in `verification/src/test/resources/class-size-ratchet.properties`.

## Validation Plan and Acceptance Criteria

- **Local Java unit & static checks (passed)**:
  - `ExplicitLockReductionTest` (7 tests), `ClassSizeRatchetTest` (1 test), `ModuleArchitectureTest` (1 test), `AgentLockContractTest`, `JournalLockContractTest`, `ManagedExtensionAgentLaunchTest`, `ManagedSubagentApprovalModeTest`, `ManagedExtensionConfigurationAdmissionTest`, `ManagedSideQueryStoreTest`, `ExternalWorkspaceRetirementServiceTest`, `WorkspaceLifecycleStoreTest`, `SessionOssStorageTest` — total 257 tests run, 0 failures, 0 errors.
  - Both Checkstyle executions (`mvn checkstyle:check checkstyle:check@runtime-broker-checkstyle`) — 0 violations across all 14 reactor modules.
  - SpotBugs (`mvn -pl persistence -am compile spotbugs:check`) — 0 bug instances, 0 errors.
- **Required CI MySQL 8.4 gates (pending CI)** (`-Pmysql-integration`):
  - `ManagedSideQueryStoreMySqlIT`, `SessionOssStorageMySqlIT`, `WorkspaceLifecycleMySqlIT`, `AgentLockContractMySqlIT`, `JournalLockContractMySqlIT`, and full `mysql-integration` suite.
- Acceptance remains pending until required CI MySQL 8.4 gates pass.
