# Web Shell Maintainer PR Decision Console (S1–S4)

[English](2026-12-17-web-shell-maintainer-pr-decision.md) | [简体中文](2026-12-17-web-shell-maintainer-pr-decision.zh-CN.md)

**Status:** Implemented in upstream PR #21073 (S1–S4); S5–S7 planned as follow-up slices.

**Date:** 2026-12-17

## Problem Statement

Repository maintainers with GitHub `write`, `maintain`, or `admin` permissions use Web Shell (including on mobile devices where GitHub's web UI is slow) to review and merge pull requests across their projects. Before this change, Qwen Code's PR capabilities were split across two incomplete surfaces:

1. **Session-bound PR details** (`SessionPrHeaderStatus`, `SessionDetailsTooltip`, `SessionPrActionControls`) surfaced mergeability, checks, blocking reviews, and `merge` / `auto-merge` / `update-branch` / `dismiss` actions, but **required the PR to be bound to a local session** (`POST /workspaces/:ws/session/:id/prs/:number/...`) and could not operate on arbitrary community PRs.
2. **Workspace PR details** (`GitHubPrsDialog` / `GitHubPrDetailView`) listed repository PRs and changed files, but lacked viewer repository permissions, detailed check runs, blocking reviews, PR discussion, generic automation verification reports (e.g., whether an external review/verify bot reported `merge-ready` or `blocked` for the current head commit), and any in-place maintainer write actions.

As a result, maintainers still had to leave Web Shell and open GitHub for almost every review, rerun, or merge decision.

## Goals & Non-Goals

### Goals

- **S1 — Workspace PR Decision Read Model & Permission Awareness**: Provide a single bounded GraphQL read endpoint (`GET /workspaces/:workspace/github/prs/:number/decision`) returning viewer permission, merge gate metadata, deduplicated per-check details (with rerunnable GitHub Actions `runId`/`jobId`), approvals, blocking reviews, unresolved review thread counts, labels, PR body excerpt, and recent comments.
- **S2 — Session-Independent Maintainer Write Actions**: Expose workspace-scoped PR write routes (`review`, `state`, `labels`, `rerun-failed-checks`, plus session-independent `merge-info`, `merge`, `auto-merge`, `auto-merge/disable`, `update-branch`, `blocking-reviews`, `reviews/:reviewId/dismiss`) with strict TOCTOU protection (`expectedHeadSha`) and cache invalidation.
- **S3 — Generic PR Automation Report Extraction**: Provide a strictly generic (zero single-repo hardcoding) `PrAutomationReport` model and rule engine supporting standard GitHub Check Run `title`/`summary` outputs and declarative bot-comment rules (handling in-place edited bot comments by `updatedAt` and head-SHA staleness checks).
- **S4 — Self-Contained Web Shell Maintainer PR Decision Console**: Upgrade `GitHubPrDetailView` with `PrDecisionConsole` and `SubmitPrReviewDialog`, reusing existing `MergePrDialog` and `DismissPrReviewDialog` without duplicating dialogs, with full 5-locale support (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) and mobile-ready ≥44px touch targets.

### Non-Goals

- **No bulk approve or bulk blind merge**: High-impact irreversible writes always require per-PR confirmation anchored to the inspected `headSha`.
- **No full line-by-line GitHub diff comment editor** inside Web Shell.
- **No global PR management controls in the session header**: Cross-PR navigation remains in the workspace PR dialog (`GitDialog`).
- **No repository-specific verdict markers hardcoded into product code**: Repo-specific bot markers live strictly in declarative rules (`.qwen/pr-automation-reports.json` or configuration).
- **No Managed Agent Server equivalent routes**: `workspace_github_pr_decision` and `workspace_github_pr_actions` are daemon-only capabilities, matching `workspace_github_prs` and `workspace_github_pr_files`.

## Architecture & Key Design Decisions

### 1. Capabilities & Route Ownership

- Two new daemon capabilities are registered in `SERVE_CAPABILITY_REGISTRY` (`packages/sdk-typescript/src/daemon/capabilities.ts`), `capability-parity.ts` (`NO_MANAGED_EQUIVALENT`), and `chat-capabilities.ts`:
  - `workspace_github_pr_decision`
  - `workspace_github_pr_actions`
- Every new route is strictly **selected-runtime** scoped (`resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime` + `generationGuard?.assertOpen()`). Unknown, untrusted, ambiguous, or draining runtimes fail closed and never fall back to the primary runtime.
- All mutating routes require `deps.mutate({ strict: true })`, reject unknown JSON keys, validate `repo` selectors against `isAllowedPrSelectorHost`, and sanitize filesystem paths before returning errors.
- Route assembly lives in `packages/cli/src/serve/routes/workspace-github-pr-bundle.ts`, mounted lazily under `/workspaces/:workspace/github/...` in `server.ts` so `server.ts` stays within the file-size ratchet.

### 2. S1 — Single-Query Decision Snapshot (`github-pr-decision.ts`)

- Fetches repository permission (`viewerPermission`), merge policy (`mergeCommitAllowed`, `squashMergeAllowed`, `rebaseMergeAllowed`, `autoMergeAllowed`), PR metadata, latest commit `statusCheckRollup.contexts(first: 100)`, `latestOpinionatedReviews(last: 50)`, `reviewThreads(last: 100)`, `comments(last: 10)`, and `reviews(last: 10)` in one bounded GraphQL query.
- Check deduplication matches `github-prs.ts` semantics (`CANCELLED`/`STALE` ignored for failing/pending; `SKIPPED`-only counts as passing; `FAILURE`/`TIMED_OUT`/`ACTION_REQUIRED`/`STARTUP_FAILURE` count as failing) and safely extracts same-repo Actions `runId`/`jobId` from `detailsUrl`.
- Cached via `createWorkspacePrDecisionCache()` (30s TTL, 64-entry LRU, in-flight coalescing, abort on last-subscriber disconnect, explicit `invalidate(workspaceCwd, prNumber?)`).

### 3. S2 — Maintainer Write Primitives & Safety Rails (`github-pr-maintainer-actions.ts`)

- **`submitGitHubPullRequestReview`**: Requires a full 40- or 64-char `expectedHeadSha`, pre-checks live `headRefOid` (returning `head_mismatch` on drift), passes `commit_id` to GitHub's review API, and requires a non-empty bounded body for `REQUEST_CHANGES` and `COMMENT` (`<= 8000` chars, no disallowed control chars).
- **`changeGitHubPullRequestState`**: `close`/`reopen` via REST `PATCH`; `ready`/`draft` via GraphQL `markPullRequestReadyForReview` / `convertPullRequestToDraft`.
- **`updateGitHubPullRequestLabels`**: Validates existing repository labels before applying additions (case-insensitive match to canonical casing, never silently creates new labels); treats 404 on label removal as idempotent success; max 20 labels per call.
- **`rerunGitHubPullRequestFailedChecks`**: Verifies live `headRefOid === expectedHeadSha`, deduplicates completed failed workflow runs (capped at 10 runs per request), and invokes `rerun-failed-jobs`.
- **`onPrMutated` invalidation**: Any successful mutation invalidates the workspace PR decision cache, the automation report cache, and the workspace PR list cache.

### 4. S3 — Generic Automation Reports (`github-pr-automation-reports.ts`)

- Queries GitHub GraphQL `CheckRun` flat `title` and `summary` fields (matching GitHub GraphQL API v4) alongside `comments(last: 100)`.
- Built-in zero-config extraction surfaces check runs with non-empty `title`/`summary`.
- Declarative rules (`PrAutomationReportRule`, optionally loaded from `<workspaceCwd>/.qwen/pr-automation-reports.json`, max 64 KiB, regular file only) validate regex syntax and reject unsafe nested-quantifier, repeated-alternation, adjacent variable-quantifier, backreference (`\1`/`\k<name>`), and unanchored unbounded-quantifier ReDoS patterns fail-closed; literal-prefixed or anchored rules (`Verdict:\s*([a-z-]+)`, `Summary:\s*(.+)`, `^\d+\.\d+\.\d+$`) stay accepted, and a terminal ambiguous group is allowed when nothing can fail after it.
- Bot comments edited in place are ranked by `updatedAt ?? createdAt` (never by comment ID alone).
- Staleness (`isStale`): true when both report `headSha` and PR `currentHeadSha` exist and do not prefix-match case-insensitively; stale reports set `status: 'stale'` while preserving `rawStatus` and `verdict`.
- Report enrichment in `GET .../decision` is fail-open (report fetch failure surfaces `automationReportsError` without blocking core decision data), cached for 30s keyed by `(gitRoot, decision.url, decision.headSha)`, and evicted immediately on `?refresh=1` or mutation.

### 5. S4 — Web Shell UI & Zero-Copy Dialog Reuse

- `PrDecisionConsole` mounts inside `GitHubPrDetailView` only when `workspace_github_pr_decision` is advertised (preserving full compatibility with older daemons).
- Syncs live `state`, `reviewDecision`, and `checks` back to `GitHubPrDetailView`'s header badges via `onDecisionLoaded`, and triggers PR list refresh via `onDecisionMutated`.
- Reuses `MergePrDialog` and `DismissPrReviewDialog` directly by mapping the decision snapshot to their minimal PR props (`number`, `url`, `state`) and supplying workspace-scoped SDK handlers (`packages/sdk-typescript/src/daemon/workspace-pr-decision.ts`).
- `SubmitPrReviewDialog` pins and displays the short `headSha`, enforces required feedback on `REQUEST_CHANGES`/`COMMENT`, and uses shared Radix `Dialog` primitives (`useWebShellPortalRoot()`).
- `Close PR` requires inline two-step confirmation; Draft PRs hide `Merge` in favor of `Mark ready`.
- Localized via component-scoped `workspace-prs-s4-messages.ts` (all 5 locales) with matching `workspace-prs-s4-messages.transcript-stub.ts` registered in `vite.lib.config.ts` so the transcript and managed-host bundles stay lean and daemon-free.

## Constraints & Risks

- **File-size ratchet**: Oversized files (`github-prs.ts`, `DaemonClient.ts`, `server.ts`, `types.ts`) are kept untouched or near-zero net growth by placing all new code in dedicated sibling modules.
- **GitHub API quota**: Single GraphQL read for decision + single GraphQL read for automation reports, both behind 30s bounded caches with in-flight coalescing.
- **Managed-host isolation**: All new components are reachable only from `GitDialog` (`App.tsx`) and never imported by `packages/web-shell/client/components/managed/*`.

## Validation Plan & Acceptance Criteria

1. **Build & Typecheck**: `npm run build` and `typecheck` pass across `core`, `sdk-typescript`, `web-shell`, and `cli`; `packages/web-shell/scripts/verify-publish-artifacts.mjs` and `scripts/ts-file-size-ratchet.mjs` pass.
2. **Unit & Contract Tests**:
   - Core: `github-pr-decision.test.ts`, `github-pr-maintainer-actions.test.ts`, `github-pr-automation-reports.test.ts` (including GraphQL schema guard asserting flat `CheckRun` `title`/`summary`).
   - SDK: `workspace-pr-decision-types.test.ts`, `workspace-pr-actions-types.test.ts`, `pr-automation-report-types.test.ts`, `workspace-pr-decision.test.ts`, `daemon-public-surface.test.ts`.
   - CLI: `workspace-github-pr-decision.test.ts`, `workspace-github-pr-actions.test.ts`, `workspace-github-prs.test.ts`, `capability-parity.test.ts`, `lazy-route-wiring.test.ts`.
   - Web Shell: `workspace-prs-s4-messages.test.ts`, `PrDecisionConsole.test.tsx`, `SubmitPrReviewDialog.test.tsx`, `GitHubPrDetailView.test.tsx`, `GitHubPrsDialog.test.tsx`, `chat-capabilities.test.ts`, `i18n.test.ts`.
3. **Packaged Daemon + Real Chromium Full-Stack E2E**:
   - Start isolated packaged `node dist/cli.js serve` with `PATH`-prepended fake `gh` shim and `.qwen/pr-automation-reports.json` workspace rule.
   - Verify `/capabilities` advertises both tags, Web Shell renders decision signals + stale automation report + inline body expansion, executes Review (`expectedHeadSha`), Rerun Failed CI, and 2-step Close PR with header state sync, and passes desktop (`1280×812`) and mobile (`375×812`) zero-overflow & ≥44px touch-target measurements.

## Follow-Up Slices (Not Included Here)

- **S5**: Upgrade PR list (`GitHubPrsDialog` / `GitHubPrsFilterBar`) with maintainer triage buckets (`Ready to Merge`, `Needs Review`, `Blocked`, `External Fork`), compact list metadata, and wide-screen split pane.
- **S6**: Surface S3 generic automation reports inside session PR headers/sheets (`SessionPrHeaderStatus` / `SessionDetailsTooltip`) and add a direct jump to the workspace PR decision console.
- **S7**: Queue previous/next PR navigation inside the decision console and safe low-risk batch actions (`Update Branch`, `Rerun Failed CI`, `Labels`).
