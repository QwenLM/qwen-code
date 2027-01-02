# Managed Git D74: `switchBranch` Plan Guard & Local Runner Capability Gate

Language: English | [中文](managed-git-d74-switch-runner.zh-CN.md)

## Overview

Phase 3 slice **D74** prepares the `packages/managed-agent-server` persistence layer for safe, capability-gated `switchBranch` planning and dispatch while keeping `switchBranch` **unreachable in production by default**.

Specifically, D74:

1. Validates all six snapshot fields (`head`, `symbolicRef`, `index`, `files`, `refs`, `config`) in `WorkspaceGitMutationsWire.checkPlan` and tightens four of them for `switchBranch`.
2. Extends `WorkspaceGitLocalRunner` to route `switchBranch` through `gitPlan` + `gitRefs` (`REFS`) only when the worker explicitly advertises `workspaceGitSwitchPlan: 1` alongside the existing four refs/index/plan capability bits, without expanding `WorkspaceGitLocalRunner.REF_WRITES`.
3. Audits and pins linked-session worktree rejection paths for `switchBranch` across `WorkspaceGitAccess`, `WorkspaceGitMutations`, and `WorkspaceGitLocalRunner`.
4. Records a read-only concurrency and active-session risk analysis as mandatory pre-gates for the future **S3** production wiring slice.

## Non-Goals & Scope Boundary

D74 intentionally does **not** modify:

- OpenAPI (`openapi.json`) or generated TypeScript types.
- `WorkspaceGitCapabilities.ALLOWED_OPERATIONS`.
- `ManagedLocalGitConfiguration`, `WorkspaceGitService`, or `ManagedWorkspaceGitConfiguration`.
- `WorkspaceGitLocalRunner.REF_WRITES` (remains `["createBranch", "addRemote", "setRemote", "removeRemote"]`).
- `packages/serve` or `packages/web-shell`.

Production deployments therefore continue to refuse `switchBranch`: `ManagedLocalGitConfiguration.Scope.from` returns `null` for a configuration that allowlists it (which disables the whole LOCAL git witness, not just this operation), and `WorkspaceGitService.handle` answers `409 workspace_git_unsupported`.

## Design Decisions

### 1. Six-Field Plan Guard for `switchBranch` (`WorkspaceGitMutationsWire.checkPlan`)

Previously, `WorkspaceGitMutationsWire.checkPlan` only checked `!before.symbolicRef.equals(intended.symbolicRef)` for `switchBranch`, leaving `refs`, `config`, and `files` unchecked in the plan guard and not validating the 6-field snapshot shape directly inside `checkPlan`.

D74 tightens `checkPlan` as follows:

1. Validates non-null `plan`, `plan.before()`, and `plan.intended()`, valid `isolationId`, and calls `checkActual(plan.before())` and `checkActual(plan.intended())` so all six keys (`head`, `symbolicRef`, `index`, `files`, `refs`, `config`) exist and match `OID` / `HASH`.
2. Verifies `input.expectedHead.equals(before.head)`.
3. For `switchBranch`, requires all five invariants:
   - `!before.symbolicRef.equals(intended.symbolicRef)` — switching to the already-active branch is rejected.
   - `before.refs.equals(intended.refs)` — branch switching must not create, delete, or move any refs.
   - `before.config.equals(intended.config)` — branch switching must not alter Git config.
   - `before.files.equals(intended.files)` — the plan must not change the worker's working-tree digest. The value is worker-supplied: upstream `refs.ts` currently digests a constant (`hash('[]')`), so this clause forbids a plan from changing the field but cannot by itself prove the tree is clean; dispatch-time cleanliness is enforced by the worker's `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none` check, and independent host-side evidence requires D73 to digest the real tree (see Gap 5).
   - `DigestUtils.sha256Hex("refs/heads/" + input.name).equals(intended.symbolicRef)` — the planned target must be the branch that was requested, so a plan that switches to a different branch (or to a detached `HEAD`, which the worker hashes as the literal `HEAD`) is rejected.
