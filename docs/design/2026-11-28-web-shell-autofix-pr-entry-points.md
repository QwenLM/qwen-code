# Web Shell `/autofix-pr` Entry Points

[English](2026-11-28-web-shell-autofix-pr-entry-points.md) | [简体中文](2026-11-28-web-shell-autofix-pr-entry-points.zh-CN.md)

**Status:** Implemented (Batch 1 + Batch 2)

## Problem Statement

Web Shell already exposes `/autofix-pr` watch state (`GET /autofix-pr/watches`, `AutofixPrWatchesDialog`, and watch cards inside `ScheduledTasksDialog`), and displays pull requests in multiple places (`SessionDetailsTooltip`, `GitHubPrsDialog`). However, every PR surface is currently read-only: users must remember the `/autofix-pr` slash command, switch to a chat session, and type `/autofix-pr <PR>` or `/autofix-pr resume <n>` manually. Even the PR watches page empty state and ownerless cards only display command hints instead of actionable controls.

## Goals

1. Let users start, resume, or jump to an `/autofix-pr` watch directly from existing PR surfaces in Web Shell without typing slash commands.
2. Keep all PR surfaces consistent with live watch state so an actively watched PR shows its current phase (`Watching`, `Fixing`, `Retrying`, or `Needs you (N)`) instead of offering a duplicate start button.
3. Preserve `/autofix-pr`'s existing confirmation, trust, and session-binding guarantees without introducing new daemon endpoints.

## Non-Goals

- Inline chat header PR watch pill (optional future polish; chat header hover already surfaces PR actions through `SessionDetailsTooltip`).
- Dynamic welcome-screen suggestions for failing PRs.

## Proposed Solution

### 1. Shared Watch Index & Context (`AutofixPrContext`)

`App.tsx` polls `useAutofixPrWatches` once across operable workspaces whenever `autofix_pr_watches` and workspace project features are available (and not in managed mode). Watches are indexed in `indexAutofixPrWatches` by canonical PR URL key (`host/owner/repo#number`, case-insensitive) and exposed through `AutofixPrContext` alongside:

- `canStartInWorkspace(workspaceCwd)` — enforces workspace trust and `lockedWorkspaceCwd`.
- `isWatchStateReady(workspaceCwd)` — requires watch state to be loaded without error (and present for the target workspace) before showing unwatched `Autofix` start triggers.
- `startInNewSession({ prompt, workspaceCwd, sessionTitle })` — creates a dedicated session in the target workspace, submits the `/autofix-pr` prompt once the cleared draft commits, disarms `pendingManualTitleRef` by captured object identity on every drop, timeout, supersede, or unmount path, uses `AbortError` for deliberate supersede/unmount, and localizes timeout errors.
- `startInSession({ prompt, sessionId, workspaceCwd })` — loads an existing session and submits the `/autofix-pr` prompt into it through the shared manual-run latch, so the fix runs in the checkout that conversation already sits in. Only a deliberate drop of the attempt just made — a newer bound run superseding it while it waits — carries the narrow drop tag and returns quietly. Everything else is reported, including the "another run is already dispatching" refusal, which starts nothing and must not look like success. Every one of these signals is an `AbortError`, which the generic error sink discards, so the reporting call sites use the abort-aware sink instead; the drop tag deliberately sits outside the cancellation family so untouched consumers keep reporting a run that never started. Stop and restart callers report the whole tagged family for the same reason.
- `openWatch(entry)` — resolves the watch's owning scheduled task across operable workspaces and opens that Web Shell session directly, falling back to the PR watches page when the watch is owned by an external CLI session.

`indexAutofixPrWatches` deduplicates linked checkouts sharing a clone `root`, ranks PR-level terminal states (`merged` / `closed`) above per-clone live states (zeroing active and `needsHuman` counts once any clone observes a terminal state), and accumulates `needsHumanCount` and `activeCloneCount` across independent live clones of the same repository. Both `AutofixPrWatchesDialog` and `ScheduledTasksDialog` consume this shared watch state when mounted inside `AutofixPrContext` (avoiding duplicate 15-second polls) while retaining their local `useAutofixPrWatches` fallback when rendered standalone.

### 2. State-Aware PR Row Action (`AutofixPrActionButton`)

A single reusable action pill handles every PR state:

