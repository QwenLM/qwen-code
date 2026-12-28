# Mixed result and asset drafts

[English](web-shell-mixed-references.md) | [简体中文](web-shell-mixed-references.zh-CN.md)

## Current behavior and decision

`selectionTag` already distinguishes snapshots by local ID, even for identical labels. `useComposerCore` appends top tags by ID and prepends at most one opt-in asset. Keep those paths: removing a snapshot must not affect its neighbors, and invalidating the catalog must not discard copied samples. Each card still samples at most 5 × 5 cells, omits at least one row and clips strings to 80 code units. Total text grows with explicit additions.

The Managed Outputs panel is a sibling of `ChatSurface`, outside its editor context. Pass the same target from `ManagedSessionsPage` through `ManagedRightPanel` only to the active tool result tab when the transcript is ready, the composer is visible and writable and no approval or conflicting submission blocks it. Reveal the draft after adding from a drawer or fullscreen panel. Keep the existing artifact access checks.

Adding a result checks command mode, but changing the draft afterward can put table data before a command. Check again before serialization in `useComposerCore`. Refuse a conflicting submit with guidance and preserve the draft rather than silently sending data or executing a command. Leave independent command actions alone.

## Scope and acceptance

Use existing session, workspace and permission gates. No new reads, queries, storage, asset protocol, multi-asset support, charts or result list changes. Check desktop and touch requests: no send on add/remove, one asset line followed by the remaining samples in order and the prompt on explicit send. Only samples receive reference annotations. Mixed sends retain the asset retry restriction; after asset removal ordinary result retry remains available. No open questions.
