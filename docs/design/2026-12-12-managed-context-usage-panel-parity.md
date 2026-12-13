# Managed Context Usage Panel Parity (Right-Panel Unification S5)

[English](2026-12-12-managed-context-usage-panel-parity.md) |
[简体中文](2026-12-12-managed-context-usage-panel-parity.zh-CN.md)

Status: implemented component + adapter + entry wiring stacked on the S1/S4
compliance line (#20197 / #20203, unmerged). Date: 2026-12-12, wiring
2026-12-13. Baseline: `2b7e9e899d7`; rebased onto `feat/panel-s4`
`276a917d882` (S4 compliance line based on S1 `cf866a45566`); re-verified on
that tree.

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
  `TokenUsagePanel`/`ComposerUsageStats` (S4), `App.tsx`, or
  `ArtifactPanel.tsx`. `ManagedSessionsPage.tsx` is touched only for this
  slice's entry wiring (open-request identity, ring routing, focus restore,
  and passing the container props); the shared container's reader/gating/
  `rightPanelAvailable`/`visibleTabs` evolution belongs to S1/S4 and is not
  re-implemented here.
- No Managed HTTP/SSE route, OpenAPI schema, storage key, or Java changes.
- No memory-file opening on Managed: detail rows carry no `absolutePath`, and
  the container passes no `onOpenMemoryFile`, so no local file read or daemon
  workspace resolution is reachable from a Managed tenant.
- No polling of the context reading (parity with the daemon panel, which
  refreshes manually and on compression results; neither panel polls on
  visibility change).
- No derivation of `freeSpace`/`autocompactBuffer` from `thresholds` on the
  client. The snapshot carries `thresholds.auto` but not the daemon's
  `freeSpace`/`autocompactBuffer` fields; deriving them client-side would
  invent a reserve the backend never reported, so the rows are omitted and
  the meter's buffer segment renders 0%.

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
- **Entry wiring:** one entry in S1's composition module plus the page-side
  open-request identity, ring routing, and focus restore (implemented; see
  Entry wiring).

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
   `available`/`partial`, or a null `context` yield no reading; a schema or
   identity mismatch throws in the container and the panel renders its hard
   load error with Retry. Detail rows never gain `absolutePath`, `loaded`, or
   `bodyTokens` the backend did not report.
3. **`isEstimated: false` and `showDetails: true` whenever a snapshot exists.**
   The Managed total is the observed `inputTokens` of the last committed
   request, i.e. provider usage already received, so the daemon's
   "estimated until provider usage is received" hint would promise a state
   that never arrives; the container's `estimated` notice instead states the
   precise Managed semantics (categories are local estimates, cached tokens
   overlap the input total). `showDetails: true` because the snapshot always
   carries its `details` array.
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
  predicate (`capabilities.diagnostics && !detail.signals?.session &&
provider.diagnostics`); the ACP pilot (`ManagedAcpConversation`,
  `diagnostics: false`) is excluded by it.

## Entry wiring (S1/S4 integration, 2026-12-13)

S1 landed as draft PR #20197 (`feat/panel-s1`); the S4 compliance line
(`feat/panel-s4` head `276a917d882`, based on S1 `cf866a45566`) already carries
the shared container evolution: optional `reader`, registration-time
conditional spread for `tool_results` (on `reader !== undefined`, render
guard) and `usage` (on `capabilities?.diagnostics && provider.diagnostics`),
the page `rightPanelAvailable` derivation, Outputs-only-toolResults gating,
and the `visibleTabs` derivation that collapses open tabs when a capability
drops. This slice is rebased onto that compliance line and adds ONLY its own
narrow delta (per the S1 contract update of 2026-12-13):

- `ManagedRightPanelHost`/`Props` gain optional `compression`,
  `contextRevision`, and `initialKind`; the `context` contribution is one
  import plus one conditional array entry gated on
  `capabilities?.diagnostics && provider.diagnostics`, reading diagnostics
  through `host.provider.diagnostics` (render-guarded): kind `context`, tab id
  `context:usage`, daemon-parity `LayersIcon`, rendering
  `ManagedContextUsagePanel`. `useMemo` deps extend to
  `[t, diagnosticsText, reader, capabilities, provider]`.
- `initialKind` defaults to `tool_results`; when the requested kind is not
  registered (diagnostics-only session) the initial tab falls back to the
  first registered contribution. The session/provider reset effect and S4's
  `visibleTabs` derivation are untouched.
- `ManagedSessionsPage`: `outputTarget` carries a `kind`; the composer's
  `onOpenContextUsage` opens the panel's context tab (the diagnostics button
  keeps the dialog); `compression` and `contextRevision` pass existing page
  state through the host. The mount gate, `rightPanelAvailable`, and
  capability-loss clear effect are S4's, unchanged.
