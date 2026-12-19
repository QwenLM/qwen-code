# Compact session header

[English](mobile-session-watch-header.md) | [简体中文](mobile-session-watch-header.zh-CN.md)

## Problem and scope

The compact PR button stacks two icons, a dot and 9px text in 34×30px. Secondary actions compete with the session title. Keep one row without changing wide layouts, custom headers or Watch and Fix logic.

## Design

In `SessionPrHeaderStatus.module.css`, place PR and Watch icons side by side. Keep the attention dot, human request count, accessible name and tap for details. In `ChatContextHeader`, use the existing compact action menu for environment, scheduled tasks and mobile access. Keep the activity dot on the trigger and task details in the menu. Move artifacts there when the header is too narrow. Keep PR directly accessible and omit a duplicate new-session button from the session header so the title keeps full room (new sessions start from the sidebar drawer's 44px button). Collapse empty `.location` wrappers (`display: none`) so single-host headers do not reserve blank margin. Preserve the QR popover lifetime while switching surfaces.

## Acceptance

Check touch widths 320, 375, 390 and 430px and desktop at 1280px. Verify 44px primary touch targets, a readable title, no overflow or extra row, RTL, failed refresh, human count, and access to folded actions. Verify widening restores direct actions.
