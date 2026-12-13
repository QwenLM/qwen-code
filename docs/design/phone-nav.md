# Phone drawer navigation

[English](phone-nav.md) | [简体中文](phone-nav.zh-CN.md)

## Problem and scope

The rail takes 56 CSS pixels from the session list. A 390px touch host leaves about 252px after drawer padding. Keep the docked sidebar, plain layout and daemon unchanged.

## Design

In `WebShellSidebar`, use the host width (viewport fallback). For open rail drawers up to 480px, put a menu button in the existing header. Above 480px the touch drawer already leaves over 320px for sessions. Keep search and new task directly accessible. Use the section header for Live and Channels. Keep the rail when a host removes the header rather than add a row.

Use a non-modal `Drawer` for labeled navigation so the scroll lock does not block portaled update instructions. Reuse rail entries, status, settings and footer controls. Close on navigation or layout change. Do not change stored width on resize.

## Acceptance

At 390px recover 56px without an extra row. Check dismissal, custom actions, and switching to a wide host with the sheet open. Verify the wide rail remains accessible. No open questions.
