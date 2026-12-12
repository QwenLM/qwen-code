# Managed Context Usage Panel Parity (Right-Panel Unification S5)

[English](2026-12-12-managed-context-usage-panel-parity.md) |
[简体中文](2026-12-12-managed-context-usage-panel-parity.zh-CN.md)

Status: implemented component + adapter; entry wiring pending the S1 shared
right-panel composition module. Date: 2026-12-12. Baseline: `2b7e9e899d7`;
merged `origin/main` `8fcfe21cff0` the same day (zero overlap with the slice
files) and re-verified on the merged tree.

## Problem

The daemon chat surface renders context usage through `ContextUsagePanel`
(right-panel `context_usage` tab) and `ContextUsageMessage` (meter, category
breakdown, per-item details, refresh and compress interactions). Both Managed
entries — the unified Web Shell managed mode and the standalone
`ManagedAgentWebShell`, which both render `ManagedSessionsPage` — instead open
`ManagedDiagnosticsPanel` on its `context` tab: a plain field list with no
meter, no category ratios, no per-item grouping, and no compress interaction.
The Managed backend already serves the required facts through
`ManagedDiagnosticsProvider.getContextUsage` (`ManagedDiagnosticContextUsage`
wrapping a `ManagedContextUsageSnapshot`), so the disparity is UI-only.

The S1–S8 right-panel unification initiative forbids copying daemon components
into a second Managed implementation, fabricating missing numbers, falling
back to daemon APIs, or weakening Managed tenant isolation. S1 owns
`App.tsx`, `ArtifactPanel.tsx`, and `ManagedSessionsPage.tsx`; S5 owns only the
context usage component and its Managed adapter. S4 owns the token usage
panel; the shared diagnostics dialog stays unchanged.

## Current State

- `ContextUsagePanel` reads through `DaemonSessionActions.getContextUsage`
  (`detail: true, silent: true`, plus `syncCounters` after a compression
  result), guards `snapshot.sessionId === sessionId` and
  `usage.contextWindowSize > 0`, and renders `ContextUsageMessage` compact.
- `ContextUsageMessage` consumes `DaemonSessionContextUsageStatus` and renders
  the overview, meter, category rows, and per-item detail sections. Its
  serialize/parse helpers persist daemon `/context` snapshots into chat
  messages.
- `ManagedSessionsPage` already passes `contextUsageControls`
  (`useManagedContextCompression` produces backend-neutral
  `ContextCompressionControls`) and `onOpenContextUsage` into the composer;
  the latter opens the diagnostics dialog on `context`.
- `ManagedDiagnosticContextUsage` differs from the daemon status: no
  `totalTokens` (only nullable `inputTokens`), nullable `contextWindowSize`,
  no `freeSpace`/`autocompactBuffer`, a flat `details` list
  (`{category, name, tokens}`) instead of per-category arrays, no skill
  `loaded`/`bodyTokens`, no `absolutePath`, and extra honesty fields
  (`availability`, `stale`, `coverageReasons`, `attributionComplete`,
  `detailsTruncated`, `observedAt`, constant `estimated: true`).
- The Java ACP pilot already projects the same snapshot into a daemon-shaped
  result (`ManagedAcpFrames.sessionContextUsageResult`), confirming the
  intended mapping: `totalTokens ← max(0, inputTokens)`,
  `isEstimated ← estimated`, memory/instruction detail names are paths.
  S5 does not change that backend path.

## Goals

- One backend-neutral structural reading type that
  `DaemonSessionContextUsageStatus` satisfies without an adapter, so every
  daemon call site and the persisted chat-message format stay unchanged.
- `ContextUsagePanel` accepts an optional narrow `source` (and optional
  `notices`) so a Managed container can feed it without impersonating daemon
  actions; with neither prop, behavior is byte-for-byte the current daemon
  behavior and the existing panel tests pass unmodified.
- A pure, fail-closed adapter projects `ManagedDiagnosticContextUsage` into
  the neutral view: missing totals/window degrade to the existing
  unknown/estimate states (an unknown window omits the denominator, the
  percentage, the meter, the remaining figure, and the window row), missing
  categories and detail affordances are hidden, never fabricated.
