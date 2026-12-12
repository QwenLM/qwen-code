# Sub-session worktree isolation

[English](sub-session-worktree.md) | [简体中文](sub-session-worktree.zh-CN.md)

## Problem and scope

Changing workspaces to separate parallel edits also changes ownership and settings. Keep the current default and cross-workspace authorization. No UI, memory or policy changes.

## Design

The core `create_sub_session` tool recommends omitting `workspace` unless the user requests another project. ACP forwards `isolation: "worktree"` for new local sessions only. Reject `workspace`, `daemon`, `sessionId` and scheduled launches with isolation. Follow-ups retain the existing session's checkout.

The daemon resolves the live parent's committed HEAD, not necessarily the workspace HEAD. Create a detached checkout under `worktree.root` without carrying dirty edits. Record the workspace HEAD and checkout base separately for cleanup. Register the marker and sidecar before dispatch and recheck the directory at dispatch. This isolates edits, not filesystem access. Retain the worktree for integration after the turn; do not auto-merge.

## Acceptance

Verify the child link, workspace and checkout path in both completion modes. Test siblings from a dirty parent on a different commit, custom roots, omitted isolation, conflicts, non-Git failure and rollback on failed relocation. Never fall back to shared execution. No open questions.
