# Managed Agent Extension Subagent `approvalMode`

[English](2026-12-04-managed-subagent-approval-mode.md) | [简体中文](2026-12-04-managed-subagent-approval-mode.zh-CN.md)

Status: implemented on top of PR 2 (#19169) for Issue #19165.

## Problem and baseline behavior

Extension packages such as `alibabacloud-compute-engine-sql-conventions` declare `approvalMode` in subagent frontmatter (`agents/*.md`, for example `approvalMode: default`). The local Qwen Code daemon accepts `approvalMode` with valid values `plan`, `default`, `auto-edit`, `auto`, `yolo`, and `bubble`.

In Managed Agent today:

1. `compileManagedExtensionPackage` explicitly rejects `approvalMode` in `agents/*.md` with `<file>.approvalMode: unsupported`, preventing package preparation.
2. Public child Session launches copy the parent Session's exact `approvalMode` verbatim (`ManagedExtensionAgentLaunch.require`), with no support for deriving an effective mode bounded by the subagent declaration, parent Session mode, and workspace policy.

## Design and scope boundaries

This PR builds directly on the publisher provenance (`ma_extension_package.publisher_actor_id`) and `ManagedExtensionPermissionPolicy` SPI established in PR 2 (#19169):

### In scope

- Accept optional `approvalMode` on extension subagent frontmatter (`packages/core/src/extension/managed-package.ts`), validating against the daemon's subagent approval mode vocabulary (`plan`, `default`, `auto-edit`, `auto`, `yolo`, `bubble`; empty string treated as omitted; invalid values or non-strings rejected at compile time).
- Preserve `approvalMode?: ManagedSubagentApprovalMode` on `ManagedPackageAgent` in compiled `contributions.agents`.
- Derive the effective child Session approval mode monotonically within Managed child Session modes (`default (0) < auto-edit (1) < yolo (2)`):
  - **No declaration**: retain existing behavior (`effectiveMode = parentMode`).
  - **Declared `approvalMode`**: map `plan`, `bubble`, `auto`, and `default` conservatively to `default` (rank 0), `auto-edit` to `auto-edit` (rank 1), and `yolo` to `yolo` (rank 2), then compute:
    `effectiveMode = min(requestedMode, parentMode, policyMaxMode)`
  - This guarantees a subagent can always narrow its approval mode (for example `approvalMode: default` under a `yolo` parent), can never exceed its parent Session's approval mode, and can only obtain `auto-edit` or `yolo` via its own declaration when both parent Session and workspace policy authorize it.
- Extend `ManagedExtensionPermissionPolicy` with `evaluateSubagentApprovalMode(Context, Pin, Publisher, String agentName, String declaredMode)` returning `SubagentApprovalDecision(policyVersion, maxApprovalMode, refusedReason)` (default fail-closed: `maxApprovalMode = "default"`), backed by 4 deployment properties under `qwen.managed-agent.extensions.*`:
  - `subagent-approval-mode-enabled` (default `false`)
  - `subagent-approval-mode-allowed-actors` (default empty; exact actor IDs or `*`, always re-verifying current Workspace `OPERATOR` access)
  - `subagent-approval-mode-allowed-sources` (default empty; exact `ManagedExtensionSource.id()` or `*`)
  - `subagent-approval-mode-max` (`default`, `auto-edit`, or `yolo`; default `default`, validated at startup)
- Extend the writer-authenticated `/skill-grants:query` request with an optional `includeSubagents` capability flag (sent as `true` by updated Harnesses; default `false` so pre-PR Harnesses with exact-key parsers never receive `subagents`) and extend the response with an optional `subagents` list (omitted when empty or when `includeSubagents` is not `true`; capped at 64 agents per package at compile time and 2048 entries per Session) so the Hosted Harness obtains live policy ceilings for extension subagents declaring `approvalMode` and populates the effective `approvalMode` on `PublicChildLaunchSnapshot`.
- Enforce the same server-authoritative calculation inside `ManagedExtensionAgentLaunch.require` during locked child admission (`ChildSessionAdmissions`): when a subagent declares `approvalMode`, reject any launch snapshot whose `approvalMode` exceeds the server-computed effective mode (`409 child_launch_snapshot_invalid`) while safely admitting stricter snapshots (e.g., a stale client cache before policy loosening); for undeclared subagents, keep exact equality with `parentMode`.
- Persist the admitted effective `approvalMode` on the child Session row (`ma_session.approval_mode`) and parent launch envelope so reconnect and crash recovery preserve the exact admitted mode.
- Record declared subagent `approvalMode` entries in `ma_extension_package.permission_declarations_json` during package preparation (without changing the public `ManagedExtensionPackageInspection` schema), advertise the `subagent-approval-mode/1` Hosted Harness capability (`HarnessFeature.SUBAGENT_APPROVAL_MODE`, requiring `SESSION_EXTENSIONS`), and refuse Session creation or extension-package installation when a selected package declares subagent `approvalMode` against an older Hosted Harness lacking `subagent-approval-mode/1`.

### Out of scope

- Subagent `permissionMode`, `hooks`, `mcpServers`, `skills`, `background`, `memory`, `executor`, `container`, and `isolation` frontmatter fields remain rejected.
- Public policy CRUD REST APIs or WebShell policy-editing UI (embedding products can supply a custom `ManagedExtensionPermissionPolicy` Spring Bean).

## Verification and acceptance criteria

1. Extension packages with subagents declaring valid `approvalMode` (including `approvalMode: default`) compile and prepare cleanly, while invalid values are rejected.
2. When both parent Session and workspace policy permit the declared mode, the child Session is admitted at or below that effective mode; when either parent Session or workspace policy disallows higher approvals, the child is capped and any launch snapshot exceeding the server-computed effective mode is refused with `409`.
3. Subagents without `approvalMode` retain existing behavior (inheriting parent mode).
4. Reconnect and recovery preserve the admitted child `approval_mode` stored in `ma_session` and the durable launch snapshot.