- A `ManagedContextUsagePanel` container reads through
  `provider.diagnostics.getContextUsage` with `clientId` and `AbortSignal`,
  validates identity, renders the shared panel with refresh and compress
  interactions, and surfaces Managed honesty annotations (stale, estimated,
  observed time, partial/not-recorded/unsupported, attribution incomplete,
  details truncated).
- Entry wiring (one composition entry in S1's module, gated on the existing
  `diagnosticsAvailable` predicate) mounts the container on both Managed
  entries and routes the composer's `onOpenContextUsage` to it. The
  diagnostics dialog remains reachable through the diagnostics button.

## Non-goals

- No changes to `ManagedDiagnosticsPanel` (the shared diagnostics dialog),
  `TokenUsagePanel`/`ComposerUsageStats` (S4), `App.tsx`, `ArtifactPanel.tsx`,
  or `ManagedSessionsPage.tsx` (S1).
- No Managed HTTP/SSE route, OpenAPI schema, storage key, or Java changes.
- No memory-file opening on Managed: detail rows carry no `absolutePath`, and
  the container passes no `onOpenMemoryFile`, so no local file read or daemon
  workspace resolution is reachable from a Managed tenant.
- No polling of the context reading (parity with the daemon panel and the
  diagnostics dialog's context tab, which refresh manually and on visibility
  change).
- No derivation of `freeSpace`/`autocompactBuffer` from `thresholds` on the
  client; the diagnostics contract does not carry them, so the rows and the
  meter's buffer segment are omitted instead.

## Scope

- **`packages/web-shell/client/components/artifacts/contextUsageView.ts`
  (new):** backend-neutral structural types `ContextUsageToolDetail`,
  `ContextUsageMemoryDetail`, `ContextUsageSkillDetail`,
  `ContextUsageBreakdown` (daemon categories with optional
  `freeSpace`/`autocompactBuffer`), `ContextUsageView` (daemon usage shape
  plus optional `contextWindowKnown?: boolean`, default true), and
  `ContextUsageReading` (`usage` plus optional `workspaceCwd`/`workspaceRoot`).
  Zero daemon imports.
- **`packages/web-shell/client/components/messages/ContextUsageMessage.tsx`:**
  type the `status` prop as `ContextUsageReading`; hide the overview
  percentage/remaining, the meter, and category ratios when
  `contextWindowKnown === false`; omit the free/buffer rows when the breakdown
  omits them. Serialize/parse helpers and the daemon chat-message format are
  untouched.
- **`packages/web-shell/client/components/artifacts/ContextUsagePanel.tsx`:**
  add optional `source?: ContextUsageSource`
  (`read({signal}) => Promise<ContextUsageReading | null>`) and
  `notices?: ReactNode`; relax `controls` to
  `ContextCompressionControls & Partial<Pick<ContextUsageControls, 'sessionId' | 'getContextUsage'>>`.
  The daemon read path (options, identity/window guards, in-flight dedup,
  compression-result reconciliation) is preserved exactly; a source read
  replaces only the transport. A Managed `compressed`/`noop` compression
  result (no usage payload) triggers a source re-read; the daemon
  `completed`-with-usage path is unchanged.
- **`packages/web-shell/client/components/managed/managed-context-usage.ts`
  (new):** pure adapter `managedDiagnosticContextToUsageView`.
- **`packages/web-shell/client/components/managed/ManagedContextUsagePanel.tsx`
  (new):** the Managed container described above.
- **Tests:** adapter unit tests, container tests (identity fail-closed, abort
  on session switch, notices, refresh, compress gating, re-read after
  compression, no openable memory rows), new panel source-path tests, new
  message unknown-window/omitted-category tests; existing
  `ContextUsagePanel.test.tsx`, `ContextUsageMessage.test.tsx`, and the
  managed-host boundary guard pass unmodified.
- **Entry wiring:** one entry in S1's composition module (blocked; see Open
  Questions).

## Key Design Decisions

1. **Structural supertype, not a parallel UI.** `ContextUsageReading` is a
   supertype of `DaemonSessionContextUsageStatus`, so daemon callers pass
   their status unchanged and the persisted `/context` message format keeps
   its daemon types. This follows the Slice-5 precedent
   (`SessionUsageStatsSnapshot` in `tokenUsageTotals.ts`) and avoids copying
   the panel.
