# Desktop sidebar hierarchy (S7)

[English](sidebar-hierarchy-s7.md) | [简体中文](sidebar-hierarchy-s7.zh-CN.md)

## Problem and scope

Hover and current sessions share the accent background. Repeated pills and 12px below expanded workspaces compete with selection. Keep status dots, title geometry, row heights, the attention queue and mobile unchanged.

## Design

In `WebShellSidebar.module.css`, scope overrides to desktop surfaces, including the portaled collapsed-session switcher popover; gate the switcher overrides to fine-pointer media so coarse-pointer switchers keep touch styling. Mix equal parts accent and the current row surface for ordinary hover, keeping an opaque surface during reordering. Exclude current, keyboard focus, pressed rows and checked rows. Share a desktop margin of 6px with `WorkspaceSection.module.css` so primary and secondary workspace bodies shrink equally without changing list gaps. Both default to 12px outside desktop. Halve approval and input pill fill and inset stroke from 8%/20% to 4%/10%, mixing 70% semantic color with 30% sidebar foreground for at least 4.5:1 text contrast on normal, hovered and selected surfaces in both default themes and built-in light accent presets; keep the desktop question override after the shared desktop pill rule and both after their base rules. Keep Recent’s plain labels without fill or stroke while mixing 72% semantic color with 28% sidebar foreground. The collapsed switcher keeps its pill treatment. No component or state changes.

## Risks and acceptance

Shared selectors can affect touch or override stronger states. Add a separate `WebShellSidebar.hierarchy-s7.css.test.ts` pinning the desktop scopes, pressed-state exclusion and pill cascade order, and compare Chromium screenshots and computed styles in light and dark themes, including the collapsed switcher popover. Require distinct hover, unchanged selection, focus ring and checked background, 6px less between expanded groups, legible labels and unchanged phone layout. Custom themes may have different contrast. No open questions.
