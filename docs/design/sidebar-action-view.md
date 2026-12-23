# Sidebar session action view

[English](sidebar-action-view.md) | [简体中文](sidebar-action-view.zh-CN.md)

## Gap and scope

The workspace tree helps locate known sessions but hides work across collapsed branches. S2 supplies a standalone switch and flat queue, not a second inbox. No sidebar wiring, polling, classification or new API in this slice.

## Contract

- In `WebShellSidebar`, later wrap only the regular daemon tree inside `SidebarSessionSurface`, preserving search, activity and external navigation. Pass `workspaceOrderScope` to `useSessionActionView`. Store only a validated filter per daemon; default to All. Storage failure must not block switching.
- Gate `useSessionActionCatalog` and `buildSessionActionQueue` on `enabled` and surface visibility. All with the menu closed must not scan. The host supplies a current-daemon, deduplicated snapshot and maps row selection to `handleLoadSession` with workspace identity.
- `SessionActionQueue` renders children only for All. A status filter matches one of three exclusive states. A reason filter matches any reason **within Needs me** so busy or waiting sessions never appear as requests to act. Count each row once per category. Sort by ascending primary priority, preserving input order on ties. Show the primary reason first, all other reasons, PR references when present, workspace and session.
- Only complete results show definitive counts or an empty state. Keep known rows during loading, partial coverage or failure; label incomplete results in the menu and list. Use the shared dropdown and native buttons, with six locales in `client/i18n`.

## Acceptance and follow-up

Exercise switching, scope changes, incomplete snapshots, overlapping reasons, keyboard and touch at narrow widths. Confirm that All restores the original tree. Integration must verify catalog cancellation, coverage mapping and real cross-workspace navigation; the standalone tests cannot prove those paths.
