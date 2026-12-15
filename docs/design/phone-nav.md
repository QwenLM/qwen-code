# Phone drawer navigation

[English](phone-nav.md) | [简体中文](phone-nav.zh-CN.md)

## Problem and scope

The rail takes 56 CSS pixels from the session list. A 390px touch host leaves about 252px after drawer padding. Keep the docked sidebar, plain layout and daemon unchanged.

## Design

In `WebShellSidebar`, use the host width (viewport fallback). For open rail drawers up to 480px, put a menu button in the existing header. Above 480px the touch drawer already leaves over 320px for sessions. Keep search and new task directly accessible. Use the section header for Live and Channels. Keep the rail when a host removes the header rather than add a row.

Use a non-modal `Drawer` for labeled navigation so the scroll lock does not block portaled update instructions. Reuse rail entries, status, settings and footer controls. Close on navigation or layout change. Do not change stored width on resize.

The flat sheet makes users scroll past unrelated actions. Use a grid icon to distinguish the module switcher from the sidebar toggle. Group work and integrations in `SidebarRail`, with thin separators and no additional titles. Fit two buttons across when both labels fit. Allow full rows for long labels and small widths. Move the existing theme toggle to the sheet header and show the version beside Settings. `SidebarFooter` still owns updates and shows the version if Settings is absent. Preserve host visibility, badges and touch targets of at least 44px.

A fixed 156px minimum forces even short labels onto separate rows at 320px. Size each button to at least half the available row after the gap. On phones, show the PR watch count only in the badge. Keep the state and count in the accessible name.

Wrap each pair independently in four groups: work (Home / Session Overview, Goals / Artifacts), automation (Scheduled Tasks / PR watches), integrations (Channels / Channel events, Live / Plugins) and system (Local files / Use this computer, Daemon status / Settings). If a label is too wide, stack the pair. If one entry is hidden, its partner takes the full row. Keep other entries on separate rows in their group.

## Acceptance

At 320px, check that short Chinese labels share a row and long English labels can use a full row without clipping.

At 390px recover 56px without an extra row. Check dismissal, custom actions, and switching to a wide host with the sheet open. Verify the wide rail remains accessible. No open questions.
