# Web Shell Mission-Control Session Overview

[English](web-shell-mission-control-overview.md) | [简体中文](web-shell-mission-control-overview.zh-CN.md)

## Status

Landed in #20447 (squash `667bec1af7d1`, 2026-12-14). Two review corrections
followed on the same design:

- **Active-turn detection is additive across sources.** The persisted catalog
  projection pins an explicit `hasActivePrompt: false`, so a nullish fallback
  could never let a fresher status report upgrade a stale summary; a running
  turn would render idle and Stop would be disabled. Both sources are now ORed,
  matching how `needsApproval` already combines them.
- **Selection is a set of sessions, not of rendered rows.** Pruning selection
  against the rendered rows let a pure view toggle destroy state: collapsing a
  parent group dropped its children's selections. Selection is now pruned
  against the filtered sessions, and collapsed-but-selected children stay
  counted and actionable, matching how paging already behaves. Three surfaces
  share that one universe: the header select-all (which must also be able to
  _clear_ an off-screen selection, so an explicit deselect clears everything),
  the footer ratio (denominator is the filtered session count whenever a
  selection exists, never the rendered row count), and the reset effect
  (grouping is a view toggle and no longer clears the batch; only genuine
  filters do).

## Problem

When a single Qwen Code daemon runs as a high-concurrency batch engine across
20+ workspaces, dozens of concurrent parent/child sessions, and dozens of open
PRs, the existing `SessionOverviewPanel` acts primarily as a flat list with four
coarse statuses (`needsApproval`, `askUserQuestion`, `running`, `idle`) and only
archive/delete cleanup actions:

- Sessions that failed their last turn (`hasTurnError`) are folded into `idle`,
  making failures invisible during triage.
- Sessions carrying live background tasks (`hasRunningBackgroundTasks`) or
  queued follow-up prompts (`pendingPromptCount`) show no inline indicator in
  the overview table.
- PR signals (CI failures, requested changes, merge conflicts or behind-base
  branches, unresolved review threads, and merged PRs awaiting closeout) cannot
  be filtered or read directly on narrow/mobile screens without hovering.
- High sub-session fan-out floods the flat table with dozens of child rows,
  hiding parent-level anomalies.
- Operators cannot stop runaway turns or release idle in-memory sessions (to
  reclaim RSS and ACP child slots) directly from the overview table or in batch.

## Scope & Non-Goals

This change is strictly frontend-only inside `packages/web-shell/client` and
reuses existing daemon client APIs and session summary projections without
modifying `packages/cli` or `packages/sdk-typescript`.

- Out of scope: GitHub API rate-limit telemetry, PR review/merge action panels,
  worktree bulk pruning, and Split View / sidebar changes (handled in orthogonal
  slices).

## Design

### 1. Modular Architecture

All new overview state derivation, filtering, grouping, control-action batch
execution, progress subcomponents, and localized messages live under
`packages/web-shell/client/components/overview/`:

- `overview-model.ts`: pure status derivation, PR signal summarization, filter
  predicates, live-session detection, and parent/child grouping.
- `overview-actions.ts`: pure batch execution for `cancel` and `release` with
  per-session settlement, workspace/standalone refresh routing, and error
  formatting.
- `OverviewProgressBadges.tsx`: inline desktop status/progress pills, narrow
  mobile summary strip, and grouped parent aggregate badges.
- `overview-messages.ts` + `overview-messages.transcript-stub.ts`: isolated i18n
  message catalog wired into all five shipped locales (`en`, `zh-CN`, `zh-TW`,
  `ru`, `ar`) and stubbed out in `vite.lib.config.ts` `--mode transcript` so the
  read-only exported HTML transcript bundle size does not grow.

`SessionOverviewPanel.tsx` remains the thin presentation and state coordinator,
re-exporting `SessionCard`, `SessionCardStatus`, and `deriveSessionCards` for
existing consumers.

### 2. Status Model & Priority

`SessionCardStatus` expands to five states with strict triage priority:

1. `needsApproval` (priority 0)
2. `askUserQuestion` (priority 1)
3. `error` (priority 2, derived from `session.hasTurnError === true`)
4. `running` (priority 3, derived from active prompt or `activeWorkState === 'active'`)
5. `idle` (priority 4)

Background work (`hasRunningBackgroundTasks === true`) is tracked as an
orthogonal boolean flag on `SessionCard` rather than replacing `idle`, keeping
status semantics consistent with existing cleanup guards while allowing
dedicated filtering and inline display. Errored sessions with no live work
remain archivable and deletable just like idle sessions.

### 3. Triage Filters

The status filter group adds one-click chips with live counts alongside the
existing filters (`all`, `attention`, `running`, `idle`):

- `attention`: `needsApproval`, `askUserQuestion`, or `error`.
- `error`: `card.status === 'error'`.
- `background`: `card.hasRunningBackgroundTasks === true`.
- `prAttention`: at least one open PR whose `derivePrAttention` signals failing
  CI, `changes_requested`, merge conflict, behind-base branch, merge blocked, or
  unresolved review threads (`> 0`).
