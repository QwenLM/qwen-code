# Managed delegation tree

[English](managed-delegation-tree.md) | [简体中文](managed-delegation-tree.zh-CN.md)

## Problem and scope

`ManagedTaskPanel` lists independent tasks. A `session_delegation` points to an ordinary Session, not a `child_agent` with inherited access. Several tasks can address different Turns there. Show direct edges on the current page, not a recursive inventory.

## Decisions

- In `ManagedSessionsPage` scope task reads to the source Workspace and task grant. In the panel group by target Workspace and Session; keep task ID, target Turn, state, cancellation and detail selection per task. Keep incomplete targets separate.
- Use a bounded `listSessions` snapshot (first 50 unarchived rows) when destinations appear or change and on manual refresh, not one request per task. Avoid stale sidebar merges. Abort and discard responses across owners and refreshes. In host-only mode, on errors or without an exact authorized match, show task facts only; never probe target details. Navigation opens the Session, not a specific Turn.
- In `useManagedTasks`, continue detail and event reads only for a known selection during transient list failures. Keep the warning, event cursor and terminal state; clear selection and cached data on denial or identity mismatch. Hide destination context on read errors. Reuse existing navigation and URL restoration without changing workspace tool permissions or team sharing.
- Pause task reads and hide details while the source Session reloads. Resume from the event checkpoint only for the same authorized owner. For browser reloads, keep only the source identity, selected task ID and list pagination cursors in tab storage. Recheck the Session grant and the saved page before fetching detail and events afresh. Closing the panel or returning to the list clears the saved selection.
- Show only relative directory and matching ready worktree branch as Session context. Task completion, current HEAD, base commit and active Turn cannot establish delivery. No Java or protocol changes.

## Validation and open question

Verify two Turns in one group, missing or revoked access, late responses, workspace changes and exact navigation. Run focused tests and Chromium at 390 and 1280 px. Targets beyond the snapshot remain unavailable. A4 must define trusted per-Turn delivery evidence; until then show unknown.
