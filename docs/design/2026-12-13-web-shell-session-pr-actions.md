# Web Shell Session PR Actions (Update Branch & Dismiss Requested Changes)

[English](2026-12-13-web-shell-session-pr-actions.md) | [简体中文](2026-12-13-web-shell-session-pr-actions.zh-CN.md)

Status: Implemented — landed in #20346 (2026-12-15).

## Problem and Current State

Daemon Web Shell already renders pull request decision details directly inside the session details surface (`SessionDetailsContent`, reused by the desktop sidebar hover Popover, mobile `SessionActionSheet`, session header `SessionPrHeaderStatus`, split-view `ChatPane`, and `SessionOverviewPanel`) and supports on-demand single-PR refresh (`POST /workspaces/:workspace/session/:id/prs/:number/refresh`) plus `/autofix-pr` dispatch.

However, two frequent PR follow-up actions still force users — especially on mobile where opening GitHub is slow — to leave the Daemon Web UI and switch to GitHub:

1. **Update branch** when a PR falls behind its base branch (`mergeStateStatus: 'behind'`) or needs to pull in the latest base commits before CI / merge.
2. **Dismiss requested changes** when an outdated or resolved `CHANGES_REQUESTED` review blocks the merge gate.

In addition, `SessionPrHeaderStatus` in `App.tsx` currently passes `onOpen={refreshCurrentSessionStatus}` but does not forward per-PR `onRefreshPr` into its Popover / Sheet, unlike the sidebar, `ChatPane`, and `SessionOverviewPanel`.

## Goals

1. Let users run **Update branch** and **Dismiss requested changes** directly from the per-PR menu/controls in `SessionDetailsContent` across desktop Popover, mobile bottom Sheet, session header PR entry, `ChatPane`, and `SessionOverviewPanel`.
2. Wire `onRefreshPr` into `SessionPrHeaderStatus` so the session header PR detail surface supports single-PR refresh alongside the new PR actions.
3. Keep the persisted PR sidecar (`SessionPrActivity`), 5-minute watch poll, and ACP schema unchanged: drive the Dismiss entry from existing `reviewDecision === 'changes_requested'` and fetch live blocking reviews on demand when opening the dialog.
4. Enforce strict daemon security boundaries: trusted workspace scope, strict mutation middleware, allowed GitHub host check, session-bound PR lookup only, `expected_head_sha` optimistic concurrency on branch update, and REST path-bound `reviewId` on review dismissal.
5. Automatically refresh the bound PR snapshot (best-effort via `sessionPrRefreshBound`) and reconcile the workspace catalog after a successful write so the UI reflects the new state immediately.

## Non-Goals

- No merge, approve, close, reopen, draft toggle, or comment posting actions.
- No `--rebase` branch update mode (GitHub REST `update-branch` performs a server-side merge commit without rewriting history or touching the local worktree).
- No one-click blind "dismiss all requested changes" button; users must review active `CHANGES_REQUESTED` entries, choose target review(s), and confirm a non-empty dismissal message.
- No changes to the persisted `SessionPrActivity` / sidecar / watch-store / ACP schema.
- No non-GitHub provider support (GitLab / Aone URLs do not show these actions).
- No Managed Agent / hosted-harness support (`session_pr_actions` is excluded from `hostedPersonaServeFeatures()` and marked `NO_MANAGED_EQUIVALENT`).

## Proposed Solution

### Capability Gate

- Introduce `SESSION_PR_ACTIONS_CAPABILITY = 'session_pr_actions'` in `SERVE_CAPABILITY_REGISTRY` (`packages/sdk-typescript/src/daemon/capabilities.ts`), `CONDITIONAL_SERVE_FEATURES` (`packages/cli/src/serve/capabilities.ts`), `capability-parity.ts` (`NO_MANAGED_EQUIVALENT`), and `packages/web-shell/client/daemon/chat-capabilities.ts`.
- Advertise `session_pr_actions` whenever `hostedHarness !== true` (both runtime and bootstrap `/capabilities`). It does not require `QWEN_SESSION_PR_REFRESH_MINUTES > 0`; post-action single-PR refresh is best-effort when `sessionPrRefreshBound` is available.

### Core GitHub PR Action Helpers

Create `packages/core/src/utils/github-pr-actions.ts` (keeping `github-prs.ts` focused) with shared URL target parsing (`parseGitHubPullRequestTarget` validating owner/repo/number and host/port handling for `gh api --hostname` vs `GH_HOST`):

