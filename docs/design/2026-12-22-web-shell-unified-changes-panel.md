# Web Shell unified Changes panel

Language: English | [中文](./2026-12-22-web-shell-unified-changes-panel.zh-CN.md)

## Problem

Web Shell's session right panel exposes two side-by-side entries for inspecting
code edits:

- **Changes** (`review`): per-turn edits from `edit` / `write_file` tool calls,
  with expandable line-by-line diffs (`DiffView` / `CodeMirrorDiff`), file tree,
  file preview, and download, but scoped to a single turn and unaware of shell
  edits, commits, or PRs.
- **Change overview** (`changeOverview`): git delivery-unit roll-up
  (`Uncommitted`, bound PRs, and loose commits), but rendered as a read-only
  file list where rows cannot expand diffs or open file previews.

Placing both entries next to each other in the right-panel `+` menu and
empty-state grid causes conceptual and visual overlap ("Changes" vs "Change
overview" with near-identical `+/-` icons) while splitting essential
capabilities across two panels: the turn view has diffs but narrow scope, and
the delivery-unit view has broad scope but no diffs.

## Goals

1. Expose a single right-panel entry and singleton tab (**Changes**) instead of
   two overlapping entries.
2. Provide an in-panel scope switcher that unifies git delivery units
   (`Uncommitted`, bound PRs ordered newest-bound first, loose commits) and
   per-turn tool-call diffs (`Turn`) inside the same panel.
3. Make git scopes actionable using existing read-only daemon routes:
   - Expandable syntax-highlighted line-by-line diffs on `Uncommitted` rows via
     `workspaceGitDiffFile`, sharing the highlighter renderer with
     `GitDiffDialog`.
   - File preview action on `Uncommitted` (non-deleted) and `Commit` rows when
     the session runs in the registered workspace root (`gitCwd === workspaceCwd`)
     and that root is confirmed as the git root (`.git` present at the
     workspace root via stat); git-root-relative paths are never guessed for
     subdirectory workspaces.
4. Preserve backward compatibility for host customization (`WebShellRightPanelItem`),
   per-turn `TurnOutputs` navigation, non-git workspaces, worktree sessions, and
   previously persisted `change_overview` tabs in `localStorage`.

## Scope boundaries

- Pure Web Shell frontend consolidation; no new daemon routes, capabilities, or
  SDK methods are added.
- Read-only; no stage, commit, push, or PR mutation controls are added.
- Per-file line diffs for `PR` and `Commit` scopes remain out of scope for this
  unified panel; `PR` retains `Open PR` (the PR panel's own Changes tab renders
  per-file PR diffs) and `Commit` offers workspace file preview when safe.

## Design

### Entry consolidation and host customization

- `WebShellRightPanelItem` keeps both `'review'` and `'changeOverview'` in the
  type union so existing embedders and exhaustive tests remain source-compatible.
  When either or both keys are listed in `rightPanel.items`, `ArtifactPanel`
  renders **one** right-panel entry labeled **Changes** (`turnOutputs.review`)
  in both the `+` menu and the empty-state actions.
- Gating semantics stay strict:
  - `items` includes `'review'` only: the unified entry opens `Turn` changes
    only and never calls `useChangeOverview`.
  - `items` includes `'changeOverview'` only (for example on the empty new-task
    page): the entry opens the unified tab on `Uncommitted` (git delivery units
    only).
  - `items` includes both `'review'` and `'changeOverview'` (default and
    standalone shell): the entry opens the unified tab with both `Turn` and git
    delivery-unit scopes. Opening from the right-panel `+` menu or empty state
    defaults to `Uncommitted` (carrying `latestReviewChanges` when present so
    switching to `Turn` is one click); opening from a `TurnOutputs` card in the
    transcript defaults to `Turn` and expands the clicked file path.
- If `rightPanel.items` omits `'review'` but a host callback (`onRightPanelOpen`
  or `onFileReviewOpen`) exists, transcript turn-file actions stay visible for
  host takeover. Sidebar menus and empty-state actions still follow the
  original `rightPanel.items`; only the specific request declined by
  `onRightPanelOpen` returning `false` opens a built-in fallback Turn tab.
  Stored review tabs are skipped when both built-in Changes ranges are disabled.
- If the singleton `Changes` tab (`kind === 'review'`) is already open and the
  user clicks a `TurnOutputs` card or file row in the transcript, the tab
  updates its `changes`, `selectedPath`, `initialScope: 'turn'`, and bumps a
  monotonic `scopeRequestId` so the panel immediately switches to `Turn` and
  expands the selected file.

### Scope model and ordering

Scope assembly lives in `packages/web-shell/client/components/changes/unified-changes-scopes.ts`:

1. `Uncommitted` always stays first when git is available.
2. `Turn` appears immediately after `Uncommitted` whenever the tab has turn
   changes (`changes.length > 0`).
3. Bound PRs appear after `Turn` in reverse binding order (newest bound first,
   excluding `source === 'review'`).
4. Uncovered loose commits appear after PRs.

Fallback and chrome rules:

- When git overview is disabled (`!gitOverviewEnabled`), the panel omits the
  scope bar and refresh button, rendering the turn diff view directly with no
  extra chrome.
- When git overview is enabled and resolves `gitAvailable === false` while turn
  changes exist, the selected scope automatically falls back to `Turn` and hides
  the non-git message so non-git workspaces remain seamless.
- When `selectedScope === 'turn'`, the turn diff view renders immediately even
  while git scopes are still loading or if git loading failed transiently. On a
  transient git load failure with turn edits, an `Uncommitted` selection also
  falls back to `Turn` while keeping Refresh available so turn diffs are not
  unreachable.
- When no turn changes exist and git is unavailable, failed, or loading, the
  toolbar stays mounted with the Refresh button so transient errors remain
  recoverable.

### Shared diff rendering and row interactions

- `packages/web-shell/client/components/changes/GitDiffHunks.tsx` extracts the
  Shiki dual-side syntax-highlighted diff renderer from `GitDiffDialog.tsx`, so
  `GitDiffDialog` and `UnifiedChangesPanel` share one implementation.
- `ChangeOverviewFile` carries `oldPath`, `isUntracked`, and `isDeleted` from
  `workspaceGitDiff`, and `useChangeOverview` exposes the resolved `gitCwd`, a
  `refreshGeneration` counter, and an `enabled` flag (default `true`; when
  `false`, performs no fetches).
- Under `Uncommitted`, each file row toggles lazy loading of
  `workspaceGitDiffFile(file.path, file.oldPath, gitCwd, sessionId)` and renders
  `GitDiffHunks` (or a binary/error/truncated note). Clicking Refresh increments
  `refreshGeneration` and invalidates cached per-file hunks so expanded rows
  re-fetch fresh diffs.
- **Worktree and subdirectory preview safety**: `readWorkspaceFile` resolves
  relative paths against the registered primary workspace root, while git
  diff paths are repository-root-relative. Therefore the inline `Preview`
  button on `Uncommitted` (non-deleted) and `Commit` rows is shown only when
  `onOpenFilePreview` is provided, `gitCwd === workspaceCwd`, and the workspace
  root is confirmed as the git root (`.git` present at that root via stat).
  Worktree sessions and subdirectory workspaces keep accurate lazy git diffs
  via `workspaceGitDiffFile` without risking a wrong-path preview.

### Workspace trust boundary and persistence migration

- The existing `ArtifactPanel` workspace-not-found guard still fires when a
  `review` tab has no inline diffs, or the host hides Turn rendering, and
  `!activeWorkspaceActions`, preventing `useChangeOverview` from running for
  removed or untrusted workspaces. When inline diffs exist without workspace
  actions and Turn rendering is enabled, `gitOverviewEnabled` is forced `false`
  so recorded diffs remain readable without issuing git requests; otherwise the
  workspace-missing alert is shown instead of an empty panel.
- `App.tsx` keeps read-only backward compatibility when restoring persisted
  `localStorage` tabs:
  - A stored `kind: 'change_overview'` tab is dropped if the host no longer
    lists `'changeOverview'` in `rightPanel.items`.
  - Otherwise it is migrated into the unified `id: 'review'`, `kind: 'review'`
    tab with `initialScope: 'uncommitted'`, deduplicated with any stored
    `review` tab, and `activeTabId: 'change_overview'` is remapped to `'review'`.
  - A stored `review` tab with `initialScope: 'uncommitted'` or `'turn'` keeps
    its `sourceTurnId` / `sourceToolCallIds` and `selectedPath` when turn edits
    are missing from memory: `Uncommitted` renders immediately and the original
    turn history loads in the background. In-flight reads coalesce only while
    the initiating owner stays current (switching sessions starts a fresh
    request); transient failures retain retry state, and loaded history expands
    the saved file. Hosts that only enable `changeOverview` restore
    `Uncommitted` without depending on Turn restoration.
  - A legacy `review` tab without `initialScope` keeps that unspecified state
    through preparation; deduplication resolves the default without overriding
    saved explicit scopes. A legacy tab with turn identity — including nested
    `review:<session>:<turn>` tabs that keep their own IDs — defaults to `Turn`
    even when another tab is active, while active `change_overview` stays on
    `Uncommitted` even after Turn history finishes loading (the recovered Turn
    remains manually selectable).
- When a unified `review` tab is opened on the empty new-task page (without a
  session id) and the first prompt creates a session, the reconciliation effect
  stamps `sourceSessionId` onto the tab so worktree and bound PR scopes load
  without reopening the panel.

## Risks and mitigations

- **Size ratchet on large files**: `ArtifactPanel.tsx` and `App.tsx` exceed
  5,000 lines. All new panel UI, scope logic, and diff hunks live under
  `packages/web-shell/client/components/changes/`, and the obsolete
  `ChangeOverviewPanel` branch is removed so both large files shrink or stay
  strictly within ratchet limits.
- **Existing E2E and keyboard accessibility**: `Turn` scope preserves the exact
  `ReviewChanges` DOM structure (file button labels, extension badge,
  CodeMirror merge editor), and the scope tablist preserves roving tabindex
  keyboard navigation (`ArrowLeft`/`ArrowRight`/`Home`/`End`, RTL-aware).
- **Secondary typography floor**: New CSS modules (`UnifiedChangesPanel.module.css`
  and `GitDiffHunks.module.css`) use scaled `--web-shell-text-*` tokens and are
  registered in `secondary-typography.test.ts`.

## Validation plan

- Unit tests:
  - `packages/web-shell/client/components/changes/unified-changes-scopes.test.ts`
  - `packages/web-shell/client/components/changes/UnifiedChangesPanel.test.tsx` (includes inline `GitDiffHunks` coverage)
  - `packages/web-shell/client/components/artifacts/useChangeOverview.test.tsx` & `useChangeOverview.unified.test.tsx`
  - `packages/web-shell/client/components/artifacts/ArtifactPanel.changes.test.tsx`
  - `packages/web-shell/client/components/artifacts/ArtifactPanel.test.tsx` & `ArtifactPanel.shell-fidelity.test.tsx`
  - `packages/web-shell/client/components/dialogs/GitDiffDialog.test.tsx`
  - `packages/web-shell/client/components/rtl-code-direction.css.test.ts`
  - `packages/web-shell/client/components/changes/use-review-turn-history-hydration.test.tsx`
  - `packages/web-shell/client/App.test.tsx`, `App.changes-restore.test.tsx`, `App.changes-restore.history.test.tsx`, `App.changes-entry.test.tsx` & `AppTasksAndWorkflows.test.tsx`
  - `packages/web-shell/client/i18n.test.ts` & `packages/web-shell/client/styles/secondary-typography.test.ts`
- Build, typecheck, lint, ratchet (`scripts/ts-file-size-ratchet.mjs`), and
  folder shape (`scripts/check-folder-shape.mjs`).
- Real packaged Web Shell browser verification covering desktop and mobile
  viewports (single right-panel `Changes` entry, scope switching, expandable
  `Uncommitted` diff hunks, `Turn` diff view).

## Acceptance criteria

- Right-panel `+` menu and empty state display only one **Changes** entry (no
  separate **Change overview** entry).
- Opening **Changes** from the right panel opens `Uncommitted` (with `Turn`,
  bound PRs newest-first, and loose commits selectable in the scope bar);
  opening from a transcript turn card lands on `Turn` with the clicked file
  expanded.
- Clicking a file row in `Uncommitted` expands syntax-highlighted diff hunks,
  and clicking Refresh invalidates and reloads expanded diffs.
- Worktree sessions show accurate `Uncommitted` diffs without exposing wrong
  primary-checkout preview buttons.
- Persisted `change_overview` tabs migrate seamlessly when `changeOverview` is
  enabled and are dropped when disabled.
- Non-git workspaces with turn edits fall back to `Turn` without showing a
  blocking non-git error.
