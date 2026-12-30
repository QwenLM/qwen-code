# Managed workspace actions

[English](managed-workspace-actions.md) | [简体中文](managed-workspace-actions.zh-CN.md)

## Problem and scope

Proposal: ManagedWorkspaceNavigation exposes shortcuts but no management menu. WorkspaceDiscoveryController supports creation, not lifecycle edits. Names like M1 are labels, not authority. Target owner-managed local workspaces first. No file deletion, force stop, or changes to daemon workspaces.

## Delivery and decisions

1. W1: keep new task on the row. Group supported Git, PR, preview and library actions with details and ID copy in an accessible overflow menu. Only show paths already disclosed. Support keyboard, context click and touch.
2. W2: the Java provider maps optional per-workspace capabilities. POST `workspaces/rename` changes only the validated display name and modification time. Refresh by ID without losing selection. Old providers remain read-only.
3. W3: POST `workspaces/remove` retires registration only. Confirm that files and history are retained. Recheck tenant, owner, state and conflicts under lock at mutation time, not from a paged sidebar snapshot. Refuse defaults, dependencies, running work and unsupported storage. Serialize with admissions and Git operations; fail closed where safety cannot be established. Filter retired groups including session-derived groups and clear stale selection after success only.

## First release limits

The existing Git and library shortcuts remain alongside the menu. Removal requires an exclusive, verified local root created or imported through Managed. Close or archive sessions before removal; an idle ACTIVE session still blocks the operation. Terminal operations such as finished tool projections and retired automation schedules do not block removal; live schedules, worktrees and unreleased runtimes do. A root that ever derived a Git child workspace shares storage with it and therefore stays unremovable under the shared-storage explanation. Per-workspace capabilities distinguish shared storage from the durable busy reasons (open sessions, live schedules, worktrees, non-terminal operations); the server rechecks every blocker, so a rare transient state can still refuse. The Web Shell excludes removed groups from discovery and session results, but the public workspace inventory retains the lifecycle state. A page may contain fewer items than requested; follow the cursor.

## Acceptance and open issues

Check desktop and touch menus, focus, cancellation, errors, persistence across reload, other actors, and a task starting after confirmation opens. Verify no filesystem or session deletion and no fallback mutation of the default. Use isolated H2 and MySQL tests. Remote worker, SSH and shared storage retirement require separate ownership checks before enabling. The owner can explicitly restore a removed local root from the removed list or after selecting its exact imported project directory. Querying does not mutate state. Confirmation rechecks ownership, storage identity and conflicts in a transaction. Restore the same ID and name, preserving history and prior session states. Reject sibling paths, revoked access and changed storage. Shared roots explain why removal is unavailable. Importing a different folder whose storage root still belongs to a removed workspace of the same owner fails with `409 workspace_storage_removed` without creating a receipt (other actors still get `workspace_unavailable`); Web Shell offers restoring that removed workspace by ID or returning to the typed directory path.
