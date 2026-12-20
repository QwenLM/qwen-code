# Web Shell Fleet-Level Watch & Fix UX (Slice 4)

[English](2026-12-15-watch-and-fix-s4-web-shell-fleet-ux.md) | [简体中文](2026-12-15-watch-and-fix-s4-web-shell-fleet-ux.zh-CN.md)

- **Status:** Implemented (Slice 4 — Web Shell frontend)
- **Date:** 2026-12-15
- **Scope:** `packages/web-shell` only (orthogonal to Slice 1/2/3 daemon & CLI work and concurrent Web Shell PRs)

## Problem Statement

Power users run the Qwen Code Daemon as a high-concurrency batch engine managing 20–40 concurrent sessions and pull requests across workspaces, frequently triaging and making merge decisions from mobile Web Shell without switching to GitHub or relying on hover interactions.

Today's Watch & Fix UX breaks down under fleet scale in four ways:

1. **Preemptive single-slot launch:** Clicking **Watch and fix** switches the active chat view and funnels through a single global `pendingBoundRunRef` in `App.tsx`, so clicking multiple PRs in rapid succession cancels earlier launches.
2. **No fleet-wide batch or pause controls:** There is no one-tap **Watch all open PRs** action, no persistent `Auto` (autonomous) vs `Ask` (confirm each round) preference or `auditOnStart` toggle, and no global **Pause / Resume** control.
3. **No concurrency visibility:** Users cannot see how many watches are running against the daemon's concurrency cap or how many are queued (`Running X/Y · Queued Z`).
4. **Low decision signal-to-noise:** Open PRs are not grouped into merge/intervention decision buckets (`Ready to Merge`, `Needs Human`, `Active`, `Unwatched`) with mobile-friendly, non-hover badges and touch targets.

## Goals

1. **Non-preemptive direct start:** Launch single or batch watches via the Slice 1 contract `POST /workspaces/:ws/sessions/:sid/autofix-pr/start` without switching the current chat view, maintaining independent per-PR pending state so concurrent clicks never cancel one another.
2. **Graceful degradation on older daemons:** When Slice 1 or Slice 3 routes return `404` / `405` / `501` (or when no REST base URL is bound), degrade cleanly without console error spam or broken UI:
   - Single start falls back to `startInSession` / `startInNewSession`.
   - Batch start switches to sequential fallback delivery with an inline notice instead of silently dropping targets.
   - Fleet queue counters and Pause/Resume controls stay hidden when `GET /autofix-pr/fleet` is unavailable.
3. **High-signal decision buckets:** Classify open PRs from session PR metadata, live watch snapshots, and optional `GET /autofix-pr/fleet` items into:
   - `ready_to_merge` (non-draft + `reviewDecision` approved + checks passing + `unresolvedReviewThreads === 0` + `mergeable === 'mergeable'` + `mergeStateStatus` clean/`has_hooks` when provided + no `needsHuman`, and not actively fixing/queued)
   - `needs_human` (pending `needsHuman` items, merge conflict, `abandonedFix`, or fleet `blocked`/`failed`)
   - `fixing` / `queued` / `watching` / `unwatched`