- **Disclosed deviation (reported to S1, awaiting confirmation):** the page
  passes `reader` only while the artifacts capability holds
  (`!summary || summary.capabilities.artifacts ? provider.toolResults :
undefined`). The S4 compliance line passes `provider.toolResults`
  unconditionally and the Java provider always supplies it, so a
  diagnostics-only session would otherwise register `tool_results` and list
  Outputs, violating the contract's Outputs gating and the S1 re-verification
  requirement. This one-line page-side gating is carried here rather than
  duplicating S4's container/derivation deltas.

## Risks

- The panel refactor touches the daemon read state machine; mitigated by
  keeping the daemon path's options, guards, and dedup identical and by the
  unmodified existing panel/message test suites.
- Stacked on unmerged #20197/#20203: merge order S1→S4→S5 (user-adjustable);
  whichever of S4/S5 merges first, the other rebases to converge. The
  reader-pass deviation awaits S1 confirmation.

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
  the refactor. Entry-level E2E: composer ring opens the docked context tab,
  diagnostics-only sessions mount the panel without an Outputs button,
  capability-off sessions hide the contribution, the diagnostics dialog
  remains reachable, session switch closes the panel, mobile renders the
  drawer; S1/S4 right-panel and daemon artifact-layout cases run as
  regression.
- Self-audit: two consecutive clean passes over the full diff.

## Open Questions

- S1 confirmation of the reader-pass deviation (see Entry wiring). Merge
  order S1→S4→S5 is user-adjustable; retarget to `main` once the predecessors
  merge and re-run the entry E2E on the merged tree.

## 2026-12-13 convergence onto S4 `6437199ca0d5`

S4 advanced past the compliance line: it merged S1 `bdbefac67ab0` and landed
its R1 fixes (`34a4ff7fb4b4`, `6437199ca0d5`), deriving `rightPanelAvailable`,
`reader`, and `capabilities` from `panelCapabilities`
(`summary?.capabilities ?? lastCapabilitiesRef`, owner-matched at render
time). This slice rebases onto that head and converges on the container's
newer contract:

- **Empty-state UX adopted; auto-fallback removed.** S4's R1 round pins the
  empty state with explicit empty-actions instead of the earlier
  first-registered-contribution fallback. An `initialKind` whose
  contribution is unregistered now opens nothing; the empty actions offer
  the registered contributions (diagnostics-only sessions offer
  `Usage & Time` + `Context Usage`). `initialKind` remains for explicit
  requests, so the composer ring still opens the context tab directly.
- **Open-request identity unified.** The slice's separate `openRequest`
  counter is dropped in favor of S4's `outputRequestSeq`/`openRequestId`;
  `openRightPanel` keeps the opener-focus capture and stamps the monotonic
  `requestId`, preserving ring re-open identity and docked-close focus
  restore.
- **Reader deviation closed.** S4's compliance line carries the canonical
  reader gating; this slice's diff against the S4 head contains zero
  `reader=` lines (the earlier disclosed deviation is superseded).
- **Joint expectations updated.** S4's usage page/spec pins now include the
  context contribution (two empty actions on diagnostics-only, three add-menu
  entries with both capabilities); the R1-13 witness (no empty-action list
  beside an open tab) moved with the relocated page test; the daemon
  popover/compression pins follow the R1-11 past-tense wording.

Validation at this convergence (Node v22.23.4, serve-session env sanitized):
unit batch 16 files **630/630**; joint E2E **26/26** (chromium +
mobile-chromium; mobile-WebKit left to CI) with zero page errors, including
the real-loopback-backend leg; real-build probe **37/37**; convergence
mutations M1–M4 (requestId guard, initialKind open, trigger capture, docked
restoreFocus) all KILLED with byte-exact restore and green base arms;
web-shell package typecheck 0; ESLint/Prettier clean; root typecheck **0**
after a full `npm run build` (the first pass in this worktree showed
stale-sibling-dist errors in `packages/cli`; rebuilding all packages cleared
them — no inherited red remains at this base).

**Follow-up — sandbox verify round 3, F1.** The verify lane measured that
the new `@smoke` mobile spec's `.tap()` on the ring never lands under stock
Playwright WebKit (`maxTouchPoints` 0; `<html>` intercepts pointer events).
Reproduced locally in a `node:22-bookworm` container with installed WebKit
(60 s timeout, identical signature); the measured fix — `.click()` on the
ring, follow-on assertions unchanged — passes 1/1 under `mobile-webkit` and
7/7 on the host chromium + mobile-chromium S5 batch; the full joint batch
re-ran **26/26** with zero page errors. Test-interaction defect only; the
product path is healthy under WebKit.
