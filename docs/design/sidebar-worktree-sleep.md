# Sidebar worktree sleep

[English](sidebar-worktree-sleep.md) | [简体中文](sidebar-worktree-sleep.zh-CN.md)

## Problem and scope

[First send](web-shell-hibernate-send.md) can restore a snapshot. Directing users to the overview wastes a row and implies a manual step. Change sidebar and composer presentation only, not restore eligibility, overview management, file or Git operations.

## Decisions

- For `worktreeRemoved` with `canRestore: true`, use normal row layout without a shortcut. Keep blocked and unknown warnings below archived, starting, waiting and running states in priority.
- Reading history and editing drafts do not restore. Hide the idle composer banner while automatic restore is available. Announce progress during restore. On failure keep feedback and the manual restore action in place; keep unavailable feedback when restoration is blocked.

## Acceptance

Check rows in Vitest and first send in desktop Chromium, with a touch-emulated mobile browser probe for the layout. Opening makes no restore request. Double submission restores once. Verify draft retention, manual retry after conflict and no send after switching sessions.
