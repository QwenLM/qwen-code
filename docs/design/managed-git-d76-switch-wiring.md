# Managed Git D76: Explicit `switchBranch` Wiring, Dual Checkout Isolation, and Unsettled-Session Fence

> Languages: **English** | [中文](managed-git-d76-switch-wiring.zh-CN.md)

## Status

- Phase: Phase 3 — Local Checkout `switchBranch` Wiring (Slice D76)
- The baseline is D74 (`6c1cd0ec24d`) with OpenAPI `1.199.0`.
- Default state: **disabled by default** (explicit operator opt-in required; never exposed on session worktrees)

## Background and Motivation

Slice D74 established the plan-verification invariants (`refs`/`config`/`files` unchanged, `symbolicRef` mutated) and the `workspaceGitSwitchPlan: 1` worker capability gate for `switchBranch` inside `WorkspaceGitMutations` and `WorkspaceGitLocalRunner`. Three server-side wiring gaps remained before an operator could explicitly opt a local workspace checkout into offline `switchBranch`:

1. **Linux sandbox isolation (`runtime-local`)**: `LinuxGitSupervisor` mounted every checkout with `--ro-bind /checkout` and only `--bind /checkout/.git`. That is required for the original 9 operations (`preview`, `stage`, `unstage`, `commit`, `refs`, `createBranch`, `addRemote`, `setRemote`, `removeRemote`), which never rewrite working-tree files, but prevents `git switch` / `git checkout` from updating tracked working-tree files when switching between commits with differing trees.
2. **Between-turn concurrency & pre-admission hygiene (`persistence`)**: The product concurrency policy is **clean between-turn switching** — a default workspace checkout may switch branches when the working tree is clean and no turn or unsettled session state is active, without requiring idle `ACTIVE` sessions to close. Previously:
   - `WorkspaceGitFence.requireIdle` checked `ACCEPTED`/`RUNNING`/`CANCELLING` turns and active runtimes/tool executions, but did not block `ma_turn.status = 'RECOVERY_BLOCKED'`, unsettled `ma_user_message` rows (`queued`/`claimed`/`recovery_blocked`), unexpired pending `ACTION` records (`ma_session_record`), `ma_session.status = 'IMPORTING'`, or pending `SESSION_COMMAND` receipts (`ma_request_receipt`).
   - `WorkspaceGitMutations.handle` wrote a `pending` row to `ma_workspace_git_journal` before calling `fence.acquire(...)`, causing busy-workspace rejections to leave dirty `pending` rows and collapse retryable `workspace_busy` into generic `409 workspace_git_conflict`.
3. **Explicit opt-in wiring & OpenAPI capability projection (`contracts`, `server`, `web-shell`)**: `WorkspaceGitCapabilities.ALLOWED_OPERATIONS`, `ManagedLocalGitConfiguration`, `WorkspaceGitService`, and OpenAPI `WebShellGitOperations` did not yet permit explicit workspace-only opt-in for `switchBranch` or enforce `workspaceGitSwitchPlan: 1` at witness startup.

## Goals and Non-Goals

### Goals

- Keep the original 9 Git operations strictly confined to `--ro-bind /checkout` + `--bind /checkout/.git` (or `--ro-bind /checkout` for reads).
- Enable a dedicated, offline-only writable `/checkout` sandbox mode in `LinuxGitSupervisor` strictly for `gitRefs` + `operation == "switchBranch"` write dispatch, while keeping read-only `gitPlan` (`prepare`/`actual`) on `--ro-bind /checkout`.
- Enforce the clean between-turn policy in `WorkspaceGitFence`: block unsettled session states while allowing idle `ACTIVE` sessions.
- Run a lightweight pre-admission idle check before `WorkspaceGitMutations.handle` writes a `pending` journal row, while preserving authoritative `requireIdle` inside `ma_storage_owner FOR UPDATE` in `WorkspaceGitFence.acquire` to prevent TOCTOU races.
- Allow explicit opt-in of `switchBranch` in `git-index-operations` (requiring both `preview` and `refs`, disabled by default), gate witness creation on `workspaceGitSwitchPlan: 1` when `switchBranch` is opted in, expose `switchBranch` only in workspace capability projection (never in session projection), and sync OpenAPI `WebShellGitOperations` (`1.200.0`) and generated Web Shell types.