4. **Mobile-first fleet controls:** Deliver a dedicated `AutofixPrFleetBar` with ≥ 44px touch targets, clear non-hover status badges (`Auto`, `Queued`, `Ready to Merge`, `Needs Human`), quick decision filters, **Watch all open PRs**, **Auto / Ask** + **Audit on start** preferences persisted in `localStorage`, and **Pause / Resume all**.
5. **Full localization & minimal blast radius:** Ship a dedicated i18n module (`watch-fleet-messages.ts` + transcript stub) translated across all 5 Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`), keep `App.tsx` growth strictly ≤ 25 lines, and avoid touching forbidden files (`packages/cli/**`, `packages/core/**`, `SessionOverviewPanel.tsx`, `triage/**`, `SessionPrHeaderStatus.tsx`, `WebShellSidebar.tsx`).

## Non-Goals & Scope Boundaries

- No backend changes in `packages/cli/**` or `packages/core/**`; daemon endpoints are consumed solely through version-tolerant REST contracts.
- No modifications to `SessionOverviewPanel.tsx`, `triage/**`, `SessionPrHeaderStatus.tsx`, or `WebShellSidebar.tsx`.
- No per-PR GitHub polling from the browser; all classification reuses existing watch lists, session catalog summaries, PR links, and the optional single `GET /autofix-pr/fleet` endpoint.

## Proposed Architecture

### 1. Decision & Fleet State Model (`watch-fleet-model.ts`)

- **Preferences (`WatchFleetPreferences`):** Persisted in `localStorage` under `qwen-web-shell:autofix-pr-fleet-prefs:v1` with `{ mode: 'auto' | 'ask', auditOnStart: boolean }` (defaults: `mode: 'auto'`, `auditOnStart: false`). Safe against unavailable storage or malformed JSON.
- **Fleet snapshot parser (`parseAutofixPrFleetSnapshot`):** Validates and normalizes both the real Slice 3 gate snapshot (`v: 1`, `paused`, `maxConcurrentRounds`, `centralDriverEnabled`, `running[]`, `queued[]` with `prKey`/`sessionId`/`workspaceCwd`/`reason` entries) and item-list payloads (`paused`, `running`, `maxConcurrent`, `queued`, `items[]`, `updatedAt`), converting gate entries into normalized items (`prUrl`/`prNumber` derived from `prKey`, 1-based queue positions, `running`/`queued` states) while safely ignoring unknown or malformed fields. Ack-only mutation responses (`{ ok: true, paused }`) are not treated as snapshots.
- **Bucket classifier (`classifyPrDecisionBucket` / `classifyOpenPrFleet`):**
  - Excludes merged/closed PRs (either from `prState` or terminal watch phase).
  - Case-insensitive normalization for `reviewDecision` (`approved`/`APPROVED`), `checks` (`passing`/`PASSING`/`success`), and `mergeable` (`mergeable`/`MERGEABLE`, `conflicting`/`CONFLICTING`) so both `DaemonSessionPrActivity` and Slice 3 fleet payloads match identically.
  - Strict priority order:
    1. `needs_human` — `needsHumanCount > 0`, `fleetItem.needsHuman`, `fleetItem.state` in `blocked`/`failed`, `watchPhase === 'abandonedFix'`, `mergeable === 'conflicting'`, or `mergeStateStatus === 'dirty'`.
    2. `fixing` — `watchPhase === 'fixing'` or `fleetItem.state` in `fixing`/`running`.
    3. `queued` — `fleetItem.state === 'queued'` or local `pendingStart === true`.
    4. `ready_to_merge` — non-draft (`isDraft !== true` and `mergeStateStatus !== 'draft'`), approved, checks passing, `unresolvedReviewThreads === 0` (and not truncated), `mergeable === 'mergeable'`, `mergeStateStatus` is `clean` or `has_hooks` when the wire provides it (`behind`/`blocked`/`unstable` stay out, matching `utils/prAttention.ts`), and no `needsHuman`.
    5. `watching` — `watchPhase === 'watching'` or `fleetItem.state` in `watching`/`paused`.
    6. `unwatched` — remaining open PRs.
- **Batch target selector (`selectBatchWatchTargets`):** Selects open PRs with canonical URLs that are not already actively watched, queued, or pending start, and whose workspace allows starting.
- **Wire-safe merge readiness:** A zero unresolved-thread count is omitted on the wire, so absence is treated as zero only when a fresh `commentsObservedAt` (`>= observedAt`) is present; a present `mergeStateStatus` other than `clean`/`has_hooks` also disqualifies `ready_to_merge` so the fleet badge agrees with the session attention indicator. Explicit non-zero counts, stale comment observations, or truncation stay conservative and never qualify for `ready_to_merge`.

### 2. Non-Preemptive Start & Fleet REST Client (`autofix-pr-start-client.ts`)

- Uses `createDaemonRestRequest` (inheriting Bearer auth, transport, and timeout behavior; HTTP 404/405/501 does not trip daemon availability offline).
- **Slice 1 start contract:**
  - `POST /workspaces/:ws/sessions/:sid/autofix-pr/start`
  - JSON body: `{ prUrl, prNumber, mode, autonomous, auditOnStart }`, matching Slice 1's strict schema: `mode` is the workspace-placement strategy (`'auto'` → `--auto-workspace --watch`), while the persisted `Auto` / `Ask` preference controls `autonomous` (`auto` → `true`, `ask` → `false`, confirm each round). The UI preference is never sent as `mode: 'ask'`, which Slice 1 rejects with HTTP 400.
  - `2xx` returns `{ ok: true, transport: 'rest', queued }`.
  - `404` / `405` / `501` returns `{ ok: false, unsupported: true }` so the caller falls back cleanly; a `404` whose body names `workspace_not_found` or `session_not_found` is instead a per-target error (`unsupported: false`) so it cannot latch the route probe.
  - Other HTTP/network errors return `{ ok: false, unsupported: false, error }` and surface to the user.
- **Slice 3 fleet control contracts:**
  - `GET /autofix-pr/fleet` understands the real gate snapshot `{ v: 1, paused, maxConcurrentRounds, centralDriverEnabled, running[], queued[] }` as well as item-list payloads, returning the normalized `{ supported: true, snapshot }`; `404` / `405` / `501` returns `{ supported: false }`, and a `2xx` with an unparseable body is reported as a transient error (`supported: true, snapshot: null, error`) so polling retries instead of latching permanently.
  - `POST /autofix-pr/fleet/pause` and `POST /autofix-pr/fleet/resume` return `{ supported: true, snapshot }` when a full snapshot accompanies the response, or `{ supported: true, snapshot: null }` for the real ack-only `{ ok: true, paused }` body (the hook toggles paused optimistically and reloads `GET /autofix-pr/fleet`); `404` / `405` / `501` returns `{ supported: false }`.

### 3. Fleet Controller Hook (`use-autofix-pr-fleet.ts`)

- Manages per-PR independent `pendingPrKeys` (`Set<string>`), `admittedPrKeys` (batch-admitted but not yet dispatched), and `queuedPrKeys` (`Set<string>`), completely decoupled from `App.tsx`'s `pendingBoundRunRef`.
- Polls `GET /autofix-pr/fleet` when enabled and document is visible; caches `unsupported` on first 404 so older daemons receive at most one probe per connection and zero console errors; re-arms polling after each successful/transient response and stops once unsupported (covered by fake-timer tests).
- **Batch execution strategy:** Probes the first eligible target first. If the daemon supports Slice 1 REST, launches remaining targets with bounded concurrency (4 in-flight) without switching views. If the daemon returns 404, switches to a serialized legacy queue (`startInSession` / `startInNewSession`) so `pendingBoundRunRef` never cancels sibling requests, and surfaces an explicit degraded-mode status notice with completion counts. Fleet fallback requests set `keepView` (retaining the PR Watches view by dispatching through a detached session client) and `surfaceFailure` so non-silent legacy dispatch failures are counted as failed with per-PR notices (silent drops and plain AbortErrors stay silent).
- **Capability and failure boundaries:** Local queued markers are never recorded while the fleet read route is unsupported and are pruned against authoritative snapshots (and cleared when a refresh turns the route unsupported); `directStartAvailable` flips false once Slice 1 start reports unsupported (disabling Auto/Ask and Audit controls); fleet read and mutation capabilities are tracked separately (`fleetMutationAvailable`) so a mutation-only 404 cannot kill polling or the snapshot; pause/resume clear the poll timer, block fleet reads while the mutation is awaiting, and advance the fleet sequence counter before applying the mutation snapshot so no GET (pre- or mid-mutation) can clobber it; `busyAction` is guarded synchronously so batch and pause/resume cannot overlap.

### 4. Fleet Bar & Decision UI (`AutofixPrFleetBar.tsx`, `AutofixPrActionButton.tsx`, `AutofixPrWatchesDialog.tsx`)

- **`AutofixPrFleetBar`:** Mounted inside `AutofixPrWatchesDialog` using shared `ui/button` primitives and semantic tokens:
  - Decision filter pills (`All open`, `Ready to Merge`, `Needs Human`, `Active`, `Unwatched`) with live counts.
  - Live fleet concurrency status (`Running X/Y · Queued Z`, plus `Paused` badge when paused) shown only when `fleetApiAvailable` is true.
  - Action row with ≥ 44px touch targets on both desktop/mobile (and enforced across coarse pointers): **Watch all open PRs (N)** (distinguishing "all watched" from "no startable open PRs"), **Auto / Ask** segmented radiogroup and **Audit on start** toggle (disabled with explanatory hint when direct start is unavailable), and **Pause all / Resume all** (only when fleet read and mutation capabilities are available). Any in-flight action disables both batch and pause/resume controls.
  - Permanently mounted `role="status"` live region for screen-reader announcements, rendering inline dismissible notices for batch completion, per-PR partial-failure details (PR number and error), or legacy 404 sequential fallback.
- **`AutofixPrActionButton`:** Preserves full backward compatibility when `ctx.fleet` is absent; when present, dispatches starts via `ctx.fleet.startWatchNonPreemptive`, reflects independent per-PR `Starting…` / `Queued` states (including batch-admitted targets), surfaces failed start outcomes as an inline alert, and renders non-hover `Auto`, `Ready to Merge`, and `Needs Human` badges.
- **`AutofixPrWatchesDialog`:** Aggregates open PRs from watch rows, non-`review`-role PR links, and cached session catalog entries (skipping `source: 'review'` bindings and merged/closed links, deduplicating through canonical PR keys; review-role PR links still render as informational link cards but never enter fleet classification or Watch-all), feeds them to `classifyOpenPrFleet` + `AutofixPrFleetBar`, renders decision badges on PR cards (including `reason` tooltips/accessible labels on blocked/failed badges), gates watch-row Resume/Restart alongside the action button while a PR is fleet pending/admitted/queued, keeps terminal watch management cards visible under decision filters while hiding other unclassified rows once classification is ready, resets effective filtering when the bar is unmounted, restarts ended watches with their original options, and hoists deep-linked catalog-only targets ahead of watch groups.
- **`App.tsx`:** Wires `useAutofixPrFleet` into `AutofixPrContext.Provider` in ≤ 25 lines.

### 5. Localization (`watch-fleet-messages.ts` + `watch-fleet-messages.transcript-stub.ts`)

- Dedicated message packs for `en`, `zh-CN`, `zh-TW`, `ru`, and `ar` (with CLDR plural helpers where needed and zero Simplified-only glyphs in `zh-TW`).
- Registered in all 5 catalog entry files and `TRANSCRIPT_STUBS` in `packages/web-shell/vite.lib.config.ts`.
- Verified by `watch-fleet-messages.test.ts` for exact key parity across all 5 locales, stub parity, and non-English translation coverage.

## Design Decisions & Rationale

- **Dedicated `useAutofixPrFleet` hook instead of expanding `App.tsx`:** `App.tsx` exceeds the 5,000-line TS file-size ratchet ceiling (+30 net lines hard cap). Isolating fleet state, polling, and batch scheduling inside `components/autofixPr/` keeps `App.tsx` diff under 20 lines and makes the controller directly unit-testable.
- **First-item REST probe during batch launch:** Avoids firing 30 parallel 404 requests against an older daemon while still achieving fast parallel non-preemptive starts on Slice 1-capable daemons.
- **Optional `fleet` field on `AutofixPrContextValue`:** Guarantees zero breakage for existing component suites that construct minimal mock contexts while production `App.tsx` always populates `fleet` when `autofixPrEnabled` is true.

## Risks & Mitigations

- **Stale `reviewDecision` or `checks` metadata falsely flagging `Ready to Merge`:** Classification requires all positive conditions explicitly (`isDraft !== true`, approved, passing checks, `unresolvedReviewThreads === 0` and not truncated, `mergeable === 'mergeable'`, a provided `mergeStateStatus` must be `clean`/`has_hooks`, no `needsHuman`, not fixing/queued). Missing or unknown fields never qualify for `ready_to_merge`.
- **Legacy 404 noise:** First `404`/`405`/`501` response from `GET /autofix-pr/fleet` disables further fleet polling for that client instance, and `DaemonAvailability` ignores 404s so global daemon connectivity is unaffected.
- **Touch target regressions on mobile WebKit/Chromium:** All interactive buttons in `AutofixPrFleetBar` enforce `min-height: 44px` via CSS and are verified by bounding-box measurements in Playwright headless Chromium at both desktop and mobile viewports.

## Validation Plan & Acceptance Criteria

1. **Build & static gates:** `npm run build`, `npm run typecheck`, ESLint/Prettier checks on all changed files, and `scripts/ts-file-size-ratchet.mjs` pass cleanly (`App.tsx` net delta ≤ 25 lines).
2. **Unit & component tests (Node 22):**
   - `watch-fleet-messages.test.ts`: 5-locale exact key parity, stub wiring, `zh-TW` glyph gate.
   - `watch-fleet-model.test.ts`: all 6 decision buckets, case-insensitive enum handling, priority rules, batch target filtering, `localStorage` preference persistence.
   - `autofix-pr-start-client.test.ts` & `use-autofix-pr-fleet.test.tsx`: Slice 1 direct start payload, concurrent independent pending state without preemption, 404 graceful fallback (single & sequential batch), Slice 3 fleet poll/pause/resume and 404 hiding.
   - `AutofixPrFleetBar.test.tsx`, `AutofixPrActionButton.test.tsx`, `AutofixPrWatchesDialog.test.tsx`, `AutofixPrWatchesDialog.fleet-review.test.tsx`: desktop & mobile controls, non-English (`zh-CN`) rendering, accessibility roles, review-regression coverage (readiness gating, canonical dedupe, merged-link exclusion, restart options, deep-link filter reset/hoist) and existing regression suites green.
3. **Real browser verification (Playwright headless Chromium):**
   - Mount production components under real `data-web-shell-*` theme attributes on both desktop (`1280×800`) and mobile (`390×844`) viewports.
   - Assert every interactive control rendered bounding box height ≥ 44px on mobile.
   - Exercise non-preemptive multi-PR start, batch **Watch all open PRs**, **Pause / Resume all**, **Ready to Merge** / **Needs Human** filtering, and 404 graceful degradation.
   - Capture real Before/After screenshots (desktop + mobile) and attach to the PR description.
