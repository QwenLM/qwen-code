# Desktop sidebar resources and settings

[English](sidebar-resource-dock.md) | [简体中文](sidebar-resource-dock.zh-CN.md)

## Problem and scope

Three abbreviated meters crowd the collapsed rail. Expanded readings look like cards and Settings requires opening More. Keep mobile navigation, branding, session rows and telemetry unchanged.

## Design

In `DaemonResourcePills`, use a single activity icon for pinned rail readings. The rail hint summarizes available values; a click or keyboard activation opens a shared Popover with the existing inspection targets. When the trigger reports elevated, warning or critical pressure (including `overloadPaused` critical state) it carries the single rail status dot and suppresses the footer status ring; in the normal state the footer ring remains the single healthy indicator. The trigger's accessible name is prefixed with its group label, names the pressure level (or overload state) and carries the readings, distinct from the alert strip. Keep independent alerts when readings are off. In `DaemonResourcePills.module.css`, remove normal card borders and mute the fills only in the desktop dock and its popover. `SidebarRail` reuses the existing Settings visibility and handler for a direct gear alongside More and host actions. The duplicate Settings entry in More was later removed by [sidebar-settings-s71](sidebar-settings-s71.md), which supersedes that part of this design: the gear is the sole rail Settings entry and More hides when it has no other content. This deliberately trades the collapsed rail's at-a-glance numbers for density, an exception to the default desktop summary rule: normal readings stay in the hover/focus hint and details popover, while pressure stays visible as a dot; expanded and non-dock readings remain visible. In short rails, warnings keep priority in view and controls below the fold remain reachable by scrolling the rail. The Settings gear shares the collapsed headroom with the readings, so its height can offset the vertical savings of replacing the three pills.

## Acceptance

Check both layouts, keyboard dismissal, short windows, inspection routing and hidden Settings. Open details without showing a competing nav hint. Confirm warning access with readings off, one resource status dot, distinct accessible names and no duplicate phone controls. No open questions.