1. `updateGitHubPullRequestBranch(url, cwd, options)`:
   - Calls `gh api --method PUT -H Accept:application/vnd.github+json -H X-GitHub-Api-Version:2022-11-28 repos/{owner}/{repo}/pulls/{number}/update-branch`, optionally passing `-f expected_head_sha=<sha>` when a valid hex SHA (`/^[0-9a-f]{7,64}$/i`) is provided.
   - Timeout: `30_000 ms`.
   - Classifies failures into machine-readable reasons: `invalid_url`, `invalid_input` (invalid `expected_head_sha`, `reviewId`, or dismissal message), `cli_unavailable`, `merge_conflict`, `head_mismatch`, `forbidden`, `not_found`, `unprocessable`, `rate_limited`, `timed_out`, `failed`.
2. `fetchGitHubPullRequestBlockingReviews(url, cwd, options)`:
   - Runs a read-only `gh api graphql` query against `repository(owner, name).pullRequest(number)` fetching `viewer { login }`, `state`, `headRefOid`, and `latestOpinionatedReviews(last: 50)` (`pageInfo { hasPreviousPage }`, `nodes { fullDatabaseId state submittedAt body author { login } commit { oid } }`).
   - Filters `state === 'CHANGES_REQUESTED'`, keeps only entries with a valid positive numeric `fullDatabaseId` (`/^[1-9]\d{0,24}$/`), sorts newest-first by `submittedAt`, and bounds `bodyExcerpt` with `sanitizeBoundedText(body, 280)`.
3. `dismissGitHubPullRequestReview(url, cwd, options)`:
   - Validates `reviewId` (`/^[1-9]\d{0,24}$/`) and trimmed non-empty `message` (`1..1000` chars, control characters rejected/normalized).
   - Calls `gh api --method PUT -H Accept:application/vnd.github+json -H X-GitHub-Api-Version:2022-11-28 repos/{owner}/{repo}/pulls/{number}/reviews/{reviewId}/dismissals -f message=<message> -f event=DISMISS`.
   - Uses the REST endpoint rather than GraphQL `dismissPullRequestReview` so GitHub enforces that `reviewId` belongs to the exact `{owner}/{repo}` and `{number}` bound to the session, preventing cross-PR node-ID confusion.

### Daemon Routes (Selected-Runtime Scope)

Create `packages/cli/src/serve/routes/session-pr-actions-route.ts` and register it from `packages/cli/src/serve/routes/session.ts`:

1. `POST /workspaces/:workspace/session/:id/prs/:number/update-branch`
   - Ownership: **selected-runtime**; guarded by `mutate({ strict: true })` and `requireTrustedRuntimeForWorkspaceRoute`.
   - Body: `{}` or `{ expectedHeadSha?: string }`; rejects unknown fields or invalid types with `400`.
   - Resolves the PR strictly from the session's persisted PR sidecar in the selected runtime (exactly one binding matching `:number`, valid GitHub URL whose parsed PR number equals `:number`, `isAllowedPrSelectorHost(..., { allowWorkspaceRemote: false })`, non-terminal state, open generation guard).
   - Executes `updateGitHubPullRequestBranch` with `runtime.env.effectiveEnv`, then best-effort calls `sessionPrRefreshBound(runtime, sessionId, prNumber)` to return `{ updated: true, message, pr?: refreshedPr }`.
2. `GET /workspaces/:workspace/session/:id/prs/:number/blocking-reviews`
   - Ownership: **selected-runtime**; guarded by `requireTrustedRuntimeForWorkspaceRoute` and `applyReadHeaders`.
   - Resolves the session-bound GitHub PR with the same host/generation/state checks and returns `200 { state, headSha?, viewerLogin?, reviews, truncated? }`.
3. `POST /workspaces/:workspace/session/:id/prs/:number/reviews/:reviewId/dismiss`
   - Ownership: **selected-runtime**; guarded by `mutate({ strict: true })` and `requireTrustedRuntimeForWorkspaceRoute`.
   - Validates `:reviewId` (`/^[1-9]\d{0,24}$/`) and body `{ message: string }` (trimmed `1..1000` chars; rejects unknown keys).
   - Resolves the session-bound GitHub PR, executes `dismissGitHubPullRequestReview`, then best-effort calls `sessionPrRefreshBound` and returns `200 { dismissed: true, reviewId, pr?: refreshedPr }`.

Classified GitHub-action failure responses sanitize workspace paths and binary paths via the shared GitHub PR error redactor before returning JSON; unexpected internal errors use the daemon's standard error envelope.

### SDK Surface

