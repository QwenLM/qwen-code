# Side Query and Client-Files Relay Transaction and Lock Reduction

[English](2026-12-16-managed-agent-side-query-client-files-tx-locks.md) | [简体中文](2026-12-16-managed-agent-side-query-client-files-tx-locks.zh-CN.md)

## Status and Scope

- **Status**: Implemented and verified locally on H2 and static gates (9 focused unit test suites totaling 106 tests, both Checkstyle executions, SpotBugs, and Prettier passed); real MySQL 8.4 integration gates remain pending CI.
- **Date**: 2026-12-16 (baseline `origin/main@23a95c196bad`).
- **Scope**: `packages/managed-agent-server/persistence` (`ManagedSideQueryStore`, `SideQueryConversation`, `SideQueryRequests`, `ClientFilesRelayStore`) and `packages/managed-agent-server/verification`.
- **Related Designs**: [Managed Agent Explicit `FOR UPDATE` Lock Reduction](2026-12-16-managed-agent-for-update-reduction.md), [Managed Agent Lock Reduction (Batch 1–3)](2026-12-03-managed-agent-lock-reduction.md).

## Problem Statement

1. **`ManagedSideQueryStore.context()` unconditionally locked hot session rows even when the conversation projection was already current**:
   - Class-level `@Transactional` opened a read-write `REPEATABLE READ` transaction on every context lookup, acquired exclusive `FOR UPDATE` locks on `ma_session`, `ma_session_head`, and `ma_session_record (CONVERSATION)`, and held them while running `SideQueryConversation.capture`.
   - Even when `ma_session_head` was missing, the catch path queried `SideQueryConversation.state` with `FOR UPDATE` (taking an InnoDB gap lock on an absent row).
   - Automatic recap admission in `admit()` also self-invoked `context()`, re-locking `ma_session`, `ma_session_head`, and `ma_session_record` after `admit()` had already captured `source`.
2. **`ManagedSideQueryStore.claimOf()` and `reconcileExpired()` paid unnecessary transaction and multi-session lock overhead**:
   - `claimOf()` ran a single `SELECT` inside class-level read-write `@Transactional`.
   - `reconcileExpired()` (scheduled every 1 second per server instance) opened a read-write transaction even when 0 queries were expired, and when multiple expired queries existed across distinct sessions, locked up to 32 `ma_session` rows in a single transaction in unordered sequence.
3. **`ClientFilesRelayStore` wrapped high-frequency polling reads and periodic sweeps in class-level read-write transactions**:
   - `find`, `findBySession`, `queuedCount`, `queued`, and `request` (called on every waiter-poll and relay tick) each opened a `REPEATABLE READ` read-write transaction for a single `SELECT`.
   - Periodic 30-second maintenance sweeps (`expireBefore`, `closeExpiredBindings`, `deleteSettledBefore`) opened read-write transactions even when idle, and `closeExpiredBindings` held locks across up to 64 unrelated bindings in one transaction instead of issuing independent single-statement CAS updates.

## Goals and Non-Goals

### Goals

- Give `ManagedSideQueryStore.context()` a transaction-free, lock-free fast path whenever the `CONVERSATION` projection matches `ma_session_head` (or when the head is missing), falling back to a short write transaction with `FOR SHARE` on `ma_session_head` only when initialization or delta projection is needed.
- Remove the redundant `context()` self-call inside `ManagedSideQueryStore.admit()` while keeping `LockMode.UPDATE` on `ma_session_head` in `admit()` to avoid any S→X lock upgrade against `ToolPublicationRetentionStore.read()`.
- Make `ManagedSideQueryStore.claimOf()` and `reconcileExpired()` use `Propagation.SUPPORTS`, keeping idle 1-second sweeps transaction-free and isolating each expired side query into its own single-session transaction with under-lock staleness re-verification.
- Annotate `ClientFilesRelayStore` polling reads (`Propagation.SUPPORTS, readOnly = true`) and periodic atomic sweeps (`Propagation.SUPPORTS`) so idle polls and sweeps open zero Spring transactions while preserving class-level `@Transactional` on multi-statement writes (`registerCapturingPrevious`, `restore`, `enqueueBounded`).
- Keep `ManagedSideQueryStore` below its class-size ratchet and tighten the ceiling in `class-size-ratchet.properties`.

### Non-Goals

- Do not alter lock ordering contracts (`ma_session -> ma_session_head -> ma_session_record`), HTTP/API contracts, error codes, or V1 schema DDL.
- Do not change `ClientFilesRelayStore.registerCapturingPrevious`, `restore`, or `enqueueBounded` locking contracts (protected by `ClientFilesRelayRegistrationMySqlIT`).

## Design Decisions and Rationale

