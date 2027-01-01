# Sidebar worktree sleep (S4)

[English](sidebar-worktree-sleep.md) | [简体中文](sidebar-worktree-sleep.zh-CN.md)

## Problem and scope

A branch name alone does not tell users whether a checkout needs recovery. Only change normal WebShellSidebar rows, their styles, localized copy and tests. Keep archive, selection, opening, sending, catalog refresh and restore behavior intact.

## Decisions

- Require `worktreeRemoved`. This snapshot binding does not prove physical removal, its cause or a sleep timestamp. Never infer sleep from inactivity, paths or branch names.
- Preserve archived, starting, waiting and running (including background) presentations over conflicting metadata. `canRestore: true` shows a sleeping worktree; `false` shows restore blocked, not permanent loss. Missing eligibility stays unknown.
- Offer a labeled button only with `session_worktree_restore_v1` and an available Session Overview. Use `onOpenSessions` without opening the row. Users find the session and select Restore snapshot in the overview. The daemon revalidates eligibility. Read-only rows omit the shortcut. The sidebar lifecycle catalog keeps these keys out of transcript exports.

## Acceptance and pending signals

Check state precedence and event isolation in Vitest. Inspect desktop and touch Chromium for readable text, keyboard/tap navigation and no restore request. A targeted overview link, explicit sleep transitions and failure reasons require future signals; do not guess them or poll.
