# Web Shell Markdown Inline Annotations and Custom Selection Actions

[English](web-shell-markdown-inline-annotations.md) | [简体中文](web-shell-markdown-inline-annotations.zh-CN.md)

## Problem Statement

Phase 1 (PR #22114) added a floating selection popover to rendered Markdown documents in the Web Shell right-hand preview pane with three fixed quick-action pills (`Remove this`, `Go deeper`, `Rephrase`) and single-passage insertion into the chat composer.

Two parts of feature request #17054 remained:

1. **Inline annotations and batched review**: Users reviewing a longer plan, spec, or architecture document want to annotate multiple passages in sequence, see which passages have pending notes, edit or jump back to any note, and submit all feedback to the agent in one batched composer insertion.
2. **Customizable quick-action templates**: Users want to add, remove, reorder, or reset the quick-action prompt pills shown in the Markdown selection popover without modifying source code.

## Current State

- `SelectionCopyMenu` (`packages/web-shell/client/components/messages/SelectionCopyMenu.tsx`) owns selection tracking, Popover anchoring, and copy actions for both chat messages and Markdown previews.
- `MarkdownSelectionPrompt` and `MarkdownSelectionMenu` (`packages/web-shell/client/components/artifacts/MarkdownSelectionPrompt.tsx`) extend `SelectionCopyMenu` via `renderExtra` and scope composer insertion to the active chat workspace via `PreviewInsertScope`.
- Web Shell browser-scoped UI settings (such as `builtin:arrow-key-history`, `builtin:browser-notifications`, and `builtin:read-aloud`) are persisted in `localStorage` and exposed under **Settings → UI** with a browser-scope badge, without expanding the CLI `settings.json` schema.

## Goals and Scope Boundaries

### Goals

- Save selection-anchored inline notes on any rendered Markdown document in the Web Shell right-hand preview pane.
- Render non-destructive visual highlights over anchored passages using the CSS Custom Highlight API (`CSS.highlights`), matching the pattern established by conversation search.
- Handle document edits gracefully: re-anchor surviving passages automatically on re-render and mark changed/removed passages as **Outdated** instead of dropping or corrupting notes.
- Provide a collapsible inline notes bar (hidden when zero notes exist) supporting jump-to-passage, inline editing, single-note insertion, batched insertion of all notes, and clearing.
- Allow users to customize, add, reorder, remove, and reset Markdown selection quick-action templates in Web Shell **Settings → UI** (`builtin:markdown-selection-actions`).
- Preserve strict workspace isolation: tabs scoped to a different workspace than the active chat keep copy actions only and do not expose note creation or composer insertion.

### Non-Goals

- Adding a third prompt-template schema to CLI `settings.json` (`packages/cli/src/config/settingsSchema.ts`), which already exposes custom commands and Skills.
- Server-side or cross-device persistence of inline document annotations in daemon storage.
- Mutating rendered Markdown DOM nodes with synthetic `<mark>` wrappers that conflict with React reconciliation.

## Proposed Solution

### 1. Text-Quote Anchoring and Staleness Lifecycle

`packages/web-shell/client/components/artifacts/markdown-annotations.ts` stores each note as a `MarkdownInlineNote` containing:

- `quoteText` and `quoteMarkdown`
- Up to 32 characters of surrounding plain-text `prefix` and `suffix` captured from visible text nodes inside the rendered Markdown container (ignoring `[hidden]`, `[aria-hidden="true"]`, `[data-selection-copy-ignore]`, and `button` subtrees)
- `note` (the user's review comment), `workspacePath`, `id`, and `createdAt`

When the rendered document mounts or updates (`content` changes):

1. Each saved note is re-resolved against visible text nodes by exact `quoteText` match (with a trimmed fallback) scored by matching `prefix` tail and `suffix` head characters to disambiguate duplicate phrases.
2. Resolved `Range` objects are registered with `CSS.highlights` under `qwen-markdown-annotation` (passive) and `qwen-markdown-annotation-active` (focused), styled in `ArtifactPanel.module.css` with semantic `--primary` tokens. Cleanup removes only the ranges owned by that preview instance.
3. Notes whose text no longer matches the updated document are added to `outdatedIds` and display an **Outdated** badge in the notes bar while keeping their original quoted excerpt and comment editable and submittable.

### 2. Document Scoping and Storage Bounds

- Notes are keyed by `workspaceCwd + "\0" + workspacePath`, carried through `PreviewInsertScope` without extra prop drilling across `ArtifactPanel`.
- Storage uses `localStorage` under `qwen-code-web-shell-markdown-annotations`, bounded to at most 40 documents and 50 notes per document (evicting least-recently-updated documents) with an in-memory fallback when `localStorage` is unavailable and cross-tab sync via `storage` events.
- Foreign-workspace tabs resolve `insertContext` to `undefined`, preventing cross-workspace note creation or composer insertion.

### 3. Batched Composer Formatting

`formatMarkdownNotesBatchForComposer` delegates single-note insertion to `formatMarkdownSelectionForComposer` for identical output. For multiple notes, it emits one workspace-path header followed by numbered Markdown blockquotes and instructions, then clears the submitted notes from the pending tray.

### 4. Customizable Quick-Action Templates

- `packages/web-shell/client/components/artifacts/markdown-selection-actions-store.ts` persists custom quick actions in `localStorage` under `qwen-code-web-shell-markdown-selection-actions` (up to 12 items, validated for non-empty `label` and `prefix`).
- When uncustomized (`null`), `MarkdownSelectionPrompt` continues to render the three localized defaults (`Remove this`, `Go deeper`, `Rephrase`) via `useI18n()`.
- `MarkdownSelectionActionsSettingsRow` is registered as `builtin:markdown-selection-actions` in `settings.ts`, `settings-formatting.ts`, `settings-categories.ts`, `settings-search.ts`, and `SettingsPageRowItem.tsx`, allowing add, reorder (move up/down), remove, and reset to defaults.

## Design Decisions and Trade-Offs

- **Browser-scoped settings instead of CLI `settings.json`**: Avoids introducing a new public CLI/daemon schema alongside custom commands and Skills while still giving Web Shell users direct UI customization. If cross-device or repo-shared quick-action templates are needed later, the store can layer daemon settings underneath local overrides without breaking UI consumers.
- **CSS Custom Highlight API over DOM wrapping**: Keeps `react-markdown` DOM trees untouched and avoids reconciliation or copy-serialization bugs. Browsers without `CSS.highlights` gracefully fall back to the notes tray without crashing.
- **Client-side `localStorage` with staleness detection**: Delivers immediate multi-passage review and edit resilience with zero daemon/protocol surface area. Server-side annotation syncing remains a future extension if team-shared document reviews are requested.

## Constraints and Risks

- **Shadow DOM / embedded hosts**: `SelectionCopyMenu` and `MarkdownAnnotationsBar` use `ownerDocument` / `getRootNode()` and `data-selection-copy-ignore` + `data-selection-copy-gesture` so interacting with the notes tray never triggers the selection popover or pollutes text-quote anchors.
- **Settings presentation allowlists**: Adding `builtin:markdown-selection-actions` to `WEB_SHELL_SETTING_ITEM_IDS` keeps host allowlists/exclusions working; existing allowlists only show explicitly listed IDs.
- **Accessibility**: `SelectionCopyMenu` accepts an optional `ariaLabel` so Markdown previews announce `Selection actions` rather than only `Copy selection`.

## Validation Plan and Acceptance Criteria

1. Unit tests for `markdown-annotations.ts` verifying text-quote capture (single-node, multi-node, element-endpoint), duplicate disambiguation via prefix/suffix, outdated detection after edits, `CSS.highlights` lifecycle cleanup, storage bounds, and batch formatting.
2. Unit tests for `markdown-selection-actions-store.ts` and `MarkdownSelectionActionsSettingsRow.tsx` verifying add, reorder, delete, empty-list fallback, reset to defaults, and `settings.ts` allowlist/exclusion visibility.
3. Integration tests in `MarkdownSelectionPrompt.test.tsx` verifying popover **Save note**, inline notes bar expand/collapse/edit/delete/batch-insert, outdated badge when content changes, custom quick-action rendering, foreign-workspace isolation, and 6-locale i18n parity (`en`, `zh-CN`, `zh-TW`, `ja`, `ru`, `ar`).
4. Typecheck (`tsconfig.json`, `tsconfig.e2e.json`, `tsconfig.type-tests.json`), Prettier, Oxlint, ESLint, and headless Chromium verification of the built Web Shell flow.
