# Web Shell: analyze result previews (S9)

[English](web-shell-analysis-result-panel.md) | [简体中文](web-shell-analysis-result-panel.zh-CN.md)

## Scope

[Result cards](web-shell-analysis-results.md) show validated rows but cannot inspect a trend without copying. Add one Chart action to the rows toolbar, not a new grid or permanent panel. Keep SQL, original text, TSV and host access checks unchanged. No provider dependency, reads, requests, execution, automatic send or durable result identity.

## Design

- Adapt only the authorized `DataResultCard` preview to `TableSelection`. Use one-based body positions, not database offsets. Preserve typed null, empty text, zero and false through sampling and point tags. Count NULL separately from blank text and exclude both from numeric denominators.
- Reuse `TableSelectionAction` and the [chart and side panel](web-shell-analysis-panel.md), including touch drawer, statistics and explicit two-column draft insertion. Show returned dimensions and known total or unknown, producer truncation and any further sample omission (first 100 rows × 20 columns). Never infer unseen values.
- Use content, not dimensions or producer labels, for local reset. Drop the viewer on source removal, permission loss or session change. Hide the action without rows or an enabled interactive destination; recheck the editor before insertion.

## Acceptance

Verify same-size replacement, denied Managed fixtures, ACP gates, clipboard, typed statistics, bounded sampling and draft-only insertion. Compare global and built CLI using synthetic stdio MCP and Chromium desktop/touch in light and dark. No open protocol decisions; stable references are deferred to S11.