- `merged` / `closed` PRs (or open PRs whose live watch phase is already `merged` / `closed`): renders nothing.
- Actively watched PR (`watching` / `fixing` / `abandonedFix`): shows `Needs you (N)` (highest priority when `entry.needsHumanCount > 0`), `Fixing`, `Retrying`, or `Watching`; clicking opens the owning session or PR watches page.
- Idle watch (`idle`): shows `Resume`, launching `/autofix-pr resume <n>` in a new session of the watch's own clone (`entry.workspaceCwd` taking precedence over the surface workspace).
- Unwatched, `ended`, or `unscheduled` open PR: shows `Autofix`, launching `/autofix-pr <prUrl>` (or `/autofix-pr <prUrl> --in-place --watch` when restarting an existing `inPlace: true` watch) in a new session of the target workspace (gated on watch-state readiness when unwatched).

### 3. Integrated Surfaces

1. **`SessionDetailsTooltip`** (covers sidebar session hover, chat header hover, and Sessions Overview details): renders a compact `AutofixPrActionButton` on the right of each open PR row, closes the popover without restoring focus to the anchor row when triggered, pins click-opened focus onto Copy Session ID, and hides actions on `readOnly` (untrusted workspace) rows.
2. **`GitHubPrsDialog`** (`GitDialog` PRs tab): splits each row into the existing GitHub link (`<a>`) and a right-aligned `AutofixPrActionButton`, highlighting PRs with `checks === 'failing'` or `reviewDecision === 'changes_requested'`, and closes `GitDialog` on click.
3. **`GitDialog` Commit & Create PR follow-up**: renders a prominent `AutofixPrActionButton` directly inside the post-creation success banner once a PR is created, letting users hand a brand-new PR to `/autofix-pr` in one click and closing `GitDialog`.
4. **`AutofixPrWatchesDialog` + `StartAutofixPrDialog`**: adds a single **Watch a PR** button (in the empty state when no watches exist, and in the page header otherwise) whenever at least one operable trusted workspace exists, opening a modal dialog (`dismissible={!submitting}`) with disambiguated workspace selection (resetting PR input on workspace switch), accessible (`aria-labelledby`) open-PR picker and mode radiogroup, PR URL / `#number` input (stripping GitHub PR sub-paths such as `/files` or `/checks`), active-watch detection (switching submit to **Open watch** instead of issuing a refused duplicate start), mode (`watch` vs `--once`), CLI-validated check interval (`--every` restricted to `1, 2, 5, 10, 15, 30, 60` minutes), reply toggle (`--no-reply`), and optional instructions. Watch cards apply one unified phase-to-action matrix across owned and ownerless rows (**Resume watch**, **Restart watch** preserving `--in-place --watch` plus recorded `--every`/`--no-reply`/instructions, and **Clean up** for merged/closed/ended/unscheduled rows) with global in-flight action disabling across cards, accurate owning-session vs. new-session tooltips, and `outsideDaemon` notices reserved strictly for live external watches (excluding `merged`/`closed`).
5. **Sidebar navigation badge, `SessionPrBadge` indicator, and session overflow (`...`) menu**:
   - The `PR watches` sidebar nav item shows an attention count pill (or corner dot when collapsed / in rail layout) whenever any non-ended watch has pending `needsHuman` items, and an active watch count pill/dot otherwise.
   - `SessionPrBadge` displays a subtle status dot (green `watching`, pulsing blue `--status-running-fg` `fixing`, amber `retrying` / `needsHuman`) alongside its accessible `aria-label` / `title` status suffix when the displayed `latest` PR is open, never annotating a merged/closed `latest` PR as watched.
   - The session `...` overflow menu exposes state-aware items (`Autofix PR #<n> in this session`, `Resume autofix PR #<n>`, or `PR #<n> watch (<status>)`) for each open bound PR so touch, mobile, and keyboard users do not depend on hover. Unlike the compact pill, this menu dispatches through `startInSession` into the clicked conversation, never a dedicated session: a fresh start sends `/autofix-pr <prUrl> --in-place --watch`, and restarting an `ended` / `unscheduled` watch keeps that watch's recorded mode plus its `--every` / `--no-reply` / instructions, because an in-place `prepare` refuses to convert a worktree watch. The touch action sheet is built from the same menu and follows.
   - The menu offers its start and resume items **only on the session that prepared the watch**. That is the identity the CLI checks: an in-place prepare refuses every other checkout, and a worktree prepare puts the worktree under the session's own directory. Comparing cwds would instead key the decision on whichever workspace of a clone the index happened to keep first, which makes availability depend on enumeration order. The read-only status item is exempt from all three rules: it opens the _owning_ session, so it stays available even on an archived row — unless that row is itself the owner, whose load would fail. One allowance: an in-place watch belongs to the session that prepared it, and that session may resume or restart it regardless of which workspace's cwd the index happened to keep — otherwise enumeration order alone would hide the item exactly where it works. A refused resume carries the resume-specific copy rather than the start copy. It also withholds them when the row is archived (every active-route load answers `409 session_archived`) or the session's workspace cannot host the action. The read-only status item is exempt from all three: it opens the _owning_ session, so it stays available even on an archived row — unless that row is itself the owner, whose load would fail.

