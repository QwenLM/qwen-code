# Sidebar session flow

[English](./sidebar-session-flow.md) | [简体中文](./sidebar-session-flow.zh-CN.md)

## Problem and scope

Background updates displace recent work. Collapsed families hide blockers and row metadata competes with titles. Improve the Web Shell sidebar without changing daemon protocols, permissions, session lifecycle or user-selected sorting.

## Design

- S1: Separate up to 6 foreground visits from Recent activity in `components/sidebar`. Key visits by daemon, workspace and session; background updates must not promote rows. Keep a single Recent section below the workspace list. Switch between Resume and Recent activity in place so opening a session never pushes projects down. Visits live in sidebar memory only: reloading the page starts a fresh list without storing workspace paths.
  - When there are no visits to show, omit only rows already shown in expanded projects. Do not announce an empty catalog merely because every row is already visible. Collapsed groups and rows behind Show more stay reachable. A failed or partial read cannot disprove a visit; retain it only in Resume until an authoritative result arrives. Respect deletion, archive and trust changes even during an outage.
- S2: Above the workspace list, show actionable sessions across workspaces using existing attention data and navigation. Hide empty groups; ordinary unread and running states are not requests. Do not infer permission to respond.
- S3: In `SessionTreeControls`, summarize known children of collapsed parents, prioritizing blockers. Idle is not evidence of success.
- S4: In `SessionRowMeta`, prefer a single high-priority secondary cue in compact rows. Keep details and controls accessible.
- S5: In `WebShellSidebar`, protect the reading position during background changes without overriding intentional scrolling, search, sorting or drag.

## Acceptance and risks

Verify repeated switches under background activity, duplicate IDs across workspaces, resolved requests, partial trees, keyboard and touch access and scroll stability. Compare light, dark and narrow Chromium views. Catalogs can be partial: never invent totals or expose inaccessible rows. No automatic prompt, archive or workspace mutation. No open protocol decisions.
