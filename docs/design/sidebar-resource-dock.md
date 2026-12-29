# Desktop sidebar resources and settings

[English](sidebar-resource-dock.md) | [简体中文](sidebar-resource-dock.zh-CN.md)

## Problem and scope

Three abbreviated meters crowd the collapsed rail. Expanded readings look like cards and Settings requires opening More. Keep mobile navigation, branding, session rows and telemetry unchanged.

## Design

In `DaemonResourcePills`, use a single activity icon for pinned rail readings. The rail hint summarizes available values; a click or keyboard activation opens a shared Popover with the existing inspection targets. Show a dot for elevated or worse pressure. Keep independent alerts when readings are off. In `DaemonResourcePills.module.css`, remove normal card borders and mute the fills only in the desktop dock and its popover. `SidebarRail` reuses the existing Settings visibility and handler for a direct gear without removing More or host actions.

## Acceptance

Check both layouts, keyboard dismissal, short windows, inspection routing and hidden Settings. Confirm warning access with readings off and no duplicate phone controls. No open questions.
