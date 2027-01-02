# Daemon tool details (E1)

[English](web-shell-tool-details-drawer.md) | [简体中文](web-shell-tool-details-drawer.zh-CN.md)

## Problem and scope

A long inline expansion displaces the conversation. Trajectory already locates calls, but opening it just to inspect one result changes context. Add a secondary action to ordinary interactive Daemon calls. Do not change summaries, adapters, Shell output, approval flows, Agent or Monitor actions, Managed loading or exports.

## Design

The main chat in `LiveTranscriptSections.tsx` opts in through a separate context alongside `ToolDetailsContext` (the latter can fetch missing Managed fields). `ToolGroup` exposes a sibling button beside the trajectory action, not inside the expansion button. Bind the surface to the mounted row and workspace/session identity so updates follow the call and stale content cannot survive navigation. Losing the row also dismisses details.

`ToolDetailsDrawer` uses the shared portal-aware Drawer as a right sidebar or a narrow bottom sheet. Reuse existing display components for available input and result, never serialize the entire call or fetch missing fields. Show call metadata even for empty results. Hand off to the existing trajectory callback with the same call and record IDs; omit it when unavailable.

## Acceptance and risks

Check keyboard opening, top-layer Escape, composition, focus return and trajectory handoff. Test scope changes with identical IDs, missing data, cancellation and special rows. Inspect desktop and phone layouts with long content; opening details must neither toggle inline state nor request raw data. No open questions.