Extend `packages/sdk-typescript/src/daemon/`:

- `capabilities.ts`, `index.ts`, `src/index.ts`: export `SESSION_PR_ACTIONS_CAPABILITY`.
- `types.ts`: add `DaemonSessionPrBlockingReview`, `DaemonSessionPrBlockingReviewsResult`, `DaemonSessionPrUpdateBranchOptions`, `DaemonSessionPrUpdateBranchResult`, `DaemonSessionPrDismissReviewOptions`, `DaemonSessionPrDismissReviewResult`.
- `session-pr.ts` & `DaemonClient.ts`: add `updateSessionPrBranch`, `listSessionPrBlockingReviews`, `dismissSessionPrReview` on `WorkspaceDaemonClient` with runtime response validation guards.

### Web Shell UI

1. **Action factory** (`packages/web-shell/client/components/sidebar/session-pr-actions.ts`):
   - Mirrors `session-pr-refresh.ts` workspace scoping (`primary` / `locked` / `restricted` trusted workspaces, non-standalone, `session_pr_actions` advertised).
   - Wired into `WebShellSidebar.tsx`, `App.tsx` → `SessionPrHeaderStatus.tsx` (also wiring `onRefreshPr`), `ChatPane.tsx`, and `SessionOverviewPanel.tsx`.
2. **Per-PR action controls** (`SessionPrActionControls.tsx`):
   - Rendered inside `SessionDetailsContent` only for open GitHub PRs when `prActions` is available and `!readOnly`, directly in the per-PR quick-action row without a secondary `···` overflow menu.
   - **Direct inline buttons**:
     - Shows `Update branch` directly for every open GitHub PR (including drafts and non-`behind` states); uses `secondary` emphasis when `attention.isBehind && !isMergeReady && !hasConflict`, and renders as a **disabled** button wrapped with hover `title` + inline conflict hint (`aria-describedby`) when `hasConflict` so users on both desktop and touch devices see why branch update is blocked.
     - Shows `Dismiss review…` inline when `attention.reviewDecision === 'changes_requested'`.
   - **Compact PR header tools** (`SessionDetailsTooltip.tsx`): in desktop hover popovers (`variant="popover"`), utility controls (`Open in panel`, external link, `Refresh`) collapse into a tight `icon-xs` icon group with full `title` / `aria-label` so the PR header row stays single-line and offsets the vertical footprint of the inline action row; mobile sheets (`variant="sheet"`) retain `sm` buttons with `44 px` touch targets.
   - **Update branch confirmation**: runs immediately when not approved; opens a lightweight confirmation `Dialog` warning about CI rerun / possible stale approval dismissal when `reviewDecision === 'approved'` or `approvedByCount > 0`.
   - **Feedback**: surfaces inline loading, success, and error messages per PR and immediately applies returned `result.pr` into `SessionDetailsContent` overrides while reconciling the catalog.
3. **Dismiss review dialog** (`DismissPrReviewDialog.tsx`):
   - Uses the shared centered `Dialog` (`useWebShellPortalRoot()`, keyboard-safe `max-h`, `44 px` touch buttons on mobile, and popover-layer z-index so it paints above hosted detail popovers).
   - Fetches live blocking reviews on open; displays loading, error + retry, or empty state.
   - Lists each active `CHANGES_REQUESTED` review with checkbox selection (`@author`, timestamp, stale-commit badge when `commitSha !== headSha`, bounded `bodyExcerpt`). Auto-selects only when exactly 1 blocking review exists; requires explicit selection when multiple exist.
   - Displays current GitHub `viewerLogin` when available.
   - Requires a non-empty dismissal message with quick-fill chips (`Addressed in latest commit`, `Review is outdated`, `No longer blocking`).
   - Submits selected reviews sequentially, updating `SessionDetailsContent` on any success and keeping only failed items + per-item errors visible on partial failure.
4. **Hover Popover keep-alive**:
   - `SessionDetailsTooltip` suppresses hover auto-close while any Update Branch confirmation dialog, Dismiss Review dialog, Merge dialog, in-flight Update Branch request, or bounded 4-second feedback keep-alive (`FEEDBACK_KEEPALIVE_MS = 4_000`) is active (`data-web-shell-session-pr-action-open="true"`), and observes attribute/subtree clearance via `MutationObserver` so the hover card re-arms its normal close delay automatically once the overlay or feedback keep-alive clears if the pointer did not re-enter.
