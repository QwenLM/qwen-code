# Web preview selection review (S5)

[English](web-preview-selection.md) | [简体中文](web-preview-selection.zh-CN.md)

## Problem and scope

Inspect immediately inserts a DOM snapshot, including HTML, at the caret. Repeated picks bury the request. Review only local bridge picks; leave diagnostics, navigation, the toolbar layout and S9 viewport controls unchanged. DOM data cannot establish a source file or line.

## Design and constraints

- `WebPreviewPanel` keeps validated picks in memory for the current bridge. `ArtifactPanel` keys the panel by workspace and session. Replacing the bridge or unmounting discards pending work; zoom does not. Keep the mapped URL at pick time, including across SPA routes.
- `WebPreviewSelection` uses separate `web-preview-selection` translations. Show compact summaries with individually removable, expandable details. Treat page content as untrusted text, not markup. Bound the list to 10; stop inspecting at capacity. Normal click finishes picking, Shift continues and Escape stops without discarding picks.
- One confirmation works without typing. `App` adds a removable top composer tag per element with the existing serialized context and appends optional editable instructions. Never submit. Disable confirmation without a draft target. No new storage or protocol.

## Acceptance and open questions

Check bridge guards, removal, Escape, reset and explicit confirmation in unit tests. In Chromium check a scaled frame, narrow layout, preserved draft, compact tags and zero automatic prompts. No open decisions.
