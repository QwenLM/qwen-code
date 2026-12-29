# W8: Local sample charts

[English](web-shell-w8.md) | [简体中文](web-shell-w8.zh-CN.md)

## Gap and scope

I5 offers bars and one line. Extend `TableChart` only, without a chart library, new reads, report, result card or Composer changes. Keep the `ChartSample` limit (100 × 20), scope and original row order.

## Decisions

Use the existing SVG and button list. Offer horizontal bars, a second dashed line on the same scale, and scatter with numeric pairs. Gaps never become zero. Buttons disambiguate overlapping marks; `ChartPoint` receives the chosen series and sample index. Formatting changes labels only. Equal-width histogram intervals include the left endpoint and only the final right endpoint; counts have no point actions. Export one standalone SVG locally with scope and labels, not application controls. Share this sanitized snapshot with [W12](w12-analysis-report.md); omit unpaired scatter values and distinguish typed NULL from literal text. Exclude interactive plotting from static HTML exports at compile time.

## Acceptance and risks

Check sorted rows, NULL, constant ranges, gaps, six locales, keyboard and touch in light/dark Chromium, SVG download, focused tests, build, typecheck and bundle. Do not change the document renderer budget. Large samples may scroll. No open protocol decisions.
