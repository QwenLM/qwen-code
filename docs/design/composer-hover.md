# Desktop composer picker preview

[English](composer-hover.md) | [简体中文](composer-hover.zh-CN.md)

## Problem and scope

Repeated model and effort adjustments require opening the model picker each time. Reuse the existing Web Shell model popover and side hover card without new settings, layout changes, protocol changes, or mobile sheet changes.

## Design

ChatEditor and use-composer-hover manage one transient preview for the desktop model trigger. A desktop mouse dwell of 180 ms opens the model popover from current data. Leaving the trigger, popover, and side `ModelHoverCard` starts a 300 ms grace period. Returning to either surface cancels dismissal. Keep explicit menus independent of hover. Clicking a preview trigger pins the popover rather than toggling it closed; interacting inside either the list or the side `ModelHoverCard` also keeps it open for adjustment. Only explicit model opening requests a catalog refresh. Suppress automatic focus changes on preview open and dismissal. Escape cancels pending work. Reveal an offscreen checked model within the desktop list once per opening, not during search or later manual scrolling.

## Acceptance and risks

Test short passes, crossing the portal gap into the list and side hover card, keyboard dismissal, focus, selection, effort updates without reloads, refresh count, and a long list in Chromium. Verify the touch sheet still requires activation. Delayed callbacks must not reopen a dismissed or unavailable control. No open questions.
