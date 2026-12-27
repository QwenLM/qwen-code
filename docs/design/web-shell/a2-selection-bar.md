# A2: Local selection statistics

[English](a2-selection-bar.md) | [简体中文](a2-selection-bar.zh-CN.md)

## Problem and scope

Markdown hides arithmetic on narrow screens and only copies raw cells. CSV/TSV lacks a summary. Cover explicit rectangles of at least two cells, not implicit search results, chart samples or the whole dataset. XLSX currently selects one cell. `data-result/v1` represents a typed preview, not an explicit rectangle; keep its limited reference and column profile independent. During mouse and long-press drags the inline bar leaves its sticky position and stops intercepting hit tests. No formula evaluation, requests, composer writes or changes to charts, profiles or result cards.

## Design

- Share a `table-selection` bar between `EnhancedMarkdownTable` and `SpreadsheetCellInspector`. Keep the single-cell toolbar and raw copy. Use visible row order and visible selected columns, including offscreen cells. Label filtered selections and truncated previews in both the bar and copied summary.
- Reuse `table-value-format` for Markdown units and compatibility and `chartNumber` for delimited previews. Count selected, non-empty, whitespace blanks and numeric cells. Only compatible numbers contribute to sum, mean and extrema. Check plain Markdown numbers after removing grouping separators against `chartNumber` as well. Accumulate parsed decimals with scaled integers. For plain numbers show the exact sum and mark rounded means with ≈. Units retain existing conversions and display rounding. This is not accounting arithmetic.
- Bound synchronous scans to 4,096 cells to keep drag updates responsive, 4,096 UTF-16 code units per cell and 256 Ki code units total. Above any limit show only the rectangle size and a notice, never prefix statistics. Keep the localized copy button outside the horizontally scrollable metrics; report clipboard failure locally.

## Acceptance and risks

Test selection changes, mixed units, rounding, budgets, preview labels and copy. Verify desktop and touch layouts, keyboard access, no sends and unchanged TSV. Avoid moving the grid during drag and avoid duplicate scans. No open questions.
