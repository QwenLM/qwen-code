# PR signals in compact desktop session rows

[English](sidebar-pr-signals.md) | [简体中文](sidebar-pr-signals.zh-CN.md)

## Problem

With PR #23377, one failed check and a request for changes, the two-line fallback at a 360px sidebar takes 60px of height. At a 366px sidebar the row goes inline, but adding a conflict, 12 unresolved threads and a new comment leaves just 1px for the RTL title. At a 260px sidebar, long counts can overflow even the second line.

## Design

Use the existing `compact-pr-row` container. Reserve 48px for the title, row spacing, the action width, and actual in-flow siblings: compact tree toggle (widening for collapsed child status), status slot, and meta icons or status badges. The reservation follows the shared text-size token so localized status pills and font scaling stay covered, and the title keeps a 48px floor; if a pill and the title still cannot share a line, the row wraps instead of shrinking the title. The marker group shares the remainder according to actual label widths. When the marker group would otherwise squeeze the title below 48px, move it below the title; this happens at 229px or less for a plain row and earlier for rows with those wider controls. A lone PR without background keeps the 205px inline exception only when no wider in-flow controls are present. At a container width of 244px or less, omit only the ordinary open glyph for an explicitly open, non-draft PR with signals. Let the signal group wrap below the number and between signals, keeping each count with its icon and the same accessible trigger.

## Acceptance

Check 260, 300, 360, 420 and 520px in Chromium, both directions. The two-signal badge should release at least 12px at medium widths. Verify number, signal hit targets and accessible name without hover; compare wide, mobile, detailed and no-PR controls. The narrowest layout requires the row's second line.
