# Sidebar session flow

[English](./sidebar-session-flow.md) | [简体中文](./sidebar-session-flow.zh-CN.md)

## Problem and scope

Background updates displace recent work. Collapsed families hide blockers and row metadata competes with titles. Improve the Web Shell sidebar without changing daemon protocols, permissions, session lifecycle or user-selected sorting.

## Design

- S1: In Display options, `SessionSortMenu` and `SessionSortSheet` offer Workspace (default), Recently visited and Recent activity. The latter two replace the workspace and standalone lists. In Workspace, keep a supplemental Recent activity section below the groups **only** for sessions not already shown, such as those behind collapsed projects or Show more. When none remain, omit the entire section, including its heading. Opening a session never switches views. Keep workspace filters, grouping and sort preferences separate. Highlight the current row in place. Show pinned sessions once, only when populated. Keep named workspaces accessible even when empty.
  - `RecentSessions` uses the existing catalog and standalone actions. Recently visited orders up to 6 foreground visits by daemon, workspace and session; background updates must not promote rows. Recent activity follows activity time, not visit order. Keep visits in memory, not in browser storage. A partial or failed read cannot disprove a known visit. Respect deletion, archive and trust changes even during an outage.
- S2: Merge approval, input and interrupted sessions into the existing `SessionActionQueue` (Needs me). Keep PR/CI rules, shared navigation and inline status markers. Count each session once. Use loaded summaries for the default hint, only claim exact totals after a complete scan and do not start a scan for the badge. No separate attention list. Ordinary unread and running states are not requests. Do not infer permission to respond.
- S3: In `SessionTreeControls`, summarize known children of collapsed parents, prioritizing blockers. Idle is not evidence of success.
- S4: In `SessionRowMeta`, prefer a single high-priority secondary cue in compact rows. Keep details and controls accessible.
- S5: In `WebShellSidebar`, protect the reading position during background changes without overriding intentional scrolling, search, sorting or drag.

## Acceptance and risks

Verify repeated switches under background activity, duplicate IDs across workspaces, resolved requests, partial trees, keyboard and touch access and scroll stability. Compare light, dark and narrow Chromium views. Catalogs can be partial: never invent totals or expose inaccessible rows. No automatic prompt, archive or workspace mutation. No open protocol decisions.
