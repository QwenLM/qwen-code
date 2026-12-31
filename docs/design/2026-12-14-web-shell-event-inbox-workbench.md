# Web Shell Event Inbox Workbench (Event Stream + Right-Side Interactive Handling)

[English](2026-12-14-web-shell-event-inbox-workbench.md) | [简体中文](2026-12-14-web-shell-event-inbox-workbench.zh-CN.md)

- **Status:** Implemented (Phase 1 frontend interactive loop; zero daemon protocol changes)
- **Date:** 2026-12-14
- **Scope:** `packages/web-shell` client only

## Problem

Under high-concurrency Daemon workloads (20+ trusted workspaces, 40–50 live sessions, 15–20 concurrent active prompts, dozens of background tasks and open PRs), static session tables lose **state-transition edges** and force users to switch between multiple views (Session Overview, PR status, Daemon Status, individual chats) to figure out what just happened and what needs action right now.

Meanwhile, feeding raw ACP pipe traffic (~50 messages/sec) directly into a workbench would flood the UI into an unreadable log tail. Users need an **actionable, state-transition Event Inbox** paired directly with **in-place right-side session handling** so they can triage incoming events one by one without leaving the workbench or losing queue filters, scroll position, or live transition history.

## Goals

1. **Event-driven workbench entry (`/event-inbox`)**: Accessible from the sidebar primary navigation on desktop, rail, and mobile drawer (URL-addressable as a `WebShellPage`).
2. **State-transition Event Engine (`event-inbox-model.ts`)**:
   - Synthesizes immediate baseline actionable events across all visible trusted workspaces and standalone sessions, plus active daemon-level health issues (`channel_restore_failed`, etc.).
   - Detects real-time transition edges across `live-state` / catalog updates (`running -> idle` turn completions, child session completions/failures, new approvals/questions, new turn errors, and PR signal transitions such as `pendingCi -> failingCi` or `open -> merged`).
   - Enforces severity tiers (**P0 Blocking**, **P1 Deliverable / Review / Cleanup**, **P2 Activity / Memory**), deduplicates by `(entityKey, kind)` with occurrence counts, **auto-resolves** cleared conditions into a bounded Resolved history ring (`MAX_RESOLVED_EVENTS = 200`), and supports **fingerprint-aware Ack** persisted in `localStorage` (unchanged events stay quiet; a new transition or PR signal change changes the fingerprint and automatically wakes the item back up).
3. **Right-side in-place interactive handling (`EventInboxSidePane.tsx`)**:
   - Wide containers (`>= 960px` via `ResizeObserver`): master-detail split layout with a resizable, keyboard-accessible splitter (`role="separator"`, clamped `[0.30, 0.60]`, persisted in `localStorage`) so the left Event Inbox and right interactive `ChatPane` scroll independently.
   - Narrow / mobile containers (`< 960px`): full-width in-panel overlay while keeping the underlying Event Inbox mounted (preserving filters, scroll, ack state, and observed live transitions).
   - Strict single-active `DaemonSessionProvider` (isolated `clientId`, switching unmounts and detaches the previous session) with `useSuspendDaemonSessionEventStream` deduplication when attached to the same `(sessionId, productContext)` as the outer main chat.
   - Triage-closing toolbar: event context banner, `Previous / Next` (`Alt+ArrowUp` / `Alt+ArrowDown`), **`Done & Next`** (`Alt+E`, acknowledges P1/P2 and advances to the next actionable event), in-place `Stop` / `Release memory` / `Archive` controls with trust and duplicate-ID guards, `Open in main window`, and `Close` (`Escape` when focus is outside inputs/dialogs).
   - Graceful fallbacks for non-embeddable targets: daemon-level issues render a structured diagnostic card with direct jump to Daemon Status; realtime voice (`qwen-live`) and removed-worktree sessions show a clear fallback card with direct open in main window.