1. **Lock-free fast path + lazy projection slow path for `ManagedSideQueryStore.context()`**:
   - `SideQueryConversation.tryFastPrefix` reads `ma_session_head` and `ma_session_record (CONVERSATION)` without locks. When `mainInputBoundary` is initialized and `projected == head.journal_revision` (with matching `lastCommitDigest` and valid `acceptedTurns` when `revision > 0`), it returns `Prefix` directly without opening a transaction or acquiring locks.
   - Only when uninitialized or behind `head.journal_revision` does `context()` enter a `TransactionTemplate` write transaction, locking `ma_session` (`FOR UPDATE`) → `ma_session_head` (`FOR SHARE`, since `context()` never writes `ma_session_head` or acquires a read lease) → `ma_session_record (CONVERSATION)` (`FOR UPDATE`) to persist the updated projection.
2. **Preserving S→X safety in `ManagedSideQueryStore.admit()`**:
   - `admit()` later invokes `ToolPublicationRetentionStore.read()`, which acquires `ma_session_head ... FOR UPDATE` inside `lockSessionHead`. Passing `LockMode.UPDATE` to `SideQueryConversation.captureHead` keeps `admit()` on an exclusive `ma_session_head` lock throughout and prevents any S→X upgrade deadlock.
   - Replacing `admit()`'s recursive `context()` call with direct `automaticEligible(source, latestRecap(...))` removes duplicate session, head, and conversation locks and duplicate model-config lookups.
3. **Per-session short transactions and race re-check in `ManagedSideQueryStore.reconcileExpired()`**:
   - The candidate query runs lock-free under `Propagation.SUPPORTS` ordered by `(tenant_id, session_id, query_id)`. When empty, 0 transactions are started.
   - Each candidate runs in its own `TransactionTemplate` (`expireOne`), locking at most one `ma_session` row at a time and re-checking expiry conditions under the lock so a concurrent `publishInput` (`is_input_ready = 1`) winning the race before `read_deadline_at` is never spuriously interrupted.
4. **Keeping class-level `@Transactional` on `ClientFilesRelayStore` while opting reads and atomic sweeps into `Propagation.SUPPORTS`**:
   - Keeping class-level `@Transactional` preserves default transactional semantics for all write methods (`registerCapturingPrevious`, `restore`, `enqueueBounded`, and future write methods) without repeating annotations across every mutator.
   - Overriding the 5 single-statement reads with `Propagation.SUPPORTS, readOnly = true` and the 3 periodic sweeps (`expireBefore`, `closeExpiredBindings`, `deleteSettledBefore`) with `Propagation.SUPPORTS` eliminates transaction overhead on every standalone poll and idle sweep while still joining any caller transaction in tests.
5. **Cohesive helper placement for ratchet discipline**:
   - Moved `verifyPrefix` into `SideQueryConversation` and `verifyInputClosure` into `SideQueryRequests`, reducing `ManagedSideQueryStore` from `796` to `776` lines and tightening its ratchet ceiling accordingly.

## Constraints and Risks

- **MySQL 8.4 concurrency behavior**: Local H2 tests emulate MySQL `FOR SHARE` emission through a JDBC proxy and run real Spring AOP `TransactionInterceptor` proxies to verify exact transaction begin counts, but real InnoDB concurrency and lock compatibility require the CI `-Pmysql-integration` gate.
- **Test compatibility with enclosing transactions**: Using `Propagation.SUPPORTS` (rather than `NOT_SUPPORTED`) ensures standalone service calls open zero transactions while existing unit tests that wrap store calls in `tx(...)` keep working transparently.

## Validation Plan and Acceptance Criteria

- **Local Java unit & static checks (passed)**:
  - `SideQueryAndClientFilesTxLockTest` (5), `ManagedSideQueryStoreTest` (13), `ManagedSideQueryServiceTest` (15), `ClientFilesRelayStoreTest` (23), `ClientFilesRelayServiceTest` (40), `ManagedClientFilesRetirementTest` (1), `ExplicitLockReductionTest` (7), `ClassSizeRatchetTest` (1), `ModuleArchitectureTest` (1) — total 106 tests run, 0 failures, 0 errors.
  - Both Checkstyle executions (`checkstyle:check` and `checkstyle:check@runtime-broker-checkstyle`) — 0 violations; SpotBugs (`persistence`) — 0 bugs, 0 errors.
  - Prettier formatting check on both design documents — passed.
- **Required CI MySQL 8.4 gates (pending CI)** (`-Pmysql-integration`):
  - `ManagedSideQueryStoreMySqlIT`, `ClientFilesRelayRegistrationMySqlIT`, and full `mysql-integration` suite.
- Acceptance remains pending until required CI MySQL 8.4 gates pass.
