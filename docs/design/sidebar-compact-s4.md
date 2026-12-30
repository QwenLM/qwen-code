# Desktop sidebar: full-height list and resource access

[English](sidebar-compact-s4.md) | [简体中文](sidebar-compact-s4.zh-CN.md)

## Problem

The expanded desktop footer reserves a row across both columns even with readings off. Collapsing moves Settings and More. Disabling pinned readings also removes the Activity shortcut.

## Design

- `WebShellSidebar` reuses `SidebarRail`'s vertical Activity, Settings and horizontal three-dot More controls in both desktop states; More appears only when it has content and its duplicate Settings entry is removed by [sidebar-settings-s71](sidebar-settings-s71.md). Version stays in More. Keep mobile drawers, explicit host footer content, permission gates, and session rows unchanged.
- In the default desktop grid, the list spans both rows. `WebShellSidebar.module.css` reserves no bottom space unless `SidebarHealthStrips` has content. At normal text sizes, pinned readings take one 28–32 px line only with data and `ui.sidebar.showResourceStrip`; care mode keeps its larger minimum targets. No new setting or polling.
- With data and host permission for `daemonStatus`, the desktop rail's `DaemonResourcePills` provides a summary on hover/focus and details on activation without requiring pinned readings. On desktop rails where Activity is available, Activity carries the single non-normal pressure dot (yellow/red), including when an explicit host footer is expanded; normal state has no healthy dot in the default compact layout and keeps the existing dock dot when an explicit host footer is expanded. Pinned reading pills keep their own warning colors. Mobile drawers keep their existing status indicators and warnings. The default More button has no healthy dot and shows red only when `connection.status === 'disconnected'`. Keep separate alerts, overflow navigation and keyboard access at short heights.
- In the default compact desktop layout, pinned readings live only in the session column's bottom line. Explicit host footer content and the mobile drawer keep their existing waterline placement. The collapsed home-preview popover intentionally no longer repeats pinned readings; alerts remain there and Activity still exposes the summary and details. The readings line reuses `data-web-shell-unified-footer` so existing compact pill and care-mode rules apply; it is not a host footer API.

## Acceptance

Measure the actual scrollport before/after at the same viewport with both settings. Check focus, detail navigation, version, collapse, host overrides, phone, care mode and large fonts. No open questions.
