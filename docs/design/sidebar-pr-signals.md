# PR signals in compact desktop session rows

[English](sidebar-pr-signals.md) | [简体中文](sidebar-pr-signals.zh-CN.md)

## Problem

With PR #23377, one failed check and a request for changes, the two-line fallback at a 360px sidebar takes 60px of height. At a 366px sidebar the row goes inline, but adding a conflict, 12 unresolved threads and a new comment leaves just 1px for the RTL title. At a 260px sidebar, long counts can overflow even the second line.

## Design

Use the existing `compact-pr-row` container. Each compact PR row measures its actual title reserve (48px), action slot, in-flow tree toggle and status slot, meta slot, and marker cluster, then switches the marker cluster between inline and wrapped modes; localized status pills and font scaling are measured rather than estimated, and the title keeps its 48px floor. When the marker cluster wraps, it moves below the title; a lone PR can stay inline when it fits, while rows with wider in-flow controls wrap as measured. At a container width of 244px or less, omit only the ordinary open glyph for an explicitly open, non-draft PR with signals. Let the signal group wrap below the number and between signals inside the compact badge, keeping each count with its icon and the same accessible trigger. In a narrow row, a localized meta status pill wraps inside the meta slot instead of pushing the menu outside the sidebar.

## Acceptance

Check 260, 300, 360, 420 and 520px in Chromium, both directions. The two-signal badge should release at least 12px at medium widths. Verify number, signal hit targets and accessible name without hover, including tree rows with collapsed child status and localized labels; compare wide, mobile, detailed and no-PR controls. The narrowest layout requires the row's second line.
