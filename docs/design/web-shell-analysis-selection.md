# Web Shell: add a table selection to chat

[English](web-shell-analysis-selection.md) | [简体中文](web-shell-analysis-selection.zh-CN.md)

## Problem and scope

Enhanced Markdown tables already sort, filter and select cells. CSV/TSV and XLSX previews already inspect original coordinates. Copying between them and the composer loses provenance, can replace a draft and can expose unrelated rows. S1 adds a **draft reference**, not a query, file attachment, automatic prompt or new spreadsheet engine. Basic tables, static exports and read-only surfaces stay unchanged.

## Interaction and ownership

- Offer **Add to chat** on the enhanced table toolbar and in `SpreadsheetCellInspector`. A selection wins; without one, only a nonempty filtered result qualifies. Do not default to the whole table. Keep touch selection, keyboard selection and ordinary button activation. Reuse the current grid and inspector rather than introducing another viewer.
- `App.tsx` and `ChatPane.tsx` supply a local composer capability, never a global active editor. `ArtifactPanel.tsx` limits it to matching file tabs in the same trusted workspace and session. Only a writable, matching Managed chat may opt in. Reject a missing editor, stale scope, blocked input or shell mode at the boundary. Restore focus to the owning composer, including after closing a narrow drawer.
- Append a removable custom composer tag, not a file mention. Keep existing text, attachments and references. The user can remove it, edit the draft or send through the existing submit path. No new request, execution, model call or storage path is needed. On touch devices, recalling a prompt clears unrelated top tags just as it does on desktop.

## Data and limits

- Build a snapshot on activation. In `EnhancedMarkdownTable.tsx` resolve rows back to the original 1-based body order and columns through the ordered visible indexes. In `DelimitedTablePreview.tsx` use 1-based parsed records including the optional header, not display ranks or physical lines. Include the search, sort and bounded filter summary; never copy filter option lists or hidden columns.
- In `SpreadsheetPreview.tsx` include the sheet and original A1 address, resolving a merge to its master once. Use displayed values, not formulas, styles, links or workbook bytes. The parser does not expose workbook visibility flags; only reference explicitly inspected XLSX cells. CSV/TSV can extend a selection across the current view. Do not infer a contiguous source range after sorting or filtering.
- Include the source and available preview version, dimensions, preview truncation and sample omissions separately. Sample at most 5 rows × 5 columns with at most 80 characters per value. Bound metadata as well. Represent blanks explicitly. Serialize as labeled untrusted JSON data, escaping control characters and command/mention delimiters. This is framing, not a promise that models cannot misinterpret text. The normal draft/history privacy policy still applies.
- Keep six-language copy and selection code local. Exclude interactive logic from the transcript build without changing shared configuration or dependencies.

## Acceptance and open questions

Check sorted, reordered, hidden and filtered data; empty, long, control and formula-like values; truncation; merged cells; owner changes and disabled targets. Exercise keyboard and touch in Chromium on wide and narrow screens in light and dark themes. Verify draft preservation, removal, focus and zero sends. Check the transcript budget, builds and targeted tests. Future workbook visibility metadata and richer data-source protocols are outside S1; no blocking questions remain.
