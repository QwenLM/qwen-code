# Session list density

[English](sidebar-density.md) | [简体中文](sidebar-density.zh-CN.md)

## Problem and scope

PR badges and status labels compete with desktop session titles. Touch rows already move some badges below the title. Keep this compact layout by default. Change only the daemon sidebar list, not search results, archived rows, selection mode, or the protocol.

## Design

Use the existing `SessionSortMenu` to select compact or detailed rows. Store the preference in the browser. Reset restores compact. Invalid or unavailable storage must not block switching.

In `WebShellSidebar` and `SessionRowMeta`, keep the title, status and actions on the first line. Because PR and goal badges move to the second line, desktop detailed rows only reserve first-line hover action width for tree toggles. Other detailed rows use full title width at rest and narrow the title on hover to reveal inline actions, matching plain sidebar rows. Use a single metadata line for attention, PR, task markers, worktree or branch, and relative activity time (the active sort key's stamp, falling back to `updatedAt` then `createdAt`). Whenever any metadata shares the second line with the time, use `m`, `h` and `d` for relative time. Keep the localized text for tooltips and assistive technology. Leave standalone times, “just now” and dates unchanged. In detailed rows, let the branch badge use the remaining second-line space with no 140 px cap; compact two-line rows keep that cap so wrapped badges never create a third line. Truncate the branch before other fields when space runs out. Keep its suffix visible and retain a short prefix such as `feat/` when space permits. At 70 px or less for the branch badge, hide the decorative icon to make room for the suffix. Preserve the full name in the DOM and tooltip. Keep at least 6 px between the branch badge and the time so a filled badge never reads as colliding with the stamp. Measure that gap between visible ink, not element boxes: the second line's column gap is 3 px, and the stacked position pill is filled too, so it carries the same 3 px of trailing margin — 3 px of column gap plus that margin reads as 6 px against the zero-padding branch badge, and as 8 px against the PR number, which adds 2 px of inline padding. The displayed stamp follows the active sort; sort order never depends on the displayed label.

Group the two lines with closer spacing, regular-weight PR numbers and stronger light-theme metadata contrast. Align time to the start when it appears alone and to the end otherwise.

Separate adjacent detailed rows with a 1 px line at 10% foreground opacity. Start at the title edge and stop 8 px before the trailing edge on desktop or before the action column on touch. Do not add height, cross group boundaries, or draw next to a selected or hovered row.

## Acceptance

Check both layouts on desktop and touch. Target 48 px and 56 px respectively for detailed rows. Preserve touch targets and prevent a third line. Check long titles, state changes, reload, reset, and unchanged session order.