### Non-Goals

- Enabling `switchBranch` by default or exposing it on linked session worktrees (`sessionId` / `session` capability projection).
- Network Git operations (`fetch`, `pull`, `push`, `setUpstream`, `createPr`) or egress socket wiring (handled separately in remote sync slices).
- Database schema migrations (all required tables and indexes exist in `V1__managed_schema.sql`).

## Design Decisions

### 1. Dual Isolation Mode in `LocalGitSupervisor` / `LinuxGitSupervisor`

- **Backward-compatible contract (`LocalGitSupervisor`)**: Preserve `Domain reserve(Path checkout)` unchanged for all existing 9 operations. Add `default Domain reserveSwitchBranch(Path checkout)` that fails closed (`IllegalStateException`) unless implemented.
- **Witness & runner routing (`WorkspaceGitWitness`, `WorkspaceGitLocalRunner`)**:
  - `WorkspaceGitWitness.Attempt` preserves `reserve(Path root)` and adds `reserveSwitchBranch(Path root)` (failing closed with `503 workspace_git_unavailable` if `null` is returned).
  - `WorkspaceGitLocalRunner.prepare` invokes `claim.attempt.reserveSwitchBranch(root)` when `operation` is `"switchBranch"` and `claim.attempt.reserve(root)` for all other mutations.
  - `prepare` and `actual` `gitPlan` calls continue to use `supervisor.read(root, request)`, which always runs in `AccessMode.READ_ONLY` (`--ro-bind /checkout`, no `--bind`).
- **Restricted writable-checkout mode (`LinuxGitSupervisor`)**:
  - `AccessMode.CAPABILITIES`: no checkout mount, `--help` only.
  - `AccessMode.READ_ONLY`: `--ro-bind checkout /checkout` (strictly read-only for `preview`, `refs`, and `gitPlan` `prepare`/`actual` including `switchBranch`).
  - `AccessMode.GIT_DIR_WRITE` (`reserve`): `--ro-bind checkout /checkout` + `--bind checkout/.git /checkout/.git`.
  - `AccessMode.SWITCH_BRANCH_CHECKOUT` (`reserveSwitchBranch`): `--bind checkout /checkout` while retaining `--unshare-net`, `--cap-drop ALL`, `--ro-bind image /`, `--tmpfs /tmp`, symlink/worktree `.git` rejection, and zero egress sockets.
  - **Dispatch payload guard**: Before spawning `bwrap` in `SWITCH_BRANCH_CHECKOUT` mode, `Unit.dispatch` parses the JSON payload with `STRICT_DUPLICATE_DETECTION` and `FAIL_ON_TRAILING_TOKENS` and requires:
    - Top-level keys strictly within the offline probe envelope (`protocolVersion`, `operation`, `nodeId`, `stateDirectory`, `root`, `allowedRoots`, `cwdRelative`, `localRootIdentity`, `gitRefs`) — rejecting `gitPlan`, `gitIndex`, `gitClone`, `git`, `sessionFileScope`, `egressSocket`, and any unknown field.
    - When present, `operation == "probe"`, `root == "/checkout"`, `cwdRelative == "."`, `allowedRoots == ["/checkout"]`.
    - `gitRefs` is a JSON object with `operation == "switchBranch"` and keys strictly within `protocolVersion`, `operation`, `name`, `expectedHead`, `refsVersion`.
    - Any violation consumes the single-use domain and throws `IllegalStateException` before `bwrap` is launched.

### 2. Unsettled-Session Fence and Fast Pre-Admission Idle Check

- **Expanded `WorkspaceGitFence.requireIdle`**: In addition to existing child-workspace, control-dispatch, active-turn, runtime-session, runtime-mount, and tool-execution checks, reject with retryable `workspace_busy` when any session sharing `(tenant_id, workspace_storage_id)` has:
  - `ma_session.status = 'IMPORTING'`;
  - `ma_turn.status = 'RECOVERY_BLOCKED'` (alongside `ACCEPTED`, `RUNNING`, `CANCELLING`; production parks a turn as `RUNNING` with a `*_recovery_blocked` error code, so this status is a defensive extra);
  - `ma_user_message.state IN ('queued', 'claimed', 'recovery_blocked')`;
  - `ma_session_record` with `record_kind = 'ACTION' AND state = 'requested'` whose `options_json.expiresAt` is missing, unparseable, non-integral, or `> DB now` (`ManagedSchemaTime.SQL_NOW`) — fail-closed on malformed JSON, allowing expired actions (`expiresAt <= DB now`) and settled actions;
  - A session operation in `ma_operation` that has yet to reach `COMPLETED` or `FAILED`, including `CLOSE` without a command receipt.
  - `ma_request_receipt` with `namespace = 'SESSION_COMMAND' AND state = 'PENDING'`.
