# GitHub PR Viewed Files Bidirectional Sync

- **Status**: Implemented (local branch `feat/pr-viewed-files-sync`)
- **Date**: 2026-12-22
- **Language**: English | [中文](./2026-12-22-pr-viewed-files-sync.zh-CN.md)
- **Related**: [Web Shell PR Right Panel](./2026-12-19-web-shell-pr-right-panel.md)

## Motivation

The Web Shell PR right panel (`Changes` tab) lists changed files for a GitHub pull request, but reviewers cannot see which files they already marked as viewed on GitHub, which viewed files were invalidated (`DISMISSED`) by new commits, or toggle a file's viewed state without leaving Web Shell.

This design adds bidirectional synchronization with GitHub's native per-viewer file viewed state (`viewerViewedState` + `markFileAsViewed` / `unmarkFileAsViewed`), scoped strictly to the existing GitHub PR architecture without introducing local SQLite state or multi-forge abstractions.

## Design Decisions & Constraints

### 1. Core GitHub API (`packages/core/src/utils/github-pr-viewed-files.ts`, `github-prs.ts`)

- **Read (`fetchGitHubPullRequestViewedFiles` / `fetchWorkspaceGitHubPullRequestViewedFiles`)**:
  - Queries GitHub GraphQL `repository(owner, name) { pullRequest(number) { id number url headRefOid files(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { path additions deletions viewerViewedState } } } }`.
  - **Bounded pagination & quota safety**: capped at 3 pages of 100 entries (`GITHUB_PR_VIEWED_FILES_MAX_PAGES = 3`, matching `GITHUB_PR_FILES_MAX = 300`), rejecting empty/repeating cursors and aborting cleanly on `AbortSignal`.
  - **Explicit host dispatch**: parses the canonical PR URL via `parseGitHubPullRequestTarget` and always dispatches via `ghHostDispatch` (`--hostname <hostname>` or `GH_HOST=<host:port>`). Cross-host PRs never drop their host.
  - **Strict semantic separation (anti-pitfall)**:
    - Only exact `'VIEWED' | 'UNVIEWED' | 'DISMISSED'` values are accepted by `parseGitHubFileViewedState`; missing, `null`, or unrecognized values remain `undefined` and are never coerced to `'UNVIEWED'` or `'DISMISSED'`.
    - If any pagination page fails or `headRefOid` changes mid-pagination, the read fails as an explicit error instead of returning half-populated state.
    - `mergeGitHubPullRequestViewedFiles` checks `headSha` equality before applying viewed states; a mismatch returns `viewedStateStatus: 'unavailable'` without fabricating `'DISMISSED'` or overwriting state.
- **Write (`setGitHubPullRequestFileViewedState` + `markGitHubPullRequestFileAsViewed` / `unmarkGitHubPullRequestFileAsViewed`)**:
  - Uses `markFileAsViewed` / `unmarkFileAsViewed` GraphQL mutations with raw string fields (`-f query=...`, `-f pullRequestId=...`, `-f path=...`) so file paths starting with `@` or matching boolean/numeric literals are never coerced by `gh api -F`.
  - Resolves `pullRequestId` server-side from `(owner, repo, number)` when not already cached, and checks both GraphQL `errors` and non-empty `data.<mutation>.pullRequest.id` so silent failures are never treated as success.
  - Classifies failures distinctly (`forbidden` for permission/read-only/auth errors, `not_found`, `unprocessable`, `rate_limited`, `timed_out`, `cli_unavailable`, `failed`).

### 2. Daemon Routes & Ownership (`packages/serve/src/routes/`)

Both endpoints belong to **`selected-runtime`** ownership (resolved strictly via `:workspace`, requiring trusted workspace runtime and open `generationGuard`, never falling back to the primary runtime):

1. **`GET /workspaces/:workspace/github/prs/:number/files`** (existing route, extended):
   - Continues coalescing in-flight file reads per `(cwd, number, repo)` and returns optional `viewedState` on each file, `prNodeId`, and `viewedStateStatus` (`'available' | 'partial' | 'unavailable'`).
   - Enforces `isAllowedPrSelectorHost` before any GraphQL call on a resolved host.
   - Bounds the optional viewed-state enrichment with an overall 20s deadline measured from the start of the base file read, passing an `AbortSignal` and aborting remaining pagination so the base file list returns promptly under the SDK's 30s default timeout; when the budget is already exhausted, enrichment is skipped.
   - Warms the server-side PR node-ID cache under the git root actually read (`cwd`), not the workspace root, so a nested repository read via `?cwd=` cannot poison workspace-root writes for the same PR number.
   - If the viewed-state enrichment fails or times out, the file list still succeeds with `viewedStateStatus: 'unavailable'` and omitted `viewedState` (never misclassifying files as `DISMISSED`).
