# Mobile session rows

[English](iphone-sidebar-rows.md) | [简体中文](iphone-sidebar-rows.zh-CN.md)

## Problem and scope

In the Web Shell action-sheet sidebar, the background tag competes with titles, long worktree names can wrap metadata, and the child count looks like a primary action. Keep desktop presentation, row spacing, status precedence and data unchanged.

## Decisions

- In `WebShellSidebar`, use the existing terminal status icon with a full accessible label for background-only work. Keep an icon-only `SessionBackgroundTag` alongside concurrent work so the foreground indicator remains visible; on phones the concurrent spinner is then named only "Running" (retry and unread labels still win, mirroring the row-status label precedence) so the background state is not announced twice. The action sheet retains details.
- In `WebShellSidebar.module.css`, let worktree text yield to the PR badge on ordinary rows. Allow more space for exceptional states rather than clipping alerts.
- Remove the resting child toggle fill and outline without shrinking the hit area or losing status and interaction cues.

## Acceptance

Check touch widths 375, 390 and 430 px against desktop. Verify the two background states, approval precedence, two lines for ordinary detailed PR + long worktree rows, and unchanged toggle hit area. Use sidebar tests and browser measurements; desktop retains text tags.
