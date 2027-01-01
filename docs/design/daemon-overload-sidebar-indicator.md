# Daemon overload indicator in the task sidebar

[English](daemon-overload-sidebar-indicator.md) | [简体中文](daemon-overload-sidebar-indicator.zh-CN.md)

Status: implemented (PR #18054, merged as `f13dc794b430`; clickable overload diagnostics, slow-route hotspots, and non-blocking autofix watch scans added in PR #18917, merged as `437116a42327`). The non-blocking review deferrals that remain open are tracked in #19110.

## Problem

The load-admission gate (see [load-based session admission](load-based-session-admission.md)) refuses new sessions with `503 system_overloaded` while the host is saturated. Today the Web Shell only surfaces that refusal as a toast after the user clicks "New task": the state is invisible before the click, and the button keeps looking actionable while every click is guaranteed to fail. The raw gauges (CPU, memory, child RSS) already live in the Daemon Status dialog's metrics tab; what is missing is the actionable state at the point of action.

## Goals

- Show the overload state in the task sidebar header area, next to the "New task" button it governs.
- Disable "New task" and every creation entry point while overloaded, with the reason available as a tooltip.
- Learn the state proactively from `GET /daemon/status` (`runtime.loadAdmission`) so it is visible before the first refused click, and reactively from a `system_overloaded` refusal so a poll gap cannot hide it.
- Clear the state when the daemon reports recovery or the refusal hint expires.

## Scope boundaries

- No new dashboard and no raw CPU/memory numbers in the sidebar; those stay in the Daemon Status dialog.
- The indicator is a thin warning strip that only occupies space while overloaded; normal operation is visually unchanged.
- Only fresh ACP child allocation is paused: creation entry points disable or guard allocation, and a first prompt in a fresh draft (which would allocate a session) is refused with the same warning. Prompts to existing sessions, cancel, navigation, and warm runtime reuse remain available. Managed mode is exempt: its home button creates no daemon session.
- The daemon-side gate thresholds (including event-loop-lag corroboration from #18420), the `runtime.loadAdmission` status contract, and the `503 system_overloaded` shape ship on `main` (#18052 + #18420) and are live in this branch. On the daemon side, this PR only adds default-bridge `loadAdmissionMonitor` ownership cleanup in `createServeApp` (ordering unsafe-origin / managed-local-web validation before monitor creation and disposing on default-bridge construction failure) and extends the pre-disk-mutation overload pre-check to cold `POST /session/:id/worktree-restore` (#18009) while keeping already-live warm sessions unblocked.
- Backwards-compatible with older daemons: `runtime.loadAdmission` stays optional on `DaemonStatusReport`; daemons that omit the field never trigger the poll pause, and `--no-load-admission` never triggers either source.

## Design

### State sources

Two independent sources, OR-combined at render time:

1. **Proactive poll.** Inside `useDaemonOverloadPause`, `useOptionalDaemonWorkspace()` supplies `actions.loadDaemonStatus('summary')` to `useDaemonResource` (`autoLoad: true`, gated on `enabled && actions !== undefined && visible`), reloaded on a 5-second interval while the daemon is available and the tab is visible (with in-flight tracking across mount and interval ticks). `useDaemonResource` preserves the last settled poll error while a retry is in flight and clears it only on a fresh success, so a failed status poll cannot revive a stale `overloaded: true` payload during a pending retry. `report.runtime.loadAdmission.overloaded` (gated on `enabled && error === undefined`) drives the paused state; the tooltip text is composed from the snapshot's `reason`, `loadRatio`, and `eventLoopLagP99Ms` through i18n.
2. **Reactive refusal.** The existing notice effect that already handles `session_limit_exceeded` also handles `code === 'system_overloaded'` on `create_session`, `branch_session`, `fork_session`, `load_session`, and `resume_session`: it stores the notice message with an expiry of `Date.now() + 15_000` (the daemon's `Retry-After`), cleared by a timeout. Detached worktree restoration does not emit a load notice. The current retained session applies the same pause with a localized warning; overview and Inbox show their own results without triggering a global refusal. `createScheduledTask` and `runScheduledTask` likewise preserve `DaemonHttpError` status/body so `App`'s `reportError` engages the same 15-second reactive pause and warning toast. This covers the window between polls and daemons whose status poll fails.

`overloadPaused = pollOverloaded || reactiveUnexpired`. The tooltip prefers the poll's localized readings when the poll reports overload, otherwise the refusal message. No merged state machine: the poll side is derived from the resource each render, the reactive side is a single expiring state value.

### Sidebar presentation

`WebShellSidebar` gains optional `overloadPaused`, `overloadDetail`, and `onOverloadRefused` props. While paused:

- A warning strip renders inside the new-task nav row, above the button: warning icon plus `sidebar.overloadPaused` ("System overloaded — new tasks paused"), `title`/`aria-label` carrying `overloadDetail`.
- In rail mode, when the Home surface is hidden by collapse or by opening a non-Home page, the same warning appears icon-only inside the always-visible rail, preserving the detail tooltip and accessible label. Opening the Home preview hides that icon and shows the full strip in the preview instead; the same pause never renders two visible warnings.
- The full pane's `sectionView` and `selectionMode` suppressions apply only to that full pane. They never remove the compact rail indicator while the pane itself is hidden.
- `newSessionDisabled` becomes `creatingSession || overloadPaused`, disabling the button; `handleNewSession` and the worktree variant return early while paused so every sidebar entry point is guarded by the same predicate.
- The App-level create handler refuses with a warning toast while paused, covering entry points outside the sidebar (panel, empty page) with the same verdict.
- Every branch flow that can activate a restored child, including a record-point branch, uses the same pre-dispatch pause in `branchCurrentSession`. `atRecordId` is a history reference, not proof that the UI stays on the current runtime: the returned session can start a fresh `startSessionSwitch` load after publication. Refusing before mutation also avoids publishing a history point that cannot be activated during the pause. The slash handler propagates an explicit `false` to preserve its typed directive, while the `onBranchSession` callback keeps its existing `void | Promise<void>` contract.

- **Current standalone archival releases its own attachment first.** The backend requires both no active prompt and zero attached clients before closing a standalone runtime. `SessionOverviewPanel` detaches only the selected session using its recorded session/client IDs, without cancelling work or allocating a replacement child. Other attached clients or active work still produce the existing busy failure instead of pretending archive succeeded.

#### `fork` versus a fresh ACP child

- `/fork` starts an `Agent` tool fork behind the current ACP `entry.connection` and its queue, not a `reserveFreshSession` operation. A fork subagent shares the parent's lifecycle and synthesized runtime configuration, so it belongs to existing work rather than to the new-ACP-child categories `spawn`, `load`, `resume`, and `branch`. New-task pause does not forbid this existing-session background path.
- An actual daemon `503 { code: "system_overloaded" }` is different from a pre-dispatch policy decision. `forkSession` and `branchSession` preserve the code while retaining their own `fork_session` / `branch_session` operations, including the deferred error from `startSessionSwitch` after a branch has already been published. The App notice effect recognizes those plus `create_session`, so unexpected overload errors still drive reactive pause instead of becoming only a generic failed-command toast. Their actual operations are preserved rather than relabeling either as `create_session`.
- A deferred branch restore must not emit duplicate warnings for the same underlying 503. The first `startSessionSwitch` notice uses a caller-supplied `branch_session` operation and branch-specific action text rather than a generic `load_session`; `_alreadyDispatched` makes the outer branch handler return the original error without notifying again.
- A deferred branch-load overload is a recovery state, not a reason to request another branch. The already published branch retains its session ID for an explicit load after admission clears. The `actions` tests exercise this by rejecting the real `pendingSessionLoadRef` after publication and checking that the delayed notice retains both `branch_session` and `system_overloaded`.
- The strip disappears and the button re-enables as soon as both sources clear.

#### Control navigation and restore semantics

- **Removal remains available.** A current session that has already been removed or archived must not leave deleted history on screen. Its explicit workspace-directory recovery reset can clear local state and prepare a draft, but never allocates an ACP child in that reset; the subsequent first prompt still observes admission. The exception requires both the explicit recovery flag and a non-inherited workspace/global intent. Ordinary creation without the flag, and inherited retry, are still refused. Session Overview Back while paused only closes the panel and preserves the selected conversation; it neither clears nor allocates a session.
- **Async admission is allowed to return no destination.** If overload arrives while preflight or draft creation is in flight, `sendPrompt` checks `sessionIdAfterEnsure` before clearing the composer. A missing ID restores the cancelled/pre-admission state and returns `false`; no optimistic commit, disconnected-session send, or erased draft follows. Normal accepted sessions continue through the same owner checks.
- **Task consumption follows refreshed authority.** `ScheduledTasksDialog` applies `shouldRefuseManualRun` after refreshing the task, before either deleting a one-shot or dispatching a fresh child. The App reads the latest pause and connection state, so stale render closures cannot consume against an obsolete pause verdict. Recurring per-run dispatch is protected too, while a matching fully loaded connection or an unbound task on that connection can still run. A different bound ID is treated conservatively as a possible cold restore.
- **`/send`, `load`, and `resume` preserve their resource boundary.** `/send` without `--session-id` requests a fresh child and is refused before its RPC. An explicit target can still use an existing runtime (`byId` -> attach), and its backend overload response is mapped to the reactive hint and warning toast. On shared `startSessionSwitch` failure, an overload becomes a `load_session` or `resume_session` warning with `code: system_overloaded`, marked `_alreadyDispatched` to avoid a second error toast. Generic failures and aborts retain their previous handling; cold restore retry remains available when the host recovers.
- **Published worktree branches stay recoverable.** A post-publication overload invalidates the source workspace captured at the start of the request, not whichever workspace is selected when the error arrives. The persisted session ID can be opened explicitly once the host recovers. Ordinary branch callbacks keep their pending-Promise contract.
- **Warnings share the actual live detail.** `dispatchActionError` emits overload as a warning while other failures retain their original error tone. The sidebar's optional `onOverloadRefused` receives the App's current reason rather than a generic error placeholder. Embedders that do not supply that callback retain the existing `onError` fallback, and native disabled controls remain the hard UI boundary.

The poll/expiry/OR logic lives in a small `useDaemonOverloadPause` hook next to `useDaemonStatusReport`, so it is testable without rendering the App; the App owns the refusal state fed by the notice effect and composes the localized tooltip.

### Clickable overload diagnostics and slow-route hotspots (PR #18917)

- **Interactive sidebar strip + accessible live region.** The warning strip (expanded sidebar and compact rail icon) is an interactive `<button>` wired to `onInspectOverload` (defaulting to `onOpenDaemonStatus`). On compact rail hover (`onPointerOver`), the strip is excluded from the rail's floating navigation-hint popover so it does not duplicate its native `title` tooltip, while keyboard focus (`onFocusCapture`) still shows the popover since native `title` does not render on focus. An always-mounted `aria-live="polite" aria-atomic="true"` element — deliberately without `role="status"`, which on an always-mounted node would become a second match for every page-wide `getByRole('status')` query — is portaled into `portalRoot` in `App` (outside `container`, outside `.mobileDrawer`, and exempted alongside `[data-web-shell-toast-host]` from the docked-fullscreen `aria-hidden` sweep) and toggles only the stable onset sentence `t('sidebar.overloadPaused')` on `pollOverloaded && !managedMode` (omitting volatile 5 s poll numbers and mutable reason transitions, and staying empty on refusal-only pauses already announced by `ToastHost`).
- **Metrics-tab handoff and diagnostics card.** Clicking the strip opens `DaemonStatusDialog` directly on the `metrics` tab (while ordinary Daemon Status opens reset to `overview`) and renders an **Overload diagnostics** card above the tabs (localized across `en`, `zh-CN`, `zh-TW`, `ru`, `ar` in `daemon-overload-copy.ts`, kept outside the transcript export bundle). The dialog arbitrates overload freshness between `summary` and `full` reports by timestamp first (`full` is preferred only when strictly newer, or when `summary` is missing or not strictly newer and errored), unions any non-`system_overloaded` live issues from the fresher summary with full-only issues before allowing recovery to downgrade the toolbar status badge to `ok`, distinguishes live `Overloaded` from refusal cooldown (`Recovering`), poll-lag / older-daemon hints (`Paused`), and unsampled startup (`Sampling…`) via `overloadHintSource`, syncs the Overview `Load admission` row and toolbar status badge with `showOverloadCard`, suppresses the duplicate raw English `system_overloaded` issue row while the card is visible, renders localized "Thresholds not reported by this daemon" when `thresholds` is omitted, moves focus to `#daemon-tab-metrics` on "Open Metrics charts", renders `Avg (all)` and `Slow` (`slowCount`) columns with left-aligned route header, LTR-isolated `<MachineText>` cells, and compound selectors without `!important`, and copies plain-text diagnostics via `writeClipboardText` (plain-HTTP `execCommand` fallback) + `useCopiedFlash`.
- **Daemon slow-route telemetry and thresholds.** `resolveDaemonTelemetryRoute` collapses `GET /autofix-pr/watches` and `GET /workspaces/:workspace/autofix-pr/watches` to one canonical label, excludes long-lived `GET /session/:id/events` subscriptions by route label (keeping bounded request-scoped GET SSE routes such as `GET /workspaces/:workspace/artifact-library` counted in request metrics and slow-route hotspots), and forwards normalized routes to `DaemonMetricsRing.recordRequest`. `DaemonMetricsRing` aggregates a bounded ~60 s rolling window (12 sealed 5 s buckets + open window, capped at 256 routes per window — above the daemon's ~155 route-template cardinality) and surfaces `slowRoutesSnapshot()` as `runtime.metrics.slowRoutes` (emitted as `[]` when measured empty vs `undefined` when unreported/older daemon). Active `loadAdmission` snapshots also include `thresholds` so the UI never drifts from daemon limits.
- **Non-blocking `autofix-pr` watch scans.** `vouchedScanRoots` replaces its `O(N²)` pairwise `path.relative` nested check with an `O(N * depth)` ancestor-set walk, `vouchedScanRootsAsync` moves worktree vouching onto `node:fs/promises` (bounded concurrency 16), and `listAutofixPrWatches` pre-filters watch-bearing siblings asynchronously with per-clone in-flight coalescing (`preVouched: true` into `runStatus`) while isolating per-caller `assertGenerationOpen` checks.

### i18n

New keys in all four shipped catalogs (`en`, `zh-CN`, `zh-TW`, `ru`): `sidebar.overloadPaused` (strip label) and `sidebar.overloadDetail` (interpolating function formatting reason, load ratio, and event-loop lag). Only `en` and `zh-CN` are inlined into the document export bundle (`zh-TW` and `ru` are transcript-stubbed). The reactive path reuses the daemon's own message verbatim.

## Design decisions and rationale

- **Point of action, not a dashboard.** The sidebar header is where the gated operation lives; a strip there turns a surprise 503 into a visible, explained pause. Raw metrics already have a home in the status dialog.
- **Poll plus refusal, not poll alone.** A 5-second poll can lag the gate by up to one interval plus the gate's own debounce; the reactive refusal makes the first failed click immediately explanatory, and its TTL matches the daemon's retry hint so the UI never stays paused longer than the daemon advises without poll confirmation.
- **Poll alone is not enough either.** Without it the state only appears after a failed click, which is exactly the surprise this slice removes.
- **Reuse before refusal.** In `resolveSessionForWorkspace` the pause guard sits below both reuse branches (connected-session ownership, newest catalog session) and above allocation: GitDialog commit/PR generation allocates nothing and must keep working while overloaded; only `forceCreate`/allocation is refused.
- **Freshness bound on the poll verdict.** `useDaemonResource` retains the last payload across poll failures and while disabled, so `pollOverloaded` requires `enabled && error === undefined`; while status is unreachable or offline only the expiring refusal hint may pause the UI.
- **Mount-request tracking and hidden-tab gate.** The autoLoad/mount request is counted in the same in-flight accounting as interval polls, and the resource is enabled only while the tab is visible (a `visibilitychange` listener re-enables and reloads on return), so a backgrounded or saturated-daemon tab never stacks summary requests.
- **One managed exemption across every guarded entry point.** Every `App.tsx` guard carries `!managedModeRef.current` — `createNewSession`, `sendPrompt`, `ensureSessionForPrompt`, `resolveSessionForWorkspace`, `handleGoalSlashCommand`, `branchCurrentSession` (including an early checkpoint check before worktree preflight), the `!` inline-shell branch of `handleSubmit` (checked before command queuing when a new session would be required), `ensureAgentMentionSession` (returning `{ paused: true }` so `useAgentChatEntry` skips `collab.mention.noSession`), and both side-task creation boundaries. `createSideTask` keeps its public boolean contract while `createEmptySideTask` omits a duplicate error; `createSideTaskSession` also refuses a failed tab's Retry with an already-dispatched rejection. The `overloadPaused && !managedMode` prop goes to `WebShellSidebar` and `ArtifactPanel`. `ScheduledTasksDialog` instead receives `shouldRefuseManualRun`, applied after its server refresh and before consuming a one-shot or recording a per-run attempt. The predicate re-reads live pause and connection refs. Every per-run dispatch is considered allocation; a missing connection, loading transcript, or different bound session ID is treated conservatively as a possible cold restore. Only a matching connection with `status: connected` and no active transcript load, or an unbound task on such a connection, may reuse existing work. This avoids deleting a one-shot before a refused cold load without claiming that every bound ID is warm in the UI.
- **Explicit refusal contract.** `sendPrompt` returns `false` on the pause refusal; the composer submit and the settings language sync honor it (draft kept / no false success), `enqueueManualRun` rejects with `_alreadyDispatched: true` so `reportError` does not emit a duplicate error toast, and fire-and-forget callers are unaffected.
- **Derived OR, no merge machine.** Two sources with different lifetimes (render-derived vs expiring state) combine in one expression; storing a merged verdict would need reconciliation on every poll and every expiry.
- **Additive SDK field.** Older daemons omit `loadAdmission`, `thresholds`, and `slowRoutes`; optional fields keep the client compatible with them and with the opt-out flag (`enabled: false` never pauses), while `[]` vs `undefined` on `slowRoutes` cleanly separates measured-empty from unreported daemons.
- **Interactive-only overload copy module.** Placing the five-locale overload diagnostics strings in `daemon-overload-copy.ts` (imported only by `DaemonStatusDialog.tsx`) keeps the transcript export renderer bundle at zero-byte growth.
- **Single-flight without TTL cache.** Coalescing concurrent `autofix-pr/watches` scans only while in flight eliminates burst duplication across workspaces sharing one git clone without introducing stale post-settlement reads.

## Constraints and risks

- The poll adds one summary request per 5 seconds per open Web Shell; the summary is the cheap in-memory view already used by the status dialog.
- A daemon behind a proxy that strips the new status field degrades to reactive-only behavior, which is today's behavior plus the strip.
- The strip must not shift layout when it appears/disappears beyond its own row; it renders inside the existing nav container.
- **Slow-route per-window cap (256 routes).** `MAX_ROUTES_PER_WINDOW = 256` sits above the daemon's ~155 normalized route templates so normal traffic never triggers eviction. As a pathological backstop, when all 256 slots are full and a slow completion (`>= 250 ms`) arrives, the ring evicts the fastest fast-only entry first; if all 256 resident slots are already slow, it evicts the smallest-peak entry only when the incoming completion is slower (retaining the highest peaks; a completion not slower than any resident peak is dropped).
- **Single-flight watch scan boundary.** Coalescing keys on the exact ordered worktree list and clears immediately in `finally`; per-caller `assertGenerationOpen` checks run outside the shared promise so closing one workspace cannot abort or leak across another.

## Validation plan

- Component tests: sidebar renders the strip and disables the button (and early-returns from the create handler) while `overloadPaused`, and restores both when cleared; tooltip carries the detail string; compact rail hover suppresses duplicate tooltips while keyboard focus opens the popover; App mounts the polite `aria-live` live region (asserting the absence of `role="status"`) outside `.mobileDrawer` with stable onset text.
- Dialog & copy tests: `DaemonStatusDialog` resolves freshness between `summary` and `full` reports, pins `Overloaded` / `Recovering` / `Paused` / `Disabled` states, syncs the toolbar badge and suppresses duplicate `system_overloaded` issue rows, moves focus to `#daemon-tab-metrics`, renders `Slow` and `Avg (all)` columns with aligned LTR route cells, and copies over plain HTTP via `writeClipboardText` (`execCommand` fallback); `daemon-overload-copy` sweeps every field across all five locales.
- Daemon & CLI tests: `DaemonMetricsRing` verifies cross-window merge, 160-route no-eviction stability, and 256-cap peak-preserving eviction; `telemetry` collapses `autofix-pr/watches` labels and excludes the long-lived `GET /session/:id/events` subscription by route label, keeping bounded request-scoped GET SSE routes such as `GET /workspaces/:workspace/artifact-library` counted; `autofix-pr` verifies sync/async adversarial parity, linear scaling + `setImmediate` yield, single-flight coalescing, post-settlement eviction, and zero sync vouch calls (`preVouched: true`).
- Hook/App-level tests: poll overload drives the paused state (and drops on poll failure or `enabled: false`); a `system_overloaded` notice sets the expiring reactive state; expiry clears it; a non-overloaded poll does not clear an unexpired reactive hint; paused `!ls`, `/goal set`, `@`-mention, New side task, `createNewSession`, and unbound manual runs each emit a single warning toast without creating a session, and a paused unbound one-shot in `ScheduledTasksDialog` is refused before `runScheduledTask` consumes it. Paused `/branch` and checkpoint activation are refused before branch allocation or worktree preflight; ordinary checkpoint requests preserve their pending Promise and both worktree fallbacks await it. Branch/fork overload notices retain their operation and code, including a deferred branch-load refusal after publication, while `/fork` remains usable on the parent ACP runtime. Removal keeps a deleted session from blocking the view, Overview Back remains usable, and an overload arriving during async preflight preserves the draft. Refreshed cold-bound one-shot and recurring per-run dispatches are refused before consume/allocation, while a matching current session can still be reused. Missing-target `/send` is refused, an explicit warm target can be sent, and a real 503 triggers warning and reactive pause. Load/resume notices preserve operation/code, and a published worktree overload invalidates its source workspace. The sidebar warning callback preserves a no-new-session refusal instead of redirecting it to the ordinary error handler.
- `npm run build && npm run typecheck` plus the touched web-shell, cli, and sdk suites; live local `qwen serve` + headless Chromium E2E across 61 linked worktrees, plain-HTTP copy, focus handoff, and Arabic RTL.
- E2E plan: `.qwen/e2e-tests/daemon-overload-sidebar-indicator.md` (component-level matrix plus an optional live probe against a loaded daemon).

## Acceptance criteria

- While the daemon reports `loadAdmission.overloaded`, the sidebar shows the interactive warning strip (plus polite `aria-live` announcement) and "New task" is disabled with the reason tooltip; no creation entry point creates.
- Clicking the warning strip (expanded or compact rail) opens `DaemonStatusDialog` directly on the `metrics` tab with the overload diagnostics card showing localized trigger explanation, live readings vs active `runtime.loadAdmission.thresholds`, recent slow HTTP routes (`runtime.metrics.slowRoutes`, distinguishing measured `[]` from unreported `undefined` and rendering `slowCount` with LTR route isolation), and plain-HTTP-compatible clipboard copy.
- A `503 system_overloaded` refusal shows the strip immediately even if the poll has not caught up, renders a non-contradictory `Recovering` diagnostics state if live readings have already recovered, and clears after the 15-second hint unless the poll confirms overload.
- Recovery (poll reports not overloaded and no unexpired refusal) removes the strip, reconciles the dialog toolbar status badge, and re-enables creation.
- Daemons without the gate, or started with `--no-load-admission`, never show the strip.
- Concurrent `autofix-pr/watches` polls across multiple workspaces sharing one multi-worktree clone coalesce in flight and scan asynchronously without stalling the daemon event loop.

## Open questions

- None currently open (the previously deferred clickable strip → Metrics-tab diagnostics handoff shipped in PR #18917).

## Files affected

| File                                                                                   | Change                                                            |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `docs/design/daemon-overload-sidebar-indicator.md`                                     | English design doc                                                |
| `docs/design/daemon-overload-sidebar-indicator.zh-CN.md`                               | Chinese design doc                                                |
| `packages/cli/src/serve/managed-local-web.ts`                                          | Export shared `parseManagedLocalJavaUrl` for pre-monitor check    |
| `packages/cli/src/serve/routes/session/worktree-ownership-routes.ts`                   | Cold `worktree-restore` pre-disk overload check (warm unblocked)  |
| `packages/cli/src/serve/routes/session-worktree-restore.test.ts`                       | Cold overload 503 & warm negative-control tests                   |
| `packages/cli/src/serve/server.ts`                                                     | Default-bridge `loadAdmissionMonitor` ownership & disposal        |
| `packages/cli/src/serve/server-default-bridge-wiring.test.ts`                          | Default-bridge monitor lifecycle & pre-validation tests           |
| `packages/web-shell/client/App.tsx`                                                    | Poll + reactive state, root guards, branch completion & notices   |
| `packages/web-shell/client/App.test.tsx`                                               | App-level pause guard, branch completion & reactive notice tests  |
| `packages/web-shell/client/components/SessionOverviewPanel.tsx`                        | Detach selected standalone session before archiving               |
| `packages/web-shell/client/components/SessionOverviewPanel.test.tsx`                   | Standalone archive detach regression tests                        |
| `packages/web-shell/client/components/artifacts/ArtifactPanel.tsx`                     | `overloadPaused` disable on New side task                         |
| `packages/web-shell/client/components/dialogs/ScheduledTasksDialog.tsx`                | Pre-consume/pre-dispatch manual-run guard                         |
| `packages/web-shell/client/components/dialogs/ScheduledTasksDialog.test.tsx`           | Cold-bound and per-run guard tests                                |
| `packages/web-shell/client/components/sidebar/StandaloneRecents.tsx`                   | `newSessionDisabled` prop                                         |
| `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`                     | Strip, compact rail icon, disabled predicate, warning callback    |
| `packages/web-shell/client/components/sidebar/WebShellSidebar.module.css`              | Warning strip & disabled header-action styles                     |
| `packages/web-shell/client/components/sidebar/WebShellSidebar.overload-strip.test.tsx` | Strip/rail/disabled/menu/standalone tests                         |
| `packages/web-shell/client/components/workspace-agents/useAgentChatEntry.ts`           | `{ paused: true }` short-circuit for `@`-mentions                 |
| `packages/web-shell/client/daemon/session/DaemonSessionProvider.test.tsx`              | Deferred switch & overload wiring tests                           |
| `packages/web-shell/client/daemon/session/actions.ts`                                  | Overload notice metadata, `switchCompleted`, worktree-restore 503 |
| `packages/web-shell/client/daemon/session/actions.test.ts`                             | Overload operation/code, deferred branch & worktree-restore tests |
| `packages/web-shell/client/daemon/session/httpErrors.ts`                               | `isSystemOverloadedError` classifier                              |
| `packages/web-shell/client/daemon/session/httpErrors.test.ts`                          | Classifier shape & negative-control table                         |
| `packages/web-shell/client/daemon/session/types.ts`                                    | Optional `switchCompleted?: Promise<boolean>` contract            |
| `packages/web-shell/client/daemon/workspace/actions.ts`                                | Preserve `DaemonHttpError` on scheduled-task create/run           |
| `packages/web-shell/client/daemon/workspace/scheduledTasks.actions.test.ts`            | Scheduled-task 503 overload classification tests                  |
| `packages/web-shell/client/daemon/workspace/hooks/useDaemonOverloadPause.ts`           | Poll + expiry + freshness + OR hook                               |
| `packages/web-shell/client/daemon/workspace/hooks/useDaemonOverloadPause.test.ts`      | Poll/reactive/expiry/pending-retry freshness tests                |
| `packages/web-shell/client/daemon/workspace/hooks/useDaemonResource.ts`                | Retain settled poll error across pending retries                  |
| `packages/web-shell/client/daemon/workspace/hooks/useDaemonResource.test.tsx`          | Settled error retention across retry tests                        |
| `packages/web-shell/client/e2e/utils/mockDaemon.ts`                                    | Default healthy `GET /daemon/status` mock                         |
| `packages/web-shell/client/hooks/useSessionScheduledTasks.ts`                          | Forward overload manual-run refusal into shared helper            |
| `packages/web-shell/client/hooks/useSessionScheduledTasks.test.tsx`                    | Overload refusal forwarding test                                  |
| `packages/web-shell/client/i18n.tsx`                                                   | `en` overload keys                                                |
| `packages/web-shell/client/i18n-zh-cn.ts`                                              | `zh-CN` overload keys                                             |
| `packages/web-shell/client/i18n-zh-tw.ts`                                              | `zh-TW` overload keys                                             |
| `packages/web-shell/client/i18n-ru-part3.ts`                                           | `ru` overload keys                                                |
| `packages/web-shell/client/i18n.test.ts`                                               | Four-locale interpolation & parity test                           |
| `packages/web-shell/client/utils/scheduledTaskManualRun.ts`                            | Shared pre-consume/pre-dispatch manual-run overload guard         |
| `packages/web-shell/client/utils/scheduledTaskManualRun.test.ts`                       | Shared helper overload refusal & healthy control tests            |
| `packages/cli/src/commands/autofix-pr/state.ts`                                        | `O(N * depth)` nested-root filter & `vouchedScanRootsAsync`       |
| `packages/cli/src/commands/autofix-pr/state.test.ts`                                   | Linear scaling, sync/async parity & event-loop yield tests        |
| `packages/cli/src/commands/autofix-pr/status.ts`                                       | Export `STATE_FILE_RE` & optional `preVouched` flag               |
| `packages/cli/src/serve/daemon-metrics-ring.ts`                                        | Bounded ~60 s slow-route window & `slowRoutesSnapshot()`          |
| `packages/cli/src/serve/daemon-metrics-ring.test.ts`                                   | Slow-route aggregation, eviction & 256-cap slow-route priority    |
| `packages/cli/src/serve/daemon-status.ts`                                              | Expose `runtime.metrics.slowRoutes` (incl. `[]` when measured)    |
| `packages/cli/src/serve/daemon-status.test.ts`                                         | `slowRoutes` presence, measured-empty `[]` & omission tests       |
| `packages/cli/src/serve/load-admission.ts`                                             | Expose active `thresholds` on `LoadAdmissionSnapshot`             |
| `packages/cli/src/serve/load-admission.test.ts`                                        | Threshold snapshot assertions                                     |
| `packages/cli/src/serve/routes/autofix-pr-watches.ts`                                  | Async worktree scan & per-clone in-flight coalescing              |
| `packages/cli/src/serve/routes/autofix-pr-watches.test.ts`                             | Single-flight coalescing & per-caller generation isolation tests  |
| `packages/cli/src/serve/routes/daemon-status.ts`                                       | Forward `getSlowRoutes` into status builder                       |
| `packages/cli/src/serve/run-qwen-serve.ts`                                             | Wire `getSlowRoutes` & normalized route forwarding                |
| `packages/cli/src/serve/server/telemetry.ts`                                           | Collapse `autofix-pr/watches` routes & forward route to ring      |
| `packages/cli/src/serve/server/telemetry.test.ts`                                      | Collapsed watch route & `recordRequest` route forwarding tests    |
| `packages/sdk-typescript/src/daemon/types.ts`                                          | Additive `DaemonSlowRouteSummary` & `loadAdmission.thresholds`    |
| `packages/sdk-typescript/src/daemon/index.ts`                                          | Export `DaemonSlowRouteSummary`                                   |
| `packages/sdk-typescript/test/unit/daemon-public-surface.test.ts`                      | Public-surface type fence for `thresholds` & `slowRoutes`         |
| `packages/web-shell/client/components/dialogs/DaemonStatusDialog.tsx`                  | Overload diagnostics card, slow-route table, tab focus & copy     |
| `packages/web-shell/client/components/dialogs/DaemonStatusDialog.module.css`           | Overload diagnostics card & LTR `.slowRoutesRoute` styles         |
| `packages/web-shell/client/components/dialogs/DaemonStatusDialog.test.tsx`             | Diagnostics card, plain-HTTP copy, status sync & focus tests      |
| `packages/web-shell/client/components/dialogs/daemon-overload-copy.ts`                 | Five-locale interactive overload diagnostics copy & formatter     |
| `packages/web-shell/client/components/dialogs/daemon-overload-copy.test.ts`            | Five-locale completeness, zh-TW glyph & plain-text format tests   |
| `packages/web-shell/client/components/rtl-code-direction.css.test.ts`                  | LTR isolation guard for `.slowRoutesRoute`                        |
| `packages/web-shell/client/daemon/index.ts`                                            | Re-export `DaemonSlowRouteSummary`                                |
| `packages/web-shell/client/daemon-react-sdk.ts`                                        | Re-export `DaemonSlowRouteSummary`                                |
| `packages/web-templates/src/export-html/build.mjs`                                     | Merged-tree export-size budget re-track                           |
