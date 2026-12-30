# Web Shell: start a side task (S6)

[English](side-task-entry.md) | [简体中文](side-task-entry.zh-CN.md)

## Problem and scope

New is below the task history and can scroll out of sight. Starting a draft also requires a pointer trip to the panel. Keep the existing entry points, task rows, status, catalog queries and first-send semantics. No new toolbar button or daemon API.

## Design

- `ArtifactPanel` moves New above history in a sticky header. Keep the direct empty action and Add panel menu. Show the chord on existing actions without changing their accessible names.
- `App` extends the view shortcut listener with Ctrl+Alt+N or ⌥⌘N (physical `KeyN`), following Activity's modifier family rather than browser window shortcuts. Call `createEmptySideTask` so a second invocation focuses the same parent draft.
- Require an available side task entry in local chat. Suppress during overload, open-panel loading, blocking surfaces, composition, repeat, AltGraph or unrelated editing. A closed panel has no catalog request yet; do not require an initial fetch. Leave rejected events unconsumed.

## Acceptance and risks

Test guards and menu order in Vitest. In Chromium check desktop/light and narrow/dark layouts, scroll a long menu, check keyboard focus and draft preservation, and confirm no child allocation before send. OS shortcuts may intercept a chord before the browser; pointer access remains available.

## Open questions

None.
