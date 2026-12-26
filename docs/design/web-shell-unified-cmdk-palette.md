# Web Shell Unified Cmd+K Command Palette

> Languages: **English** | [中文](web-shell-unified-cmdk-palette.zh-CN.md)

## Overview

Web Shell already provides streaming session search (`SessionSearchDialog` / `SearchDialogShell`), an in-page settings search index (`settings-search.ts`), and workspace-scoped slash commands (`supportedCommands` / `.qwen/commands` / skills). Previously these capabilities lived behind separate clicks and pages, and `Cmd/Ctrl+K` was unbound.

This design evolves the existing search dialog into a unified `Cmd/Ctrl+K` command palette that brings together:

1. **Local frecency & pinning** persisted in browser `localStorage` (`command-palette-frecency.ts`).
2. **Instant local matching** for settings (reusing `settings-search.ts`) and frequent workspace actions / custom slash commands (`command-palette-items.ts`).
3. **Lossless streaming session search** preserved underneath (`use-session-search.ts`).
4. **Direct setting deep-focus** so selecting a setting closes the palette, navigates to the target category/scope, and scrolls/focuses the specific setting row.

## Goals & Non-Goals

### Goals

- Open and toggle the unified palette globally via `Cmd+K` (macOS) / `Ctrl+K` (Windows/Linux) without adding a persistent header button.
- Surface pinned items, time-decayed frequent items, quick workspace actions, and recent sessions immediately on empty query for one-step keyboard execution (`ArrowUp`/`ArrowDown` + `Enter`).
- Synchronously match settings, workspace actions, workspace switchers, and registered slash commands (`custom` / `skill` / `system`) while preserving streaming session search, workspace scope switching, progress/Stop controls, and partial-failure retries below.
- Allow switching category filters (`All` / `Sessions` / `Settings` / `Commands`) and pinning/unpinning frequently used commands, actions, or settings with one click.
- Maintain full mobile touch ergonomics, `useWebShellPortalRoot()` scoping, `React.forwardRef` compatibility for React 18/19, and `sidebar-core` backend isolation.

### Non-Goals

- No new backend full-text search index or daemon search endpoints.
- No third prompt/snippet storage mechanism (reuse existing `.qwen/commands` and `supportedCommands`).
- No new persistent top-bar chrome or width-consuming buttons.

## Architecture & Module Boundaries

