# Chat table row window

[English](table-row-window.md) | [简体中文](table-row-window.zh-CN.md)

## Problem and scope

`EnhancedMarkdownTable.tsx` mounts every sorted row, up to 500 × 50. Limit DOM work, not parsing, column sizing, filtering or selection. Keep the full `visibleRows` for copy, statistics and export. Do not change fallback thresholds or transcript rendering.

## Design

For at least 100 matching rows, reuse TanStack Virtual on the existing scroller. Keep the native table, sticky header and frozen columns. Measure variable heights and expanded details; reserve skipped space with hidden rows. Preserve logical cell coordinates and expose absolute accessible row positions including header and details. Scroll to unmounted targets before aligning cells. Small results render in full.

Reply text and selection Markdown use `selectionClipboard.ts`. For a selected spacer, render only its missing rows in a detached portal using the same React context, current sorted results and ordered columns. Clone them with the existing rich-text rules, then release the portal. Mounted boundary cells still use the original Range. Whole-reply Markdown continues to use the source.

During a drag, keep the origin row mounted. Intercept native copy only for selections crossing a gap within the shell. File previews keep all rows for DOM-based annotations. For conversation search and quote jumps, resolve ambiguous occurrences against the logical row text before revealing the target. Retry with the existing cancellation guards.

## Risks and acceptance

Estimates can shift as rows wrap. Browser find and assistive technology cannot inspect unmounted DOM; table search must still find all data. Check both ends, resizing, details, keyboard navigation, touch, sorting and cross-window copy. Compare mounted cells and render and scroll wall times for 10/100/500 × 10 on desktop Chromium and tablet/phone WebKit. Require fewer mounted cells for large fixtures and unchanged small tables. No open threshold changes.
