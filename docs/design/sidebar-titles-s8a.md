# Stable desktop session titles (S8a)

[English](sidebar-titles-s8a.md) | [简体中文](sidebar-titles-s8a.zh-CN.md)

## Problem and scope

The default desktop menu grows a 10px slot to 26px on hover or keyboard focus. A 219px title drops to 203px and starts scrolling. Similar titles lose their distinguishing suffix. Change only active-list title rendering and necessary row layout, not backgrounds, badges, group spacing, queues, archives or touch sheets.

## Design

In `sidebar-core/SessionRow.tsx`, split only bounded final tokens (a spaced middle dot and short tag, `#23104`, or `S4.6`). In `WebShellSidebar.module.css`, let the prefix shrink with CSS ellipsis while the suffix keeps its intrinsic width. Keep the original string in reading order, including whitespace. Use logical layout and isolate identifiers. Plain text truncates at the end. Opt desktop rows in from `WebShellSidebar.tsx` and `ManagedSessionNavigationRow.tsx` instead of measuring scroll on hover. Managed navigation can stay inline on phones. Keep its original focus measurement on coarse, non-hovering devices even without an action sheet. Also preserve scheduled run stamps (` · MM-DD HH:mm`). Keep separators in row direction and isolate the token. If even the suffix cannot fit, ellipsize it rather than hard-clipping. Keyboard focus on a desktop row reveals the existing details card without moving focus; search is unchanged. For selections within a split title, copy the DOM range as plain text to avoid the browser inserting a newline between flex items.

The default trigger and its hover area use the 6px title gap, the 10px metadata slot and 8px of trailing space. Running rows reveal actions only on slot hover, so the slot must cover the whole button. The Daemon sidebar and collapsed switcher provide that space, including for Managed groups rendered directly into them. Inside Managed's own scrolling navigation, even within a sidebar, unbadged single-trigger rows reserve the 8px internally. This shortens the resting title by 8px and keeps its width stable on hover and focus. Keep the button clear of the resize handle and preserve reservations next to interactive badges. Wider toolbars (Recent pin/archive/menu and custom actions) may shorten the prefix on reveal. They must leave the suffix clear and keep the controls reachable.

The most recent desktop row hover or keyboard focus cancels any pending reveal from another row. The details card measures buttons on both sides and leaves one pixel beyond the outermost button for the arrow, including when a button is flush with the row. Disable implicit width transitions so Radix can clamp the card immediately. Cards with an offset also skip the lateral entry slide on both sides so they stay clear of the button while fading and scaling in.

## Risks and acceptance

Check false positives, very narrow space, RTL and keyboard focus. Independent component tests cover tokens, full names and snippets. Compare light/dark Chromium screenshots and geometry before and after hover, Tab and menu open. Require unchanged default title width, visible suffixes, complete short labels, no automatic motion and unchanged mobile behavior. No open questions.
