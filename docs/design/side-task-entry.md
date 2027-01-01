# Web Shell: start a side task (S6)

[English](side-task-entry.md) | [简体中文](side-task-entry.zh-CN.md)

## Problem and scope

New is below the task history and can scroll out of sight. Starting a draft also requires a pointer trip to the panel. Keep the existing entry points, task rows, status, catalog queries and first-send semantics. No new toolbar button or daemon API.

## Design

- `ArtifactPanel` moves New above history in a sticky header. Keep the direct empty action and Add panel menu. Show the chord on existing actions while the shortcut is available, without changing their accessible names, and expose its platform ARIA form through `aria-keyshortcuts`.
- `App` extends the view shortcut listener with Ctrl+Alt+N or ⌥⌘N (physical `KeyN`), following Activity's modifier family rather than browser window shortcuts; like Activity, do not reject chords when browsers report AltGraph for Ctrl+Alt/Option. Call `createEmptySideTask` so a second invocation focuses the same parent draft.
- Require an available side task entry in local chat, without extra transport-only gates (offline/replay still behaves like the pointer action). Derive one shortcut availability value in `App` from entry/chat-header/chrome visibility, blocking surfaces (including floating/mobile drawers), overload and open-panel loading; pass it with whether a `KeyN` layout mapping is available to `ArtifactPanel` so the hint and `aria-keyshortcuts` disappear whenever the shortcut is suppressed or no resolved `KeyN` mapping exists. Suppress during composition or repeat, and in unrelated editable targets (the main composer is exempt from the editable-target check, but not from composition/repeat suppression). Because AltGr shares Ctrl+Alt, when the Keyboard Layout API is available a Ctrl+Alt chord triggers only when the produced key matches the active layout's base `KeyN` character (covering non-Latin and Dvorak layouts); other Ctrl+Alt characters and dead keys stay with the editor. Without a layout map, only `n`/`N` is accepted. When the Keyboard Layout API is unavailable, pending, rejected or lacks a `KeyN` mapping, withhold the hint and `aria-keyshortcuts` while keeping that `n`/`N` fallback chord available. Meta+Alt/Option glyphs are not filtered, so physical `KeyN` works across layouts. A closed panel has no catalog request yet; do not require an initial fetch. Leave rejected events unconsumed.

## Acceptance and risks

Test guards and menu order in Vitest. In Chromium check desktop/light and narrow/dark layouts, scroll a long menu, check keyboard focus and draft preservation, and confirm no child allocation before send. OS shortcuts may intercept a chord before the browser; pointer access remains available. Without a resolved `KeyN` layout mapping the shortcut hint is withheld, although the `n`/`N` chord still works.

## Open questions

None.
