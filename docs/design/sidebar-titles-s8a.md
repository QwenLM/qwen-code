# Stable desktop session titles (S8a)

[English](sidebar-titles-s8a.md) | [简体中文](sidebar-titles-s8a.zh-CN.md)

## Problem and scope

The default desktop menu grows a 10px slot to 26px on hover or keyboard focus. A 219px title drops to 203px and starts scrolling. Similar titles lose their distinguishing suffix. Change only active-list title rendering and necessary row layout, not backgrounds, badges, group spacing, queues, archives or touch sheets.

## Design

In `sidebar-core/SessionRow.tsx`, split only bounded final tokens (a spaced middle dot and short tag, `#23104`, or `S4.6`). In `WebShellSidebar.module.css`, let the prefix shrink with CSS ellipsis while the suffix keeps its intrinsic width. Keep the original string in reading order, including whitespace. Use logical layout and isolate identifiers. Plain text truncates at the end. Opt desktop rows in from `WebShellSidebar.tsx` and `ManagedSessionNavigationRow.tsx` instead of measuring scroll on hover. Managed navigation can stay inline on phones. Keep its original focus measurement on coarse, non-hovering devices even without an action sheet. Also preserve scheduled run stamps (` · MM-DD HH:mm`). Keep separators in row direction and isolate the token. If even the suffix cannot fit, ellipsize it rather than hard-clipping. Keyboard focus on a desktop row reveals the existing details card without moving focus; search is unchanged. For selections within a split title, copy the DOM range as plain text to avoid the browser inserting a newline between flex items.

Fit the default trigger into the existing title gap, empty meta slot and trailing gutter. Keep the same focusable button and avoid the resize handle. Preserve existing reservations next to interactive badges. Wider toolbars (Recent pin/archive/menu and custom actions) may shorten the prefix on reveal rather than permanently reserving space. They must not cover the suffix; prioritize reachable controls over prefix length when space runs out.

## Risks and acceptance

Check false positives, very narrow space, RTL and keyboard focus. Independent component tests cover tokens, full names and snippets. Compare light/dark Chromium screenshots and geometry before and after hover, Tab and menu open. Require unchanged default title width, visible suffixes, complete short labels, no automatic motion and unchanged mobile behavior. No open questions.
