# One persistent Web Shell rail action

[English](web-shell-rail-footer.md) | [简体中文](web-shell-rail-footer.zh-CN.md)

## Proposal

[Issue #22032](https://github.com/QwenLM/qwen-code/issues/22032) proposes `sidebar.footer.renderRail?: () => ReactNode`. In the existing layout, Home owns `render` and More hosts `customItems` in rail mode. An environment selector needs its own popover anchor and keyboard focus management. A placement flag on a structured item would still leave the shell in charge of the trigger.

## Rendering and layout

In WebShellSidebar.tsx, document the optional callback and pass one result to the selected Navigation component. Keep the Home renderer independent. In SidebarRail.tsx, place the action immediately before Collapse in a stable React position outside Home and More. Exclude buttons inside this slot from pointer and keyboard navigation hints so the shell does not overlay a host popover. Let SidebarNavigationSheet own it instead on phones. In single-column mode select `render ?? renderRail` before invoking it for primaryExtra. A supplied render returning null suppresses fallback. Never move DOM nodes, observe mutations or mount hidden copies.

Use one presence check for both railBaseFooterSlots and railFooterVisible. Null adds no wrapper or gap. The host can supply exactly one accessible 40px control. It adds a 6px gap when another footer control is present. When it is the only control, the footer uses the existing 16px section separation. Preserve the extra More reservation on first overflow. No arbitrary height measurement or changes to overflow item semantics.

## Acceptance

Update the Web Shell README and cover stable node, bounds, focus and pressed state through preview cycles, exact-fit overflow, the sole action, phone touch, single-column precedence and unchanged legacy behavior. Compare real desktop captures in both themes and inspect the phone sheet.