4. Allows `head` and `index` to either change or stay unchanged:
   - Same commit / same tree across two branch names: `head` and `index` legitimately remain equal.
   - Different commit / same tree: `head` changes while `index` legitimately remains equal.
   - Different commit / different tree: both `head` and `index` legitimately change.
   - The guard treats `head` and `index` as independent fields, so it also admits the physically impossible combination of an unchanged `head` with a changed `index`. That permissiveness is deliberate — the worker's own dispatch-time checks stay authoritative — and is pinned by `switchBranchPlanChecksAllSixSnapshotFields`.

Any violation fails `checkPlan` before `isolationId` is journaled, triggering `WorkspaceGitMutations.reject` -> `runner.cancel(start)` -> `notDispatched` proof verification -> journal transition to `failed` -> fence release -> `409 workspace_git_conflict`. When the rejected plan is itself a well-formed snapshot pair, the `failed` row also keeps it under `rejectedBefore`/`rejectedIntended` for reconciliation; those keys are unverified diagnostics only, are never written to `proof`, and are omitted when the plan is malformed — the release runs in the same transaction, so an unstorable snapshot must not enter it. A capability rejection carries `{proof}` alone. Because the pair is unverified, a plan rejected for disagreeing with the accepted `expectedHead` still stores that disagreement, so a reconciler must never read these keys as the approved target.

### 2. Controlled `switchBranch` Dispatch & `workspaceGitSwitchPlan: 1` Gate (`WorkspaceGitLocalRunner`)

- **Preserve `REF_WRITES`**: `WorkspaceGitLocalRunner.REF_WRITES` is consumed by `ManagedLocalGitConfiguration` and `WorkspaceGitService` to define currently wired refs writes. D74 keeps `REF_WRITES` unchanged and introduces an internal helper (`usesRefs(operation)` = `REF_WRITES.contains(operation) || "switchBranch".equals(operation)`) so production wiring and `ManagedLocalGitConfigurationTest` stay intact.
- **Capability Check Overload**:
  - Preserves `requireCapabilities(byte[] bytes, boolean refs)` (delegating to `requireCapabilities(bytes, refs, false)`), so `ManagedLocalGitConfiguration` and `inspect("refs")` continue accepting refs-capable workers without `workspaceGitSwitchPlan`.
  - Adds `requireCapabilities(byte[] bytes, boolean refs, boolean switchBranch)`: when `switchBranch` is `true`, requires exact integer `1` for all five capability keys:
    - `workspaceGitIndex: 1`
    - `workspaceGitPlan: 1`
    - `workspaceGitRefs: 1`
    - `workspaceGitRefsPlan: 1`
    - `workspaceGitSwitchPlan: 1`
  - Missing, `null`, `0`, `2`, string `"1"`, boolean `true`, duplicate JSON keys, or `null`/empty capability payloads all fail closed with `503 workspace_git_unavailable`.
