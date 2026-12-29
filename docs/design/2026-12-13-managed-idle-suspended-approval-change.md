# Approval Policy Changes on Cleanly Idle-Suspended Managed Sessions

[English](2026-12-13-managed-idle-suspended-approval-change.md) | [简体中文](2026-12-13-managed-idle-suspended-approval-change.zh-CN.md)

Status: implemented for review (PR for #19420). Date: 2026-12-13.

## 1. Problem and current state

After normal turns settle and a Hosted Harness suspends an idle Managed Session,
the Harness releases its activation (`activation_phase = 'released'`) and seals
its journal writer (`ma_session_head.state = 'SEALED'`). When `qwen.managed-agent.wake-dispatch.enabled`
is on, the seal also stamps `wake_seal_revision = journal_revision` with no
parked Turn and no background hold. When `wake-dispatch` is off, the head is
sealed with `wake_seal_revision IS NULL`, `is_wake_pending = 0`, and
`wake_head_revision = journal_revision`. In both cases `ma_session.status` stays
`ACTIVE`, `ma_session_head.recovery_status` stays `READY`, and
`SessionRecoveryService.inspect()` already reports the Session `ready` with
`nextTurnAllowed = true`.

However, `AgentSessionPolicies.changeSessionApproval(...)` delegates its head
check to `requirePolicyChange(session, live, actionParked)`. For both `live = true`
(ordinary approval changes when the Harness advertises live approval selection)
and `live = false` (plan-mode changes or non-live Harnesses), `requirePolicyChange`
rejects any `MANAGED_SESSION` head where `state <> 'ACTIVE'` unless
`AgentActionParking.certificateMatches(...)` is true:

- An idle-suspended Session has no parked Action, so `actionParked` is `false`.
- `requirePolicyChange` then rejects the request with `409 session_context_busy`
  (`"The Session requires settlement"`).
- Users who return to a cleanly suspended Session cannot select request-approval
  (`default`) mode until they first send another Turn to resume the Harness,
  which defeats the purpose of tightening approval before sending a prompt.

## 2. Goals and non-goals

### Goals

- Admit authorized `changeSessionApproval` requests on a cleanly idle-suspended
  Managed Session without starting a Turn, acquiring a writer, or mutating
  `ma_session_head`, `model_id`, `model_revision`, or conversation history.
- Persist the updated approval policy in `ma_session` via the existing
  `SET_APPROVAL` idempotency receipt, `approval_revision` CAS, and
  `session.approval.changed` public event so the setting is immediately visible
  to reads and effective on the next normal resumption and Turn snapshot.
- Preserve every existing authorization, capability, tool-profile, revision,
  and fail-closed settlement guard for active work, open operations, unresolved
  recovery, background holds, and Action-parked Sessions.

### Non-goals

- No new HTTP/API endpoint, OpenAPI schema change, or database schema change.
- No change to `changeSessionModel` (tracked as a potential follow-up if parity
  is desired later).
- No change to Action-parked approval changes (`AgentActionParking.certificateMatches`
  and `unparkForApprovalChange`), which retain their existing behavior.

## 3. Admission predicate

Clean idle-suspension admission is extracted into a dedicated package-private
helper `IdleSuspendedApprovalAdmission.matches(AgentSessionPolicies, SessionRecord)`
called from `AgentSessionPolicies.changeSessionApproval(...)` only when
`AgentActionParking.certificateMatches(...)` is `false`.

The helper returns `true` only when every condition below holds under the
existing `ma_session ... FOR UPDATE` transaction lock:

1. **Single cleanly sealed head** (`ma_session_head` where
   `tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'`):
   - `state = 'SEALED'`
   - `recovery_status = 'READY'`
   - `activation_phase = 'released'`
   - `journal_revision IS NOT NULL`
   - `activation_head_revision IS NOT NULL AND activation_head_revision = journal_revision`
     (activation projection is current, not lagging)
   - `wake_seal_background = 0` (no certified background hold)
   - `wake_seal_parked_prompt_id IS NULL`, `wake_seal_parked_until IS NULL`,
     `wake_seal_parked_approval_revision IS NULL`, and
     `wake_seal_parked_owner IS NULL` (not an Action-parked seal)
2. **Wake proof at the sealed revision** (matching `SessionRecoveryService.inspect()`):
   - `wakeProven`: `is_wake_pending = 0` and
     `wake_head_revision IS NOT NULL AND wake_head_revision = journal_revision`,
     **or**
   - `sealStamped`: `wake_seal_revision IS NOT NULL AND wake_seal_revision = journal_revision`.
3. **No live or unsettled control-plane work** (enforced even when `live = true`):
   - `!hasActiveTurn(tenantId, sessionId)` (no `ma_turn` in `ACCEPTED`, `RUNNING`,
     or `CANCELLING`)
   - `!hasDecidableAction(session)` (no unexpired `requested` Action)
   - `!hasOpenOperation(tenantId, sessionId)` (no `ManagedConfigStore.blocked`,
     no `PENDING` `SESSION_COMMAND` receipt, and no open `ma_operation`)
   - `!hasRetainedRuntimeSession(tenantId, sessionId)` (no `ma_runtime_session`
     with `session_state <> 'RELEASED'`)
   - `!UserShellAdmission.hasUserShellHold(jdbc, tenantId, sessionId, "")`
   - `!JdbcRuntimeStageStore.hasWakeWorthyRow(jdbc, ManagedSessionStore.sessionScopeKey(tenantId, sessionId))`
   - No `ma_session_record` with `record_kind = 'DOMAIN' AND runtime_state IS NOT NULL`
   - No `ma_resource_ref` (`owner_kind = 'HOSTED_CLEANUP'`) pointing to a
     `REFERENCED` `ma_resource`
   - No `ma_user_message` in `('queued', 'claimed', 'recovery_blocked')`

When `IdleSuspendedApprovalAdmission.matches(...)` returns `true`,
`requirePolicyChange` still executes all shared preconditions:
`requirePublicChildImmutable`, `WorkspaceMigrationAdmission.requireOpenForAdmission`,
`requireSessionStatus(ACTIVE)`, `requireCwdChangeRegistryFacts`, open-operation
checks, and the `ma_turn` `RECOVERY_BLOCKED`/`CANCELLING` guard, relaxing only
the head `state <> 'ACTIVE'` arm through its `sealedHeadAdmitted` parameter
while keeping `recovery_status <> 'READY'`.

## 4. Interaction with `wake_seal_parked_*` and `activation_phase`

- **Action-parked seals stay isolated.** Any head with any non-null
  `wake_seal_parked_*` column fails `IdleSuspendedApprovalAdmission.matches(...)`.
  Therefore a mismatched Action-parked certificate (for example a stale
  `wake_seal_parked_approval_revision`, a second live Turn, or a foreign
  requested Action) can never bypass `AgentActionParking.certificateMatches(...)`
  through the idle-suspended path.
- **`wake_seal_parked_approval_revision` is unaffected.** Cleanly idle-suspended
  heads carry `wake_seal_parked_approval_revision = NULL`. After `changeSessionApproval`
  commits on an idle-suspended Session, `AgentActionParking.unparkForApprovalChange`
  matches zero Turn rows and zero `wake_seal_parked_owner = 'wake'` heads, so
  `ma_session_head` remains completely untouched and no wake or Turn is started.
- **Activation phase fencing.** Bare seals whose activation is still `active` or
  `NULL`, and seals whose `activation_head_revision` lags `journal_revision`,
  are rejected with `409 session_context_busy`.
- **Resumption readback.** When a Harness later resumes the Session via
  `acquireWriter` (which transitions `ma_session_head.state` back to `ACTIVE`
  and clears `wake_seal_*`) and admits the next Turn, both authoritative Session
  reads (`queryWebShellSessionApproval`, `getWebShellSession`,
  `findApprovalSelections`) and the next Turn's immutable approval snapshot
  (`findTurnApprovalSelection`) read the updated `selected_approval_mode` and
  `approval_revision` from `ma_session`.

## 5. Concurrency and lock ordering

`changeSessionApproval` acquires the exclusive `ma_session ... FOR UPDATE` row
lock first via `storeRows.requireSessionForUpdate`. `JournalWriterLifecycle.acquireWriter`,
`JournalWriterLifecycle.sealWriter`, `AgentActionParking.parkTurnForAction`,
Turn admission (`insertTurnCommand`), and lifecycle operations all lock
`ma_session` before inspecting or mutating `ma_session_head`.
`IdleSuspendedApprovalAdmission.matches` performs read-only queries under the
already-held `ma_session` lock and introduces no new write locks or lock-order
edges.

## 6. Design decisions and rationale

1. **Allow any authorized, supported approval policy change on a cleanly
   idle-suspended Session (rather than inventing a tighten-only rule).**
   An ACTIVE idle Session and an Action-parked `SEALED` Session both accept any
   supported approval mode without a direction restriction. There is no total
   restrictiveness order across `default`, `auto-edit`, `auto`, `yolo`,
   `planMode`, and `permissionRules`, and the OpenAPI contract defines no
   direction-specific refusal code. Admitting all valid approval changes on a
   cleanly idle-suspended Session restores exact symmetry with an ACTIVE idle
   Session while directly solving the request-approval (`default`) use case.
   _Maintainer trade-off_: if a policy decision later prefers restricting
   idle-suspended changes strictly to `default` (or excluding `planMode` /
   `permissionRules`), that restriction can be added as a small guard in
   `IdleSuspendedApprovalAdmission.matches`.
2. **Support both wake-stamped and wake-proven clean suspensions.**
   `qwen.managed-agent.wake-dispatch.enabled` defaults to `false`, in which case
   normal idle suspension seals without a `wake_seal_revision` stamp while
   keeping `is_wake_pending = 0` and `wake_head_revision = journal_revision`.
   Accepting `wakeProven || sealStamped` matches `SessionRecoveryService.inspect()`
   so idle-suspended approval changes work in both deployment modes while
   remaining fail-closed against unsettled or lagging seals.
3. **Keep `changeSessionModel` out of scope.**
   Issue #19420 asks specifically for approval selection and requires that the
   selected model not change. Leaving `changeSessionModel` untouched keeps the
   blast radius minimal; model parity can follow in a separate issue if needed.
4. **Extract to a dedicated package-private helper.**
   `AgentSessionPolicies` sits at its class-size ratchet ceiling (`797` lines).
   Placing the predicate in `IdleSuspendedApprovalAdmission` keeps
   `AgentSessionPolicies` within its ratchet ceiling and keeps the SQL and
   guards isolated for review.

## 7. Constraints and risks

- **Risk: over-permissive admission on an unsettled sealed head.** Mitigated by
  mirroring every persistent proof condition from `SessionRecoveryService.inspect()`
  and `UserShellAdmission`, plus explicitly rejecting `wake_seal_background = 1`,
  any non-null `wake_seal_parked_*`, retained runtime sessions, open operations,
  and wake-worthy runtime stage rows.
- **Risk: extra read queries on active Sessions.** Mitigated by checking
  `ma_session_head` first and returning `false` immediately when the head is
  absent or `state <> 'SEALED'`, and by short-circuiting when `actionParked` is
  already `true`.
- **Constraint: MySQL 8.4 verification.** H2 tests cover the full admission and
  refusal matrix locally; real MySQL 8.4 behavior is verified by the CI
  `mysql-integration` and Hosted profiles.

## 8. Verification plan and acceptance criteria

### Verification plan

- Focused H2 Spring Boot regression tests in `ManagedApprovalChangeTest`:
  1. Clean wake-stamped idle suspension (`wake_seal_revision = journal_revision`)
     after two settled turns, sealed both with `is_wake_pending = 0` and with
     the wake-dispatch-enabled `is_wake_pending = 1` stamp that makes
     `sealStamped` the deciding disjunct: saving `default` from `yolo` succeeds
     for both `liveSupported = true` and `liveSupported = false`, increments
     `approval_revision`, preserves `model_id` / `model_revision`, leaves
     `ma_session_head` sealed and untouched, replays idempotently, and survives
     resumption (`acquireWriter` + authoritative readback + next Turn approval
     snapshot). "Untouched" is a whole-row snapshot taken before the admitted
     change and compared before resumption, because `acquireWriter` flips the
     head back to `ACTIVE` and clears `wake_seal_*`.
  2. Clean wake-proven idle suspension (`wake_seal_revision IS NULL`,
     `is_wake_pending = 0`, `wake_head_revision = journal_revision`): saving
     `default` succeeds with the same invariants.
  3. Existing authorization (`session_operation_forbidden`, `session_not_found`),
     stale revision (`approval_selection_conflict`), and closed-Session
     (`session_state_conflict`) refusals still hold on an idle-suspended Session.
     The closed-Session row seals the head first, so it pins sealed head ×
     `CLOSED`. That refusal comes from the unconditional
     `requireSessionStatus(session.status(), "ACTIVE")` guard, which runs before
     the relaxed head check, not from the admission predicate.
  4. Every fail-closed refusal shape on a `SEALED` head writes zero receipts and
     leaves the approval selection unchanged. Each of these throws
     `session_context_busy`: unreleased activation (`activation_phase = 'active'`),
     lagging activation projection, non-`READY` recovery status,
     `wake_seal_background = 1`, unproven pending wake (`is_wake_pending = 1`
     with null/stale stamp), `wake_seal_parked_approval_revision` and
     `wake_seal_parked_owner` each on its own, `wake_seal_parked_prompt_id`
     paired with `wake_seal_parked_until`, mismatched Action-parked certificate,
     retained runtime session, terminal user-shell hold, open operation, live
     domain `runtime_state`,
     `REFERENCED` `HOSTED_CLEANUP`,
     wake-worthy `ma_runtime_stage` row, queued `ma_user_message`, and
     `RECOVERY_BLOCKED` Turn. Two shapes answer differently, and correctly: an
     active Turn or a decidable Action with `liveSupported = false` throws the
     pre-existing `turn_active` barrier in `requirePolicyChange`, which runs
     before the head-settlement query.
  5. `changeSessionModel` on a cleanly idle-suspended Session remains refused
     (out of scope).
- Architecture and style gates: `ClassSizeRatchetTest`,
  `ManagedStoreDecompositionTest`, and `checkstyle:check`.
- CI gates: full `packages/managed-agent-server` unit/H2, SpotBugs, and MySQL
  8.4 profiles.

### Acceptance criteria

- An authorized approval change to `default` (request-approval) succeeds on a
  cleanly idle-suspended Session without sending a prompt first, without
  starting a Turn, and without changing `model_id`, `model_revision`, or
  conversation history.
- Authoritative readback before and after normal resumption, as well as the
  next admitted Turn's approval snapshot, reflects the saved mode and revision.
- Every unsettled, uncertified, recovery-blocked, background-held, or
  mismatched Action-parked sealed head remains fail-closed with
  `409 session_context_busy` and writes no receipt, except where an earlier
  unconditional guard answers first: `session_state_conflict` for a non-`ACTIVE`
  Session, and `turn_active` for an active Turn or decidable Action when live
  approval selection is unsupported.
- `ClassSizeRatchetTest`, `ManagedStoreDecompositionTest`, `ManagedApprovalChangeTest`,
  and Checkstyle pass with zero violations.
