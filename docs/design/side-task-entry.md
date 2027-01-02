# Web Shell: start a side task (S6)

[English](side-task-entry.md) | [简体中文](side-task-entry.zh-CN.md)

## Problem and scope

New is below the task history and can scroll out of sight. Starting a draft also requires a pointer trip to the panel. Keep the existing entry points, task rows, status, catalog queries and first-send semantics. No new toolbar button or daemon API.

## Design

- `ArtifactPanel` pins New above history and keeps the direct empty action and Add panel menu. Each action keeps its accessible name. Its visible hint and `aria-keyshortcuts` use the active layout’s base character for physical `KeyN`. On Dvorak they show `Ctrl+Alt+B` and `Control+Alt+B` (Mac `⌥⌘B` and `Alt+Meta+B`).
- Use pointer events for hover on the trigger, menu and submenus. Let the dropdown handle taps so mouse events synthesized after a tap cannot start the hover close timer.
- `App` listens for Ctrl+Alt or ⌥⌘ with physical `KeyN`, following Activity’s modifier convention. It calls `createEmptySideTask` to open or refocus the same parent’s draft.
- Enable the shortcut in local chat when the chat header and side task entry are enabled. Block it during overload, while a modal or drawer covers the chat, or while the open panel loads the catalog. A closed panel needs no initial fetch. Offline and replay follow the pointer action.
- Pass the mapped character to `ArtifactPanel` only when the shortcut is available. Hide both hints while the layout is pending, unavailable or rejected, or when the mapping is missing or empty.
- Leave composition, repeated keys and unrelated editable targets alone. The main composer permits the shortcut outside composition and repeat. Leave rejected events unconsumed.
- Some browsers report AltGraph for Ctrl+Alt or Option. To preserve AltGr input, accept Ctrl+Alt only when the produced character matches the layout’s base `KeyN` character, ignoring case. Without a mapping, accept only `n` or `N`. Leave other characters and dead keys with the editor. Meta+Alt accepts Option glyphs on physical `KeyN` across layouts.

## Acceptance and risks

Test guards, menu order and the switch from QWERTY to Dvorak in Vitest. In Chromium check desktop/light and narrow/dark layouts, scroll a long menu, check keyboard focus and draft preservation, and confirm no child allocation before send. OS shortcuts may intercept a chord before the browser. Pointer access remains available.

## Open questions

None.