| Module                                                                                                               | Responsibility                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/web-shell/client/components/sidebar/command-palette-frecency.ts`                                           | Zero-dependency `localStorage` frecency & pin store with 7-day half-life decay, bounded pruning, prototype-key filtering, resilient error handling, and `useCommandPaletteStore` hook with cross-tab `storage` sync.                  |
| `packages/web-shell/client/components/sidebar/command-palette-i18n.ts`                                               | Self-contained palette localization (`en`, `zh-CN`, `zh-TW`, English fallback) keeping English and Chinese keys symmetric without touching global translation bundles.                                                                |
| `packages/web-shell/client/components/sidebar/command-palette-items.ts`                                              | Pure indexing, filtering, and ranking for settings (reusing `buildSettingsPageCategories`, `matchesSettingQuery`, `matchesLocalSettingQuery`, `matchesSectionCardQuery`), workspace actions, workspace switchers, and slash commands. |
| `packages/web-shell/client/components/sidebar/CommandPaletteParts.tsx`                                               | Shared UI primitives (`CommandPaletteFilterBar`, `CommandPaletteRow` with `React.forwardRef`, `PaletteSectionHeading`, `PaletteHighlight`, icon map).                                                                                 |
| `packages/web-shell/client/components/sidebar/use-command-palette-shortcut.ts`                                       | Capture-phase global `Cmd/Ctrl+K` toggle hook respecting IME composition, modal surfaces, built-in web terminals (`[data-web-terminal]`), and non-composer editable inputs.                                                           |
| `packages/web-shell/client/components/sidebar/command-palette-app-wiring.ts`                                         | Minimal wiring hooks (`useAppCommandPalette`, `useSidebarPalette`, `runPaletteSlashCommand`) that keep `App.tsx` and `WebShellSidebar.tsx` within file-size ratchets.                                                                 |
| `packages/web-shell/client/sidebar-core/SearchDialogShell.tsx`                                                       | Backend-agnostic dialog chrome extended with optional `ariaLabel`, `placeholder`, `filterBar`, and `footerExtraHints` slots (zero daemon/managed imports).                                                                            |
| `packages/web-shell/client/components/sidebar/SessionSearchDialog.tsx`                                               | Unified listbox host combining local groups and streaming session search when `commandPalette` is provided, while remaining 100% backward-compatible in session-only mode when omitted.                                               |
| `packages/web-shell/client/hooks/use-settings-panel-navigation.ts`, `SettingsMessage.tsx`, `SettingsPageRowItem.tsx` | Deep-link focus request (`{ targetId, nonce }`), stable `data-settings-focus-id` markers, automatic expansion of collapsed `Model` advanced rows, and transient highlight ring.                                                       |

## Key Design Decisions

### 1. Local Frecency & Pinning (`command-palette-frecency.ts`)

- **Storage key**: `qwen-web-shell:command-palette-frecency:v1` holding `{ version: 1, frecency: Record<string, { count, lastUsed }>, pinnedIds: string[] }`.
- **Decay formula**: `score = count * Math.pow(0.5, Math.max(0, now - lastUsed) / HALF_LIFE_MS)` with `HALF_LIFE_MS = 7 days`. Negative ages (clock skew) clamp to `0`.
- **Bounds & safety**:
  - `MAX_FRECENCY_ENTRIES = 120`: lowest-scoring unpinned entries are pruned first; pinned entries are retained during pruning.
  - `MAX_PINNED_ITEMS = 24`: most recently pinned first, deduplicated.
  - Forbidden prototype keys (`__proto__`, `constructor`, `prototype`) are ignored on read and write.
  - All `localStorage` reads/writes/removes are wrapped in `try/catch` so private browsing, quota errors, or corrupt JSON silently degrade to an empty snapshot.
- **Namespace-scoped IDs**: `action:<id>`, `command:<lowercase-name>`, `setting:<key>`, `setting:local:<localKey>`, `setting:card:<cardKey>`, `session:<workspaceCwd>:<sessionId>`.

### 2. Reusing the Authoritative Settings Index

- Setting candidates are built through `buildSettingsPageCategories({ forScope: 'user', ... })` so hidden keys, live-only keys, and host `presentation` exclusions automatically stay in sync with `SettingsMessage`.
- Query matching delegates directly to `matchesSettingQuery`, `matchesLocalSettingQuery`, and `matchesSectionCardQuery` from `settings-search.ts`, guaranteeing identical multilingual and alias matching (including enum labels, setting keys, and browser-local rows such as Care Mode and Read Aloud).
- Selecting a `user-only` setting (or any setting when workspace settings are not writable) passes `scope: 'user'` in the focus target so the destination row is immediately visible.
- `SettingsMessage` clears active search/modified filters upon receiving a new `focusRequest.nonce`, switches to `initialCategory`, expands the collapsed `Advanced` section in `Model` if needed, scrolls the row into view, focuses its first interactive control, and applies a 1.8s `data-settings-focused="true"` highlight.

### 3. Unified Ranking, Filtering & Command Execution

- **Empty query (`All` filter)**: `Pinned` -> `Frequent` (up to 5 items with frecency score > 0.01) -> `Quick actions` (fills up to 6 total local entries for first-time discoverability) -> `Recent sessions`.
- **Non-empty query (`All` filter)**: Synchronous local sections (`Commands & actions`, `Settings`, capped at 6 items each with a `View all N` button switching directly to that category tab) followed by streaming `Sessions`.
- **Category filter bar**: Uses semantic `role="tablist"` / `role="tab"` (`All`, `Sessions`, `Settings`, `Commands`), shows live result counts while searching, preserves input focus on pointer click (`onMouseDown` `preventDefault`), and hides session progress/scope controls when viewing `Settings` or `Commands`.
- **Slash command execution**:
  - Commands with `autoSubmit === true` and no `argumentHint` / `subcommands` execute directly (`editor.submit({ text: '/<name>' })`).
  - Commands expecting arguments or confirmation insert `/<name> ` into the composer and focus it.
  - Pressing `Cmd/Ctrl+Enter` on any selected slash command forces immediate execution.

### 4. Global `Cmd/Ctrl+K` Shortcut & Conflict Guards

- Registered in capture phase so `Cmd/Ctrl+K` works even when the main chat composer (`[data-web-shell-composer-editor]`) has focus.
- Pressing `Cmd/Ctrl+K` while the palette is open toggles it closed and restores focus to the element captured before opening.
- When closed, the shortcut yields to IME composition (`isComposing` / `keyCode === 229`), active modal surfaces (`hasOpenModalSurface(portalRoot)`), shell-level modal/fullscreen states (`shortcutDisabled`), built-in web terminals (`[data-web-terminal], .xterm`), and other editable inputs (such as rename inputs, settings inputs, or hotkey recorders).

### 5. Mobile & Accessibility Ergonomics

- Filter chips scroll horizontally in a single compact row with `max-md:min-h-9` touch targets.
- Palette rows use `max-md:min-h-12`; pin buttons sit inside `<div role="option">` (avoiding nested `<button>` issues), remain visible with `max-md:size-9` on coarse-pointer/hover-none devices, and stop click propagation so pinning never dismisses the dialog.
- Desktop-only keyboard affordances (`CornerDownLeftIcon`, argument hints, footer shortcuts) stay hidden on narrow/touch screens.
- `SearchDialogShell` preserves `data-web-shell-dialog` and `data-keyboard-scope` markers inside `useWebShellPortalRoot()`.

## Constraints & Compatibility

- When `SessionSearchDialog` is rendered without `commandPalette` (or with `customContent`), behavior, ARIA structure, and copy remain unchanged.
- `SearchDialogShell` inside `sidebar-core/` imports no daemon or managed modules, passing `sidebar-core/boundary.test.ts`.
- No raw-px CSS `font-size` declarations are added, passing `raw-px-font-size-ratchet.test.ts`.
- `App.tsx` and `WebShellSidebar.tsx` stay strictly within the 30-line growth ceiling enforced by `scripts/ts-file-size-ratchet.mjs`.

## Acceptance Criteria

1. `Cmd/Ctrl+K` opens and toggles the unified palette from chat and composer focus, and yields inside other inputs, web terminals, and open modals.
2. Empty-query state prioritizes pinned items, frecency-ranked items, quick actions, and recent sessions; `ArrowUp`/`ArrowDown` + `Enter` executes any row across sections and records usage.
3. Non-empty queries synchronously match settings (matching `settings-search.ts` behavior in English and Chinese), workspace actions/switchers, and slash commands while keeping streaming session results, progress, Stop, scope toggle, and retry intact below.
4. Selecting a setting closes the palette, navigates to the proper category and scope, and scrolls/focuses the target row.
5. Category filter tabs (`All` / `Sessions` / `Settings` / `Commands`) and one-click Pin/Unpin work cleanly on desktop and mobile without breaking existing session search tests.
6. Unit tests in `command-palette-frecency.test.ts` and `command-palette.test.tsx`, plus existing sidebar, settings, boundary, and ratchet suites, all pass.
