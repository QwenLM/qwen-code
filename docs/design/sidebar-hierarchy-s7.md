# Desktop sidebar hierarchy (S7)

[English](sidebar-hierarchy-s7.md) | [简体中文](sidebar-hierarchy-s7.zh-CN.md)

## Problem and scope

Hover and current sessions share the accent background. Repeated pills and 12px below expanded workspaces compete with selection. Keep status dots, title geometry, row heights, the attention queue and mobile unchanged.

## Design

In `WebShellSidebar.module.css`, scope overrides to desktop. Mix equal parts sidebar background and accent for ordinary hover, keeping an opaque surface during reordering. Exclude current, keyboard focus and checked rows. Share a desktop margin of 6px with `WorkspaceSection.module.css` so primary and secondary workspace bodies shrink equally without changing list gaps. Both default to 12px outside desktop. Halve approval and input pill fill and inset stroke from 8%/20% to 4%/10%, mixing 80% semantic color with 20% sidebar foreground for at least 4.5:1 text contrast on normal, hovered and selected surfaces in both default themes. Leave Recent’s plain labels unchanged. No component or state changes.

## Risks and acceptance

Shared selectors can affect touch or override stronger states. Add a separate `WebShellSidebar.hierarchy-s7.css.test.ts` and compare Chromium screenshots and computed styles in light and dark themes. Require distinct hover, unchanged selection, focus ring and checked background, 6px less between expanded groups, legible labels and unchanged phone layout. Custom themes may have different contrast. No open questions.
