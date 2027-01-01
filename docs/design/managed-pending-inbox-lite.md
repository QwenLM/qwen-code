# Managed Gateway pending inbox

[English](managed-pending-inbox-lite.md) | [简体中文](managed-pending-inbox-lite.zh-CN.md)

## Scope

Sidebar hints cannot show approval and question details across workspaces. Only the Managed Gateway sidebar gains a read-only dialog. No Legacy, server, routing state, background polling or inline decisions change.

## Design

`ManagedSessionsPage` supplies its provider and client ID to `ManagedStandaloneSidebar`. Opening or refreshing the dialog requests one Fleet snapshot of the latest 50 unarchived sessions by creation time visible to this identity across workspaces. This is not a total. The pending-only option in `managed-fleet-adapter` skips worktrees, tasks and diagnostics without changing overview defaults or action reads. Abort and discard results on close, identity change or unmount.

`ManagedFleetPendingQueue` counts and searches the returned actions. The source session and action ID identify a request; prefer the direct owner over a parent copy. Navigate with `ownerSessionId` alone so session details restore the workspace. Existing session controls retain authority.

## Acceptance

Verify duplicate IDs across workspaces, parent and child copies, search, refresh, navigation and Back on desktop and mobile. Distinguish truncation, incomplete access, load failure and empty results. Check cancellation, overview defaults and the daemon-free managed-host boundary.
