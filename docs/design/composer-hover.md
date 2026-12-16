# Desktop composer picker previews

[English](composer-hover.md) | [简体中文](composer-hover.zh-CN.md)

## Problem and scope

Repeated model and effort changes require opening a picker each time. Reuse the existing Web Shell popovers without new settings, layout, protocol or mobile sheet changes.

## Design

ChatEditor and use-composer-hover share one transient preview per composer. A desktop mouse dwell of 180 ms opens the corresponding picker from current data. Leaving the trigger and portal starts a 300 ms grace period. Returning cancels dismissal; dwelling on the sibling replaces the preview. Keep explicit menus independent of hover. Clicking a preview trigger pins it rather than toggling it closed; interacting inside also keeps it open for adjustment. Only explicit model opening requests a catalog refresh. Suppress automatic focus changes on preview open and dismissal. Escape cancels pending work. Reveal an offscreen checked model within the desktop list once per opening, not during search or later manual scrolling.

## Acceptance and risks

Test short passes, crossing the portal gap, keyboard dismissal, focus, selection, refresh count and a long list in Chromium. Verify the touch sheet still requires activation. Delayed callbacks must not reopen a dismissed or unavailable control. No open questions.