4. **Zero collision & ratchet compliance**:
   - Zero edits to `SessionOverviewPanel.tsx` or `components/overview/*`.
   - `App.tsx` and `WebShellSidebar.tsx` net line growth strictly within the diff-scoped TS file-size ratchet hard cap (`<= +30` net lines each).
   - Full 5-locale i18n coverage (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with an empty transcript stub registered in `vite.lib.config.ts`.

## Non-Goals

- Daemon control-plane SSE (`GET /daemon/events`) — intentionally deferred to Phase 2 so this PR validates the full UX loop immediately with zero cross-package or backend protocol changes.
- Multi-pane background SSE caching — explicitly avoided to protect HTTP/1.1 connection headroom and high-load daemon resources.
- Persistent server-side event storage — short-term transitions live in memory and ack watermarks live in `localStorage`.

## Design

### 1. Module Layout (`packages/web-shell/client/components/event-inbox/`)

- `event-inbox-types.ts`: Event kinds, severities (`p0` / `p1` / `p2`), inbox tabs (`inbox` / `all` / `resolved`), filter facets, `EventInboxItem`, `ResolvedInboxItem`, `EventInboxSideSessionHost`, and `EventInboxDaemonIssue`.
- `event-inbox-model.ts`: Pure state-transition synthesizer (`reconcileEventInbox`), fingerprint generation, ack persistence, filtering, priority/recency sorting, and queue neighbor navigation (`resolveInboxNavigation`).
- `event-inbox-actions.ts`: Single-event in-place controls (`cancel`, `release`, `archive`) with cross-workspace trust, duplicate-ID ambiguity, realtime-voice, and standalone refresh isolation guards.
- `event-inbox-messages.ts` & `event-inbox-messages.transcript-stub.ts`: Dedicated 5-locale catalog + empty transcript build stub.
- `EventInboxSidePane.tsx` & `EventInboxSidePane.module.css`: Right-side interactive `ChatPane` container, SSE suspension reporter, terminal-archived reporter, daemon issue diagnostic view, and non-embeddable fallback view.
- `EventInboxPanel.tsx` & `EventInboxPanel.module.css`: Master-detail split workbench, `ResizeObserver` wide/narrow switch, draggable & keyboard splitter, filter/tab toolbar, event cards, and live catalog + status-report + daemon-status data wiring.

### 2. Event Taxonomy & Lifecycle

| Severity | Kind                    | Trigger                                                                                             | Auto-Resolve Condition                                     | Ackable?                        |
| -------- | ----------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------- |
| P0       | `permission_requested`  | `status === 'needsApproval'`                                                                        | Approval resolved or session removed                       | No (must act/cancel)            |
| P0       | `question_asked`        | `status === 'askUserQuestion'`                                                                      | Question answered or session removed                       | No (must act/cancel)            |
| P0       | `turn_errored`          | Non-child `status === 'error'`                                                                      | Session resumes running, clears error, or archived/deleted | Yes                             |
| P0       | `sub_session_failed`    | Child session `status === 'error'`                                                                  | Child resumes running, clears error, or archived/deleted   | Yes                             |
| P0       | `daemon_issue`          | Active daemon status warning/error                                                                  | Issue disappears from daemon status                        | Yes                             |
| P1       | `pr_attention`          | Open PR needs action (conflict, failing CI, changes requested, unresolved threads, behind, blocked) | PR becomes healthy/merged or session archived              | Yes (wakes on PR signal change) |
| P1       | `turn_completed`        | Live edge `running -> idle` (non-error, non-child)                                                  | Session resumes running or archived/deleted                | Yes                             |
| P1       | `sub_session_completed` | Live edge `running -> idle` (non-error, child session)                                              | Child resumes running or archived/deleted                  | Yes                             |
| P1       | `pr_merged_cleanup`     | All bound PRs merged, no open PR                                                                    | Session archived/deleted or new open PR bound              | Yes                             |
| P2       | `pr_ready_to_merge`     | Open PR `mergeReady`                                                                                | PR merged/closed or attention signal appears               | Yes                             |
| P2       | `background_running`    | `hasRunningBackgroundTasks` or active running session (shown in `All` tab)                          | Background work settles                                    | Yes                             |
| P2       | `session_idle_resident` | Non-current idle live session without active/background work (shown in `All` tab)                   | Released from memory, resumes running, or archived         | Yes                             |

### 3. Live-State Sharing & Host Wiring

- `use-app-workspace-live-state.ts` treats `activePanel === 'event-inbox'` identically to `activePanel === 'sessions'` for `overviewOpen`, reusing the single app-level batched `POST /sessions/live-state` poller with zero duplicate workspace polling.
- `App.module.css` uses `.panelBody:has([data-web-shell-event-inbox="true"])` to switch the panel body into a zero-padding, full-height flex container so left and right panes scroll independently without affecting any other panel.
- `App.tsx` passes a compact `sideSessionHost` (matching `SplitView` capabilities) while staying within the `+30` net-line ratchet cap.

## Verification Plan

1. **Unit & Model Tests (`event-inbox-model.test.ts`, `event-inbox-actions.test.ts`, `event-inbox-i18n.test.ts`)**:
   - Baseline synthesis across P0/P1/P2, live edge transitions (`running -> idle`, child completion/failure, PR status transitions), deduplication with occurrence counts, auto-resolution into bounded resolved history, fingerprint-aware ack wake-up, priority/recency ordering, filtering, queue navigation, action trust/duplicate-ID/standalone guards, and 5-locale + transcript stub parity.
2. **Component Tests (`EventInboxPanel.test.tsx`)**:
   - Selecting an event mounts the interactive right pane without unmounting the inbox; switching events replaces the single active provider; same-session SSE suspension works; `Done & Next` acks and advances; `Alt+ArrowUp`/`Alt+ArrowDown`/`Alt+E`/`Escape` shortcuts; live auto-resolution updates the inbox without yanking focus out of the active chat; narrow `< 960px` overlay preserves filters and state; daemon-issue and realtime-voice fallbacks; inline archive control (stop/release/archive guards and routing are covered by `event-inbox-actions.test.ts`); persisted ack round-trip stays quiet on remount and wakes on PR signal changes; malformed persisted ack JSON is ignored.
3. **Static & Build Gates**:
   - `npm run build`, `npm run typecheck`, `scripts/ts-file-size-ratchet.mjs`, Prettier, oxlint, ESLint, and existing `navigation.test.tsx` / `WebShellSidebar` / `build-artifact.test.ts` suites.
4. **Real Browser E2E (`web-shell.event-inbox.spec.ts`)**:
   - Chromium Playwright verification against the built Web Shell covering desktop sidebar navigation and `/event-inbox` routing, wide split layout geometry, a real live-state edge transition (`running -> idle` surfacing a new `turn_completed` card), `Done & Next`, the Resolved tab, Escape handling for search, composer draft, and splitter, and the narrow mobile in-panel overlay. Before/after screenshots are attached to the PR description as out-of-band evidence; the spec itself asserts no screenshots or sent messages.

## Acceptance Criteria

- Users can open `/event-inbox` from the sidebar on desktop, rail, and mobile.
- Actionable P0/P1/P2 events appear immediately, live transitions (`running -> idle`, approvals, errors, PR changes) surface automatically without page reload, and cleared items auto-resolve cleanly.
- Clicking an event opens the full interactive session on the right (or in-panel overlay on narrow screens) without losing inbox filters, scroll position, or transition history.
- `Done & Next`, `Previous / Next`, and inline Stop / Release / Archive controls complete the single-screen triage loop.
- All 5 locales, transcript stub, file-size ratchet, unit tests, and Chromium E2E checks pass.
