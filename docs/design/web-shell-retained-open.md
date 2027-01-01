# Opening a session with a retained worktree

[English](web-shell-retained-open.md) | [简体中文](web-shell-retained-open.zh-CN.md)

## Problem and scope

Ordinary load or resume cannot recreate a reclaimed checkout. Retrying this conflict wastes requests. Opening should preserve the target without implicitly writing files. History, sending, sidebar presentation and restore failure categories are separate changes.

## Decision

Only a workspace load or resume returning HTTP 409 with `worktree_restore_unavailable` and the requested `sessionId` identifies a retained checkout. Keep the session and workspace selected, stop reconnecting and offer explicit restoration when `session_worktree_restore_v1` is available. Other conflicts retain their own behavior.

Apply the same rule to direct requests and workspace adapters. When the sidebar opens retained history from a draft in another workspace, clear the draft selection. Callers that require a live session still receive the load rejection. Hide the restore action if the catalog explicitly reports `worktree.canRestore === false` for this session and workspace. Keep history readable.

Use `restoreWorktreeSession` with the original workspace. Reject repeated clicks while pending. Validate the returned workspace and session, detach stale results and pass the hydrated client to `loadSession` as `restoredSession`. A failure must not start an automatic restore.

## Overview handoff

The overview owns the restored client through catalog refresh and navigation checks. It waits for the open callback and detaches once unless the callback acknowledges handing the client to `loadSession`. That action owns cleanup even if loading later fails. Since navigation closes the overview, the App displays one localized open failure unless cancelled or already reported. Ordinary and source-link opens do not opt into this contract.

## Acceptance

Check a real reclaimed checkout in an isolated repository and browser: one ordinary load, no automatic restore, one restore on activation, no second load. Test unrelated conflicts, target switches and duplicate clicks separately.

Verify that a workspace adapter stops after one matching conflict, that the selected workspace stays correct through manual restore, and that an unavailable snapshot in a different session or workspace does not suppress restore.
