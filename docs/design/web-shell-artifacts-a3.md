# Workspace artifact discovery (A3)

[English](web-shell-artifacts-a3.md) | [简体中文](web-shell-artifacts-a3.zh-CN.md)

## Problem and scope

Text search alone cannot isolate a file family or a particular session with a shared name. Change only `WorkspaceArtifactLibraryPage`, its CSS and icon dependencies, messages and tests. No new requests, persistence, backend or panel changes.

## Design

Intersect search with type (web, document, image, spreadsheet, audio/video, other), source session ID and catalog archive state, not connection liveness. Infer type from descriptors without opening files. Build session choices from all received rows so narrowing never hides alternatives. Reset controls on workspace changes.

Keep the current preview when sorting or filtering leaves the selected artifact in the results. If a filter excludes it, clear the selection so restoring the row cannot reload its preview or open its session without another click.

Keep newest first by default. Offer natural name order and largest first (unknown sizes last); retain incoming order on ties. Count matches against loaded artifacts before slicing, separately from session progress. Reuse the no-match message only after scanning stops; keep errors visible.

Keep the page as an inline-size query container. At 660px and below, put the toolbar controls on their own line, collapse the filter grid to two columns, stack list and detail, bound the list height, and give the detail pane a positioned, viewport-bounded height so code and virtualized table previews remain scrollable.

## Acceptance and risks

Verify streaming updates, combined filters, same-name sessions, sorting before pagination, preview and jump routing, partial failures and workspace isolation. Check keyboard and narrow touch layouts with long labels in light and dark themes. Ambiguous descriptors may fall back to other. No open decisions.
