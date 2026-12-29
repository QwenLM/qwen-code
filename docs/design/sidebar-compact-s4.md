# Desktop sidebar: full-height list and resource access

[English](sidebar-compact-s4.md) | [简体中文](sidebar-compact-s4.zh-CN.md)

## Problem

The expanded desktop footer reserves a row across both columns even with readings off. Collapsing moves Settings and More. Disabling pinned readings also removes the Activity shortcut.

## Design

- `WebShellSidebar` reuses `SidebarRail`'s vertical Activity, Settings and brand More controls in both desktop states. Version stays in More. Keep mobile drawers, explicit host footer content, permission gates, and session rows unchanged.
- In the default desktop grid, the list spans both rows. `WebShellSidebar.module.css` reserves no bottom space unless `SidebarHealthStrips` has content. Normal pinned readings take one 28–32 px line only with data and `ui.sidebar.showResourceStrip`. No new setting or polling.
- With data and host permission for `daemonStatus`, `DaemonResourcePills` always provides a summary on hover/focus and details on activation. One pressure dot moves from the brand to Activity under pressure; it is not connection state. Keep separate alerts, overflow navigation and keyboard access at short heights.

## Acceptance

Measure the actual scrollport before/after at the same viewport with both settings. Check focus, detail navigation, version, collapse, host overrides, phone, care mode and large fonts. No open questions.
