# Web Shell Workspace PR Menu Optimization — Slice 2: Filtering, Truncation Signals, and Session/Worktree Linking

[English](workspace-pr-menu-s2-filter-session-link.md) | [简体中文](workspace-pr-menu-s2-filter-session-link.zh-CN.md)

**Status:** Implemented (in review)
**Date:** 2026-12-15

## 1. Problem Statement

The Workspace Pull Requests tab in Web Shell currently calls `GET /workspaces/:workspace/github/prs` with no query parameters, which always runs `gh pr list --state open --limit 30`. In active repositories with hundreds of open PRs, users run into four recurring bottlenecks:

1. **Silent truncation at 30 items:** Users cannot tell whether a repository has more than 30 open PRs, cannot load beyond 30 items, and cannot filter by their own PRs (`@me`), merged/closed history, or server-side search keywords.
2. **Missing client-side triage controls:** Even within a loaded list, there is no instant local filter, quick view (My PRs / Needs attention / Draft / Watching), sort toggle (attention-first vs. recently updated), or stacked-PR target branch indicator (`headRefName → baseRefName`).
3. **Disconnected from local sessions and worktrees:** PR rows do not show which local workspace sessions are already linked to a PR, cannot bind a PR to the active session or start a worktree session from the list, and launching/resuming Autofix Watch forcibly closes the entire `GitDialog`, breaking batch triage across multiple PRs.
4. **30-PR cap when binding by bare number:** `BindSessionPrDialog` resolves `#N` by scanning the 30-item open PR list, failing on older open PRs as well as merged or closed PRs even though the daemon already exposes `GET /workspaces/:workspace/github/prs/resolve`.

## 2. Scope & Orthogonal Boundaries

This slice is intentionally orthogonal to sibling Workspace PR menu slices:

- **In scope (Slice 2):**
  - Core `fetchGitHubPullRequests` query options (`state`, `author`, `search`, `limit`), strict validation against flag/control-character injection, and verification of `MERGED` / `CLOSED` state mapping.
  - Daemon `GET /workspaces/:workspace/github/prs` query parsing/validation, composite cache keys with bounded eviction, and `truncated` / `limit` response fields.
  - TypeScript SDK `DaemonGitHubPullRequestsQuery` (including forward-compatible `refresh?: boolean` for Slice 1) and `DaemonGitHubPullRequestList` optional `truncated` / `limit`.
  - Web Shell pure filter/sort/stacked-PR model, filter bar UI, bounded "Load more" pagination (30 → 60 → 100), local session link badges and row action menu, non-closing Watch actions in `GitDialog`, and `BindSessionPrDialog` resolve-first lookup with legacy fallback.
  - Dedicated i18n catalog module across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with transcript build stubbing.
- **Out of scope:**
  - `WorkspaceMenu.tsx`, `BranchPickerPopover.tsx`, `WorkspaceDetailsTooltip.tsx`, and server-side `refresh` cache bypass handling (owned by Slice 1).
  - Draft PR creation toggle and `/pr-template` route (owned by Slice 3).
  - `App.tsx` modifications (zero lines changed; reuses existing `GitDialog` props `sessionId`, `onOpenSession`, and `onNewWorktreeSession`).

## 3. Core & Daemon Design

### 3.1 Core `packages/core/src/utils/github-prs.ts`

- Export `MAX_PR_LIST_LIMIT = 100` and `MAX_PR_LIST_SEARCH_LENGTH = 256`, plus `GitHubPullRequestListState = 'open' | 'closed' | 'merged' | 'all'`.
- Extend `FetchGitHubPullRequestsOptions` with `author?: string`, `search?: string`, `state?: GitHubPullRequestListState`, and `limit?: number`.
- Extend the `failed` branch of `FetchGitHubPullRequestsResult` with optional `reason?: 'invalid_query'` so route layers can classify caller validation errors without string-matching prose.
- Export shared query validation helpers (`isValidGitHubPrAuthor`, `isValidGitHubPrListState`, `isValidGitHubPrSearch`, `validateGitHubPrListOptions`):
  - `state`: must be one of `'open' | 'closed' | 'merged' | 'all'`.
  - `author`: must be `'@me'` or match `/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/`.
  - `search`: must contain no ASCII control characters (`0x00–0x1F`, `0x7F`), be non-empty after trim, have length `<= 256`, and must not start with `'-'` after trim. Passed to `gh` as `--search=<value>` for defense in depth against option-flag injection.
  - `limit`: must be a positive integer within `1..100` for standard requests (`1..1000` remains allowed for internal `slim: true` backfill callers such as `session-pr-refresh.ts`).
