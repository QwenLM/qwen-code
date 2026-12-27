# Web Shell Sidebar: Foldable Working Sessions Section

[中文版](2026-12-22-web-shell-sidebar-working-fold.zh-CN.md)

## Overview

When a user runs dozens of parallel sessions in Web Shell, autonomously running sessions dominate the sidebar and push actionable items (approval prompts, user questions, errors, unread completions, and interrupted turns) below the fold.

This design introduces an opt-in **Fold working sessions** display option (`foldWorking`, default `false`) that groups autonomously working sessions into a compact, single-line collapsible **Working** section at the bottom of each session list, while immediately surfacing any session the moment it finishes, errors, or requests human input.

## Non-Goals

- No backend / daemon protocol, settlement, or worktree changes.
- No session snooze workflow or server-side grouping state.
- No changes to `packages/web-shell` `managed-host` zero-daemon runtime boundary or `/export html` transcript byte budget.
- No change in default behavior when **Fold working sessions** is off (`false`).

## Classification Rules

A pure module (`packages/web-shell/client/components/sidebar/working-fold.ts`) evaluates sessions with no React, DOM, or network dependencies.

### Ongoing Autonomous Work

A single session has ongoing work when any of the following holds:

- `hasLiveWork(session)` (`hasActivePrompt === true`, `activeWorkState === 'active'`, or `hasRunningBackgroundTasks === true`)
- `(pendingPromptCount ?? 0) > 0`
- `backgroundTurn !== undefined`

### Human-Attention & UX Exemptions

A session is **exempt** from folding (must stay in the active list) when any of the following holds:

1. **Pending permission approval**: `isWaitingForPermission === true`
2. **Pending user question**: `isWaitingForUserQuestion === true`
3. **Pending interactive requests**: `(pendingInteractionCount ?? 0) > 0` or `(pendingInteractions?.length ?? 0) > 0`
4. **Turn error**: `hasTurnError === true` or truthy `turnError`
5. **Interrupted / needs continuation**: `needsContinuation === true`
6. **Unread completion**: `isSessionUnread(session) === true`
7. **Currently viewed session**: `isCurrentSession(session) === true`
8. **Pinned session**: `session.isPinned === true` or `isPinnedSession(session) === true`
9. **Inline rename in progress**: `isEditingSession(session) === true`

Auto-retrying prompts (`hasActivePrompt === true` with `retryStatus` and no error/attention) remain foldable as ongoing work; if retries exhaust and `hasTurnError` flips `true`, the session immediately surfaces to the active list.

### Parent-Child Trees & PR Stacks

- **Atomic family partitioning**: In-list parent-child trees (a root session plus its in-list children, keyed by `(workspaceCwd, sessionId)`) are classified as a single atomic unit so parent and child rows are never split across active and working buckets.
  - A family enters **Working** iff **at least one** member has ongoing work (including a parent waiting on running child sessions) AND **no** member is exempt.
  - If a parent is running while any child needs approval, asks a question, errors, has an unread completion, is currently open, is pinned, or is being renamed, the entire family remains in the active list.
  - Orphan child sessions (whose parent is absent from the current list) form single-member units.
- **PR Stack preservation**: `useSessionTree` and `deriveSidebarStacks` continue to derive stack metadata (`stackPosition`, `stackSize`, `stackChain`) from the full workspace page before partitioning. Same-parent stacked children stay together in their family order; top-level stacked sessions retain accurate stack indicators regardless of whether a sibling is folded into **Working**.
- **Accurate root count**: The fold header count reports `workingRootCount` (top-level families in `working`), matching the row count revealed upon expansion and avoiding count churn when child trees toggle.
- **Immediate wake-up**: Because partitioning is purely derived from live session state on each render, any transition to completion (`hasActivePrompt: false` / unread), error, approval, or user question immediately moves the session family back into the active list without stale state.

## Surface Coverage & Edge Cases

When `foldWorking` is enabled:

| Surface                                     | Scope ID for fold persistence       | Notes                                                                                                                                                                                          |
| ------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary workspace (`WebShellSidebar`)       | `ws:${primaryWorkspaceExpansionId}` | Applies to flat list, color/named/scheduled groups, and channel groups. Disabled while `selectionMode` is active so bulk selection sees every session.                                         |
| Secondary workspaces (`WorkspaceSection`)   | `ws:${storageId}`                   | Applies to trusted workspaces when not in bulk selection mode (`!readOnly && !selectionToggle`). Rendered in `WorkspaceGroup`'s neutral `footer` slot after `Show more` / `Load more`.         |
| Recent sessions (`RecentSessions`)          | `recent`                            | Partitions renderable entries (pinned/filtered-out entries already excluded); syncs visible row keys when expanded. Suspended while `selectionMode` is active so selectable rows stay visible. |
| Standalone sessions (`StandaloneRecents`)   | `standalone`                        | Active standalone list only (`archiveState === 'active'`); archived view is unaffected.                                                                                                        |
| Activity Date view (`ActivityDateSessions`) | `activity-date`                     | Partitions entries once before date bucketing so a single **Working** fold appears at the bottom instead of duplicating per date bucket.                                                       |

