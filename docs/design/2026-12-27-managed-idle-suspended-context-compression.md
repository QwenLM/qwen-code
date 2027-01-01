# Manual Context Compression on Cleanly Idle-Suspended Managed Sessions

[English](2026-12-27-managed-idle-suspended-context-compression.md) | [简体中文](2026-12-27-managed-idle-suspended-context-compression.zh-CN.md)

Status: implemented for review (PR for #22652). Date: 2026-12-27.

## 1. Problem and current state

After normal turns settle and a Hosted Harness suspends an idle Managed Session,
the Harness releases its activation (`activation_phase = 'released'`) and seals
its journal writer (`ma_session_head.state = 'SEALED'`). When
`qwen.managed-agent.wake-dispatch.enabled` is on, the seal stamps
`wake_seal_revision = journal_revision`, `wake_head_revision = journal_revision`,
and `is_wake_pending = 0` when no wake work remains, and the Harness releases
its placement (`ma_session.harness_placement_state = 'RELEASED'`). When
`wake-dispatch` is off, the head is sealed with `wake_seal_revision IS NULL`,
`is_wake_pending = 0`, and `wake_head_revision = journal_revision`, and the
resident is dropped locally while its writer lease lapses. In both cases
`ma_session.status` remains `ACTIVE`, `ma_session_head.recovery_status` remains
`READY`, and `SessionRecoveryService.inspect()` reports `ready` with
`nextTurnAllowed = true`.

However, manual context compression fails on cleanly idle-suspended Sessions
for three reasons:

1. **Overly strict admission check.**
   `AgentExecutionOperations.beginContextCompression(...)` rejects every
   `MANAGED_SESSION` head whose `state <> 'ACTIVE'`, returning
   `409 session_context_busy` even when the head was cleanly suspended and
   recovery reports `ready`. At the same time, admission did not check
   `ma_user_message` or user-shell holds on resident or suspended Sessions.
2. **Unbounded capacity wait and stale-attachment handling.**
   `ContextCompressionCoordinator.deliver(...)` retried `HarnessClaimWait`
   (`harness_placement_released`) and local preparation failures forever with a
   1-second delay instead of bounding the wait by
   `qwen.managed-agent.harness.claim-deadline`, failing with an actionable code
   (`hosted_harness_capacity_unavailable`), and withdrawing unclaimed demand.
   Additionally, `QwenHostedHarnessConnector.prepareContextCompression(...)`
   used `reattachTakenOver` + `attachment` without passive load semantics or
   `404 hosted_session_not_found` eviction/retry, which could fail immediately
   when a Harness dropped an idle resident before its writer lease lapsed
   (`wake-dispatch` disabled) or collide with a work-poll claim load.
3. **Pre-execution placement/suspension handoff races.**
   A transient `harness_placement_quiescing`, `harness_placement_changed`,
   `harness_owner_still_live`, or pre-handler `409 hosted_session_closing` /
   `hosted_harness_quiescing` / `hosted_session_open_busy` / `workspace_busy` /
   `workspace_unavailable` during preparation or before wire execution could
   prematurely fail an operation instead of retrying within the claim deadline.

Users returning to a long suspended Session therefore had to send a user Turn
just to wake the Session before compressing context, which consumes context and
may trigger tools.

## 2. Goals and non-goals

### Goals

- Admit authorized manual context compression on a cleanly idle-suspended
  Workspace Session through both the Public API
  (`POST /v1/agents/sessions/{sessionId}/compress`) and the WebShell API
  (`POST /api/agent/web-shell/v1/sessions/compress`) without creating a user
  Turn.
- Acquire a Hosted Harness poller as needed through the existing pull-only
  claim-demand mechanism, passively attach the Session, execute compression,
  and settle the operation as `completed` (`compressed` or `noop`) or `failed`,
  preserving the Session for the next Turn.
- Preserve every existing contract invariant: caller read/operator permissions,
  optimistic `expected_compaction_revision` fencing, actor-scoped same-key
  replay before mutable checks, execution-barrier mutual exclusion against
  concurrent prompts or second compressions, and no blind redelivery when wire
  acceptance is unknown.
- Keep blocking active or queued Turns, pending approvals, unsettled Hooks,
  conflicting operations, unresolved wake work, certified background holds,
  Action-parked seals, retained runtime sessions, owed cleanup debt, and unsafe
  recovery states with `409 session_context_busy`.
- Bound capacity waits using `qwen.managed-agent.harness.claim-deadline`
  (default `120s`), settling terminally with
  `hosted_harness_capacity_unavailable` and withdrawing unclaimed claim demand
  when capacity cannot be acquired in time.

### Non-goals

- No new HTTP endpoints, no OpenAPI schema shape changes, and no database
  schema migrations.
- No changes to WebShell UI chrome or interaction flow; WebShell already
  exposes the Compress context action whenever `capabilities.contextCompression`
  is true and polls `/api/agent/web-shell/v1/operations/query`.
- No changes to `IdleSuspendedApprovalAdmission` (#19420) or `changeSessionModel`.

## 3. Proposed solution

### 3.1 Admission predicate (`ContextCompressionAdmission`)

Extract the idle and safe-resumption predicate called by
`AgentExecutionOperations.beginContextCompression(...)` into a dedicated
package-private helper `ContextCompressionAdmission`, keeping
`AgentExecutionOperations` below its class-size ratchet ceiling.

Under the existing `ma_session ... FOR UPDATE` row lock (after read
authorization, actor-scoped idempotency replay, operator role, feature/opt-in,
`ACTIVE` status, storage migration, registry/worktree facts, and
`expected_compaction_revision` checks), admission requires all of:

1. **No live or queued control-plane work (all Sessions — pristine, resident,
   or suspended):**
   - `!hasOpenOperation(tenantId, sessionId)` (covers blocked config installs,
     pending `SESSION_COMMAND` receipts, and open `ma_operation` rows including
     another `CONTEXT_COMPRESSION`, close/archive/delete, cwd change, action
     response, and non-parked task cancel)
   - `!hasActiveTurn(tenantId, sessionId)` (`ACCEPTED`, `RUNNING`, `CANCELLING`)
   - `!hasDecidableAction(session)` (unexpired `requested` Actions)
   - `!UserShellAdmission.hasUserShellHold(jdbc, tenantId, sessionId, "")`
   - No `ma_user_message` row in `('queued', 'claimed', 'recovery_blocked')`
   - No `ma_session_record` row with `record_kind = 'DOMAIN'`,
     `domain IN ('hook_execution', 'history_maintenance')`, and
     `settled_at IS NULL`
   - No `ma_turn` row with `status = 'RECOVERY_BLOCKED'`
2. **Journal head safety (`ma_session_head` with `head_kind = 'MANAGED_SESSION'`):**
   - **Absent head (`heads.isEmpty()`):** allowed only when the Session has
     never been attached (`harnessBootId == null && harnessEventEpoch == null`);
     otherwise refused as an unsafe recovery state (`session_context_busy`).
   - **Single head with `state = 'ACTIVE'`:** requires `recovery_status = 'READY'`
     and `phase = 'OPEN'`.
   - **Single head with `state = 'SEALED'`:** requires every clean
     idle-suspension proof:
     - `recovery_status = 'READY'` and `phase = 'OPEN'`
     - `activation_phase = 'released'`
     - `journal_revision IS NOT NULL` and
       `activation_head_revision = journal_revision`
     - `wake_seal_background = 0`
     - `wake_seal_parked_prompt_id IS NULL`, `wake_seal_parked_until IS NULL`,
       `wake_seal_parked_approval_revision IS NULL`, and
       `wake_seal_parked_owner IS NULL`
     - No unresolved wake work: `is_wake_pending = 0`,
       `wake_head_revision = journal_revision`,
       `wake_seal_revision IS NULL OR wake_seal_revision = journal_revision`,
       and `!JdbcRuntimeStageStore.hasWakeWorthyRow(...)`
     - No retained Runtime session (`ma_runtime_session.session_state <> 'RELEASED'`)
     - No live or unsettled background domain work
       (`ma_session_record` with `record_kind = 'DOMAIN'` and
       `runtime_state IS NOT NULL` or `domain IN ('child_run', 'monitor_run') AND settled_at IS NULL`)
     - No owed `HOSTED_CLEANUP` resource reference pointing to a `REFERENCED`
       `ma_resource`
   - **Any other head state or multiple heads:** refused (`409 session_context_busy`).

Unlike `IdleSuspendedApprovalAdmission` (which writes only `ma_session` and
leaves a sealed head untouched, so a stamped head with pending deferred wake
work can still save an approval setting), context compression acquires a writer
and wakes the Session. Therefore compression strictly requires
`is_wake_pending = 0` at `wake_head_revision = journal_revision` in both
`wake-dispatch` modes, blocking all unresolved wake work.

### 3.2 Harness acquisition and passive reattachment

- `HarnessPoolConnector.prepareContextCompression(...)` calls
  `select(tenant, session, true)` which records claim demand for released or
  lapsed Sessions, wakes `HarnessWorkPoll`, and waits briefly on the virtual
  thread for a poller claim (`claimLoad` runs passive `/session/:id/load`).
- `QwenHostedHarnessConnector.prepareContextCompression(...)` and
  `readContextCompression(...)` resolve the attachment through
  `passiveAdmissionAttachment(tenantId, sessionId, false)` instead of
  `reattachTakenOver` + `attachment`. A resident Session reuses its cached
  `HarnessSessionRef` with zero extra calls; a newly claimed or re-opened
  suspended Session performs a passive load (`passiveManagedRuntimeRecovery = true`,
  `driveRuntimeRecovery = false`), which reuses the work-poll claim's resident
  (including Hook-enabled Sessions) and never drives a Turn.
- If `compressContext` or `readContextCompression` receives a definitive
  pre-execution `404 hosted_session_not_found` (for example when `wake-dispatch`
  is disabled and the Harness dropped an idle resident before its writer lease
  lapsed), `QwenHostedHarnessConnector` evicts the stale cached attachment and
  throws `HarnessAttachmentLostFailure`. `HarnessPoolConnector` catches
  `HarnessAttachmentLostFailure`, re-selects a live placement, passively
  re-attaches, and retries once.

### 3.3 Bounded capacity wait and demand withdrawal

- `OperationRecord` gains a `createdAt` field populated from
  `ma_operation.gmt_create` (with backward-compatible constructors defaulting to
  `0L`).
- `ContextCompressionCoordinator` reads
  `qwen.managed-agent.harness.claim-deadline` (default `120s`, validated
  positive) from `ManagedAgentSettings`.
- Wait time is computed as follows: for `HarnessClaimWait`, from the later of
  `operation.createdAt()` and the start of the Session's current claim demand
  (`now - demandAgeMillis`), matching `HarnessCoordinator.claimWaitLeft(...)` so
  stale demand from an earlier failed operation never shortens a new
  compression's wait; for other pre-execution waits (`HarnessAttachmentLostFailure`,
  pool ownership wait codes, transient 409 conflicts, and `404 hosted_session_not_found`)
  and uncoded local preparation failures, directly from `operation.createdAt()`.
- Proven pre-execution capacity, ownership-handoff, and suspension-transition
  waits (`HarnessClaimWait`, `HarnessAttachmentLostFailure`, pool ownership wait
  codes from `HarnessConflictCodes.isPoolOwnershipWait`, `404`
  `hosted_session_not_found`, and `409` `hosted_harness_quiescing` plus
  `HarnessConflictCodes.isTransient`: `hosted_session_closing`,
  `hosted_session_open_busy`, `workspace_busy`, `workspace_unavailable`,
  `managed_session_writer_conflict`, `managed_session_writer_boot_lapsed`) retry
  with bounded delay while `claimWaitLeft > 0` and settle terminally as `FAILED`
  with `hosted_harness_capacity_unavailable` once the deadline elapses. If a
  dispatch lease expires before resetting or settling a proven pre-execution
  failure, the coordinator re-claims once and applies the update only when
  `claim_generation == previous + 1` (proving no intervening attempt claimed the
  row), `failureCode != context_compression_acceptance_unknown`, and
  `evidence == null`, so slow passive loads never strand in `RECOVERY_BLOCKED`
  and a stale attempt can never overwrite another replica's submitted row.
- Coded local refusals before submission (`ManagedAgentException` such as
  `harness_pool_unavailable` or `unsupported_feature`, and
  `HostedHarnessRecoveryDeclinedException`) — including failures during
  post-attachment-loss re-selection/re-preparation normalized via
  `HarnessSdkValues.runtime` and wrapped in `HarnessPreparationFailure`
  (preserved across `SdkHarnessBoundary`) — settle immediately as `FAILED` with
  their own failure code. Uncoded non-4xx local preparation errors before
  submission (including raw SDK 5xx or transport failures during re-preparation
  wrapped in `HarnessPreparationFailure`) retry up to `claimDeadline` and then
  settle terminally as `FAILED` with `context_compression_unavailable` (an
  operation-level terminal code, distinct from the transient HTTP 503 returned
  on Harness routes).
- Unknown wire acceptance after `submission.submit()` (timeouts, transport
  errors, 5xx, crashes) continues to enter `RECOVERY_BLOCKED`
  (`context_compression_acceptance_unknown`) without resending and reconciles
  strictly from native `history_maintenance` evidence.
- When `AgentExecutionOperations.settleContextCompression(...)` settles a
  pre-acceptance (`JAVA_DURABLE` or `HARNESS_SUBMITTED`) or
  `hosted_harness_capacity_unavailable` failure, it locks `ma_session` first
  (preserving the `ma_session -> ma_operation` lock order) and calls
  `JdbcHarnessPlacementStore.withdrawDemand(...)` only when the claim-fenced
  update settled so no poller wakes the Session for an already-failed
  compression.

## 4. Concurrency and lock ordering

- `beginContextCompression`, `insertTurnCommand`, `JdbcManagedUserMessageStore`,
  and `JournalWriterLifecycle` all acquire `ma_session ... FOR UPDATE` first.
  A concurrent prompt and a compression admission on a cleanly suspended
  Session therefore serialize on `ma_session`: whoever wins installs its
  barrier (`ma_turn` or `ma_operation`), and the loser receives
  `409 session_context_busy`.
- `settleContextCompression` locks `ma_session` before updating `ma_operation`
  both on compressed public-event emission and on pre-submission failure demand
  withdrawal, avoiding lock-order inversions with admission and idle checks.

## 5. Design decisions and rationale

1. **Reuse `qwen.managed-agent.harness.claim-deadline` and
   `hosted_harness_capacity_unavailable`.**
   Manual compression and Turn dispatch compete for the same pull-only Harness
   claim slots. Reusing the existing deadline and failure code avoids new
   configuration knobs and gives operators one consistent capacity timeout.
2. **Require `is_wake_pending = 0` on sealed heads (stricter than #19420).**
   Approval changes (#19420) mutate only `ma_session` without waking the
   Session. Context compression acquires a writer and wakes a Harness, so
   blocking every pending wake state (stamped or unstamped) prevents racing
   with due or deferred wake work.
3. **Use passive attachment (`passiveAdmissionAttachment`) for compression.**
   Manual compression must never drive a recovered Turn. Passive attachment
   cleanly reuses a work-poll claim's resident (including Hook-enabled
   Sessions) or cold-opens an idle-suspended Session without driving Turn
   recovery.
4. **Extract `ContextCompressionAdmission` as a package-private helper.**
   `AgentExecutionOperations` was at its 890-line ratchet ceiling. Extraction
   lowers its line count and isolates the SQL admission rules for auditability.

## 6. Constraints and risks

- **Risk: unknown acceptance conflated with pre-execution refusal.** Mitigated
  by allowing preparation retry only for explicit pre-execution error types
  (`HarnessClaimWait`, `HarnessAttachmentLostFailure`, pool ownership wait
  codes, transient 409 / `hosted_harness_quiescing` / vanished `404`, and
  uncoded pre-submission preparation errors, including re-selection/re-prepare
  errors normalized via `HarnessSdkValues.runtime` and wrapped in
  `HarnessPreparationFailure`, which `SdkHarnessBoundary` preserves) when no
  native `history_maintenance` record exists; coded local refusals before
  submission settle immediately with their own failure code, and
  transport/timeout/5xx errors after the actual wire send remain
  `RECOVERY_BLOCKED` (`context_compression_acceptance_unknown`).
- **Risk: H2 vs MySQL locking differences.** Mitigated by running the
  compression operation, concurrency, and backfill suite on real MySQL 8.4 via
  `ManagedContextCompressionMySqlIT` (and CI Hosted profiles).

## 7. Verification plan and acceptance criteria

### Verification plan

- **Persistence & MySQL 8.4 (`ManagedContextCompressionOperationTest` /
  `ManagedContextCompressionMySqlIT`):**
  - Clean wake-stamped and wake-proven idle suspensions admit compression,
    preserve permissions, revision checks, same-key replay, execution barrier,
    and retry after wake-up (replay, stale revision conflict, fresh revision
    compression).
  - Resident `ACTIVE` head allows compression and blocks queued user messages,
    user-shell holds, non-`READY` heads, and non-`OPEN` phases.
  - Full fail-closed refusal matrix on `SEALED` heads (unreleased activation,
    lagging activation projection, non-`READY` recovery, non-`OPEN` phase,
    `wake_seal_background`, `is_wake_pending = 1` both stamped and unstamped,
    lagging wake projection, stale wake stamp, `wake_seal_parked_*`, retained
    runtime session, user-shell hold, wake-worthy stage row, live domain
    `runtime_state`, unsettled child/monitor/hook runs, owed cleanup debt,
    queued/claimed/recovery-blocked user messages, active/recovery-blocked
    Turns, decidable Actions, missing head after attach).
  - Pre-submission failure withdraws unclaimed claim demand.
  - Real MySQL 8.4 concurrency test: concurrent Turn + compression on a cleanly
    suspended Session lets exactly one win (`accepted` vs `session_context_busy`).
- **Coordinator & Harness adapters (`ContextCompressionCoordinatorTest`,
  `HarnessPoolContextCompressionTest`,
  `QwenHostedVanishedAttachmentReproductionTest`):**
  - `HarnessClaimWait` retries before `claimDeadline` and settles `FAILED` with
    `hosted_harness_capacity_unavailable` at/past `claimDeadline`; stale prior
    demand does not shorten a new compression's wait.
  - Transient pool/suspension handoff codes and vanished-session `404` retry
    within `claimDeadline` and fail cleanly past it; post-submit unknown
    acceptance never resends.
  - `HarnessPoolConnector` + `QwenHostedHarnessConnector` passively attach on
    wake-up and evict/re-attach on `404 hosted_session_not_found`.
- **Public & WebShell API (`IdleSuspendedContextCompressionApiTest`):**
  - Both `/v1/agents/sessions/{id}/compress` and
    `/api/agent/web-shell/v1/sessions/compress` admit cleanly idle-suspended
    Sessions, complete with `compressed` or `noop`, allow the next Turn to
    continue the same Session, reject genuinely busy suspended Sessions with
    `409 session_context_busy`, and bound capacity failures with demand
    withdrawal and post-recovery retry.
- **Architecture, static analysis, and doc checks:**
  - `ClassSizeRatchetTest`, `ManagedStoreDecompositionTest`,
    `ModuleArchitectureTest`, both Checkstyle executions, SpotBugs,
    `generate-managed-agent-configuration-reference.mjs --check`, and
    `npm run test:scripts:unit`.

### Acceptance criteria

- Public API and WebShell both admit manual context compression after a clean
  idle suspension, acquire a Harness as needed, settle with `compressed` or
  `noop` when capacity is available, and let the next prompt continue the same
  Session.
- Existing permissions, optimistic revision checks, actor-scoped same-key
  replay, and mutual exclusion against concurrent prompts or duplicate
  compressions hold identically.
- Active or queued Turns, pending approvals, unsettled Hooks, conflicting
  operations, unresolved wake work, background holds, and unsafe recovery
  states remain blocked with `409 session_context_busy`.
- When Harness capacity cannot be acquired, the operation fails within
  `qwen.managed-agent.harness.claim-deadline` with
  `hosted_harness_capacity_unavailable` and leaves no lingering claim demand.