- A new workspace message takes the shared storage owner lock in the enqueue transaction after checking for replay. A Git holder makes submission return `workspace_busy`. When submission commits first, Git sees the queued message under the lock and refuses the switch. Replaying an existing receipt does not enqueue another message.
- **Idle `ACTIVE` sessions allowed**: Sessions in `ACTIVE` state with only settled turns (`COMPLETED`/`FAILED`/`CANCELLED`), settled user messages (`consumed`/`withdrawn`), expired or settled actions, settled `SESSION_COMMAND` receipts, and no live runtime sessions/tool executions pass cleanly.
- **Lightweight pre-admission check (`WorkspaceGitFence.checkIdle` + `WorkspaceGitMutations.handle`)**:
  - `WorkspaceGitMutations.handle` invokes `fence.checkIdle(target.binding(), target.physicalId())` on write mutations right before setting `beforeAdmission = false` and calling `journal.admit(...)` (never on read-only `preview`/`refs`).
  - Busy workspaces fail immediately with retryable `RuntimeBrokerException("workspace_busy")` without inserting a dirty `pending` row into `ma_workspace_git_journal` or collapsing into `409 workspace_git_conflict`.
  - An already-admitted `requestId` bypasses this precheck (`WorkspaceGitJournal.admitted`) and replays its recorded result, so a lost response followed by a retry while a new turn runs still returns the cached outcome instead of `workspace_busy`.
  - The precheck is best-effort: a turn that starts between the precheck and `acquire` still fails as `409 workspace_git_conflict` and leaves only a recoverable `pending` row that the same `requestId` replays.
  - Authoritative locking and `requireIdle` remain inside `WorkspaceGitFence.acquire(...)` under `ma_storage_owner FOR UPDATE` to prevent TOCTOU races if a turn or command starts after precheck.
  - This precheck and the expanded unsettled-state interception apply to every LOCAL write operation; read-only `preview` and `refs` never consult the fence.

### 3. Explicit Opt-In Wiring, Capability Projection, and OpenAPI Contract

- **`WorkspaceGitCapabilities`**:
  - Add `"switchBranch"` to `ALLOWED_OPERATIONS`.
  - Filter out `"switchBranch"` unconditionally inside `WorkspaceGitCapabilities.project(...)` so session capability projection can never expose `"switchBranch"` even from a custom provider.
- **`WorkspaceGitService`**:
  - Maintain a deterministic canonical order in `OPERATIONS` matching OpenAPI `WebShellGitOperations`, derived from `ALLOWED_OPERATION_ORDER`.
  - Expose `"switchBranch"` only from `workspace(...)` when explicitly granted alongside `preview` and `refs`; `session(...)` remains unconditionally empty and `handle(...)` rejects `sessionId` requests.
  - Both capability projection and direct requests require the resolved checkout to be the created LOCAL workspace’s default root `.`. Even an explicit grant for a subdirectory repository cannot enable branch switching there.
- **`ManagedLocalGitConfiguration`**:
  - `Scope.from(...)` permits `"switchBranch"` in `git-index-operations` only when both `"preview"` and `"refs"` are present (disabled by default; network operations remain rejected).
  - `workspaceGitWitness` (via package-private `createWitness(Scope, LocalGitSupervisor)`) invokes D74's three-argument `WorkspaceGitLocalRunner.requireCapabilities(capabilities, needsRefs, needsSwitch)`, so `workspaceGitSwitchPlan: 1` is required if and only if `switchBranch` is opted in.
- **OpenAPI & Web Shell generated types**:
  - Add `"switchBranch"` to `WebShellGitOperations` in `managed-agent-public-api.openapi.json` and bump `info.version` from `1.199.0` to `1.200.0`. The file remains under 1 MiB and `managed-surface.txt` paths are unchanged.
  - Sync the matching single union line for `WebShellGitOperations` in `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`.
  - Narrow the session-scoped `WebShellWorkspaceGitMutateRequest` variant to `["createBranch"]` and keep `["createBranch", "switchBranch"]` only on the workspace variant.

