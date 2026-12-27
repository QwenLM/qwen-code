# W12: Local analysis report

[English](w12-analysis-report.md) | [简体中文](w12-analysis-report.zh-CN.md)

## Gap and scope

I5 can inspect a selection but cannot retain a reviewed table, plot and conclusion together. Start with one open analysis panel. No cross-source history, model, requests, sharing, registration or changes to plotting, result cards or Composer.

## Design

TableChartAction passes source kind and a live availability check to TableAnalysisPanel. AnalysisReport starts empty. Users opt into a table sample (first 100 rows × 20 columns at most), the current plot snapshot, and/or a manually entered or pasted conclusion. Preview all included cells before download. State dies with the panel on close, session switch or lost access. Recheck before preview and download. Downloaded files cannot be revoked.

Freeze the current plot at opt-in, not at download. Use W8’s standalone SVG encoder for both outputs, with numeric geometry, dashed series, gaps, paired scatter coordinates, count-only bins and formatted labels derived from the same bounded sample. Both downloads require current access and an unchanged range. Use source kind rather than paths, sort text or result metadata. Show input, truncation, sample and omissions. Reconstruct only numeric SVG geometry and visible labels, never serialize live DOM or raw results. Escape text, deny scripts and external resources by CSP, sandbox the Artifact preview and download the same static document via the Artifact Blob helper.

## Acceptance and risks

Test desktop and touch, filtered and clipped samples, hostile text, missing values, chart-only exclusion, cleanup and standalone downloads. Check the export renderer budget unchanged in policy. Chart markup can change: fail closed on missing chart inputs. Multiple sources need a future shared authorization contract.
