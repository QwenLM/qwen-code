# Web Shell: retry the active side task list

[English](web-shell-side-task-list-retry.md) | [简体中文](web-shell-side-task-list-retry.zh-CN.md)

## Problem and scope

`App.tsx` marks a failed active query as loaded. With no cached or archived tasks, `ArtifactPanel.tsx` then offers direct creation as if the list were empty. Only active catalog loading and the entry and menu error UI change. Rows, tabs, creation, first send, references, archive requests and daemon APIs stay unchanged.

## Decisions

Keep a failure flag alongside the current parent's items. Preserve both while refreshing; a successful merge replaces the flag and reconciles optimistic items. Reuse cancellation and generation checks to ignore stale results. Reset on logical session changes.

Keep the menu reachable on failure. Use localized entry text and a separate active retry item above the rows. Opening a failed menu must not start another request. Retry uses the existing refresh trigger, keeps the menu open and is disabled while pending or paused for overload. Archive recovery remains independent. Cached tasks may be stale, so keep the warning visible until success.

## Acceptance and verification

Use focused tests and browser fault injection. An initial failure must not create a task. Repeated retry input issues one active query. A failed refresh preserves tasks. Success clears the warning, with direct creation available again for confirmed empty lists. Check simultaneous archive errors, overload, parent switches and late responses.

## Open questions

None.