- Validation runs **before** resolving git roots or spawning `gh`, returning `{ kind: 'failed', reason: 'invalid_query', ... }` with zero subprocess spawns.
- `parseGhPrList` maps `MERGED` → `'merged'` and `CLOSED` → `'closed'` before inspecting `isDraft`, ensuring closed draft PRs never misclassify as `'open'` or `'draft'`.

### 3.2 Daemon Route `GET /workspaces/:workspace/github/prs`

- **Ownership classification:** Selected-runtime scoped (`resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime`). Unknown or untrusted workspaces reject with `400` / `403` before query parsing or `gh` execution, never falling back to the primary runtime.
- **Query validation:** Accepts optional `state`, `author`, `search`, and `limit`. Repeated/array values, empty values (`?author=`), out-of-range limits (`< 1` or `> 100` or non-integer), unknown states, invalid authors, and control-character/leading-dash/overlong search strings return `400` (`errorKind: 'parse_error'`, `code: 'invalid_pr_list_query'`) with zero `gh` spawns. Unknown query keys (such as Slice 1's `refresh`) are ignored by this slice so parallel slices merge cleanly.
- **Bounded composite cache:** Cache entries are keyed by `(workspaceId, workspaceCwd, state, author, search, limit)`. Cache size is bounded at `MAX_PR_LIST_CACHE_ENTRIES = 64` (configurable via route deps for deterministic unit tests). Before inserting a new key when at capacity, expired settled entries are swept first; if still at capacity, the oldest entry is evicted so arbitrary search terms cannot grow daemon memory without bound.
- **Truncation signal:** `200 OK` responses add `truncated: result.pullRequests.length >= effectiveLimit` and `limit: effectiveLimit` alongside existing `v`, `workspaceCwd`, `available`, and `pullRequests` fields.

### 3.3 TypeScript SDK

- `DaemonGitHubPullRequestList` gains optional `truncated?: boolean` and `limit?: number`.
- Add `DaemonGitHubPullRequestsQuery`:
  `{ state?: 'open' | 'closed' | 'merged' | 'all'; author?: string; search?: string; limit?: number; refresh?: boolean }`.
- `workspaceGitHubPullRequests(query?: DaemonGitHubPullRequestsQuery)` serializes provided fields into query parameters while keeping `DaemonClient.ts` net growth under 15 lines.

## 4. Web Shell Frontend Design

### 4.1 Pure Filter, Sort, and Stacked PR Model (`github-prs-filter-model.ts`)

- **Local instant filtering (`matchesPrLocalSearch`):** Tokenized case-insensitive AND match across `#number`, `number`, `title`, `headRefName`, `baseRefName`, and `author`.
- **Quick views:**
  - `all`: all loaded PRs in the selected state.
  - `mine`: triggers server-side `author: '@me'` so the user's PRs remain discoverable even in repositories with >30 open PRs.
  - `attention`: `checks === 'failing' || reviewDecision === 'changes_requested'`.
  - `draft`: `state === 'draft'`.
  - `watching`: PRs whose canonical URL matches an active watch phase (`watching`, `fixing`, or `abandonedFix`) in `AutofixPrContext.watchIndex`.
- **Sorting:** `attentionFirst` (failing checks first, then changes requested, then newest `updatedAt`, then PR number descending) vs. `updated` (newest `updatedAt` descending only, preserving server order for ties).
- **Stacked PR display (`formatPrBranchDisplay`):** Shows `headRefName → baseRefName` when `baseRefName` is present, differs from `headRefName`, and is not a standard default branch (`main`, `master`).
- **Server search sanitization (`sanitizeServerSearchQuery`):** Only dispatches server `--search` when the trimmed input satisfies the daemon's validation rules; queries with leading `-` still filter locally without triggering 400 errors. The local-only hint is shown only for leading-dash queries, and the search input is capped at 256 characters.
- **Authoritative server search results:** Once the server has answered the exact committed search query (same sanitized value), the server result set is authoritative for free-text matches (e.g., title/body/comments) and the narrower local field matcher is skipped. Before debounce commits or for local-only (leading `-`) queries, local filtering still applies immediately.

### 4.2 Filter Bar & Truncation Banner (`GitHubPrsFilterBar.tsx`)

- Search input with instant local filtering, Enter to trigger server search immediately, 400ms debounced server search, and clear button.
- State selector (`Open` / `Merged` / `Closed`) and sort toggle (`Attention first` / `Recently updated`).
- Quick filter chips (`All`, `My PRs`, `Needs attention`, `Draft`, `Watching`) with live counts on client-evaluated chips.
- Truncation banner when `list.truncated === true`, with a "Load more" button stepping `limit` from `30 → 60 → 100`.
- Refetching (debounced search, state switch, Load more) keeps the previously loaded rows rendered while the request is in flight instead of replacing them with a loading placeholder.

### 4.3 Local Session & Worktree Linking (`github-prs-session-links.ts`, `GitHubPrRowActions.tsx`)

- Reads `actions?.listPrLinks` from `useWorkspace()` (without adding new module-level named imports from `daemon-react-sdk`, preserving compatibility with partial mocks) and optionally enriches session labels from `listWorkspaceSessions({ pageSize: 100 })`, falling back gracefully to session summaries' `prs` bindings when `listPrLinks` is unavailable or partial.
- Displays a clickable linked-session badge inline on matched PR rows that jumps to the linked session and closes `GitDialog`.
- Adds a compact Radix `DropdownMenu` ("More actions") per row using `components/ui/dropdown-menu` (with `useWebShellPortalRoot()`):
  - Jump to linked session(s) when present.
  - Start new worktree session for this PR (best-effort copies PR context reference to clipboard, invokes `onNewWorktreeSession`, and closes `GitDialog`).
  - Bind to current session (when `sessionId` is present and not yet bound; calls `updateSessionMetadata(sessionId, { pr })`, updates local badges immediately, and reports success/error inline).
  - Copy PR URL / Copy branch name (`headRefName`) with transient feedback.
  - Open on GitHub.
- `GitDialog.tsx` passes `sessionId`, `onOpenSession`, and `onNewWorktreeSession` into `GitHubPrsContent` and no longer wires `onActionTriggered={onClose}`, so starting or resuming Watch keeps the PR list open for multi-PR workflows.

### 4.4 `BindSessionPrDialog.tsx` 30-PR Cap Fix

- When resolving a bare PR number (`123` or `#123`), prefers `client.workspaceByCwd(workspaceCwd).workspaceGitHubResolvePullRequest(String(number))`, supporting arbitrary open, merged, and closed PRs beyond the 30-item list cap.
- Resolve errors use resolve-specific messages that point to the GitHub CLI / environment (`gh auth status`, timeout) instead of the open-PR-list copy; only the legacy list fallback mentions the PR list.
- If the resolve method is absent or an older daemon returns `404` / `405` / `501`, silently falls back to the cached `workspaceGitHubPullRequests()` lookup.

### 4.5 Modular i18n

- All new UI strings live in `workspace-prs-s2-messages.ts` across `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`, with a matching `workspace-prs-s2-messages.transcript-stub.ts` aliased in `packages/web-shell/vite.lib.config.ts` so exported transcript HTML bundles pay zero byte overhead.

## 5. Security, Constraints & Risks

- **Command/flag injection prevention:** `author` is restricted to `'@me'` or GitHub's login charset; `search` forbids control characters/NUL, caps length at 256, rejects leading `-`, and passes `--search=<value>`. Validation happens both at the HTTP route and in core before any subprocess spawn.
- **Memory boundedness:** Composite cache keys are capped at 64 entries with oldest-entry eviction.
- **Cross-slice merge safety:** Zero edits in `App.tsx`, `WorkspaceMenu.tsx`, `BranchPickerPopover.tsx`, `WorkspaceDetailsTooltip.tsx`, or PR creation routes; `DaemonClient.ts` stays within the 15-line budget and includes forward-compatible `refresh?: boolean`.
- **Residual risk:** GitHub's `gh pr list --search` applies GitHub search indexing semantics (which may lag by seconds on newly opened PRs compared to plain list endpoints); keeping local filtering active alongside server search mitigates perceived latency.

## 6. Verification & Acceptance Criteria

1. **Unit & component tests:**
   - Core: `author`/`search`/`state`/`limit` validation & argv construction, zero spawn on invalid query, `MERGED`/`CLOSED` (including closed draft) parsing.
   - CLI route: 400 on malformed/array/empty query params with zero `gh` spawn, composite cache key isolation, bounded eviction, `truncated` & `limit` wire fields.
   - SDK: query string serialization including `refresh`.
   - Web Shell: filter/sort/stacked-PR model, session link indexing & fallback, `GitHubPrsDialog` interactive filtering/truncation/session linking/row actions, `GitDialog` non-closing Watch vs. closing navigation, `BindSessionPrDialog` resolve-first + 404 fallback, and 5-locale i18n parity + transcript stub tests.
2. **Real-environment verification:**
   - Isolated real `qwen serve` daemon with PATH-prepended fake `gh` verifying query forwarding (`state`, `author=@me`, `search`, `limit`), `truncated: true/false`, and 400 zero-spawn rejection.
   - Real headless Chromium via Playwright verifying filter bar, My PRs, Stacked PR branch display, truncation banner, session link badges, row actions, and continuous Watch without closing `GitDialog`, with before/after screenshots.
3. **Static & repository gates:**
   - Package builds, `typecheck`, `prettier --check`, `eslint --max-warnings=0`, `scripts/ts-file-size-ratchet.mjs`, `check-i18n`, and `web-templates` runtime budget check all pass.