## Design Decisions & Rationale

1. **Dedicated new session by default**: Each daemon session carries at most one durable scheduled task (`session_already_bound`), and a development session may be busy or bound to multiple PRs. Starting `/autofix-pr` in a fresh session titled `Autofix PR #<n>` avoids collisions, keeps watch history isolated, and keeps the skill's own confirmation prompt (`ask_user_question`) intact. **Superseded for the session overflow menu by decision 4 below**; it still governs the compact pill, the PR lists, and the PR watches page.
2. **One-click on compact surfaces, modal options on the PR watches page**: Hover tooltips (`SessionDetailsTooltip`) cannot safely nest portaled dropdown menus without hover-dismiss races, and PR list rows benefit from one-click launch. Users who want `--once`, custom `--every`, `--no-reply`, or extra instructions can configure them in `StartAutofixPrDialog`.
3. **Render-committed draft latch for new-session prompt dispatch**: `clearSession()` updates React state asynchronously; `pendingNewSessionRunRef` waits until `connection.sessionId === undefined && !sessionWriteBlocked` with invocation and workspace staleness guards so a fast clear never sends `/autofix-pr` into the previously attached session.
4. **In-session, in-place dispatch for the session overflow menu** (supersedes decision 1 for that surface only): that menu belongs to a conversation the user is already working in, so the fix belongs in the checkout in front of them, not in a second conversation with its own worktree. A fresh start therefore sends `--in-place --watch` into the clicked session. Three consequences are accepted deliberately. **(a)** The one-durable-task-per-session constraint from decision 1 still applies: if that conversation already carries a durable task, the daemon refuses the binding and the skill reports it, rather than the UI silently spawning a second session. **(b)** An in-place `prepare` requires the session's checkout to be on the PR head branch and clean, so a conversation sitting on the default branch gets a refusal naming what to do first. **(c)** Restarting an existing watch keeps its recorded mode, because `prepare --in-place` refuses to convert a worktree watch; forcing the flag would dead-end on "run `cleanup` first" and discard the state the restart meant to keep. The compact pill keeps the dedicated-session behaviour, so the two controls agree once a watch exists (both follow its recorded mode); before any watch exists they differ, and the second one invoked inside the 15-second watch-list poll window can still be refused by `prepare`.

## Constraints & Risks

- Requires daemon capability `autofix_pr_watches` and an operable trusted workspace; untrusted and out-of-scope (`lockedWorkspaceCwd`) workspaces are rejected at both render time and dispatch time.
- Watches actively running in an external CLI session (`checkedRecently` or active `fixing` without a Web Shell scheduled task) remain non-hijackable from the UI (`outsideDaemon` hint) and navigate to the PR watches page instead of failing session load.

## Validation Plan & Acceptance Criteria

- Unit tests cover command builders, PR URL canonicalization, watch indexing and summaries (`autofixPrWatches.test.ts`), action button state transitions (`AutofixPrActionButton.test.tsx`), modal validation and submission (`StartAutofixPrDialog.test.tsx`), tooltip integration (`SessionDetailsTooltip.test.tsx`), GitHub PR list and post-create follow-up (`GitHubPrsDialog.test.tsx`, `GitDialog.test.tsx`), PR badge watch indicators (`SessionPrBadge.test.tsx`), sidebar nav badge and session overflow menu (`WebShellSidebar.bind-pr.test.tsx`), PR watches page actions (`AutofixPrWatchesDialog.test.tsx`), and `App`-level new-session dispatch & trust enforcement (`App.test.tsx`).
- `packages/web-shell` passes `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run build`, and targeted unit tests.