## Constraints and Invariants

- `switchBranch` is disabled by default unless explicitly configured in `git-index-operations` with `preview` and `refs`.
- Original 9 Git operations never receive writable `/checkout` access; read-only `gitPlan` (`prepare`/`actual`) always runs under `--ro-bind /checkout`.
- Session worktrees and session capability projections never expose or execute `switchBranch`.
- Runtime dependency: the worker from D73 (#23730) advertises `workspaceGitSwitchPlan: 1`; until that lands, opting in fails closed by disabling the local Git witness (all LOCAL Git operations, not only `switchBranch`).
- Deploy the #23730 worker with its path depth check before enabling switching. Preparation must reject target paths with 128 or more components including the filename, leaving the original branch intact and releasing the storage owner. Paths with 127 components remain eligible. Keep the post-write Java tree check.
- Idle switching assumes the deployment releases runtime sessions between turns; a deployment that keeps a runtime session alive across turns reports `workspace_busy` for the whole `ACTIVE` session lifetime.
- Harness-minted `expiresAt` values and the fence's database clock must stay synchronized; a large skew can make an unexpired action look expired.
- Symlink targets: the D73 worker (`#23730`) rejects `switchBranch` targets whose tree contains tracked symlinks (`120000`) during `gitPlan` `prepare`, after the storage-owner fence is taken but before any `isolationId` is journaled or any writable `/checkout` bind starts; the rejection releases the fence and leaves no `blocked` row. If a symlink still appears after `run` (bypass or worker regression), `WorkspaceGitAccess.checkTree` fails closed: the request returns `409 workspace_git_conflict`, the journal stays `blocked`, and `ma_storage_owner.holder_id` stays held until manual reconciliation; `checkTree` is never relaxed.
- No database schema changes and no new public endpoints; OpenAPI specification stays strictly below `1,048,576` bytes.

## Acceptance Criteria

1. `LinuxGitSupervisorTest` proves `--ro-bind /checkout` for `read` (including `switchBranch` `gitPlan`), `--ro-bind /checkout` + `--bind /checkout/.git` for `reserve`, `--unshare-net` in every mode, and `--bind /checkout` only for `reserveSwitchBranch` with valid offline `gitRefs`/`switchBranch` payloads, fail-closed rejection of non-`switchBranch`/`gitPlan`/`sessionFileScope`/egress/smuggled payloads before `bwrap` launch, and fail-closed `LocalGitSupervisor.reserveSwitchBranch` default.
2. `WorkspaceGitWitnessTest` and `WorkspaceGitLocalRunnerTest` prove `switchBranch` reserves via `reserveSwitchBranch` (never `reserve`), while non-`switchBranch` writes reserve via `reserve` (never `reserveSwitchBranch`).
3. `WorkspaceGitFenceTest` (and `WorkspaceGitFenceMySqlIT`) proves both `checkIdle` and `acquire` block `RECOVERY_BLOCKED` turns, `queued`/`claimed`/`recovery_blocked` messages, unexpired/malformed `ACTION` records, `IMPORTING` sessions, and `PENDING` `SESSION_COMMAND` receipts, while permitting idle `ACTIVE` sessions and expired actions.
4. `WorkspaceGitMutationsTest` proves unsettled session states fail pre-admission with retryable `workspace_busy` leaving zero `pending` rows in `ma_workspace_git_journal`, read-only `preview`/`refs` still succeed while the workspace is busy, and idle `ACTIVE` sessions complete `switchBranch` cleanly. It also proves a worker rejection at `prepare` leaves the journal `failed` with no owner holder, while a symlink left after `run` blocks the journal and keeps `ma_storage_owner.holder_id` held.
5. `ManagedLocalGitConfigurationTest`, `ManagedWorkspaceGitConfigurationTest`, `WorkspaceGitProjectionTest`, and `ManagedAgentApiContractTest` prove explicit opt-in (`preview` + `refs` + `switchBranch`), `workspaceGitSwitchPlan: 1` startup gating, workspace-only exposure (session projection always strips `switchBranch`), OpenAPI enum parity, and `< 1 MiB` OpenAPI size.