2. **Fail closed on every missing fact.** `inputTokens: null` maps to
   `totalTokens: 0`, reusing the existing estimate/unavailable branch;
   `contextWindowSize: null` maps to `0` plus `contextWindowKnown: false`,
   which suppresses percentages, the meter, the remaining figure, and the
   window denominator/row instead of printing `0.0%`; absent
   `freeSpace`/`autocompactBuffer` hide their rows; `availability` other than
   `available`/`partial`, a null `context`, or a schema/identity mismatch
   yield no reading. Detail rows never gain `absolutePath`, `loaded`, or
   `bodyTokens` the backend did not report.
3. **`isEstimated: true` and `showDetails: true` whenever a snapshot exists.**
   This mirrors the backend's own ACP projection (`estimated` is a constant
   `true`; the snapshot always carries its `details` array). The container's
   `estimated` notice states the precise Managed semantics: categories are
   local estimates and cached tokens overlap the input total.
4. **Honesty annotations stay in the Managed container.** The shared panel
   only knows `notices?: ReactNode`; stale/estimated/observedAt/availability/
   attribution/truncation texts come from `useManagedDiagnosticsText`, so no
   Managed concept leaks into the neutral UI and the diagnostics dialog keeps
   its full coverage-reason list.
5. **Compression re-read is source-gated.** Only when a `source` is present
   does a `compressed`/`noop` result trigger a refresh; the daemon's
   `completed` result still applies its carried usage directly, and the
   daemon `noop` path keeps its existing counter-sync behavior.
6. **Tenant isolation by construction.** Reads go through
   `provider.diagnostics.getContextUsage(sessionId, {clientId, signal})` —
   the same tenant-scoped route the diagnostics dialog uses. The container
   validates `sessionId`/`schemaVersion` before adapting, aborts in-flight
   reads on session switch/unmount, and offers no file-opening affordance.
   Unowned compression controls are stamped with this session; controls
   carrying a foreign `sessionId` pass through untouched so the panel's
   ownership guard disables compression instead of borrowing authority.

## Constraints

- `ContextUsagePanel`, `ContextUsageMessage`, `contextUsageView.ts`, and the
  Managed adapter/container hold zero daemon value imports; the managed-host
  transitive graph guard (`chat-core/boundary.test.ts`) stays green.
- Existing daemon tests pass unmodified; daemon rendering for
  `contextWindowKnown !== false` readings is unchanged.
- No new i18n keys: the container reuses `managed-diagnostics-messages` keys;
  the neutral panel reuses `contextUsage.*` keys.
- Capability gating stays with the caller's existing `diagnosticsAvailable`
  predicate (`capabilities.diagnostics && provider.diagnostics`); the ACP
  pilot (`ManagedAcpConversation`, `diagnostics: false`) is excluded by it.

## Risks

- The panel refactor touches the daemon read state machine; mitigated by
  keeping the daemon path's options, guards, and dedup identical and by the
  unmodified existing panel/message test suites.
- Entry wiring depends on S1's composition module, which does not exist at
  this baseline; the component slice is committed locally and the wiring is
  reported as a blocker rather than shipped as an unmounted dead surface.

## Validation & Acceptance Criteria

- `npm run build && npm run typecheck && npm run bundle` from the repository
  root.
- Targeted vitest files: `ContextUsagePanel.test.tsx`,
  `ContextUsageMessage.test.tsx`, `managed-context-usage.test.ts`,
  `ManagedContextUsagePanel.test.tsx`, `chat-core/boundary.test.ts`,
  `ContextUsagePopover.test.tsx`, `ManagedDiagnosticsPanel.test.tsx` — all
  green, the first two unmodified.
- ESLint/Prettier on changed files.
- Real-browser verification (Vite + Chromium, desktop and mobile viewports):
  the Managed container renders the shared panel from a stub diagnostics
  provider with realistic snapshots (available, stale, partial, unknown
  window, null input, not_recorded, unsupported), refresh and compress
  interactions work, and the daemon panel renders identically before/after
  the refactor. Entry-level E2E through `ManagedSessionsPage` is deferred
  until S1's composition module lands.
- Self-audit: two consecutive clean passes over the full diff.

## Open Questions

- S1's composition module path/shape and landing time. The S5 entry is a
  single capability-gated mount of `ManagedContextUsagePanel` plus routing
  `onOpenContextUsage` to it; coordination was attempted via `send_message`
  but the S1 session was not reachable from this runtime. Until the module
  lands, this slice stays a local commit and no PR is opened.
