# Web preview selection review (S5)

[English](web-preview-selection.md) | [简体中文](web-preview-selection.zh-CN.md)

## Problem and scope

Inspect immediately inserts a DOM snapshot, including HTML, at the caret. Repeated picks bury the request. Review only local bridge picks; leave diagnostics, navigation, the toolbar layout and S9 viewport controls unchanged. DOM data cannot establish a source file or line.

## Design and constraints

- `WebPreviewPanel` keeps validated picks and the shared review request in memory for the current bridge and workspace/session scope. `ArtifactPanel` passes that scope so changing either clears pending picks and inspection without remounting the preview frame; creating the first session from a draft keeps the draft scope so staged picks survive the handoff. Replacing the bridge or unmounting discards pending work; zoom does not. Keep the mapped URL at pick time, including across SPA routes. Deduplicate by mapped URL plus selector, so the same selector on another route stays distinct.
- `WebPreviewSelection` uses separate `web-preview-selection` translations. Show compact summaries with individually removable, expandable details. Treat page content as untrusted text, not markup. Bound the list to 10; stop inspecting at capacity. Normal click finishes picking, Shift continues and Escape stops without discarding picks.
- One confirmation works without typing. `App` adds a removable top composer tag per element with the existing serialized context and appends optional editable instructions. Never submit. Disable confirmation without a draft target. Slash-command drafts are blocked at add and submit with visible feedback. The composer boundary also deduplicates and bounds preview tags to 10; queued-prompt restore rebuilds removable tags instead of leaving raw markup. Existing draft storage preserves these `preview-selection` tags; no new storage or protocol.
- Keep element snapshots in the submitted message and out of workspace input history. While browsing history, persist changes to preview tags on the original draft. Appending instructions edits the recalled text and saves it as the new draft.

## Acceptance and open questions

Check bridge guards, removal, Escape, reset and explicit confirmation in unit tests. In Chromium check a scaled frame, narrow layout, preserved draft, compact tags and zero automatic prompts. No open decisions.
