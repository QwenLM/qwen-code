# Web Shell: move a table chart to the side

[English](web-shell-analysis-panel.md) | [简体中文](web-shell-analysis-panel.zh-CN.md)

## Scope

A [table chart](web-shell-table-chart.md) blocks the conversation while open. Keep Chart as the in-place viewer. Offer **Open in side panel** inside it only when the local shell can host the view. Do not add permanent chrome, always-visible statistics, a second composer or a new service. On-demand [column statistics and data quality](web-shell-column-profile.md) live inside the panel.

## Layout and ownership

- Main-chat Markdown uses the empty artifact dock slot beside chat. Narrow or touch layouts use the shared, portal-scoped side drawer. An occupied dock, a fullscreen table or an external panel host keeps the original viewer. Only one local analysis may occupy the slot.
- CSV and TSV already live in the right panel. Replace the grid visually inside the active preview, preserving its controls, tab, scroll container and loaded data. Keep the existing drawer on mobile. A new artifact tab would hide or unmount the source and could persist the view.
- Keep the chart state above both destinations. Only the surface changes: same first 100 rows × 20 allowed columns, axes, line/bar setting, original coordinates and [point action](web-shell-chart-point.md). Only an explicit add inserts a removable two-column row into the original draft. No model, file, navigation, storage or history writes for analysis.
- Scope, source identity, filters, order and the bounded sample determine validity. Close on replacement, hidden or closed tab, owner loss, session change or source unmount (including virtualization). Recheck ownership and visibility at activation. Do not pin stale snapshots.

## Interaction and acceptance

The desktop dock is nonmodal: editing chat does not clear the selection. The drawer contains focus. Escape or close returns to the visible trigger; successful insertion hands focus to the original editor through the existing drawer flow. Do not let controls trigger chat shortcuts or history scrolling. Verify on desktop/light and touch/dark, including reordered duplicate labels, same-size replacement, drawer return, focus, six languages and zero extra requests. Run unit and browser tests, build, typecheck, bundle, lint, formatting and incremental and cumulative size gates.
