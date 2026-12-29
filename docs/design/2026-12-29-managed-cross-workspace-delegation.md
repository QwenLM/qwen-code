# Managed Agent: Cross-Workspace Task Delegation and Follow-Ups

[English](2026-12-29-managed-cross-workspace-delegation.md) | [简体中文](2026-12-29-managed-cross-workspace-delegation.zh-CN.md)

Status: Proposed design (Date: 2026-12-29). Issue: [#22906](https://github.com/QwenLM/qwen-code/issues/22906).
Baseline: `main` at `ed0192e84986`. Nothing in this document is implemented yet.

## Problem and Current State

In a Managed Agent deployment, each registered Workspace owns its own directory,
instructions (`ma_workspace.instructions_text` / `QWEN.md`), Skills, extension
packages, tools, Runtime binding, and access policy. Today, a Managed Session in
Workspace A cannot delegate work to an authorized, independently registered
Workspace B or follow up an existing Session in B:

1. **Hosted tool surface accepts no target Workspace or Session.** The Hosted
   `agent` tool in `packages/serve/src/hosted-workspace-tool-turn.ts` accepts
   only same-Workspace child arguments (`description`, `prompt`,
   `run_in_background`, `isolation`, `subagent_type`, plus team fields). The
   daemon's `create_sub_session` tool (`packages/core/src/tools/create-sub-session.ts`)
   is registered only under `qwen serve` ACP mode.
2. **Child creation copies the parent's Workspace binding.**
   `ChildSessionAdmissions.insertChildSession`
   (`packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/ChildSessionAdmissions.java`)
   inserts the child row via `SELECT ... FROM ma_session WHERE session_id = parent`,
   copying A's `workspace_id`, `workspace_generation`, `workspace_storage_id`,
   `cwd_relative`, `tool_profile`, `approval_mode`, `skillsRef`, and
   `model_config`. It bypasses standard Workspace creation
   (`ManagedAgentService.createSession` / `AgentSessionAdmissions.insertWorkspaceSessionCommand`),
   which resolves B's binding, `defaultSkillPins`, `platformPins`, and
   `ManagedInstructionStore` instructions.
3. **Runtime attachment forbids cross-Workspace `parent_session_id`.**
   `WorkspaceAttachmentAuthorizer.inheritedExecutionActor` walks
   `parent_session_id` to the root and rejects any Session whose
   `(workspace_id, workspace_generation, workspace_storage_id)` differs from its
   parent (`409 workspace_unavailable`). `requireWorktreeAncestorsReady` walks
   the same parent chain.
4. **Public child Sessions are one-shot and immutable.**
   `ChildResultRelay.deliver` calls `closeFinishedChild` (`admitChildClose`)
   immediately after result acceptance, moving the child to `CLOSED`.
   `AgentSessionPolicies.requirePublicChildImmutable` rejects any new Turn on a
   `public_child_agents_version == 1` child with `409 unsupported_feature` (as
   pinned by `HostedPublicWorkspaceIT`).
5. **1:1 lineage and single-Turn relay assumptions.** `ma_session` stores a
   single `parent_session_id`/`parent_child_run_id` edge, and
   `ChildDispatchEvidence` / `ChildResultRelay` assume one child Session owns
   one bootstrap Turn (`soleTurn`). This cannot model multiple follow-ups to the
   same Session B (N:1) or follow-ups to an independently created Session B
   without corrupting its ownership and lineage.
6. **Closed record shape and missing Turn correlation on Tasks.**
   `managed-child_run` (`kind: "child_agent"`) has a closed 17-key schema with
   no `targetWorkspaceId` or `targetTurnId`, and requires `childSessionId` to be
   `null` at start. `PublicTask` and `WebShellTask` expose `child_session_id`
   (scoped by OpenAPI contract to same-Workspace `child_agent`/`workflow` tasks)
   and do not expose `target_workspace_id`, `target_session_id`, or
   `target_turn_id`.
7. **Cancellation and parent close cascade destroy the target Session.** Both
   `ChildResultRelay.stopChild` and
   `SessionLifecycleCoordinator.cascadeChildScopes` cancel the child's latest
   Turn and admit `CLOSE_SESSION` on the child. Doing so on a delegated or
   independently created Session in B would disrupt unrelated work.
8. **User message queue mid-Turn injection and live-approval override hazards.**
   - `JdbcManagedUserMessageStore.claimLocked` claims all `queued` rows in
     `ma_user_message` into the currently running Turn for mid-Turn injection;
     placing a cross-Workspace follow-up into `ma_user_message` would merge it
     into an unrelated running Turn in B with B's un-narrowed approval mode.
   - `hostedTurnApproval` and `createHostedLiveApprovalReader`
     (`packages/serve/src/hosted-approval-selection.ts`) reject a `revision == 0`
     Turn whose `mode !== initial.mode`, and live-polling `/approval:query` could
     widen a downgraded delegated Turn back up to Session B's live `yolo` mode.

The [child-agent design](2026-10-04-managed-child-agents.md) explicitly left
cross-Workspace children to a follow-up slice. The daemon-side semantics to
match are documented in [cross-workspace sub-sessions](2026-11-16-cross-workspace-sub-sessions.md)
(#17454, #17484, #17818).

## Goals and Scope

### Goals

- Allow a qualified Managed Session in Workspace A to delegate a task to an
  authorized, independently registered Workspace B by stable `workspaceId`,
  running under B's authorized Runtime, directory, instructions, Skills, tools,
  and policy while keeping A's binding unchanged.
- Preserve existing same-Workspace Hosted `agent` behavior with zero regression
  when no destination is supplied.
- Support both completion modes:
  - `first-turn` (default): wait for the specific Turn started in B by this
    prompt and return its result to the original tool call in A.
  - `sent`: return a durable task reference upon acceptance, let A continue, and
    deliver the terminal outcome of that Turn asynchronously to A via durable
    acceptance + notification input + wake.
- Support follow-ups by `sessionId` to both delegation-created Sessions and
  compatible, independently created Sessions in B with context intact,
  preserving target ownership and lineage and never silently creating a
  replacement Session.
- Expose durable correlation IDs (`taskId`, `targetWorkspaceId`,
  `targetSessionId`, `targetTurnId`) across tool results, notifications, and
  Public/Web Shell Task surfaces.
- Enforce tenant isolation, destination access (`OPERATOR+`), target
  availability, Workspace/Session consistency, and approval compatibility on
  both preflight and every physical dispatch, failing closed without falling
  back to A or disclosing inaccessible resources.
- Keep pending Actions strictly bound to their owning Session.
- Guarantee cancellation isolation (leaving unrelated work in B intact) and
  idempotency across ambiguous acknowledgements, retries, and reconnects (no
  duplicate Turn and no duplicate result delivery).

### Non-Goals

- Native `@agent` collaboration binding (#17419) or cross-daemon / linked-daemon
  routing (#20137, #21471). This design operates within one Managed Agent
  deployment.
- Web Shell `/send` composer command and read-only side-panel approval tab (a
  separate UI follow-up can build directly on the contracts introduced here).
- Cross-tenant delegation or overriding target Workspace access grants.
- Worktree or snapshot isolation across Workspaces (`isolation: "worktree"` /
  `"snapshot"` remain scoped to same-Workspace child agents).
- Aggregating Workspace B's pending Actions into Workspace A's
  `actions/query?includeChildren=true` response.

## Key Design Decisions

1. **Decouple a Delegation Run from the target Session's lifecycle (N:1).**
   A delegation is a durable task in Session A bound 1:1 to a single
   `targetTurnId` in Session B, and N:1 to `targetSessionId`. Creating a new
   Session B uses the standard Workspace Session creation pipeline
   (`AgentSessionAdmissions.insertWorkspaceSessionCommand`) under Session A's
   acting principal (`COALESCE(owner_actor_key, creator_actor_key)`), producing
   a normal `ACTIVE` Session in B that is **never auto-closed** on completion
   and does **not** set `parent_session_id` or `public_child_agents_version = 1`.
   Existing same-Workspace `child_agent` and `workflow` semantics stay untouched.
2. **Add a dedicated Hosted tool `create_sub_session` rather than overloading `agent`.**
   `create_sub_session` aligns parameters and defaults (`completion: "first-turn"`
   default) with `qwen serve`, keeps existing Hosted `agent` code and behavior
   100% unchanged, and is independently gated behind Harness capability
   `cross-workspace-delegation/1`. When `workspace` and `sessionId` are both
   omitted on `create_sub_session`, it creates an independent, follow-up-capable
   Session in A's own Workspace (matching `qwen serve`) without altering `agent`.
3. **Add `kind: "session_delegation"` to `managed-child_run` instead of modifying `child_agent`.**
   Following the H4c precedent (`kind: "workflow"`), `managed-child_run` v1
   dispatches a third closed body shape for `kind: "session_delegation"` with
   projected `TaskKind = "session_delegation"`. Because
   `ChildResultRelayQueries` scans only `task_kind IN ('child_agent', 'workflow')`,
   the existing `ChildResultRelay` and `SessionLifecycleCoordinator` close
   cascade never touch delegations. Meanwhile, `session_delegation` reuses the
   existing `managed-child_acceptance` three-fact pipeline (`terminal → accepted → consumed`),
   `TaskCancelCoordinator`, and `commitAwaitAgent` foreground recovery.
4. **Use a dedicated `ma_session_delegation` ledger/queue table — do not reuse `ma_user_message`.**
   `ma_user_message` is designed for mid-Turn user injection (`claimLocked`
   pulls queued rows into the currently running Turn) and is user-editable in
   Web Shell. A dedicated `ma_session_delegation` table serves simultaneously as
   the Relay outbox ledger and the per-target-Session FIFO wait queue when B is
   busy, completely isolating delegated prompts from mid-Turn injection and user
   queue controls.
5. **Expose `targetTurnId` only after the real `ma_turn` row is committed.**
   Never pre-allocate a speculative `turnId` while queued. When B is newly
   created or idle, `targetTurnId` is committed immediately and exposed at
   attach. When B is busy, the delegation enters `queued` (Task state `pending`),
   exposing `taskId`, `targetWorkspaceId`, and `targetSessionId` right away;
   once B becomes idle, re-authorization succeeds, and `ma_turn` is inserted,
   the Relay commits `attach_turn` to expose the real `targetTurnId` and advance
   the Task to `running`. This prevents 404 races and ghost Turn IDs.
6. **Unified surgical cancellation — never close Session B or touch unrelated Turns.**
   Whether triggered by explicit Task cancel (`cancelTask`), cancellation of the
   parent Turn during a `first-turn` wait, or parent Session close cascade,
   stopping a delegation performs the same idempotent `stopDelegation` action:
   - if `creating` / `queued` (no `targetTurnId` yet): transition the delegation
     row out of the queue so no Turn starts in B;
   - if `targetTurnId` is `ACCEPTED` or `RUNNING`: issue a keyed cancel for that
     exact `targetTurnId` only;
   - if `targetTurnId` is already terminal: no-op on B;
   - **never** admit `CLOSE_SESSION` on B and never touch any other Turn or
     queued input in B.
     For `sent` delegations, cancelling the originating parent Turn does not cancel
     an already-accepted delegation (only explicit `cancelTask` or parent Session
     close stops it; late results arriving at a closing/closed parent are marked
     `orphaned` without reviving A).
7. **Keep pending Actions strictly on the owning Session B — do not cross-Workspace aggregate into A's `includeChildren`.**
   B's pending Actions stay queryable and answerable solely via B's own
   `actions/query(sessionId=B)` and `actions/respond(sessionId=B)` routes under
   B's authorization rules. When B's `targetTurnId` parks on a pending Action
   (`HARNESS_ACTION_PARKED`), the Relay projects A's delegation Task state as
   `waiting` with `targetWorkspaceId`, `targetSessionId`, and `targetTurnId` so
   the host can navigate authorized callers to B without risking cross-Workspace
   authorization leaks or mixing unrelated B Actions into A.
8. **Per-Turn locked approval downgrade on follow-ups (no mutation of Session B's policy).**
   Unlike `qwen serve`, where tightening a cross-Workspace follow-up mutates B's
   live session approval mode, Managed Agent freezes the compatible effective
   mode on the delegated `ma_turn` row (`approval_mode`, `is_plan_enabled`,
   `is_delegated_approval_locked = 1`) and carries `delegationApprovalPinned: true`
   in the Turn's `managed-admission` payload. The Hosted Harness honors that pin
   even when `approval_revision == 0` and suppresses upward live-approval mode
   overrides for that Turn, leaving Session B's own `selected_approval_mode`
   untouched for subsequent user Turns.
9. **Turn-level `delegation_depth` prevents A ↔ B recursion without polluting independent Session lineage.**
   Instead of mutating `ma_session.child_depth` on an independently created
   Session B, every delegated Turn records `ma_turn.delegation_depth = callerTurnDepth + 1`
   (default cap `1`, matching `qwen serve`). This blocks A → B → A ping-pong
   loops across independent top-level Sessions while leaving B's ownership and
   lineage completely intact.
10. **Unmarked SQL migration `V17__managed_cross_workspace_delegation.sql`.**
    Per the [compatible migrations rules](2026-12-21-managed-schema-compatible-migrations.md),
    `ma_turn.delegation_depth` and `ma_turn.is_delegated_approval_locked` are
    security fence columns that an older server build would ignore if it served
    a delegated Turn. Therefore `V17` stays unmarked (same rationale as `V14`),
    requiring server-first upgrade and documenting rollback bounds in release
    notes.

## Detailed Design by Layer

### 4.1 Record Contract (`managed-child_run` and `managed-child_acceptance`)

#### `managed-child_run`, `kind: "session_delegation"` (Schema Version 1)

Added alongside `kind: "shell"`, `kind: "child_agent"`, and `kind: "workflow"` in
both `packages/core/src/managed-runtime/managed-child-run-record.ts` and
`packages/managed-agent-server` (`ManagedDelegationRecords`, dispatched from
`ManagedExtensionRecords.requireChildRun`). `isChildSessionRun(record)` remains
`false` for `"session_delegation"`; a new predicate
`isSessionDelegationRun(record)` classifies it explicitly so every existing
`child_agent`/`workflow` switch stays isolated.

Closed key set (18 keys; nullable keys hold `null`):

| Key                  | Type / Rule                                                                                                    | Mutability                 |
| -------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `kind`               | `"session_delegation"`                                                                                         | Fixed                      |
| `delegationId`       | stable id (chain record ID, derived from `promptId:callId`)                                                    | Fixed                      |
| `ownerScopeId`       | stable id (parent Session A ID)                                                                                | Fixed                      |
| `delegationDepth`    | integer `1..8` (`callerTurnDepth + 1`)                                                                         | Fixed                      |
| `completion`         | `"tool"` (`first-turn`) or `"sent"`                                                                            | Fixed                      |
| `targetWorkspaceId`  | stable workspace id (`1..128` chars, no control chars)                                                         | Fixed                      |
| `targetMode`         | `"create"` or `"follow_up"`                                                                                    | Fixed                      |
| `requestedSessionId` | `null` when `targetMode == "create"`; target UUID when `targetMode == "follow_up"`                             | Fixed                      |
| `inputRef`           | durable ref (parent-held delegation launch envelope JSON)                                                      | Fixed                      |
| `targetSessionId`    | `null` or UUID; set once when admitted/attached (must equal `requestedSessionId` for `"follow_up"`)            | Set-once                   |
| `targetTurnId`       | `null` or public turn id (`turn_...`); set once when real `ma_turn` is committed in B                          | Set-once                   |
| `resultVersion`      | integer, `1` in v1                                                                                             | Fixed (`1`)                |
| `resultRef`          | `null` or parent-held durable ref of terminal Turn result                                                      | Set at `settled` only      |
| `terminalReceiptRef` | `null` or parent-held durable ref of terminal receipt JSON                                                     | Set at `settled` only      |
| `stopReason`         | `null` or closed stop reason (below)                                                                           | Set at terminal only       |
| `stopRequested`      | boolean (`false` at start; set once, never cleared)                                                            | Monotonic (`false → true`) |
| `waitingForTarget`   | boolean (`true` only while `run.state == "waiting"` due to target Action park)                                 | Mutable while non-terminal |
| `run`                | H0b `ExtensionRun` block (`delivery.target == "session"`, `executionCallId` set, `effectId`/`deliveryId` null) | Forward transitions only   |

Validation and transition invariants:

- **Start rule (`isChildRunStart`)**: `run` is a valid extension run start
  (`admitted`, `execution: "intent"`, `delivery.state == "planned"`),
  `stopRequested == false`, `waitingForTarget == false`, `targetTurnId == null`,
  `resultRef == null`, `terminalReceiptRef == null`; `targetSessionId` is `null`
  for `"create"` and either `null` or equal to `requestedSessionId` for
  `"follow_up"`.
- **Execution progression**:
  - `intent` → `dispatch_started` (Relay claimed/queued or started dispatch;
    `dispatchId` set once; may already carry `targetSessionId` while a busy
    follow-up waits in queue with `targetTurnId == null` and Task state
    `pending`; `runtime` is optional because B's Runtime is owned by B and may
    not be attached until B's Turn runs) → `running_attached` (requires both
    `targetSessionId != null` and `targetTurnId != null`, advancing the Task to
    `running`) → `settled`.
  - Pre-Turn failure or cancellation before any `ma_turn` starts lands on
    `execution = "not_started_proven"` with `targetTurnId == null`.
- **Stop reasons** (`DELEGATION_STOP_REASONS`):
  - `settled`: `"completed"` (requires `resultRef` and `terminalReceiptRef` both
    non-null, `execution == "settled"`).
  - `failed`: `"target_refused"` (pre-dispatch auth/availability/approval
    refusal, `execution == "not_started_proven"`), `"target_failed"` (target
    Turn ended `FAILED` or `CANCELLED` without stop request,
    `execution == "settled"`), `"quota_exceeded"` (requires H0b quota reason,
    e.g. `depth_limit`, `count_limit`, `byte_limit`).
  - `cancelled`: `"stop_requested"` (requires `stopRequested == true`,
    `execution ∈ {"not_started_proven", "settled"}`).
- **Terminal freeze**: once `run.state ∈ {"settled", "failed", "cancelled"}`,
  every field outside `run` freezes (including `waitingForTarget = false`) and
  only `run.delivery` may advance (`planned → accepting → accepted → consumed`,
  or `cancelled` on failure/cancel without result).
- **Resource closure**: `inputRef`, `resultRef`, and `terminalReceiptRef` must
  belong to parent Session A's resource store (cross-Session references are
  always parent-held copies).

#### Delegation Launch Envelope (`inputRef` payload)

Stored as an immutable JSON resource in Session A's resource store (bounded by
the inline 64 KiB Session Store limit):

```json
{
  "schemaVersion": 1,
  "kind": "session_delegation",
  "sourcePromptId": "<parent-prompt-uuid>",
  "targetWorkspaceId": "workspace-B",
  "targetMode": "create | follow_up",
  "requestedSessionId": "<uuid | null>",
  "name": "<optional-title-for-create | null>",
  "prompt": "<trimmed delegated prompt>",
  "callerApproval": {
    "mode": "default | auto-edit | auto | yolo",
    "revision": 3,
    "planMode": false,
    "approvalGrant": "manual | auto | yolo | same_workspace",
    "workspaceGeneration": 12
  }
}
```

#### `managed-child_acceptance` Compatibility

`managed-child_acceptance` needs **no schema change**. Its cross-record
validator in `packages/core/src/managed-runtime/managed-session-authority.ts`
and `packages/managed-agent-server` (`JdbcManagedExtensionRecordStore`, delegated
to a helper to stay under the ratchet ceiling) widens the referenced `child_run`
check from `isChildSessionRun(child)` to
`isChildSessionRun(child) || isSessionDelegationRun(child)` and maps the chain
identity (`childRunId` / `delegationId`) uniformly.

#### Task Projection (`ManagedExtensionProjection`)

- `childRunTaskKind`: `"session_delegation" → "session_delegation"`.
- `TASK_KINDS` and `CANCELLABLE_TASK_KINDS` add `"session_delegation"`.
- State mapping follows the shared run-block projection:
  - `admitted` (creating/queued) → `pending`
  - `running` (target `ma_turn` active) → `running`
  - `waiting` (`waitingForTarget == true`, target Turn parked on Action) → `waiting`
  - `settled` → `completed`
  - `failed` → `failed`
  - `cancelled` → `cancelled`
  - `recovery_blocked` → `recovery_blocked`

### 4.2 SQL Schema (`V17__managed_cross_workspace_delegation.sql`) and Lock Order

No shipped migration (`V1`–`V16`) is edited. `V17__managed_cross_workspace_delegation.sql`
(unmarked, server-first) adds:

1. **New table `ma_session_delegation`** (Relay ledger + per-target-Session FIFO
   wait queue + idempotency anchor):

```sql
CREATE TABLE ma_session_delegation (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity used for isolation.',
    parent_session_id VARCHAR(64) NOT NULL COMMENT 'Originating Managed Session identity in Workspace A.',
    delegation_id VARCHAR(256) NOT NULL COMMENT 'Stable delegation chain identity in parent Session A.',
    creation_key VARCHAR(128) NOT NULL COMMENT 'Deterministic idempotency key derived from parent_session_id and delegation_id.',
    target_workspace_id VARCHAR(128) NOT NULL COMMENT 'Requested destination Workspace identity (inherits table utf8mb4_bin collation per V5).',
    target_mode VARCHAR(16) NOT NULL COMMENT 'create for a new Session in B or follow_up for an existing Session.',
    requested_session_id VARCHAR(64) COMMENT 'Caller-specified target Session identity for follow_up.',
    target_session_id VARCHAR(64) COMMENT 'Resolved or newly created Session identity in Workspace B.',
    target_turn_id VARCHAR(64) COMMENT 'Authoritative Turn identity created in Session B for this delegation.',
    target_prompt_id VARCHAR(64) COMMENT 'Prompt identity of the delegated Turn in Session B.',
    actor_id VARCHAR(36) NOT NULL COMMENT 'Effective acting principal resolved from parent Session A.',
    delegation_depth INT UNSIGNED NOT NULL COMMENT 'Delegation hop depth (>= 1) enforced against recursion.',
    expected_approval_mode VARCHAR(32) COMMENT 'Compatible approval mode frozen for the delegated Turn.',
    is_expected_plan_enabled TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Whether Plan mode is frozen on the delegated Turn.',
    state VARCHAR(32) NOT NULL COMMENT 'Relay state: creating, queued, binding, watching, delivering, done, orphaned, unknown.',
    is_target_waiting TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Whether the target Turn is currently parked on a pending Action.',
    request_digest CHAR(64) NOT NULL COMMENT 'Canonical digest of the delegation request for idempotency conflict checks.',
    claim_owner VARCHAR(128) COMMENT 'Relay worker currently holding the lease on this delegation.',
    claim_generation BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Monotonic lease claim generation.',
    claim_until BIGINT UNSIGNED COMMENT 'Lease expiry in Unix epoch milliseconds.',
    attempt_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Bounded failure retry counter.',
    available_at BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Earliest next scan time in Unix epoch milliseconds.',
    failure_code VARCHAR(128) COMMENT 'Machine-readable refusal or terminal failure code.',
    last_error VARCHAR(2048) COMMENT 'Sanitized diagnostic failure message.',
    gmt_create BIGINT UNSIGNED NOT NULL COMMENT 'Creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL COMMENT 'Last modification time in Unix epoch milliseconds.',
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_session_delegation_id PRIMARY KEY (id),
    CONSTRAINT uk_ma_session_delegation_business_key UNIQUE (tenant_id, parent_session_id, delegation_id),
    CONSTRAINT uk_ma_session_delegation_creation_key UNIQUE (tenant_id, creation_key),
    CONSTRAINT ck_ma_session_delegation_mode CHECK (
        (CASE target_mode WHEN 'create' THEN 6 WHEN 'follow_up' THEN 9 ELSE -1 END = CHAR_LENGTH(target_mode))
        AND ((target_mode = 'create' AND requested_session_id IS NULL)
             OR (target_mode = 'follow_up' AND requested_session_id IS NOT NULL))
    ),
    CONSTRAINT ck_ma_session_delegation_state CHECK (
        CASE state
            WHEN 'creating' THEN 8
            WHEN 'queued' THEN 6
            WHEN 'binding' THEN 7
            WHEN 'watching' THEN 8
            WHEN 'delivering' THEN 10
            WHEN 'done' THEN 4
            WHEN 'orphaned' THEN 8
            WHEN 'unknown' THEN 7
            ELSE -1
        END = CHAR_LENGTH(state)
    ),
    CONSTRAINT ck_ma_session_delegation_depth CHECK (delegation_depth >= 1 AND delegation_depth <= 8),
    CONSTRAINT ck_ma_session_delegation_booleans CHECK (
        (is_expected_plan_enabled >= 0 AND is_expected_plan_enabled <= 1)
        AND (is_target_waiting >= 0 AND is_target_waiting <= 1)
    ),
    CONSTRAINT ck_ma_session_delegation_approval CHECK (
        expected_approval_mode IS NULL
        OR (CASE expected_approval_mode
                WHEN 'default' THEN 7 WHEN 'auto' THEN 4 WHEN 'auto-edit' THEN 9 WHEN 'yolo' THEN 4
                ELSE -1 END = CHAR_LENGTH(expected_approval_mode))
    )
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin
  COMMENT='Durable cross-Workspace task delegation ledger and per-target-Session FIFO wait queue.';

CREATE INDEX idx_ma_session_delegation_scan
    ON ma_session_delegation (state, available_at, claim_until, gmt_create, id);

CREATE INDEX idx_ma_session_delegation_target_queue
    ON ma_session_delegation (tenant_id, target_session_id, state, gmt_create, id);
```

2. **Additive columns on `ma_turn`**:
   - `delegation_depth INT UNSIGNED NOT NULL DEFAULT 0` (with `CHECK (delegation_depth >= 0 AND delegation_depth <= 8)`): records the delegation depth of this Turn so a Turn started by delegation enforces recursion limits without modifying `ma_session.child_depth`.
   - `is_delegated_approval_locked TINYINT UNSIGNED NOT NULL DEFAULT 0` (with `CHECK (is_delegated_approval_locked >= 0 AND is_delegated_approval_locked <= 1)`): marks a Turn whose frozen `approval_mode` was narrowed by delegation and must not be widened by live Session approval polling or rejected on `approval_revision == 0`.
   - `source_session_id VARCHAR(64)` and `source_delegation_id VARCHAR(256)`: nullable provenance columns linking a delegated Turn back to its originating delegation for audit and display (never used for authorization).

3. **Additive provenance columns on `ma_session`**:
   - `origin_session_id VARCHAR(64)` and `origin_workspace_id VARCHAR(128)`: nullable audit/UI provenance (inheriting `ma_session`'s `utf8mb4_bin` collation per V5) recorded only when a delegation creates a brand-new Session B. These columns are **never** read by `WorkspaceAttachmentAuthorizer.inheritedExecutionActor`, `requireWorktreeAncestorsReady`, `requirePublicChildImmutable`, or `SessionLifecycleCoordinator.cascadeChildScopes`.

#### Lock Ordering Audit (Zero Cross-Session Deadlocks)

Every transaction in the delegation pipeline operates on **at most one Session's
rows**, strictly preserving the repository's [lock inventory](2026-11-12-managed-agent-lock-inventory.md)
(`guards → Session root → head / turn / record`):

| Step                                                     | Locks Taken                                                                                                           | Cross-Session Lock?                                                                                      |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **Tx1 (Harness A commits intent)**                       | Session A journal head + `ma_session_record` (A)                                                                      | No (A only)                                                                                              |
| **Tx2 (Relay claims ledger row)**                        | `ma_session_delegation` row (A, delegationId)                                                                         | No (ledger only)                                                                                         |
| **Tx3a (Create Session B)**                              | Workspace B row → `ma_request_receipt` / `ma_session` (B) → `ma_turn` (B)                                             | No (B only; A was read unlocked before Tx3a)                                                             |
| **Tx3b (Follow-up Turn in B)**                           | `ma_session` (B) `FOR UPDATE` → check active Turn / queue → insert `ma_turn` (B) + update `ma_session_delegation` row | No (B + ledger row; `ma_session` (B) always locked before `ma_session_delegation` when both are touched) |
| **Tx4 (Relay attaches / commits result / accepts on A)** | Session A journal via `runChildOperation` (locks A only)                                                              | No (A only; B's terminal Turn text was read unlocked before Tx4)                                         |
| **Tx5 (Surgical cancel of `targetTurnId` in B)**         | `ma_session` (B) `FOR UPDATE` → `ma_turn` (B, `targetTurnId`)                                                         | No (B only)                                                                                              |

Because no SQL transaction ever locks Session A and Session B simultaneously,
concurrent A → B and B → A delegations cannot form an AB-BA InnoDB deadlock.

### 4.3 Authorization, Tenant Isolation, Approval Compatibility, and Non-Disclosure

All destination checks live in a single new policy component
`WorkspaceDelegationPolicy` (keeps `ManagedAgentService` and
`AgentSessionPolicies` below their ratchet ceilings) and run on **both**
preflight and every physical dispatch (creation and follow-up dequeue).

#### Acting Principal and Tenant Binding

- `tenantId = parentSession.tenantId()` (never accepted from tool arguments).
- `actorId = COALESCE(parentSession.ownerActorKey(), parentSession.creatorActorKey())`
  (blank/missing actor fails closed).
- Cross-Workspace delegation is admitted only when:
  - the deployment switch `qwen.managed-agent.harness.cross-workspace-delegation-enabled`
    (default `false` until qualification completes, then `true`) is enabled;
  - parent Session A is `ACTIVE`, Workspace-bound, non-deleted, not in Plan mode
    (`is_plan_enabled == false`), and on a profile supporting delegation
    (non-`CONFINED_SHELL`, non-`EXTERNAL_FILES`, non-`READ`);
  - the current Turn's `delegation_depth < maxDelegationDepth` (default `1`,
    configurable `1..8`).

#### Destination Checks and Single-Throw Non-Disclosure

All unauthorized, cross-tenant, non-existent, or mismatched target checks route
through a single refusal helper `targetUnavailable()` (`404`/`409` internal
code `delegation_target_unavailable`, sanitized model-facing message `"The
requested Workspace or Session target is unavailable or not authorized."`) so
an unprivileged caller cannot probe whether a foreign Workspace or Session
exists:

1. **Workspace B validation**:
   - When `workspace` is omitted on `create_sub_session`, it resolves explicitly
     to `parentSession.workspace().getWorkspaceId()` (same-Workspace
     delegation). When `workspace` is supplied, perform an exact lookup in
     `ma_workspace` by `(tenantId, targetWorkspaceId)` with
     `workspace_kind = 'ROOT'` — never fall back to the default Workspace or A.
   - `state == 'ACTIVE'`, `WorkspaceMigrationAdmission.requireOpenForAdmission`,
     and `actorId` holds `WorkspaceAccess.OPERATOR` or `OWNER` on B.
   - Storage-kind execution readiness: `LOCAL` requires local alias &
     configured storage; `SSH_LOCAL` requires `requireSshNodeAccess` and an
     SSH-compatible profile; `EXTERNAL` requires `ExternalPrivateWorkspaceGuard`
     and `externalExecutionAllowed`; `CSI` resident files-only Workspaces run
     only if their profile is executable (never escalated to Shell).
   - For `targetMode == "create"`, validate that the resolved Workspace B
     generation matches the `workspaceGeneration` captured at confirmation (if
     B was re-registered since confirmation, fail closed as `workspace_generation_changed`
     so the model/user retries with fresh approval).
2. **Follow-up Session B validation** (`targetMode == "follow_up"`):
   - Self-send check: reject if `requestedSessionId.equalsIgnoreCase(parentSessionId)`
     with explicit `self_delegation_forbidden`.
   - Lookup `ma_session` strictly within `tenantId` by `requestedSessionId`.
   - Check `ManagedWorkspaceRegistry.requireSessionVisibility(target, actorId)`
     (enforces `owner_only` ownership).
   - **Workspace/Session match check**: `target.workspace() != null && targetWorkspaceId.equals(target.workspace().getWorkspaceId())`.
     Any mismatch fails via `targetUnavailable()` (no fallback, no disclosure).
   - **State & immutability check (no silent recreate)**:
     - If `target.status()` is `DELETED` or unreadable → `targetUnavailable()`.
     - If `target.status()` is `CLOSED`, `CLOSING`, `ARCHIVED`, or has an open
       lifecycle/configuration operation → refuse with `target_session_not_active`
       (never silently create a replacement Session).
     - If `target.publicChildAgentsVersion() == 1 && target.parentSessionId() != null`
       → refuse with `target_session_incompatible` (preserves legacy one-shot
       public child immutability).
     - Verify `target.workspace().getWorkspaceGeneration()` matches B's current
       generation and worktree (if any) is `READY`.

#### Approval Compatibility Matrix

Evaluated at preflight and re-evaluated on every physical dispatch against the
live effective modes of A and B:

- Caller mode `callerMode = COALESCE(A.selected_approval_mode, A.approval_mode)`.
  If `A.is_plan_enabled == true`, cross-Workspace delegation is **refused**
  (`plan_mode_delegation_forbidden`).
- Target mode:
  - `targetMode == "create"`: `targetBaseMode = resolvedAgentPinForB.approvalMode()`
    (B's registered default policy), `targetPlan = false`.
  - `targetMode == "follow_up"`: `targetBaseMode = COALESCE(B.selected_approval_mode, B.approval_mode)`,
    `targetPlan = B.isPlanEnabled()`.
- Compatibility function `delegatedApprovalMode(callerMode, targetBaseMode)`
  (exact parity with `packages/serve/src/create-sub-session.ts`):

| Caller A \ Target B | `default` | `auto-edit` | `auto`      | `yolo`        |
| ------------------- | --------- | ----------- | ----------- | ------------- |
| **`default`**       | `default` | `default`\* | **REFUSED** | `default`\*   |
| **`auto-edit`**     | `default` | `auto-edit` | **REFUSED** | `auto-edit`\* |
| **`auto`**          | `default` | **REFUSED** | `auto`      | `auto`\*      |
| **`yolo`**          | `default` | `auto-edit` | `auto`      | `yolo`        |

- `REFUSED` fails closed with `approval_mode_incompatible`.
- Cells marked `*` narrow the delegated execution below B's baseline without
  ever elevating privileges:
  - On **create**: Session B is admitted with `approval_mode = effectiveMode`.
  - On **follow-up**: Session B's `ma_session` approval columns are **not
    modified**; instead, the delegated `ma_turn` row freezes
    `approval_mode = effectiveMode`, `is_plan_enabled = targetPlan`, and
    `is_delegated_approval_locked = 1`.
- **Permission rules & drift recheck**:
  - A's `permission_rules_json` `deny` rules targeting `create_sub_session` or
    `targetWorkspaceId` are evaluated at both preflight and dispatch.
  - If A's `approvalGrant` was `"yolo"` or `"auto"`, dispatch re-verifies that
    A is still in `"yolo"` (or `"auto"`/`"yolo"` for an `"auto"` grant) and not
    in Plan mode; if A switched to a stricter mode (e.g. `default`) before
    dispatch, fail closed with `approval_mode_changed` so the caller re-approves.

### 4.4 Control Plane Execution, Target Queueing, and Relay State Machine

All new control-plane code lives in dedicated, ratchet-safe classes:

- `WorkspaceDelegationPolicy` (authorization, non-disclosure, approval matrix)
- `SessionDelegationService` (preflight endpoint logic, idempotent create-in-B,
  idempotent submit-or-enqueue follow-up in B, surgical Turn cancel)
- `JdbcSessionDelegationStore` (ledger & FIFO queue SQL)
- `SessionDelegationRelay` (scheduled scanner + single-sided state machine)

#### Relay State Machine (`SessionDelegationRelay`)

Runs on its own bounded executor (mirroring `ChildResultRelay`), scanning
`ma_session_record` (`domain = 'child_run' AND task_kind = 'session_delegation'`)
joined with `ma_session_delegation`:

1. **`creating` (for `targetMode == "create"`)**:
   - Re-checks `ma_session_record` terminal truth fence (`FOR UPDATE` on A's
     record row is NOT held across B; instead, if `stopRequested` or A is not
     `ACTIVE`, settle `cancelled`/`orphaned` without creating B).
   - Runs `WorkspaceDelegationPolicy` against A and Workspace B.
   - Calls `SessionDelegationService.createDelegatedSession(...)`, which reuses
     `ManagedAgentService`'s standard Workspace Session creation flow
     (resolving B's `ResolvedBinding`, B's `defaultSkillPins` and `platformPins`,
     B's `AgentPin`, and B's `ManagedInstructionStore` instructions on open) with:
     - `actorId = actorOf(A)`
     - `idempotencyKey = creationKey` (`SESSION_CREATE_ACTOR` receipt ensures
       exact-once creation across lost ACKs and worker restarts)
     - `requestedApprovalMode = effectiveMode`
     - initial Turn input = delegated prompt, stamped with
       `delegation_depth = parentDepth + 1`, `source_session_id = A`,
       `source_delegation_id = delegationId`
     - `origin_session_id = A`, `origin_workspace_id = A.workspaceId`
     - `parent_session_id = NULL`, `public_child_agents_version = 0` (so B is an
       independent, follow-up-capable `ACTIVE` Session in Workspace B).
   - Records `(target_session_id, target_turn_id, target_prompt_id)` on
     `ma_session_delegation`, advances to `binding`, and dispatches B's Turn.
   - On deterministic policy refusal (`delegation_target_unavailable`,
     `approval_mode_incompatible`, `workspace_generation_changed`, etc.), sends
     `fail(stopReason="target_refused", started=false)` to A and classifies `done`.

2. **`queued` (for `targetMode == "follow_up"`)**:
   - Initial admission verifies `WorkspaceDelegationPolicy` and inserts the
     `ma_session_delegation` row in state `queued` (with `target_session_id = requestedSessionId`).
   - Immediately sends `dispatch_started` (with `targetSessionId` populated and
     `targetTurnId = null`, keeping `run.state = "admitted"` / Task `pending`)
     to A so Host/Model immediately observe `taskId`, `targetWorkspaceId`, and
     `targetSessionId` while waiting in queue.
   - Dequeue check (on every scan / Turn-settlement wake for `targetSessionId`):
     - Confirm this row is the head of `idx_ma_session_delegation_target_queue`
       for `(tenantId, targetSessionId, state = 'queued')`.
     - Lock `ma_session` (B) `FOR UPDATE SKIP LOCKED` in Tx3b:
       - If B has an active Turn (`ACCEPTED`, `RUNNING`, `CANCELLING`) or
         pending `ma_user_message` rows (`queued`/`claimed`), defer on heartbeat
         (`HEARTBEAT_MS = 2s..5s`, costing **zero** failure attempts).
       - If B has an open lifecycle/config operation or is `RECOVERY_BLOCKED`,
         fail closed or defer per policy.
       - **Re-run `WorkspaceDelegationPolicy` inside the locked B transaction**
         (verifying actor `OPERATOR` grant on B, B `ACTIVE`, Session B `ACTIVE`
         and matching B, and live approval compatibility).
       - If refused: update `ma_session_delegation` to terminal failure and send
         `fail(stopReason="target_refused", started=false)` to A — never leaving
         subsequent queue entries or user inputs blocked.
       - If admitted: insert `ma_turn` (B) via idempotent `creationKey` with
         frozen `approval_mode = effectiveMode`,
         `is_plan_enabled = targetPlan`,
         `is_delegated_approval_locked = (effectiveMode != targetBaseMode ? 1 : 0)`,
         `delegation_depth = parentDepth + 1`,
         `source_session_id = A`, `source_delegation_id = delegationId`.
       - Store `(target_turn_id, target_prompt_id)` on `ma_session_delegation`,
         advance to `binding`, and dispatch B's Turn.
   - **Cooperation with `UserMessageDispatcher`**: `AgentSessionCommands.insertTurnCommand`
     continues to allow user turns when B is idle; because both user submits
     and delegation dequeue lock `ma_session (B)` first, at most one Turn can
     ever enter `ACCEPTED` at a time.

3. **`binding`**:
   - Commits `attach_turn(targetSessionId, targetTurnId)` to A via
     `runChildOperation` (replay-safe by `delegationId`), exposing the real
     `targetTurnId` on A's Task view and emitting a Task `state_changed` event.
   - Advances to `watching`.

4. **`watching`**:
   - Polls **only** `ma_turn` for `(tenantId, targetSessionId, targetTurnId)`
     (never `latestTurn`).
   - **Pending Action awareness**:
     - If `targetTurn.errorCode == HARNESS_ACTION_PARKED` (waiting on a pending
       Action in B) and `is_target_waiting == 0`: commits
       `waiting_state(waiting=true)` to A (Task transitions `running → waiting`)
       and keeps polling at `HEARTBEAT_MS` **without** consuming retry attempts.
     - Once unparked (`RUNNING`), clears `waiting_state(waiting=false)` (Task
       returns to `running`).
   - **Terminal Turn outcomes**:
     - `COMPLETED`: reads assistant output for `targetTurnId` only; checks
       `MAX_INLINE_RESOURCE_BYTES` (if exceeded, commits
       `fail(stopReason="quota_exceeded", reason="byte_limit", started=true)`).
       Builds terminal receipt JSON
       `{ targetWorkspaceId, targetSessionId, targetTurnId, status, completedAt }`.
       Sends `commit_result` + `accept` to A (for `sent`, bundles the
       `<task-notification>` input + wake in the same journal transaction; for
       `first-turn`, commits acceptance only without wake). Advances to
       `delivering`.
     - `FAILED` or `CANCELLED`: if `stopRequested` on A and cancel took effect on
       `targetTurnId`, settles `cancelled(stopReason="stop_requested", started=true)`;
       otherwise settles `failed(stopReason="target_failed", started=true)`.
       Classifies `done`. **Never closes Session B.**

5. **`delivering`**:
   - Sends `mark_accepted` to A (advancing `child_run` delivery line to
     `accepted`), then classifies `ma_session_delegation` as `done`. **Never
     calls `closeFinishedChild`.**
   - If parent A left `ACTIVE` (`CLOSING`/`CLOSED`/`DELETED`) before acceptance,
     classifies `orphaned` without reviving A and without closing B.

### 4.5 Cancellation, Parent Close, and Idempotency

#### Surgical Stop (`stopDelegation`)

Invoked by `SessionDelegationRelay` whenever A's `child_run` record carries
`stopRequested == true` (from `TaskCancelCoordinator`, `cancelSourcePrompt`, or
`SessionLifecycleCoordinator`):

1. **No `targetTurnId` yet (`creating` or `queued`)**:
   - Atomically lock and move the `ma_session_delegation` row out of `creating`/
     `queued` (if a Turn was concurrently created by a racing dequeue, reload
     and fall through to step 2).
   - Commit `close_scope(started=false)` on A and classify `done`. Session B is
     completely untouched.
2. **`targetTurnId` exists (`binding` or `watching`)**:
   - Read `ma_turn` for `(tenantId, targetSessionId, targetTurnId)`.
   - If `ACCEPTED` or `RUNNING`: call `SessionDelegationService.cancelDelegatedTurn(tenantId, parentSessionId, delegationId, targetSessionId, targetTurnId)`
     using deterministic idempotency key
     `delegation-stop:<sha256(parentSessionId, delegationId, targetTurnId)>`,
     reusing `AgentSessionCommands.insertCancelCommand` and `HarnessCoordinator.cancel`.
     Re-poll on heartbeat until `targetTurnId` reaches a terminal state.
   - If `CANCELLING`: wait on heartbeat without re-driving.
   - If `COMPLETED`: natural outcome won the race — deliver the completed result
     normally (or mark `orphaned` if A is closing), leaving B untouched.
   - If `CANCELLED` (or `FAILED` after `turn.cancel.requested` took effect):
     commit `close_scope(started=true)` on A and classify `done`.
   - **Invariant**: neither `admitChildClose` nor any mutation to other Turns or
     queued messages in B is ever called.

#### Parent Session Close (`SessionLifecycleCoordinator`)

`cascadeChildScopes` splits live child scopes by `task_kind`:

- `child_agent` / `workflow`: unchanged existing cascade (cancels child Turn and
  admits `CLOSE_SESSION` on child).
- `session_delegation`: records `stopRequested` on A's journal, runs
  `stopDelegation` for any still-pending/active `targetTurnId` (so A's close
  stops the delegated Turn promptly without waiting for the 30-minute deadline),
  and **never** admits `CLOSE_SESSION` on target Session B.

#### Ambiguous Acknowledgements, Retries, and Reconnects

- **Model tool retry / Harness A restart**: `delegationId = childRunIdFor(promptId, callId)`
  deduplicates journal commits via `uk_managed_session_command`. Foreground
  `first-turn` waits persist `commitAwaitAgent` before polling; on Harness A
  restart/reconnect, `resumeAgentWaitRuns` re-attaches to the same
  `delegationId` and reads the committed `child_acceptance` without re-issuing
  the delegation.
- **Ambiguous ACK on B creation or Turn submit**: `creation_key`
  (`uk_ma_session_delegation_creation_key` + `SESSION_CREATE_ACTOR` /
  `SESSION_COMMAND` receipts) guarantees that retrying after a lost HTTP/DB
  response replays the original `(targetSessionId, targetTurnId)` and never
  creates a second Session or duplicate Turn.
- **Ambiguous ACK on result delivery to A**: `child_acceptance` is keyed by
  `delegationId` with `contentDigest` binding; replaying `accept` returns the
  already-committed revision without creating a second notification input or
  second wake Turn.

### 4.6 Hosted Harness Protocol, Tool Surface, and Approval Flow

#### Capability Negotiation

- Add feature token `'cross-workspace-delegation/1'` to
  `packages/serve/src/hosted-harness-contract.ts` and
  `HarnessFeature.CROSS_WORKSPACE_DELEGATION` in Java (`HarnessFeature.java`,
  `QwenHostedHarnessConnector`, `HarnessPoolConnector`, `HostedHarnessClient`).
- Requires `approval-selection/1`, `public-child-agents/1`, and lifecycle v2.
- Control plane passes `crossWorkspaceDelegationEnabled: boolean` (and current
  Turn `delegationDepth` and `delegationApprovalPinned`) on Turn/Session
  admission; older Harnesses lacking the token never receive delegated Turns
  with `delegationApprovalPinned: true` and never advertise `create_sub_session`.

#### Internal Preflight Route (`ManagedSessionStoreController`)

Add writer-authenticated endpoint:
`POST /internal/managed-session-store/v1/sessions/{sessionId}/delegation:preflight`

- Request: `{ workspaceId, writerId, writerGeneration, targetWorkspaceId, targetSessionId?, completion }`
- Authorizes the session writer via `authorizeOrdinaryReadOnly`, loads A's
  `actorId` and live approval state, runs `WorkspaceDelegationPolicy.preflight(...)`,
  and returns either:
  - `{ authorized: true, targetWorkspaceId, workspaceGeneration, sameWorkspace, targetMode, targetSessionId?, effectiveApprovalMode, requiresUserApproval, callerApprovalMode, callerApprovalRevision }`
  - or a uniform fail-closed error (`404`/`409` with non-disclosing code
    `delegation_target_unavailable`, `approval_mode_incompatible`,
    `plan_mode_delegation_forbidden`, `self_delegation_forbidden`,
    `target_session_not_active`, or `depth_limit`).

#### Hosted Tool Execution (`packages/serve/src/hosted-workspace-tool-turn.ts`)

1. **Tool declaration (`create_sub_session`)**:
   - Advertised only when `crossWorkspaceDelegationEnabled && delegationDepth < maxDelegationDepth && !planning`.
   - Parameters: `prompt` (required, bounded), `workspace?` (stable Workspace
     ID), `sessionId?` (UUID), `completion?: "first-turn" | "sent"` (default
     `"first-turn"`), `name?` (forbidden with `sessionId`).
2. **Pre-execution & A-side One-Time D6 Pending Action**:
   - Call `delegation:preflight` before committing any intent.
   - If preflight refuses, commit a model-correctable error `tool_result` without
     creating any `child_run` record.
   - If `!sameWorkspace && requiresUserApproval` (A in `default` or `auto-edit`,
     or explicit `ask` rule matching `create_sub_session` / `targetWorkspaceId`):
     - Park via Session A's standard D6 Pending Action mechanism (`kind: "permission"`,
       showing `targetWorkspaceId`, optional `targetSessionId`, and prompt
       preview; `options` contain **only one-time `allow` and `deny`**, never a
       permanent always-allow rule; pinned to `approvalRevision` and
       `workspaceGeneration`).
     - If denied or expired, commit denied `tool_result` and never open a
       `child_run` record.
3. **Commit intent & execution**:
   - Publish delegation launch envelope to A's resource store and commit
     `child_run(kind: "session_delegation", completion: "tool" | "sent")` via
     `HostedChildAgentSession`.
   - **Mount independence**: when `!sameWorkspace`, B executes on B's own
     Runtime mount, so cross-Workspace `first-turn` does **not** trip the
     same-Workspace `HOSTED_CHILD_MOUNT_REFUSALS` guard (still avoiding sharing
     a batch with long blocking tools per `commitAwaitAgent` discipline).
   - **`sent` mode**: return structured `tool_result` immediately with `taskId`,
     `targetWorkspaceId`, and (when known on follow-up) `targetSessionId`; when
     the Relay later commits `child_acceptance` + notification input + wake, A
     receives `<task-notification>` containing `<task-id>`, `<workspace-id>`,
     `<session-id>`, `<turn-id>`, `<status>`, and `<result>`.
   - **`first-turn` mode**: commit `commitAwaitAgent`, poll until
     `child_acceptance` or terminal failure/cancel commits, return the Turn
     result along with `taskId`, `targetWorkspaceId`, `targetSessionId`, and
     `targetTurnId`, then mark `consumed` when A's consuming Turn settles.
4. **Target Harness B approval pin enforcement (`hosted-approval-selection.ts`)**:
   - Extend `HostedApprovalSelection` with optional `delegationApprovalPinned?: true`.
   - In `hostedTurnApproval`, allow `selection.revision === 0 && selection.mode !== initial.mode`
     **only** when `selection.delegationApprovalPinned === true` and
     `modeRank(selection.mode) <= modeRank(initial.mode)` (strictly narrowing).
   - In `createHostedLiveApprovalReader`, when `delegationApprovalPinned === true`,
     never widen the Turn's active mode above `admission.mode` even if Session B's
     live `selected_approval_mode` is higher (e.g. `yolo`).

### 4.7 Public, Web Shell, and ACP API Surface

All API changes keep OpenAPI (`managed-agent-public-api.openapi.json`),
`ApiModels.java`, `SurfaceRegistry`, `capability-parity` fixtures, and generated
Web Shell types synchronized:

1. **`TaskKind` enum**: add `"session_delegation"`.
2. **`PublicTask` / `WebShellTask`** additive optional fields (allowed **only**
   when `kind == "session_delegation"`, enforced by OpenAPI `allOf`/`if`/`then`,
   while `child_session_id` stays restricted to `child_agent`/`workflow`):
   - `target_workspace_id` / `targetWorkspaceId` (`string`)
   - `target_session_id` / `targetSessionId` (`string`, `format: uuid`)
   - `target_turn_id` / `targetTurnId` (`string`, present once real `ma_turn` exists)
   - **Per-caller read visibility on Task reads**: in `ManagedTaskService`,
     populate `target_workspace_id`, `target_session_id`, and `target_turn_id`
     only when the reading actor holds read access to the target Workspace (and
     passes `requireSessionVisibility` for `target_session_id`). Callers who can
     read A but not B still see the task's `id`, `kind`, and `state` without
     disclosing unauthorized target identifiers.
3. **`SessionCapabilities`**: add optional boolean `cross_workspace_delegation`
   (Public) / `crossWorkspaceDelegation` (Web Shell), default `false`, true when
   the Session and deployment/Harness support cross-Workspace delegation.
4. **ACP / REST / Web Shell parity**:
   - Sessions created by delegation are standard `PUBLIC` Workspace Sessions, so
     existing Session read, Turn detail, Timeline, Transcript, Event replay, and
     Action routes across REST, Web Shell, and ACP work out of the box once the
     host has `(targetSessionId, targetTurnId)`.
   - `ManagedActionService.listPublic` / `listWebShell` with `includeChildren=true`
     intentionally continues to scope only to same-Workspace `parent_session_id`
     children; pending Actions in Workspace B remain strictly on Session B.

## Constraints and Risks

- **Class-size ratchet (`ClassSizeRatchetTest`)**: `JdbcManagedExtensionRecordStore`
  (2124/2125 lines), `JdbcChildResultRelayStore` (808/826), `AgentSessionAdmissions`
  (570/576), `AgentSessionPolicies` (763/763), and `ManagedAgentStore` (887/889)
  are at or near their ceilings. All new persistence and orchestration logic
  must be placed in new classes (`ManagedDelegationRecords`,
  `WorkspaceDelegationPolicy`, `SessionDelegationService`,
  `SessionDelegationRelay`, `JdbcSessionDelegationStore`), and any tiny hook
  added to a pinned class must extract an equal or larger helper so no ceiling
  ever rises.
- **Unmarked V17 migration**: once applied, older server binaries refuse the V17
  catalog at startup; rollback requires restoring a pre-upgrade backup. Server
  must deploy before Harnesses advertise `cross-workspace-delegation/1`.
- **Target queue starvation vs. user priority**: if a busy Session B has both
  queued delegations (`ma_session_delegation`) and queued user messages
  (`ma_user_message`), user messages retain priority (or oldest-timestamp
  fairness across both queues), and a refused delegation immediately transitions
  to terminal refusal without stalling B's queue.
- **Long `first-turn` waits when B is parked on a Pending Action**: a `first-turn`
  delegation waiting on a human approval in B could hit A's Harness Turn
  deadline (`qwen.managed-agent.harness.turn-deadline`). A's Task immediately
  projects `waiting`, and if A's Turn times out or is cancelled, `stopDelegation`
  cleanly cancels only `targetTurnId`; for long-running or interactive B work,
  the tool description explicitly recommends `completion: "sent"`.
- **Workspace B `EXTERNAL` / `SSH_LOCAL` / `LOCAL` heterogeneity**: delegating
  between Workspaces with different storage kinds works because Session B uses
  its own independent Runtime Broker binding; deployments where one storage kind
  is disabled fail closed cleanly during B's admission check.

## Implementation Slice Plan

Deliver server-first across 4 focused, independently verifiable slices:

| Slice                                                 | Scope                                                                                                                                                                                                                                                                                                                                                                       | Exit Gate                                                                                                                                                                                                                                                        |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Slice 0 (this doc)**                                | Bilingual design doc (`docs/design/2026-12-29-managed-cross-workspace-delegation.{md,zh-CN.md}`).                                                                                                                                                                                                                                                                           | Maintainer review confirms authorization boundaries, tool shape, and V17 schema.                                                                                                                                                                                 |
| **Slice 1 — Contracts, Record & Schema (disabled)**   | `kind: "session_delegation"` in TS (`packages/core`) and Java (`ManagedDelegationRecords`) with dual-language shared fixtures; `child_acceptance` widening; `V17__managed_cross_workspace_delegation.sql`; `PublicTask`/`WebShellTask` OpenAPI + generated Web Shell types; `WorkspaceDelegationPolicy`. Feature flag default `false`.                                      | TS + Java fixture parity green; `ManagedAgentApiContractTest`, `SurfaceRegistryGateTest`, `ModuleArchitectureTest`, `ClassSizeRatchetTest`, Checkstyle, SpotBugs, and schema V17 tests pass. Zero behavior change for existing paths.                            |
| **Slice 2 — Control Plane & Relay**                   | `delegation:preflight` internal endpoint; `SessionDelegationService` (create-in-B reusing standard Workspace creation + follow-up direct/FIFO queue + surgical cancel); `JdbcSessionDelegationStore`; `SessionDelegationRelay` (including `waiting` projection); `SessionLifecycleCoordinator` delegation cascade; `ma_turn` locked approval & `delegation_depth` plumbing. | H2 unit suites + **MySQL 8.4 IT** (concurrency, zero AB-BA deadlock under simultaneous A→B and B→A, grant revocation before dequeue, non-disclosure, surgical cancel leaving unrelated B Turns intact, per-Turn approval downgrade without mutating B's policy). |
| **Slice 3 — Hosted Harness & Full E2E / Fault Gates** | `cross-workspace-delegation/1` capability negotiation; Hosted `create_sub_session` tool, preflight, A-side one-time D6 approval, B-side `delegationApprovalPinned` enforcement, `first-turn` & `sent` end-to-end delivery; enable default flag for qualified deployments.                                                                                                   | `HostedPublicWorkspaceIT` covering all 5 Acceptance Criteria + `HostedSessionRelayFaultGatesIT` fault injection (ambiguous ACK retry, Java/Harness crash & reconnect during execution) + existing same-Workspace `agent` suites unchanged and green.             |

## Validation Plan

1. **Dual-language contract parity**:
   - Shared JSON fixtures under `packages/core/src/managed-runtime/contracts/`
     replayed identically by TypeScript (`vitest`) and Java (`ManagedChildRunRecordContractTest`,
     `ManagedChildAcceptanceRecordContractTest`, `ManagedExtensionProjectionContractTest`),
     covering every malformed body, illegal transition, fixed-field violation,
     and `child_acceptance` cross-record check.
2. **Authorization, approval, and non-disclosure matrix (Java unit + MySQL 8.4 IT)**:
   - Unauthorized actor (`NONE` / `READER`), cross-tenant Workspace/Session,
     non-existent Workspace/Session, mismatched `(workspaceId, sessionId)`,
     `owner_only` violation: all produce the identical non-disclosing refusal
     with zero fallback to A.
   - Closed/archived/deleted/legacy-public-child follow-up targets: refused
     without creating a replacement Session.
   - Full `4 × 4` approval matrix + Plan mode refusal + live grant/mode drift
     between preflight and dequeue; verify Session B's `selected_approval_mode`
     remains unchanged after a downgraded follow-up Turn.
   - Concurrent A → B and B → A dispatches on MySQL 8.4: zero deadlocks and
     `delegation_depth` recursion cutoff.
3. **Real-process end-to-end (`HostedPublicWorkspaceIT`)**:
   - **AC1**: Register Workspace A and Workspace B with distinct instructions
     (`QWEN.md`), Skills, and files. Delegate from A to B by `workspaceId`;
     verify B runs under B's directory, instructions, Skills, tools, and policy
     while A's binding is untouched. Verify `agent` without destination keeps
     exact legacy behavior (including auto-close and 409 on new Turn).
   - **AC2**: Run both `first-turn` (returns only the delegated Turn's output)
     and `sent` (returns durable task ref immediately, A continues, then receives
     async outcome notification). Verify `taskId`, `targetWorkspaceId`,
     `targetSessionId`, and `targetTurnId` are exposed and open B's transcript.
   - **AC3**: Follow up by `sessionId` on (a) a delegation-created Session in B
     (preserving multi-turn context) and (b) an independently created Session in
     B (preserving its `owner_actor_key`, `creator_actor_key`, `parent_session_id`,
     and title). Verify a missing or closed `sessionId` is refused without
     creating a replacement Session.
   - **AC4**: Verify B-side tool approval / `ask_user_question` creates a
     pending Action bound to Session B (not A), A's Task shows `waiting`,
     answering on B unblocks completion, and unauthorized/mismatched/incompatible
     dispatches fail closed.
   - **AC5**: Cancel a queued delegation while B runs an unrelated Turn, and
     cancel an active delegated Turn while B has subsequent unrelated work;
     verify unrelated work in B completes intact and B stays `ACTIVE`.
4. **Fault-injection gates (`-Pfault-gates`, external boundary faults only)**:
   - Drop ACK / restart Java after `createDelegatedSession` commit and after
     follow-up `ma_turn` insert → retry replays original IDs, zero duplicate
     Turns.
   - Kill/restart Harness A and Harness B mid-execution (`first-turn` and
     `sent`) → reconnect resumes waiting/watching and delivers the result
     exactly once.
   - Drop ACK after `child_acceptance` commit → relay replays idempotently,
     zero duplicate notifications or wakes.

## Acceptance Criteria

This design satisfies all five criteria of [#22906](https://github.com/QwenLM/qwen-code/issues/22906):

1. Workspace A and Workspace B registered with distinguishable instructions,
   Skills, and files: delegating from A to B by stable `workspaceId` executes
   under B's authorized Runtime, directory, tools, and policy while A's binding
   stays unchanged; calling existing `agent` with no destination preserves
   existing behavior verbatim.
2. Both `first-turn` and `sent` completion modes work end-to-end: `first-turn`
   returns the result of the Turn started by this prompt; `sent` returns a
   durable task reference on acceptance, lets A continue, and delivers the
   terminal outcome asynchronously; `taskId`, `targetWorkspaceId`,
   `targetSessionId`, and `targetTurnId` are exposed so the host correlates
   progress and opens B's transcript.
3. Follow-up by `sessionId` preserves B's prior context for both
   delegation-created Sessions and compatible independently created Sessions in
   B, preserves ownership and lineage, and never silently creates a replacement
   Session.
4. Destination access and approval compatibility are verified on every dispatch;
   unauthorized, cross-tenant, unavailable, or mismatched Workspace/Session
   targets fail closed without falling back to A or disclosing inaccessible
   resources; pending Actions remain bound to their owning Session.
5. Cancelling a delegation leaves unrelated work in B intact (and never closes
   Session B); retrying after an ambiguous acknowledgement and reconnecting
   during execution never starts a duplicate Turn or delivers a result twice.

## Open Questions and Follow-Ups

No blocking open questions remain for Slices 1–3. Settled follow-ups outside
this design's scope:

- **Web Shell `/send` and side-panel read-only approval tab**: a dedicated UI
  follow-up can expose human-initiated cross-Workspace sends and click-through
  approval drawers on top of `PublicTask`/`WebShellTask`'s `targetSessionId` and
  `waiting` state.
- **Cross-daemon / linked-daemon delegation**: remains separate (#20137, #21471).
- **Native `@agent` Workspace binding**: remains separate (#17419) and can layer
  on top of this session delegation primitive later.
