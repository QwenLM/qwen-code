# Current parent sub-session overview

[English](parent-sub-session-overview.md) | [简体中文](parent-sub-session-overview.zh-CN.md)

## Problem and scope

The composer fleet popover lists launches but cannot search 68 children. The global overview mixes parents and bounds discovery. B1 adds an optional local entry without changing the environment panel, managed host, daemon, acknowledgement or batch delivery (B4).

## Design

`ComposerTaskChips` asks `App` to open a dialog over the mounted conversation. Back or Escape restores chip focus without replacing history or drafts. Close on owner change. `SessionOverviewPanel` supplies its existing catalog, action guards and search input to `SubSessionsOverview` without exposing global navigation.

Use the connected workspace and parent ID together. Consume the fleet's owner-checked launch snapshot rather than rediscovering parents by bare ID. Restrict rows before search, counts and selection; catalog metadata enriches tasks but cannot add unrelated launches. Keep foreign and remote targets subject to the workspace lock. Refresh through the existing fleet hook. This view intentionally cannot recover launches absent from the fleet.

Open ordinary children in the side panel. For a removed worktree, disable the title and replace the panel shortcut with an explicit action that restores the snapshot and switches the main conversation. Show an inline notice when restoration is unavailable. The dialog has no model controls, so skip the global overview's per-session model queries.

## Acceptance and open questions

Verify 68 launches, search, status filters, actions, same-ID isolation, mobile layout, return, global overview and daemon-free managed-host imports. No open questions.