Additional invariants:

- **Zero empty-state footprint**: When `workingRootCount === 0`, `WorkingSessionsFold` returns `null` (zero DOM nodes).
- **No false "No sessions" notice**: When every session in a list is currently folded into **Working**, the list must not show the empty `"No sessions"` message.
- **Search auto-expansion (component surfaces with a search query)**: Whenever a session list surface receives an active search query through its existing search prop (`WorkspaceSection.searchQuery` or active `StandaloneRecents.searchQuery`), `WorkingSessionsFold` forces expansion (`forceExpanded`) without overwriting the user's persisted fold state; clearing the query restores the stored state. In the shipped Web Shell, global search is a dedicated `SessionSearchDialog` with its own result list and the sidebar lists are not given an inline search query; Recent and Activity Date likewise have no inline search input.
- **Active preview quota**: The main list's `SIDEBAR_SESSION_PREVIEW_LIMIT` applies only to active sessions so folded working sessions never crowd actionable sessions behind `"Show more"`.
- **Single family classification across flat and grouped layouts**: Both `WorkspaceSection` and the primary sidebar partition the full catalog once (pinned sessions included) and then derive visible active sessions for flat rows, Ungrouped, grouped sections, and channel groups, so a pinned family member exempts the whole family consistently in flat and grouped layouts.
- **Stable section registration**: The primary sidebar registers existing section ids from the pre-fold catalog so a section that was empty only because its sessions were folded does not auto-collapse (or persist a collapsed preference) when a session wakes for approval/error.
- **Temporary group expansion while editing**: When the session being renamed moves into a collapsed group/section (for example from the Working fold), that group renders temporarily expanded without mutating the stored collapsed preference; finishing or cancelling the rename restores the user's preference.
- **Recent-only editing preview inclusion**: When the inline rename is hosted by Recent (`editingRecent`), an exempt editing row beyond the preview quota expands the preview to include it and `visibleKeys` stays synchronized. Workspace-hosted renames do not expand Recent's preview or hide its `Show more` control.
- **Activity date bucket editing expansion**: In Activity Date view, a date bucket hosting an active inline rename temporarily expands without mutating its collapsed preference and restores on save/cancel; Recent-hosted renames (`editingRecent`) do not expand or otherwise alter date buckets.
- **Workspace-scoped editing identity**: `WorkspaceSection` matches the active inline rename by `(workspaceCwd, sessionId)` so an identically named session in another workspace neither expands its groups nor leaves the Working fold while another workspace's session is being renamed.

## UI, Persistence & Space Discipline

- **Display option toggle**: Added to **Display options** in both desktop (`SessionSortMenu` via `DropdownMenuCheckboxItem`) and touch/mobile sheet (`SessionSortSheet` via `menuitemcheckbox`), persisted under `web-shell:session-fold-working` (default `false`), and reset to `false` by **Restore defaults**.
- **Per-surface fold persistence**: Stored in `localStorage` under `qwen.web-shell.sidebar.expanded-working-sections` via `collapsedSessionSections.ts` helpers (`readWorkingSectionExpanded` / `writeWorkingSectionExpanded`). Because the feature's purpose is folding working items out of the way, each Working fold starts **collapsed by default** and persists user-initiated expansions across refreshes without colliding across workspaces.
- **Minimal single-line header**: Reuses `.sessionGroupHeader` geometry (32px single line on desktop; `--sidebar-touch-target` 40px single line in mobile drawer / coarse pointer). Contains only a muted 8px status dot, the short label (`Working`), inline count (`· N`), and chevron — no subtitle, no extra pill/badge, no animated spinner, no card border.
- **i18n & transcript budget**: Adds 2 keys (`sidebar.foldWorking`, `sidebar.workingSection`) across all six Web Shell locales (`en`, `ja`, `zh-CN`, `zh-TW`, `ru`, `ar`) in `working-fold-messages.ts`, paired with an empty `working-fold-messages.transcript-stub.ts` registered in `vite.lib.config.ts` `TRANSCRIPT_STUBS`.

## Acceptance Criteria

1. Pure unit tests cover ongoing work detection, all 9 exemption rules, parent-child family atomicity (running parent with attention child, idle parent waiting on running child, unread child, active child, orphan child), cross-workspace scoped keys, and immediate wake-up transitions.
2. Component & integration tests cover:
   - Default-off behavior (zero rendering and zero reordering when disabled).
   - Display options toggle persistence (desktop menu + mobile sheet) and Restore defaults reset.
   - Zero rendering when no working sessions exist.
   - Collapsed-by-default Working fold, expand/collapse persistence across remount/refresh.
   - No false empty-state notice when all sessions are working.
   - Auto-expand when a list surface receives an active search query, without mutating stored fold state.
   - Stack metadata preservation across folded and active sessions.
   - Mobile / coarse-pointer CSS contract (`min-height: var(--sidebar-touch-target)`, single-line truncation).
   - 6-locale i18n parity and empty transcript stub.
   - `sidebar-core` and `chat-core` / `managed-host` zero-daemon boundary tests remain green.
3. Package build, `build:managed-host`, typecheck, lint, format check, and unit tests pass.
