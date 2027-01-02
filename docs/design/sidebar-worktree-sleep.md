# Sidebar worktree sleep

[English](sidebar-worktree-sleep.md) | [简体中文](sidebar-worktree-sleep.zh-CN.md)

## Problem and scope

[First send](web-shell-hibernate-send.md) can restore a snapshot. Directing users to the overview wastes a row and implies a manual step. Change sidebar and composer presentation only, not restore eligibility, overview management, file or Git operations.

## Decisions

- For `worktreeRemoved` with `canRestore: true`, use normal row layout without a shortcut. Keep blocked and unknown warnings below archived, starting, waiting and running states in priority.
- Reading history and editing drafts do not restore. Hide the idle composer banner while automatic restore is available. Announce progress and explain when restoration is blocked. Only failures that can recover on retry offer the retry button and announce its name and location above the message box; a missing snapshot keeps the unavailable feedback, and a restored checkout that fails to open shows no retry instruction.
- Keep the live region in the Web Shell portal so a fullscreen drawer can hide the background app from assistive technology.
- Keep the retry button at least 44px on coarse pointers, since it is the only in-session recovery affordance.

## Acceptance

Check rows in Vitest and first send in desktop Chromium, with a touch-emulated mobile browser probe for the layout. Opening makes no restore request. Double submission restores once. Verify draft retention, retry announcements after both automatic and manual conflicts, no retry for missing snapshots or failed opens, and no send after switching sessions. Check the coarse-pointer minimum target and that fullscreen keeps the live region accessible while hiding the background app.
