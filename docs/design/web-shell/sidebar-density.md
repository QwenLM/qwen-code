# Session list density

[English](sidebar-density.md) | [简体中文](sidebar-density.zh-CN.md)

## Problem and scope

PR badges and status labels compete with desktop session titles. Touch rows already move some badges below the title. Keep this compact layout by default. Change only the daemon sidebar list, not search results, archived rows, selection mode, or the protocol.

## Design

Use the existing `SessionSortMenu` to select compact or detailed rows. Store the preference in the browser. Reset restores compact. Invalid or unavailable storage must not block switching.

In `WebShellSidebar` and `SessionRowMeta`, keep the title, status and actions on the first line. Use a single metadata line for attention, PR, task markers, worktree or branch, and relative activity time (`updatedAt`, then `createdAt`). Truncate the branch first. Keep sorting independent of time display.

Separate adjacent detailed rows with a 1 px line at 10% foreground opacity, from the title edge to 8 px before the trailing edge. Do not add height, cross group boundaries, or draw next to a selected or hovered row.

## Acceptance

Check both layouts on desktop and touch. Target 48 px and 56 px respectively for detailed rows. Preserve touch targets and prevent a third line. Check long titles, state changes, reload, reset, and unchanged session order.
