# PR signals in compact desktop session rows

[English](sidebar-pr-signals.md) | [简体中文](sidebar-pr-signals.zh-CN.md)

## Problem

With PR #23377, one failed check and a request for changes, the two-line fallback at 360px takes 60px of height. At 366px the row goes inline, but adding a conflict, 12 unresolved threads and a new comment leaves just 1px for the RTL title. Long counts can overflow even the second line at 260px.

## Design

Use the existing `compact-pr-row` container. Reserve 48px for the title, 26px for the menu and 8px for spacing. The marker group shares the remainder according to actual label widths. Move it below the title at 229px or less, except a lone PR fits inline from 205px. At 244px or less, omit only the ordinary open glyph for an explicitly open, non-draft PR with signals. Let the signal group wrap below the number and between signals, keeping each count with its icon and the same accessible trigger.

## Acceptance

Check 260, 300, 360, 420 and 520px in Chromium, both directions. The two-signal badge should release at least 12px at medium widths. Verify number, signal hit targets and accessible name without hover; compare wide, mobile, detailed and no-PR controls. The narrowest layout requires the row's second line.
