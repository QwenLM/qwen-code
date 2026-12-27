# Empty sessions in the sidebar

[English](sidebar-empty-state.md) | [简体中文](sidebar-empty-state.zh-CN.md)

## Problem

In a new workspace, the project and Recent both show “No sessions.” The project describes one workspace. Recent aggregates independent sources. Either section can collapse.

## Decision and scope

Keep the project message. In `RecentSessions.tsx`, replace the empty row with a `0` beside the expanded heading. Reuse `projectsHeaderCount` and the localized `sidebar.noSessions` for assistive technology. This saves a row and keeps the state clear when projects are collapsed. Do not count nonempty results: the catalog can be partial.

Keep the existing loading and failure guards. Do not change fetching, search, workspace selection, standalone lists, new session actions or the welcome page. No open questions.

## Acceptance

In `RecentSessions.test.tsx`, check the empty, collapsed, loading, failed and populated states. Only a successful empty expanded list shows zero. Compare fresh `qwen serve` screenshots in desktop, tablet and phone WebKit viewports. Expect one visible empty message, a working Recent toggle and an available new session action.