- `prMerged`: at least one PR with `state === 'merged'` and no remaining open
  PR (`state === 'open'` or unspecified) on the session, identifying closeout
  candidates without false-matching sessions that have opened a follow-up PR.

### 4. Parent/Child Grouping Toggle

- Default mode is flat (`groupByParent = false`) to preserve existing table
  behavior and tests.
- Toggling `Group sub-sessions` (persisted in `localStorage`) groups child
  sessions (`parentSessionId`) under their matching ancestor **within the same
  workspace scope** (never cross-linking same-ID sessions across workspaces or
  standalone).
- Cycle detection guards malformed parent chains.
- If a child matches the active search/filter while its parent is absent or
  filtered out, the child remains visible at depth 0 as a standalone top-level
  row so urgent or errored sub-sessions are never hidden.
- Parent rows default to collapsed and display sub-session count plus aggregate
  anomaly badges (attention, error, running, background, PR needing action).
- In grouped mode, parent rows are ranked by the highest urgency across the
  group (parent plus descendants) and manual time sorting keeps expanded
  children directly beneath their parent.

### 5. High-Density Progress Display & Mobile Readability

- Desktop table column geometry (`minWidth: 720px`, sticky select/title/actions,
  resting row height for plain idle rows) is preserved.
- The status column shows the primary status on line 1 and conditionally renders
  compact inline pills when `pendingPromptCount > 0`,
  `hasRunningBackgroundTasks`, or a PR key state (`conflict`, `failingCi`,
  `changesRequested`, `unresolvedThreads`, `behind`, `mergeBlocked`,
  `mergeReady`, `pendingCi`, `merged`) is present.
- On narrow viewports (`< 768px`), an inline mobile progress strip inside the
  sticky Title cell displays status, queued count, background task badge,
  primary PR state text, and relative time directly without hover or horizontal
  scrolling.
- Coarse-pointer touch controls meet the `>= 44px` hit-target guideline.

### 6. Inline & Batch Stop / Release Controls

Both row-level and selected-batch controls support:

- **Stop turn (`cancel`)**: available for active sessions (`running`,
  `needsApproval`, `askUserQuestion`) that are not `qwen-live`. Routes via
  `actions.cancel()` for the current attached session (falling back to
  `client.cancel(sessionId, clientId)`) and `client.cancel(sessionId)` for other
  live sessions (`POST /session/:id/cancel`, resolved by the daemon's
  `resolveOwnerSessionRuntime` across primary, secondary trusted workspaces, and
  standalone runtimes).
- **Release idle session (`release`)**: available for non-current, non-`qwen-live`
  sessions that are currently loaded in daemon memory (`isLive`), idle/errored,
  and have no active/background work. Routes via `actions.releaseSession`
  (falling back to `client.closeSession`, `DELETE /session/:id`) to reclaim
  memory and ACP child slots while preserving persisted history on disk.
- **Safety & Cross-Workspace Routing**:
  - Untrusted non-primary workspaces are excluded from stop/release mutations.
  - Because `POST /session/:id/cancel` and `DELETE /session/:id` address the live
    owner by `sessionId` alone, if two distinct workspaces report the same
    `sessionId` live simultaneously, both controls are disabled with an
    unavailable hint (mirroring `canOpenSelection`), and any server-side 409
    error is surfaced rather than ignored.
  - Standalone sessions refresh only the standalone list (`reloadStandalone`)
    and never trigger `sessionCatalogController.refreshWorkspace` on the
    internal standalone directory.
  - Both single-row and batch mutations require `AlertDialog` confirmation,
    disable controls while busy, run every target to settlement via
    `Promise.allSettled`, clear selection only for succeeded rows (retaining
    failed rows selected for retry), and report exact partial-failure summaries.

## Acceptance Criteria

1. `SessionCardStatus` orders `needsApproval` -> `askUserQuestion` -> `error` ->
   `running` -> `idle`; `hasRunningBackgroundTasks` is surfaced independently.
2. One-click filters for `error`, `background`, `prAttention`, and `prMerged`
   accurately filter sessions and update live counts.
3. Parent/child grouping collapses sub-sessions per workspace scope, shows child
   counts and aggregated error/attention/running/PR badges, never hides matching
   orphaned children, and keeps expanded children adjacent to their parent.
4. High-density progress pills and the narrow-screen inline summary strip render
   status, queue count, background indicator, PR state, and relative time
   without hover-only dependencies.
5. Inline and batch Stop/Release actions enforce eligibility, trust, and
   ambiguous-ID guards, confirm via `AlertDialog`, preserve standalone vs
   workspace refresh routing, and summarize partial failures clearly.
6. All new messages exist in `en`, `zh-CN`, `zh-TW`, `ru`, and `ar` with an
   empty transcript stub registered in `vite.lib.config.ts`.
