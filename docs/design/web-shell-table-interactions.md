# Markdown table interaction costs

[English](web-shell-table-interactions.md) | [简体中文](web-shell-table-interactions.zh-CN.md)

## Scope

In `EnhancedMarkdownTable.tsx`, #22775 already coalesces selection updates and flushes the last target. Width changes still update table state each frame. Searching repeats column filters and sorting parses both cells per comparison. Measure these paths before changing them; leave parsing limits, row rendering, scrolling and virtualization alone.

## Approach

Keep logical selection and the complete sorted `visibleRows`. A 12-step resize took 639 ms of Chromium task time at 500 rows. Preview widths in the column group, committing on release or interruption and on the first move that requires filler cells. Keep adaptive layout, bounds and keyboard behavior. Separate column filtering from search. For 500 shuffled labels, 3,822 comparisons parsed 7,644 values; parse once per row per sort and reuse a numeric, base-sensitive collator in `table-value-format.ts`. No persistent cell cache.

## Acceptance

Compare 10, 100 and 500 rows × 10 columns in desktop Chromium and iPad/iPhone WebKit. Require less repeated work without losing the final width, cross-screen selection, copy, touch, stable order or search matches. Check frame timing and screenshots. Open question: which costs dominate without changing the body?
