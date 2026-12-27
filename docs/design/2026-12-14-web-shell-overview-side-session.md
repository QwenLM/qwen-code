# Web Shell Session Overview: Side-by-Side Interactive Session Pane

[English](2026-12-14-web-shell-overview-side-session.md) | [简体中文](2026-12-14-web-shell-overview-side-session.zh-CN.md)

- **Status:** Implemented (merged in #20576)
- **Date:** 2026-12-14
- **Scope:** `packages/web-shell` frontend only (zero backend / daemon protocol changes)

## Problem Statement

Under high-concurrency daemon workloads (dozens of active sessions, sub-sessions, and bound PRs across multiple workspaces), users rely on the **Session Overview** (`SessionOverviewPanel`) as their mission-control triage queue.

Today, clicking any session row or title in Session Overview invokes `handleOpenSessionFromOverview` (`App.tsx`), which immediately calls `closePanel()` and `showChat()`, unmounting `SessionOverviewPanel`. Returning to the overview resets search text, status filter, workspace exclusions, parent/child group expansion, pagination, and scroll position. Triaging 15–30 waiting, errored, or active sessions therefore incurs constant context loss and repeated queue reconstruction.

Existing multi-session surfaces solve different jobs and do not fill this gap:

- **Split View (`SplitView`)** tiles 2–4 long-lived sessions side by side, bounded by `MAX_SPLIT_PANES`; it is designed for sustained side-by-side monitoring rather than scanning and acting through a 30+ item queue.
- **Session Details Tooltip** only exposes read-only metadata, without transcript context, approval cards, or composer input.

## Goals

1. **Zero-jump triage pipeline on wide screens:** Clicking a session row or title opens a **full interactive session pane** on the right side of Session Overview by default while keeping the queue live on the left with all filters, search, expansion, pagination, and bulk selections intact.
2. **Fast queue traversal:** Provide Previous / Next navigation (`Alt+ArrowUp` / `Alt+ArrowDown` or header buttons), current queue position (`N / M`), one-click **Open full screen** (switch to main chat), **Open in new tab**, and **Close** (`Escape` when not editing/in a modal).
3. **Adaptive layout without horizontal clutter:**
   - **Resting state (no side session open):** Preserve the exact full-width table (5 columns, plus the conditional `model` column when `session_context` is available), row height, sticky/static footer behavior, and narrow-width scrolling contracts.
   - **Desktop side-by-side (`container width >= 960px`):** Automatically switch the left overview into a compact queue view (checkbox + title cell with inline status/queue/background/PR/time strip, hiding the wide `status`, `model`, `updatedAt`, and `actions` columns) and add a resizable vertical splitter (persisted ratio, keyboard-accessible).
   - **Narrow / mobile viewports (`container width < 960px`):** Present the interactive session as an in-panel full-bleed overlay while keeping the overview table mounted underneath so closing returns to the exact prior filter, expansion, and scroll state.
4. **Opt-out preference:** Offer a persisted **Side panel** toggle in the overview toolbar (default ON when the host provides `sideSessionHost`) so users who prefer full-page jumps can switch back with one click.
5. **Single active connection & SSE hygiene:** Mount at most one `DaemonSessionProvider` in the side pane at a time (unmounting/detaching the prior session on switch) and suspend the outer main-chat SSE stream via `useSuspendDaemonSessionEventStream` whenever the side pane holds a healthy live connection to the exact same session and context.

## Scope Boundaries

- **In scope:**
  - `packages/web-shell/client/components/overview/*` new side-session modules, model helpers, styles, and localized messages (all 5 shipped locales + empty transcript stub).
  - Minimal wiring in `SessionOverviewPanel.tsx`, `SessionOverviewPanel.module.css`, `App.tsx`, and `App.module.css`.
  - Unit/component tests and Playwright E2E coverage.
- **Out of scope:**
  - Daemon HTTP/SSE API changes or new capabilities.
  - Multi-tab side-pane caching (explicitly rejected to protect browser HTTP/1.1 connection slots and daemon load).
  - Changes to `SplitView.tsx` or `WebShellSidebar.tsx`.

## Proposed Solution

### 1. Host Integration Contract (`overview-side-session-types.ts`)

`SessionOverviewPanel` accepts an optional `sideSessionHost?: OverviewSideSessionHost` prop carrying the chat-pane host callbacks already available in `App.tsx` (error/toast reporting, slash-command handler, model management, right-panel turn-output opener, context-usage/monitor hooks, customization, workflow/plan flags).

- When `sideSessionHost` is provided (production `App.tsx`), the toolbar shows the persisted **Side panel** toggle (default ON) and row/title clicks open in the side pane by default.
- When `sideSessionHost` is omitted (embedded or legacy callers that do not host nested `ChatPane` instances), `SessionOverviewPanel` gracefully falls back to invoking `onOpenSession` directly without showing the toggle.

### 2. Modular Architecture under `components/overview/`

To keep `App.tsx` and `SessionOverviewPanel.tsx` well within the repository file-size ratchet budgets:

- `overview-side-session-types.ts`: `OverviewSideSessionHost` and `OverviewSideSessionTarget` types.
- `overview-side-session-model.ts`: Pure helpers for:
  - Reading/writing the `Side panel` enabled preference (`qwen-web-shell-session-overview-side-panel`, default `true`) and split ratio (`qwen-web-shell-session-overview-split-ratio`, default `0.42`, clamped to `[0.30, 0.65]`).
  - Determining whether a `SessionCard` is eligible for the side pane (excludes live voice sessions `isLiveVoiceCard` and removed-worktree sessions without an active session; standalone and cross-workspace sessions are supported).
  - Resolving queue neighbors (`resolveSideSessionNavigation`) across `displayRows` so Previous / Next traverses only navigable sessions in current display order.
- `OverviewSideSessionPane.tsx`: Self-contained interactive side pane:
  - Dedicated header bar with back/close button, session title, workspace/branch context, bound `SessionPrBadge`, queue position + Previous/Next buttons, **Open in chat** (full screen), and **Open in new tab** (when non-standalone and unambiguous).
  - `ErrorBoundary` scoped to the side session so a malformed transcript block never white-screens the overview.
  - `DaemonSessionProvider` configured with an isolated `clientId` (`overview-side:${instanceId}:${kind}:${sessionId}`), scoped `workspaceCwd` or `sessionContext` (`{ kind: 'standalone' }`), `autoConnect`, `subagentTranscriptMode="summary"`, and `suppressOwnUserEcho`.
  - `SidePaneLiveReporter` + `useSuspendDaemonSessionEventStream` to suppress duplicate outer-session SSE only when the side pane is live and matches the outer session's identity and product context AND the outer connection has settled (neither loading nor catching up).
  - `SidePaneArchivedReporter` to detect the terminal archived state (409 `session_archived`) and display an archived notice banner inside the side pane.
  - `<ChatPane embedded ... />` providing full interactive transcript, permission approvals, AskUserQuestion handling, composer submission, turn cancellation, and model/mode controls.
- `OverviewSplitShell.tsx` & `OverviewSideSessionPane.module.css`:
  - Uses `ResizeObserver` on the outer shell to decide between desktop side-by-side (`width >= 960px`) and narrow overlay (`width < 960px`).
  - Renders a pointer- and keyboard-accessible vertical splitter (`role="separator"`, arrow-key step, double-click reset) in side-by-side mode, clamping pane widths (`left >= 320px`, `right >= 420px`).
  - Sets `data-web-shell-overview-split="true"` only while a side session is open; `App.module.css` uses `.panelBody:has([data-web-shell-overview-split="true"])` to switch the outer container to a zero-padding, full-height flex frame so left and right panes scroll independently with zero double scrollbars, while leaving the resting layout pixel-identical.

### 3. Compact Queue Mode & Lifecycle Edge Cases

- **Compact columns while side-by-side:** When desktop side-by-side is active, `SessionOverviewPanel` sets TanStack Table `columnVisibility` to hide `status`, `model`, `updatedAt`, and `actions`, and enables `.compactProgressStrip` so `OverviewMobileProgressStrip` renders status, queued count, background badge, PR signal, child aggregate badges, and relative time directly beneath the session title—eliminating horizontal scrollbars in the left pane.
- **Active row highlight:** The row currently open in the side pane receives the `.activeRow` accent tint/leading bar (applied to sticky cells as well) and `aria-current="true"` on its title button, visually distinct from checkbox bulk selection (`data-state="selected"`).
- **Bulk / single archive or delete:** When an archive or delete succeeds for the currently previewed session identity, the side pane automatically closes cleanly to avoid dangling SSE attaches after destructive cleanup.
- **Live voice sessions:** Always fall back to `onOpenSession` so real-time voice sessions open in their dedicated full surface.
- **Removed worktrees:** Continue to go through `restoreWorktree` (requiring explicit recovery before attaching).
- **Managed Agent fleet tabs:** In the Managed shell the overview aggregates Local daemon sessions and Managed Agent sessions under provider tabs. Local rows keep the side-pane behavior, while Managed rows keep their own direct-open routing. The Managed-only tab hides the Local queue, so selecting it closes any open side pane (its Previous/Next queue would otherwise walk rows the user cannot see) and hides the **Side panel** toggle; returning to All/Local leaves the pane closed until a row is clicked again.
- **Keyboard ergonomics:** `Alt+ArrowUp` / `Alt+ArrowDown` step through the queue while a side session is open; `Escape` closes only the side pane and stops the event before App's global `activePanel` Escape handler can also close the underlying overview panel. The composer auto-focuses when `ChatPane` mounts, so on open and after every session switch the pane hands initial focus from the composer to the pane region, making both shortcuts work immediately; a late programmatic composer focus — such as React StrictMode's second dev-only invocation of the remounted editor's mount effect — is re-handed to the pane until the user interacts with the pane (for example clicking a suggestion or tabbing or clicking into the composer), after which focus stays there. Both shortcuts yield to editable fields, composers, terminals, menus/popovers, and open modal surfaces (including modals inside shadow-root portal roots), checking the keyboard event's composed path so interactions inside shadow DOM keep their own key handling.

## Design Decisions and Rationale

| Decision                            | Choice                                                   | Rationale                                                                                                        |
| ----------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Default click action on desktop     | Open in side pane (with persisted toggle to revert)      | Directly eliminates context loss for high-frequency triage; one toggle restores full-page navigation.            |
| Interactive vs. read-only side pane | Full interactive `ChatPane`                              | Read-only preview forces an extra jump to approve tools or send follow-ups, cutting throughput in half.          |
| Connection lifecycle                | Single active `DaemonSessionProvider`, unmount on switch | Prevents exhausting HTTP/1.1 per-origin connection limits and avoids idle SSE pressure on high-load daemons.     |
| Layout adaptation trigger           | Container `ResizeObserver` (`>= 960px`)                  | Works accurately both in full browser windows and embedded narrow Web Shell hosts.                               |
| Full-height framing                 | CSS `:has([data-web-shell-overview-split="true"])`       | Keeps `App.tsx` diff minimal and guarantees zero regressions to resting row density and sticky footer contracts. |

## Constraints and Risks

- **File-size ratchet:** `App.tsx` (> 5,000 lines, max +30 net lines) and `SessionOverviewPanel.tsx` (> 2,000 lines, advisory at +80 net lines). Mitigated by placing new UI/state/types in dedicated `components/overview/` files and keeping `App.tsx` wiring under 25 lines.
- **Duplicate SSE / approval overlay:** Opening the currently active main-chat session in the side pane could otherwise run two SSE streams. Mitigated via `SidePaneLiveReporter` + `useSuspendDaemonSessionEventStream` matching both `sessionId` and workspace/standalone context.
- **Existing E2E expectations:** `web-shell.session-overview.spec.ts` asserts that clicking a row closes the overview and navigates to `/session/...`. This test must be updated to cover both the new default side-pane flow (including **Open in chat**) and the toggled-off full-page navigation flow.
- **Five-locale i18n parity:** All new keys live in `overview-messages.ts` across `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`, with `overview-messages.transcript-stub.ts` staying empty.

## Validation Plan

1. **Unit & component tests (`vitest`):**
   - Pure model tests (`overview-side-session-model.test.ts`): preferences persistence/clamping, eligibility rules (workspace, standalone, live voice, removed worktree), queue prev/next navigation.
   - Component tests (`overview-side-session.test.tsx`): default side-pane opening on click, switching sessions (single active provider unmount), compact column visibility toggle, active-row highlight vs. checkbox selection, Prev/Next navigation & keyboard shortcuts, Open in chat / Open in new tab / Close, Side panel toggle off reverting to direct `onOpenSession`, live voice fallback, closing when previewed session is archived/deleted, SSE suspension guard when matching current session + context, narrow container overlay mode preserving filters/state.
   - `overview-i18n.test.ts`: 5-locale key parity, placeholder interpolation, no simplified glyphs in `zh-TW`, transcript stub parity.
2. **Static & build gates:** `npm run build`, `npm run typecheck`, `scripts/ts-file-size-ratchet.mjs`, Prettier, ESLint.
3. **Real browser verification (Playwright / Chromium):**
   - Updated and expanded `web-shell.session-overview.spec.ts` running against production-built Web Shell.
   - `web-shell.managed-fleet-overview.spec.ts` covers the Managed shell interplay: Local rows open in the side pane, and the Managed-only tab closes it and hides the toggle.
   - Capture before/after real Chromium screenshots (resting full-width overview vs. desktop side-by-side interactive session pane + narrow overlay) for PR documentation.

## Acceptance Criteria

- Clicking a session row or title in Session Overview (with `sideSessionHost` and Side panel enabled) opens a full interactive `ChatPane` on the right on containers `>= 960px`, without unmounting the overview or losing search/filter/group/selection/page state.
- Clicking another row switches the right pane immediately while unmounting the previous session provider; Previous/Next buttons and `Alt+ArrowUp`/`Alt+ArrowDown` traverse navigable rows in current display order, and work immediately after opening or switching without clicking the pane header first.
- Left overview automatically enters compact queue mode while side-by-side is open (no horizontal scrollbar at any split ratio, including the narrowest 320px left column, to read title, status, queue/background/PR pills, or relative time) and restores the full-width table (5 columns, plus the conditional `model` column when available) when closed.
- Narrow containers (`< 960px`) open the session as an overlay over the mounted overview and return to the preserved overview state on back/close.
- Toggling **Side panel** off persists across remounts and restores direct full-page navigation on row/title click.
- All 5 shipped locales resolve every new message key cleanly, and all unit, E2E, typecheck, lint, and file-size ratchet checks pass.