5. **Localization**:
   - Add all strings to `packages/web-shell/client/components/sidebar/pr-attention-messages.ts` (EN / ZH / RU), `packages/web-shell/client/i18n-zh-tw.ts`, and `packages/web-shell/client/i18n/ar-interactive.ts` so `pr-attention-messages.transcript-stub.ts` keeps document export bundle size unchanged (`0 B` delta).

## Constraints and Risks

- **Hover Popover unmount race**: Desktop sidebar hover cards close on `pointerLeave`; portaled menus/dialogs must hold the Popover open until closed and re-arm close once cleared.
- **Mobile layout & touch targets**: Controls in `SessionActionSheet` must not overflow at `320 px` / `390 px` width and must maintain usable touch target height.
- **No silent dismissal**: Dismissing multiple reviews can partially succeed; partial failures must preserve remaining failed reviews and report errors clearly rather than closing silently.
- **Pre-listen bundle closure & TS file size ratchet**: New route and UI logic live in dedicated modules so `routes/session.ts` and `SessionDetailsTooltip.tsx` stay well within ratchet and maintainability bounds, and all core imports use submodule paths.

## Validation Plan and Acceptance Criteria

1. **Core unit tests** (`github-pr-actions.test.ts`): verify shared URL parsing, `--hostname` (`www.github.com` folded to `github.com`) vs `GH_HOST` for port hosts, `expected_head_sha` forwarding and rejection, read/mutation timeout budgets (`15_000 ms` / `30_000 ms`), `AbortSignal` cancellation, error classification (`invalid_url`, `invalid_input`, `merge_conflict`, `head_mismatch`, `forbidden`, `not_found`, `unprocessable`, `rate_limited`, `timed_out`, `cli_unavailable`), GraphQL `latestOpinionatedReviews` filtering/sorting/truncation/state mapping/BigInt `fullDatabaseId` validation (including non-zero exit GraphQL `errors`), response length caps, and REST `dismissals` payload and validation.
2. **Daemon route & capability tests** (`session-pr-actions-route.test.ts`, `session-pr-actions-route-guards.test.ts`, `server.test.ts`): verify trusted workspace isolation across all three routes, untrusted/unknown/draining (including mid-await generation close) fail-closed rejection, strict mutation enforcement, unknown-field and malformed input rejection, host allowlist enforcement with `allowWorkspaceRemote: false`, client-disconnect `AbortSignal` propagation, unbound/duplicate/corrupt/non-GitHub/terminal PR refusal, read vs mutation timeout retryability, bounded `sessionPrRefreshBoot` waiting and post-action best-effort refresh, unified path sanitization, and `session_pr_actions` conditional advertisement in both bootstrap and runtime envelopes (`hostedHarness` excluded).
3. **SDK tests** (`DaemonClient.session-pr-actions.test.ts`, `daemon-public-surface.test.ts`): verify request shapes, explicit `60_000 ms` mutation timeout budget, strict `@qwen-code/sdk-protocol` response validation guards, and `SESSION_PR_ACTIONS_CAPABILITY` export.
4. **Web Shell unit & component tests** (`session-pr-actions.test.ts`, `SessionPrActionControls.test.tsx`, `SessionPrActionOverlays.test.tsx`, `DismissPrReviewDialog.test.tsx`, `SessionActionSheet.test.tsx`, `ChatPane.pr-actions.test.tsx`, `SessionOverviewPanel.pr-actions.test.tsx`, `i18n.test.ts`): verify capability/scope gating and `finally` catalog reconciliation, contextual visibility, conflict disabling (including live conflict arrival while confirm dialog is open), approved confirmation flow, overflow menu interaction, multi-review checkbox selection + partial failure + empty-truncated and non-happy states, popover-layer z-index stacking, hover Popover keep-alive and post-overlay auto-close, mobile sheet forwarding, and secondary-workspace routing across `SessionPrHeaderStatus`, `ChatPane`, and `SessionOverviewPanel`.
5. **Real-environment probe & visual verification**: manual local verification driving a real `dist/cli.js serve` daemon with an isolated fake `gh` shim and headless Chromium across desktop (`1280×800`) and mobile (`390×844` / `320 px`) viewports, asserting live z-index hit-testing (`elementFromPoint`), wire-level `gh` invocations, and before/after screenshots (no separate automated `client/e2e/*.spec.ts` Playwright spec is added in this PR).
6. **Repository gates**: `npm run build`, `npm run typecheck`, `npm run bundle`, Prettier, ESLint/oxlint, TS file size ratchet, diff-scoped test size gate, and bilingual design doc checks.

## Open Questions

None.