- **Two-Stage Pre-Probe and Pre-Reserve Check for `switchBranch`**:
  - No worker implements a read-only `switchBranch` plan today: `managed-workspace-git.ts:412-413` rejects the operation at the mutation entry and `refs.ts:192-196` rejects any `phase` for `switchBranch`. Those are precisely the two gates D73 (#23730) lifts when it advertises `workspaceGitSwitchPlan: 1`. Because `inspect("refs")` checks `protocolVersion`, `workspaceGitIndex`/`workspaceGitPlan` and the two refs bits but **not** `workspaceGitSwitchPlan`, a host that probed `gitPlan` `prepare` for `switchBranch` would be trusting a path no worker has validated; `WorkspaceGitLocalRunner.prepare` therefore checks `requireCapabilities(supervisor.capabilities(), true, true)` **before** sending `gitPlan` (`phase: "prepare"`) to `supervisor.read(...)` for `switchBranch`, and rechecks it right **before** `claim.attempt.reserve(root)`, so an unadvertised worker is never probed and never reserves.
  - An older worker lacking `workspaceGitSwitchPlan: 1` therefore never receives a `gitPlan` `prepare` probe for `switchBranch` and never reserves an isolation domain.
  - Non-`switchBranch` operations keep the exact existing single capability check before `reserve`.
- **Routing**:
  - `prepare` accepts `switchBranch` without adding `commitTime`.
  - `run` routes `switchBranch` through `REFS` (`"gitRefs"`), never `INDEX` (`"gitIndex"`).
  - `actual` observes post-execution state via `gitPlan` (`phase: "actual"`).

### 3. Linked Session Worktree Denial Audit

Audit of all paths where a linked session worktree (`.qwen-managed-worktrees/<worktreeId>`, `scope.sessionFileScope() != null`) could attempt `switchBranch`:

| Layer                                            | Behavior                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WorkspaceGitAccess.checkout` (line 225)         | Rejects `"switchBranch".equals(operation)` whenever `scope.sessionFileScope() != null` with `409 workspace_git_scope_invalid`. Covers `resolve`, `recheck`, and `recheckHeld`.                                                                                                                                                                                                                    |
| `WorkspaceGitAccess.checkout` (line 241)         | Rejects direct workspace locators whose `cwdRelative` contains `.qwen-managed-*` via `WorkspaceGitProtocol.path(cwd)` with `409 workspace_git_scope_invalid`.                                                                                                                                                                                                                                     |
| `WorkspaceGitMutations.handle` (lines 82, 87)    | Calls `access.resolve(..., "switchBranch")` first (`409 workspace_git_scope_invalid` before journal admission or runner calls), and also rejects `.qwen-managed-worktrees/` on line 87 (`409 workspace_git_unsupported`).                                                                                                                                                                         |
| `WorkspaceGitLocalRunner` (D74 defense-in-depth) | `inspect` only accepts `preview`/`refs` (rejects `switchBranch` with `503`). Both `inspect` and `begin` now also enforce `ordinaryCheckout(target)` (`"."` or `WorkspaceGitProtocol.path(cwd)` when `target.binding() != null`), failing closed with `503` before touching the supervisor. In addition, `request(...)` independently verifies `root.resolve(".git")` matches `target.commonId()`. |

No bypass path exists for linked session worktrees.

## S3 Concurrency & Active-Session Pre-Gate Investigation (Read-Only)

Before **S3** enables production wiring for `switchBranch` in `ManagedLocalGitConfiguration` / `WorkspaceGitService` / `WorkspaceGitCapabilities`, the following concurrency behavior on a workspace's **default checkout** was audited against the current codebase.

### What Is Already Protected Today

1. **Running Turns (`ACCEPTED`, `RUNNING`, `CANCELLING`)**:
   - `WorkspaceGitFence.requireIdle` (`WorkspaceGitFence.java:117-119`) already refuses with `409 workspace_busy` if any session bound to `storage_id` has a row in `ma_turn` with `status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')`.
2. **Mutual Exclusion Against Concurrent New Turns, User Shell, Runtimes, and Uploads**:
   - `WorkspaceGitFence.acquire` (`WorkspaceGitFence.java:64-70`) atomically acquires `ma_storage_owner.holder_id = workspace-git:...` under `FOR UPDATE`, requiring `member_count = 0`, `holder_id IS NULL`, `maintenance_id IS NULL`, `binding_id IS NULL`, `runtime_generation IS NULL`, and `runtime_session_id IS NULL`.
   - `AgentSessionCommands.insertTurnCommand` (`AgentSessionCommands.java:113`) and `UserShellAdmission.requireIdleForUserShell` (`UserShellAdmission.java:26`) call `WorkspaceMigrationAdmission.requireOpenForAdmission(...)`, which locks `ma_storage_owner` and calls `StorageOwnerMembership.rejectGitHolder(...)` (`WorkspaceMigrationAdmission.java:118-120`).
   - `RuntimeAdmissionFences` (`RuntimeAdmissionFences.java:128, 170`) calls `StorageOwnerMembership.rejectGitHolder(...)` on runtime binding/session/tool admission.
   - `WorkspaceFileUploadStore` (`WorkspaceFileUploadStore.java:309`) checks `StorageOwnerMembership.membersAllowed(...)` and tracks active uploads via `member_count`.
3. **Live Runtime Sessions, Tool Executions, Control Dispatch, Child Workspaces, and Worktree Transitions**:
   - `WorkspaceGitFence.requireIdle` (`WorkspaceGitFence.java:112-126`) blocks non-discarded `CHILD_GIT` workspaces, `CONTROL_DISPATCH` rows in `ma_operation_work`, live `ma_runtime_session` rows (`session_state NOT IN ('RELEASED', 'FAILED')` or `mount_operation_id IS NOT NULL` or `execution_storage_id = physical`), and unsettled `ma_tool_execution` rows (`execution_state NOT IN ('SETTLED', 'ABANDONED')`).
   - `WorkspaceGitFence.verifyRepository` (`WorkspaceGitFence.java:135-207`) locks non-`REMOVED` `ma_session_worktree` rows `FOR UPDATE` and requires every row to be `READY`.

### Remaining Gaps Specific to `switchBranch` (Mandatory S3 Pre-Gates)

Unlike `stage` / `unstage` / `commit` / `createBranch` / `*Remote`, **`switchBranch` rewrites working-tree files and `HEAD` in place** on the workspace's default checkout. Five concrete gaps must be addressed or explicitly decided in S3:

1. **Gap 1 — Pre-Admission `workspace_busy` Reporting & Avoiding `pending` Journal Rows (`WorkspaceGitAccess` / `WorkspaceGitMutations`)**:
   - `WorkspaceGitAccess` currently does **not** check active turns. In `WorkspaceGitMutations.handle` (`WorkspaceGitMutations.java:97-116`), `beforeAdmission` becomes `false` and `journal.admit(...)` inserts a `pending` journal row **before** `fence.acquire(...)` runs `requireIdle(...)`.
   - Consequently, when an active turn causes `fence.acquire` to throw retryable `RuntimeBrokerException(409, "workspace_busy")`, `WorkspaceGitMutations.handle` catches it with `beforeAdmission == false` and converts it into a generic `409 workspace_git_conflict`, leaving a `pending` row pinned to `requestId`.
   - **S3 Action**: Add an early pre-admission idle-checkout check (e.g., via `WorkspaceGitAccess` or `ManagedLocalGitConfiguration`'s predicate / `WorkspaceGitMutations` pre-admission guard) so active turns on the default checkout fail cleanly with `409 workspace_busy` before `journal.admit(...)`. **Important**: This pre-check is an UX/journal-hygiene fast path only and **must never replace** `WorkspaceGitFence.requireIdle`, which remains the sole authoritative check inside the `ma_storage_owner` `FOR UPDATE` transaction to prevent TOCTOU races.

2. **Gap 2 — Unsettled Session Work Omitted from `WorkspaceGitFence.requireIdle` (`WorkspaceGitFence.java:117-119`)**:
   - `WorkspaceGitFence.requireIdle` checks only `ma_turn.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')`. It does **not** currently block:
     - `ma_turn.status = 'RECOVERY_BLOCKED'` (turns paused for recovery that will resume against the default checkout; compare `ManagedStatusQueryStore.java:143`, `ContextCompressionAdmission.java:32`, `UserShellAdmission.java:33`).
     - `ma_user_message.state IN ('queued', 'claimed', 'recovery_blocked')` (user prompts already queued against the previous branch that the queue dispatcher will launch on the new branch immediately after the fence releases; compare `UserShellAdmission.java:31`, `IdleBindingCheck.java:63`).
     - Open non-expired `ACTION` approval records in `ma_session_record` (`record_kind = 'ACTION' AND state = 'requested'`; compare `WorkspaceMigrationStore.java:408-411`).
     - `ma_session.status = 'IMPORTING'`, open session operations (`CLOSE`, `ARCHIVE`, `DELETE`, `ACTION_RESPONSE`, `CWD_CHANGE`, `TASK_CANCEL`), or pending `SESSION_COMMAND` receipts (`WorkspaceMigrationStore.java:373-389`).
   - **S3 Action**: Extend the authoritative fence idle check (at minimum for worktree-rewriting operations such as `switchBranch`) to reject unsettled `RECOVERY_BLOCKED` turns, pending `ma_user_message` entries, non-expired `ACTION` approvals, and open session operations on sessions sharing the workspace storage (or specifically default-checkout sessions lacking a `READY` `ma_session_worktree`).

3. **Gap 3 — Idle `ACTIVE` Sessions Between Turns on the Default Checkout (Product Policy Gate)**:
   - Once a turn finishes and its `ma_runtime_session` / warm `ma_runtime_binding` releases `ma_storage_owner.binding_id`, an `ACTIVE` session on the default checkout (no `ma_session_worktree`) does **not** block `WorkspaceGitFence.acquire`.
   - Switching branches underneath an idle `ACTIVE` session changes files relative to its earlier conversation history; its next turn will observe the new branch.
   - **S3 Action**: Explicitly confirm the product policy before enabling S3: either allow switching while default-checkout sessions are idle between turns (matching local IDE workflows, with Web Shell warning if other active sessions exist on the default checkout) OR require no other active default-checkout sessions.

4. **Gap 4 — Supervisor Write Domain Keeps the Checkout Read-Only (`LinuxGitSupervisor.java:122-125`)**:
   - The write domain binds the whole checkout `--ro-bind` and re-binds only `.git` writable. A `git switch` that has to rewrite working-tree files would therefore fail with `EROFS`; today the worker's own `switchBranch` rejection masks this.
   - `WorkspaceGitMutations.dispatch` treats any failure after `runner.run` starts as `blocked` with `error: reconciliation_required` and deliberately does not release the physical fence (`WorkspaceGitMutations.java:222-224`), so this failure mode would pin `ma_storage_owner.holder_id` until reconciliation.
   - **S3 Action**: Decide and implement how a switch-capable write domain exposes the working tree (bind the checkout writable for `switchBranch` only, or add a dedicated tree-write domain), re-review the current "the write domain only mutates `.git`" invariant, and document the reconciliation entry for `blocked` rows.

5. **Gap 5 — S3 Wiring & Worker Readiness Checklist**:
   - Worker (`packages/serve`) must lift both `switchBranch` gates (`managed-workspace-git.ts:412-413`, `refs.ts:192-196`) and implement a strictly **read-only** `gitPlan` `prepare` for `switchBranch`, advertising `workspaceGitSwitchPlan: 1` only once that planner is read-only and exact.
   - D73 must not rely on the `refs.ts:192-196` phase gate alone. The `switchBranch` branch has no read-only early return, so `prepare` would perform the real `git switch` the moment that gate is lifted, and the current worker test passes for an unrelated reason (an occupied target). Make `prepare` return the plan before any mutation and add a test that goes red when the gate is removed.
   - D73 must also pin its own encoding of `symbolicRef` — `sha256("refs/heads/<name>")`, and `sha256("HEAD")` when detached — with a literal digest or a shared fixture under `packages/serve/src/contracts/`. Nothing under `packages/serve` asserts that value today, so a worker-side change (short name, `rev-parse --abbrev-ref`, a retained newline) would make every real plan fail `checkPlan` while both suites stay green.
   - That planner must predict `intended` exactly, because `actual` must equal `intended` on all six fields — including the post-switch `index` digest (for example by materialising the target tree into a temporary index) — and `files` must become a real working-tree digest instead of the constant `hash('[]')` if the host is to have independent evidence of cleanliness.
   - `ManagedLocalGitConfiguration.Scope.from` does **not** couple `"switchBranch"` to `"refs"` today: its only refs gate is derived from `REF_WRITES`, which excludes `switchBranch`, so S3 must add the explicit coupling plus a test. `workspaceGitWitness` must also call the 3-argument `WorkspaceGitLocalRunner.requireCapabilities(supervisor.capabilities(), needsRefs, needsSwitch)`.
   - Each capability probe starts a fresh sandboxed worker (`LinuxGitSupervisor.capabilities()`), and one `switchBranch` request probes three times (refs inspection, pre-plan, pre-reserve); S3 should decide whether to cache the capability bytes per request or accept the extra processes.
   - Bind `intended.head` to the `oid` of the requested branch taken from the same `inspect("refs")` snapshot that `checkVersion` already validates, so a wrong target prediction fails before the destructive `git switch` instead of after it, where it can only become `blocked` with the fence still held.
   - Persist the requested branch name with the journal row (intent or evidence). `intent` currently carries only locator/physicalId/commonId/worktreeId/expectedHead/refsVersion, so a `blocked` switch cannot be reconciled without guessing the name from `intended.symbolicRef`.
   - Align the branch names accepted by `response("refs", ...)` with the `switchBranch` request pattern, or mark unswitchable branches in the projection, so a UI cannot offer a branch that the request would reject with `400`.
   - Give `createBranch` the equivalent `name` to `refs` binding. It is already production-wired through `REF_WRITES`, but its plan only requires `refs` to change, not that the created ref is `refs/heads/<name>`.
   - `WorkspaceGitCapabilities.ALLOWED_OPERATIONS` and `WorkspaceGitService.OPERATIONS` / `authorized(...)` must add `"switchBranch"` as a workspace-only refs-family write (never exposed via `sessionId`).

## Acceptance Criteria

1. `WorkspaceGitMutationsWire.checkPlan` validates both `before` and `intended` as well-formed 6-field snapshots and enforces for `switchBranch`: `!symbolicRef` equal, `intended.symbolicRef` naming the requested branch, `refs` equal, `config` equal, `files` equal, with `head` and `index` independently allowed to change or stay equal.
2. `WorkspaceGitLocalRunner.REF_WRITES` remains unchanged (`createBranch`, `addRemote`, `setRemote`, `removeRemote`).
3. `WorkspaceGitLocalRunner` routes `switchBranch` through `gitPlan` (`prepare`/`actual`) and `gitRefs` (`run`), requires `workspaceGitSwitchPlan: 1` in addition to the four existing refs/index/plan capabilities before `gitPlan` `prepare` and again before `reserve`, and fails closed at the runner (`503 workspace_git_unavailable`, surfaced as `409 workspace_git_conflict` by the orchestrator) without calling `supervisor.read` (`gitPlan`) or `supervisor.reserve` on older workers.
4. Linked session worktrees are rejected for `switchBranch` across `WorkspaceGitAccess` (`resolve`/`recheck`/`recheckHeld`), `WorkspaceGitMutations`, and `WorkspaceGitLocalRunner` (`inspect`/`begin`), with zero supervisor calls and zero journal rows.
5. `ManagedLocalGitConfigurationTest` and `ManagedWorkspaceGitConfigurationTest` remain unaffected; `switchBranch` remains unreachable in production configuration.
6. Focused unit/persistence regression tests cover all scenarios above in `WorkspaceGitMutationsTest`, `WorkspaceGitJournalTest`, `WorkspaceGitLocalRunnerTest`, and `WorkspaceGitAccessTest`.
7. A rejected plan is persisted as `rejectedBefore`/`rejectedIntended` on the `failed` row only when both snapshots pass the same six-field validation the wire applies; it is never written into `proof`, is omitted for a malformed plan or a clone job, and is cleared once the plan has been journaled as the accepted one.