2. **`POST /workspaces/:workspace/github/prs/:number/files/viewed`** (new route in `workspace-github-pr-viewed.ts`, mounted via `workspace-github-pr-bundle.ts`):
   - Advertised by baseline capability tag `workspace_github_pr_viewed_files`.
   - Protected by `deps.mutate({ strict: true })`, trusted workspace runtime, and open `generationGuard`.
   - Executes strictly in `runtime.workspaceCwd` (rejecting unknown keys and never accepting or routing into an offline worktree `cwd`).
   - Never trusts a client-supplied `prNodeId`; resolves `prNodeId` server-side (reusing a bounded, env-fingerprinted server-side cache populated by `GET /files` and evicting on `not_found` for a single fresh retry) and enforces host trust (`repoSelectorHostProblem` + `isAllowedHost`) before any mutation.
   - Splits node-ID resolution from the mutation so the workspace `generationGuard` is re-checked after that async resolution and before any write starts.
   - Invalidates only in-flight PR file reads (`invalidatePrFiles`) on success so toggling checkboxes does not needlessly clear PR list, decision, or discussion caches.
   - Maps errors via `mapActionFailureToHttp` (400 / 403 / 404 / 422 / 502 / 503 with `retryable: false` on timed-out mutations).

### 3. SDK (`packages/sdk-typescript`)

- Extends `DaemonGitHubPullRequestFile` with optional `viewedState` (`'VIEWED' | 'UNVIEWED' | 'DISMISSED'`) and `DaemonGitHubPullRequestFiles` with optional `prNodeId` and `viewedStateStatus` (`'available' | 'partial' | 'unavailable'`).
- Registers `WORKSPACE_GITHUB_PR_VIEWED_FILES_CAPABILITY` (`'workspace_github_pr_viewed_files'`) in `SERVE_CAPABILITY_REGISTRY` and keeps capability parity, server fixtures, and integration baselines aligned.
- Exposes `setWorkspaceGitHubPrFileViewed`, `isDaemonWorkspacePrFileViewedResult`, and `WorkspaceDaemonClient.workspaceGitHubSetPullRequestFileViewed`.

### 4. Web Shell PR Panel (`packages/web-shell/client/components/pr-panel/`)

- Keeps `PrPanelSections.tsx` free of runtime daemon imports and preserves the managed-host bundle's zero-daemon boundary.
- **Space-cost discipline**: adds no extra toolbar or full-width banner.
  - Inline inside `.filesSummary`, shows a compact `{viewed}/{total}` counter only when at least one file is viewed; when `hiddenCount > 0` (more than 300 files, whose tail viewed state was not fetched), it omits the denominator (`{viewed} viewed`) so hidden rows are never implied unviewed.
  - Inside each `.fileRow`, renders a compact `role="checkbox"` toggle when `workspace_github_pr_viewed_files` is advertised (20px visual target on desktop, 44px touch target on narrow/coarse viewports).
  - Visually de-emphasizes `VIEWED` rows (muted opacity) and renders a compact inline `Changed` (`DISMISSED`) badge with tooltip explaining the file changed since it was last viewed.
- **Optimistic update & rollback**:
  - Toggling a file optimistically updates its row while disabling only that row's toggle (`pendingViewedPaths`).
  - Calling the mutation stays in `workspaceCwd` scope (`{ repo }`, omitting worktree `gitCwd`/`gitSessionId`).
  - Optimistic state is never written into the confirmed viewed-state cache; pending locks and in-flight writes survive a same-head refresh, applying their confirmed result or rollback when they settle (even if the refresh returned `unavailable` or the stale original state). Switching PR or `headSha` discards stale responses and unlocks only the active attempt.
  - On failure, rolls back to the exact prior state (preserving `'DISMISSED'` or `undefined` rather than coercing to `'UNVIEWED'`) and surfaces a concise error banner.
  - On refresh with `viewedStateStatus === 'unavailable'` and an unchanged `headSha`, preserves already-known confirmed viewed states rather than wiping them or marking files as `DISMISSED`.

## Acceptance Criteria

1. Core unit tests verify GraphQL pagination bounds, cross-host `--hostname` / `GH_HOST` dispatch, strict `viewerViewedState` parsing, `headSha` mismatch handling, `-f` raw path transmission, and distinct error classification for `markFileAsViewed` / `unmarkFileAsViewed`.
2. Serve route tests verify `GET /files` enrichment and graceful degradation (`viewedStateStatus: 'unavailable'`), `POST /files/viewed` workspace trust / unknown / closed-generation / host-gate / body-validation / `prNodeId` cache & retry / error status codes, and capability parity.
3. SDK unit tests verify request encoding, strict response type guarding, and capability export.
4. Web Shell tests verify viewed checkbox toggle, `VIEWED` dimming, `DISMISSED` badge, optimistic update + rollback (including `DISMISSED` restoration), `viewedStateStatus: 'unavailable'` preservation on same `headSha`, capability gating, 5-locale i18n parity, and zero-daemon managed-host boundary.
