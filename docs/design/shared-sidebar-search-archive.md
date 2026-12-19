# Shared Sidebar Search and Archive (sidebar-core S5)

[English](shared-sidebar-search-archive.md) | [简体中文](shared-sidebar-search-archive.zh-CN.md)

## Problem and current state

The Web Shell left sidebar has two backends — the local Daemon and the hosted
Managed agent — but the search dialog and the archived-sessions list were each
written once per backend. `components/sidebar/SessionSearchDialog.tsx` mixed the
dialog chrome (portal, focus, IME-safe Escape, query header, scroll body,
keyboard-hint footer) with the Daemon content-search controller
(`use-session-search`). `components/sidebar/ArchivedSessionsPanel.tsx` was a
presentational layout but typed to `DaemonSessionSummary` and the Daemon filter
unions, so a Managed adapter could not drive it without importing the Daemon
SDK. `components/managed/ManagedArchivedSessions.tsx` re-implemented its own
loading / error-retry / load-more markup. The duplicated chrome and feedback
markup drift independently, and accessibility or mobile fixes have to be applied
twice.

## Goals

- Extract the genuinely shared, backend-agnostic UI into `client/sidebar-core`:
  the search dialog shell, the archived-sessions layout, and the async list
  feedback (error + retry, load more).
- Wire the shared modules into the existing production paths so there is one
  copy of each piece of UI.
- Preserve every current behavior: portal and focus handling, archived lazy
  loading, pagination, per-source independent failure and cancellation, Managed
  never falling back to the Daemon, and no fabricated body search for Managed.

## Scope boundaries

In scope: `SessionSearchDialog.tsx`, `ArchivedSessionsPanel.tsx`,
`ManagedArchivedSessions.tsx`, the search/archive region of
`WebShellSidebar.tsx` (only if wiring requires it), the new `sidebar-core`
modules, their tests, and this bilingual design.

Out of scope (owned by other slices): session rows, workspace grouping, the
outer sidebar Rail, `App.tsx`, `ManagedSessionsPage.tsx`,
`ManagedAgentWebShell.tsx`, and any backend. Cross-entry search wiring (giving
Managed its own title-search source through the shared shell) is slice S7.

## Proposed solution

Three shared modules under `client/sidebar-core`, each free of backend imports:

- `SearchDialogShell.tsx` — the dialog chrome. Props: `query`, `onQueryChange`,
  `onClose`, `restoreFocus`, `loading`, `showNavigateHints`, `contentRef`,
  `inputAriaControls`, `inputActiveDescendant`, `statusRegion`, `children`. It
  owns the portal markers (`data-web-shell-dialog`, `data-keyboard-scope`),
  auto-focus of the input, focus restore on close, the IME-safe Escape guard,
  the query header (icon, input, spinner, close), the scrollable body (resetting
  scroll on query change), and the footer hints. The result list, progress and
  failure handling are supplied by the caller.
- `ArchivedSessionsLayout.tsx` — the archived layout, generic over the session
  row type `T` with string filter values. It renders the filter toolbar,
  per-workspace groups with independent pagination and failure/retry, the
  `managedContent` / `standaloneContent` slots, and the empty states.
- `AsyncListFeedback.tsx` — `ListErrorRetry` (inline or stacked) and
  `ListLoadMore` (centered outline with spinner, or ghost). Both disable while
  loading so a source cannot be re-queried twice.

Adapters keep backend specifics at the boundary:

- `SessionSearchDialog.tsx` becomes the Daemon adapter: it still calls
  `useSessionSearch`, owns scope/selection/keyboard navigation, and renders the
  progress region, banners and listbox as children of `SearchDialogShell`.
- `ArchivedSessionsPanel.tsx` becomes a thin Daemon-typed facade over
  `ArchivedSessionsLayout<DaemonSessionSummary>`, re-exporting the Daemon option
  types and casting the layout's string filter callbacks back to the Daemon
  unions. `WebShellSidebar.tsx` keeps importing it unchanged.
- `ManagedArchivedSessions.tsx` consumes `ListErrorRetry` and `ListLoadMore`
  (ghost) for its error and pagination display; its provider calls, cancellation
  and status callbacks are unchanged.

## Design decisions and rationale

- The shell takes `children` plus a `statusRegion` slot rather than a generic
  search controller, because Managed has no body search and must not fabricate
  one. A future Managed title-search source (S7) plugs into the same shell
  without the shell knowing either backend.
- The layout is generic over `T` and uses string filter values so it imports no
  SDK type. The Daemon facade restores the precise unions at the boundary, so
  existing callers and tests keep their types.
- Feedback components keep a single appearance knob (`inline`, `ghost`) to
  preserve each caller's current pixels rather than converging appearances in
  this slice; behavior (alert role, disabled-while-loading, spinner) is shared.
- A dedicated `sidebar-core/boundary.test.ts` mirrors the `chat-core` guard:
  zero Daemon imports (value or type, static or dynamic) recursively across
  `sidebar-core/**`, with a negative control so the gate cannot pass vacuously.

## Constraints

- `sidebar-core/**` must not import `@qwen-code/sdk`, the Daemon client, the
  Daemon React SDK, or any `daemon/` module — even type-only. The managed-host
  bundle graph (guarded by `chat-core/boundary.test.ts`) reaches
  `AsyncListFeedback` through `ManagedArchivedSessions`, so this keeps the
  managed-host boundary clean.
- No `managedMode` branching inside shared components; capability differences
  stay in the adapters.
- No UI duplication: each piece of markup lives once in `sidebar-core`.

## Risks

- Moving the IME Escape guard and focus handling into the shell could regress
  dialog dismissal or focus restore; covered by `SearchDialogShell.test.tsx` and
  the existing `SessionSearchDialog` tests.
- The facade's string-to-union casts could mask an invalid filter value; the
  Daemon caller only ever passes values from its own option lists.
- Managed appearance is preserved via the `ghost`/stacked knobs; a future
  convergence is deferred to avoid an unverified visual change here.

## Validation plan

- `npm run build` and `npm run typecheck` from the repository root.
- Targeted vitest: `sidebar-core/*.test.tsx`, `sidebar-core/boundary.test.ts`,
  `components/sidebar/SessionSearchDialog*.test.tsx`,
  `components/sidebar/ArchivedSessionsPanel.test.tsx`,
  `components/managed/ManagedArchivedSessions.test.tsx`, and the
  `WebShellSidebar` search/archive suites.
- `npm run build:managed-host --workspace=@qwen-code/web-shell` plus
  `chat-core/boundary.test.ts` for the managed-host dependency boundary.
- Browser verification of the Daemon sidebar search dialog and archived panel
  (portal, focus, pagination, retry). Managed standalone visual verification is
  limited without a hosted backend; the managed-host build and boundary guard
  stand in for it.

## Acceptance criteria

- The three shared modules exist and are consumed by the production adapters.
- All targeted tests, build, typecheck and the managed-host boundary pass.
- Daemon search/archive behavior is unchanged; Managed archive behavior is
  unchanged and never falls back to the Daemon.
- `sidebar-core/**` has zero Daemon imports.

## Open questions and follow-up

- S7 wires a Managed title-search source into `SearchDialogShell` and decides
  whether to converge the feedback appearances across backends.
