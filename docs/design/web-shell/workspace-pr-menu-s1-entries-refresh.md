# Web Shell Workspace PR Menu Optimization — Slice 1: Direct Entries, Refresh/Error Recovery, Cache/Cancellation Hardening, and Mobile Layout

[English](workspace-pr-menu-s1-entries-refresh.md) | [简体中文](workspace-pr-menu-s1-entries-refresh.zh-CN.md)

Status: Implemented (Slice 1 of 3; integrated with Slice 2/3)
Date: 2026-12-15

## 1. Problem Statement & Current State

Web Shell already provides a Pull Requests tab inside `GitDialog` backed by `GET /workspaces/:workspace/github/prs` and `POST /workspaces/:workspace/github/prs/create`. However, daily multi-workspace and mobile usage exposes four concrete friction points:

1. **Discoverability gap**: Users can only open workspace pull requests indirectly (for example via `/prs` or by opening `GitDialog` on another tab first and switching tabs). Neither the sidebar `WorkspaceMenu` nor `BranchPickerPopover` offers a direct `Pull requests` entry, and `GitDialog`'s subtitle does not identify which workspace is currently shown.
2. **Stale list & opaque failures**: `GitHubPrsContent` fetches once on mount with no freshness timestamp, no manual refresh button, no retry button on failure, and collapses every `github_prs_failed` response into a generic message even though the daemon already returns a sanitized diagnostic `error` string.
3. **Backend cache, invalidation, and cancellation gaps**:
   - `GET /workspaces/:workspace/github/prs` keys its TTL cache by raw `workspaceCwd`, so subdirectories or checkouts sharing a git root miss each other's cache and burn extra GitHub CLI (`gh`) API quota.
   - Responses omit a `fetchedAt` timestamp, and there is no `?refresh=1` escape hatch to bypass a warm TTL cache.
   - `POST /workspaces/:workspace/github/prs/create` succeeds without invalidating the list cache, so newly created PRs stay invisible until the TTL expires.
   - `GET /workspaces/:workspace/github/prs` does not guard against closed workspace generations (`runtime.generationGuard?.assertOpen()`) and does not propagate client disconnects (`AbortSignal`) to `fetchGitHubPullRequests`.
4. **Narrow-screen & touch usability**: On 375px viewports, `.prRow` lays out the link and trailing action button on one horizontal line while `.prTitle` uses `white-space: nowrap`, squeezing PR titles down to a few characters. Under `pointer: coarse`, `GitDialog` tabs, toolbar refresh/retry buttons, and PR row interactive areas can fall below the 44px touch target floor.

## 2. Goals & Non-Goals

### Goals (Slice 1)

- Add capability-gated direct `Pull requests` entries to `WorkspaceMenu` (desktop and touch) and `BranchPickerPopover` (reachable from `WorkspaceDetailsTooltip`, `EnvironmentPanel`, and `ChatEditor`), wired through `WorkspaceSection`, `WebShellSidebar`, and `App` to `setGitDialog({ workspaceCwd, view: 'prs' })`.
- Prefix `GitDialog`'s `DialogShell` subtitle with the collision-safe workspace label produced by `disambiguateWorkspaceLabels` over non-live capability workspaces so multi-workspace users immediately see which repository they are viewing.
- Harden `GET /workspaces/:workspace/github/prs` and `POST /workspaces/:workspace/github/prs/create` with:
  - Cache key normalization via `findGitRoot(workspaceCwd) ?? workspaceCwd`.
  - `fetchedAt` (epoch ms) on `ok` responses.
  - `?refresh=1` (and `?refresh=true`) cache bypass while preserving single-flight coalescing across concurrent refreshes.
  - Immediate cache invalidation on `POST /create` success for both `workspaceCwd` and `cwd` normalized git roots.
  - `runtime.generationGuard?.assertOpen()` before and after the async load, routed through `sendGenerationClosedError`.
  - Reference-counted `AbortController` cancellation propagation so an in-flight `gh` subprocess is aborted only when **all** HTTP subscribers sharing that load disconnect (`res.on('close')` with `!res.writableEnded`), never killing a shared load still awaited by another client.
- Extend SDK `DaemonGitHubPullRequestList` with `fetchedAt?: number` and `DaemonGitHubPullRequestsQuery` / `workspaceGitHubPullRequests` with `refresh?: boolean` and `signal?: AbortSignal` (alongside the existing Slice 2 `state`/`author`/`search`/`limit` query fields).
- Add a focused `GitHubPrsToolbar` helper providing relative last-updated timestamp, manual refresh button (non-destructive refresh that keeps existing PRs visible), non-blocking refresh error banner with sanitized diagnostic text and retry, and initial error recovery with sanitized `error.body.error` diagnostics and retry.
- Improve mobile narrow-screen (`max-width: 640px`) wrapping with 2-line PR title clamping and coarse-pointer (`pointer: coarse`) >= 44px touch targets.
- Add an isolated, transcript-stubbed 5-locale i18n module (`workspace-prs-s1-messages.ts`) covering `en`, `zh-CN`, `zh-TW`, `ru`, and `ar` so locale copy stays out of exported HTML transcript bundles while keeping the document renderer within its size budget.

### Non-Goals & Orthogonal Boundaries

- **Slice 2 (Filtering & Querying)**: Adding `state`, `author`, `search`, or `limit` query parameters on `GET /github/prs` and adding client filter controls is out of scope; Slice 1 leaves `GitHubPrsContent` layout clean so Slice 2 can mount filter controls below the toolbar without conflict.
- **Slice 3 (Create PR UX)**: Modifying the `Create PR` form inside `GitDialog.tsx` (`draft` flag, PR templates, `/pr-template` route) is out of scope.
- Keeping net line growth strictly `<= 20` lines in `App.tsx` and `WebShellSidebar.tsx` and `<= 10` lines in `DaemonClient.ts` to respect `scripts/ts-file-size-ratchet.mjs`.

**Post-merge integration note**: Slice 2 and Slice 3 have since merged to `main`. This branch preserves Slice 2's filter/search/sort/session-link controls and Slice 3's in-app PR detail view and `+ New PR` shortcut. The `+ New PR` button mounts through `GitHubPrsToolbar`'s optional `leadingAction` slot, and clicking a PR row opens the detail view while the row's external-link button keeps direct GitHub opening.

## 3. Proposed Architecture & Design Decisions

### 3.1 Frontend Direct Entries & Subtitle

- `WorkspaceMenu`: Add optional `openPullRequests?: () => void` to `WorkspaceMenuActions` and include it in `hasWorkspaceMenuActions`. Render an item with `GitPullRequestIcon` and `t('githubPrs.title')` inside the primary section. Both desktop dropdown and touch drawer share the same section builder, so `touchFriendly` automatically applies `min-h-11` (>= 44px).
- `BranchPickerPopover`: Add optional `onOpenPrs?: () => void` and render a `Pull requests` action button (`data-testid="branch-picker-prs"`, `GitPullRequestIcon`) adjacent to `View changes` and `History`. Clicking invokes `onOpenPrs()` and `onOpenChange(false)`. Touch sheet styles already give `.actionItem` `min-height: 44px`.
- Thin prop pass-through:
  - `WorkspaceDetailsTooltip`: add optional `onOpenPrs` to `gitActions` and pass to `BranchPickerPopover`.
  - `WorkspaceSection`: add optional `onOpenGitPrs?: (workspaceCwd: string) => void` and wire `gitActions.onOpenPrs`.
  - `WebShellSidebar`: add optional `onOpenGitPrs?: (workspaceCwd: string) => void`, gate by `projectFeaturesEnabled` plus `workspace_github_prs` on the workspace or connection capabilities, pass to `WorkspaceSection`, and wire `menuActions.openPullRequests` when `ws.trusted && realPath && !ws.ssh` (calling `onMobileClose?.()` when invoked from mobile drawer so the dialog opens cleanly).
  - `EnvironmentPanel` and `ChatEditor`: add optional `onOpenGitPrs` / `onOpenPrs` and pass straight to `BranchPickerPopover`.
  - `App`: define a memoized `handleOpenPrs` for the current workspace (preserving `gitCwd: sessionWorktree?.path` so switching to Changes/History tabs remains worktree-accurate), pass `onOpenGitPrs` to `WebShellSidebar`, `EnvironmentPanel`, and `ChatEditor`, and reuse `handleOpenPrs()` from the local `/prs` command so all entries share the same worktree-aware `gitCwd`.
- `GitDialog`: build collision-safe labels with `disambiguateWorkspaceLabels` over non-live `capabilities.workspaces` (matching the sidebar, with `workspaceBasename(workspaceCwd)` fallback) and pass `subtitle={subtitle ? `${workspaceLabelText} · ${subtitle}` : workspaceLabelText}` to `DialogShell`.

### 3.2 Backend Cache, Refresh, Invalidation, and Ref-Counted Cancellation

Inside `packages/cli/src/serve/routes/workspace-github-prs.ts`:

- **Cache key helper**: `resolvePrCacheKey(cwd: string): string` returns `findGitRoot(cwd) ?? cwd`, importing `findGitRoot` from `@qwen-code/qwen-code-core/utils/gitUtils.js`.
- **Cache entry structure**:

  ```ts
  interface CachedPrsOutcome {
    result: FetchGitHubPullRequestsResult;
    fetchedAt: number;
  }

  interface PrsCacheEntry {
    promise: Promise<CachedPrsOutcome>;
    settled: boolean;
    settledAt: number | null;
    abortController: AbortController;
    activeSubscribers: number;
  }
  ```

- **Refresh & single-flight semantics**:
  - `refresh = req.query.refresh === '1' || req.query.refresh === 'true'`.
  - If `existing` exists and `!existing.settled` (already in flight), both normal and `refresh=1` requests coalesce onto `existing`.
  - If `existing` exists and `existing.settledAt !== null`:
    - When `!refresh` and `now - existing.settledAt < ttlMs`, return cached `existing` directly without subscribing to cancellation.
    - When `refresh` is true or TTL expired, start a new in-flight `PrsCacheEntry` and store it in `cache.set(cacheKey, entry)`.
  - Inside the entry promise chain, when `fetchGitHubPullRequests(workspaceCwd, env, { signal: abortController.signal })` resolves:
    - Capture `const fetchedAt = Date.now()`.
    - If `result.kind === 'ok'` and `cache.get(cacheKey) === entry`, set `entry.settledAt = fetchedAt`.
    - Otherwise, if `cache.get(cacheKey) === entry`, delete it from `cache` so failures and `not_a_repo` results are never cached.
    - Return `{ result, fetchedAt }`.
- **Ref-counted subscriber cancellation**:
  - When a request attaches to an in-flight entry (`!entry.settled`), increment `entry.activeSubscribers` and attach a `res.on('close', onClose)` listener.
  - Use a single-shot `releaseSubscriber(disconnected: boolean)` guard to prevent double-decrementing:
    - On `res.on('close')` when `!res.writableEnded`, call `releaseSubscriber(true)`.
    - In `finally`, call `releaseSubscriber(false)`.
    - Only when `disconnected && !entry.settled && entry.activeSubscribers === 0`: remove `entry` from `cache` synchronously (if still current) and call `entry.abortController.abort()`.
  - Because cache deletion happens synchronously before `abort()`, any new request arriving immediately after the last subscriber disconnects creates a fresh entry rather than joining an aborted load.
  - If subscriber A disconnects while subscriber B is still waiting, `activeSubscribers` decrements from `2` to `1`, so `abort()` is not called and B receives the `200 OK` result normally.
- **Generation guard & response safety**:
  - Call `runtime.generationGuard?.assertOpen()` before starting/joining the load and again right after `await entry.promise`.
  - Catch generation-closed errors via `sendGenerationClosedError(res, err)`.
  - If `res.writableEnded || res.destroyed` after `await`, return quietly without attempting to write headers.
- **Cache invalidation after PR creation**:
  - In `POST /workspaces/:workspace/github/prs/create`, when `result.kind === 'ok'`, call `invalidatePrsCache` for both `runtime.workspaceCwd` and (if distinct) `cwd`, deleting every cached query variant whose normalized git root matches either root.
  - If an older in-flight `GET` was still running during creation, its `cache.get(cacheKey) !== entry` check prevents it from repopulating the cache with pre-creation data.

### 3.3 SDK Extension

- `packages/sdk-typescript/src/daemon/types.ts`: add `fetchedAt?: number` to `DaemonGitHubPullRequestList`, and `refresh?: boolean` / `signal?: AbortSignal` to `DaemonGitHubPullRequestsQuery` (which retains Slice 2's `state`/`author`/`search`/`limit` fields).
- `packages/sdk-typescript/src/daemon/DaemonClient.ts`: update `workspaceGitHubPullRequests(query?: DaemonGitHubPullRequestsQuery)` to request `/github/prs?refresh=1` when `query?.refresh` is truthy and forward `query?.signal` to `workspaceJsonRequest`.
- Register `workspace_github_prs_refresh` in the serve capability registry (`packages/sdk-typescript/src/daemon/capabilities.ts`) alongside the CLI parity table, Web Shell chat-capability map, server unit inventories, integration capability envelope, and protocol documentation so clients can pre-flight the refresh parameter and affordance.

### 3.4 Frontend PR Toolbar, Non-Destructive Refresh, Error Diagnostics, and Mobile Layout

- Extract `packages/web-shell/client/components/dialogs/GitHubPrsToolbar.tsx` containing:
  - `GitHubPrsToolbar`: renders relative last-updated time (`timeAgo(fetchedAt / 1000, nowSec, language)`, updated every 30s and synced immediately when `fetchedAt` changes) and a `Refresh` button (only when the workspace advertises `workspace_github_prs_refresh`; `aria-busy={refreshing || undefined}`, spinning icon while refreshing), plus an optional non-blocking `role="alert"` refresh-error banner with sanitized diagnostic text and `Retry` button. An optional `leadingAction` slot hosts the merged Slice 3 `+ New PR` button; when a legacy daemon provides neither the capability nor `fetchedAt` and there is no leading action, the empty toolbar strip is omitted.
  - `GitHubPrsErrorState`: renders initial load error (differentiating `github_cli_unavailable` guidance vs `github_prs_failed` heading), displays backend-sanitized `error.body.error` plain text when present (suppressing the legacy canned `github_cli_unavailable` sentence so the guidance appears only once), and offers a `Retry` button.
- Update `GitHubPrsContent` in `GitHubPrsDialog.tsx`:
  - Track `list`, `loading` (initial only), `refreshing`, `error` (initial only), and `refreshError` (non-blocking).
  - Use a monotonically increasing request sequence + `AbortController` per request; abort on unmount or `workspaceCwd` change so disconnects propagate to the daemon and stale responses never overwrite state.
  - Clicking `Refresh` calls `workspaceGitHubPullRequests({ refresh: true, signal })` while keeping `list` rendered on screen; without the `workspace_github_prs_refresh` capability the refresh button is hidden and retries omit the `refresh` flag.
  - Show the toolbar whenever `list?.available === true` (including empty PR lists so users can refresh after creating a PR elsewhere).
- Mobile CSS (`GitHubPrsDialog.module.css` & `GitDialog.module.css`):
  - Under `@media (max-width: 640px)`: stack `.prRow` vertically (`flex-direction: column; align-items: stretch`), allow `.prTitle` to wrap up to 2 lines (`-webkit-line-clamp: 2`), allow `.toolbar` and `.refreshErrorBanner` to wrap cleanly, and wrap trailing action buttons in `.prRowActions` aligned cleanly beneath the metadata without squeezing the title.
  - Under `@media (pointer: coarse)`: enforce `min-height: 44px` on `GitDialog`'s `.tab`, toolbar refresh/retry buttons, and `.prMain`.

### 3.5 Isolated i18n Module

- Create `packages/web-shell/client/components/dialogs/workspace-prs-s1-messages.ts` and `workspace-prs-s1-messages.transcript-stub.ts` exporting `WORKSPACE_PRS_S1_MESSAGES_{EN,ZH,ZH_TW,RU,AR}` with keys:
  - `githubPrs.refresh`
  - `githubPrs.refreshing`
  - `githubPrs.retry`
  - `githubPrs.updatedAt`
  - `githubPrs.refreshFailed`
- Register in `i18n.tsx`, `i18n-zh-cn.ts`, `i18n-zh-tw.ts`, `i18n-ru.ts`, `i18n-ar.ts`, and `vite.lib.config.ts` (`TRANSCRIPT_STUBS`), plus `workspace-prs-s1-messages.test.ts` validating key parity across all 5 locales and non-empty rendered strings.

## 4. Constraints, Risks, and Mitigations

- **Shared `gh` rate limits**: Normalizing cache keys to git roots and preserving single-flight coalescing across concurrent `?refresh=1` calls reduces duplicate `gh` invocations.
- **No accidental abort of shared subscribers**: Reference counting guarantees abort fires only when `activeSubscribers` reaches `0` while `settledAt === null`.
- **No host path leakage in UI errors**: The UI only surfaces `error.body.error`, which `GET /workspaces/:workspace/github/prs` builds inline by redacting the known `gh` binary (`redactKnownValue`), sanitizing the workspace cwd and git root with `sanitizeMessage`, sweeping remaining absolute paths via `sweepAbsolutePaths`, and truncating to `GITHUB_PR_ERROR_MESSAGE_MAX` before sending over HTTP; the UI renders it as plain React text.
- **File size ratchets**: Production changes in `App.tsx`, `WebShellSidebar.tsx`, and `DaemonClient.ts` stay well under the hard budget; new backend tests are placed in a focused sibling test file if needed to stay under `.github/scripts/check-test-file-size.mjs` limits.
- **Document export bundle budget**: Stubbing `workspace-prs-s1-messages.ts` in `vite.lib.config.ts` keeps its locale catalog text out of the `packages/web-templates` document export renderer and keeps that size gate green (the empty transcript stub adds only negligible module overhead within the budgeted limit).

## 5. Validation Plan & Acceptance Criteria

1. **Static & build gates**:
   - `build` & `typecheck` on affected packages (`@qwen-code/sdk`, `@qwen-code/web-shell`, `@qwen-code/web-templates`, `@qwen-code/qwen-code`).
   - `prettier --check`, `eslint --max-warnings=0`, `node scripts/ts-file-size-ratchet.mjs`, `node .github/scripts/check-test-file-size.mjs`, and `npm run check-i18n`.
2. **Unit tests**:
   - CLI route tests: `fetchedAt` returned and stable across cache hits, git-root cache sharing across subdirectories, `?refresh=1` bypass + concurrent refresh single-flight coalescing, `POST /create` invalidating list cache for both `workspaceCwd` and `cwd`, `generationGuard` rejection before/after load, single-client disconnect triggering `AbortSignal`, two-subscriber disconnect of client A preserving client B's `200 OK`, and both-subscriber disconnect triggering `AbortSignal`.
   - SDK `DaemonClient` tests: `workspaceGitHubPullRequests()` default URL, `{ refresh: true }` `?refresh=1` query, `{ signal }` forwarding, and `fetchedAt` typing.
   - Web Shell unit tests: `WorkspaceMenu` (desktop + touch), `BranchPickerPopover`, `WorkspaceDetailsTooltip`, `GitDialog` workspace subtitle, `GitHubPrsDialog` (timestamp, non-destructive refresh, refresh error banner + retry, initial sanitized error detail + retry, abort on unmount), and `workspace-prs-s1-messages.test.ts` (all 5 locales).
3. **Real-environment verification**:
   - Spawn real `packages/cli/dist/index.js serve` with isolated `HOME`/`QWEN_HOME` and a PATH-prepended fake `gh` shim to verify real HTTP contract (`fetchedAt`, `?refresh=1`, cache sharing, `/create` invalidation, and real TCP disconnect cancellation / ref-counted preservation).
   - Run real Playwright Chromium against desktop and 375px touch mobile viewports to verify direct entries, refresh & error recovery, 2-line title rendering without squeezing, >= 44px measured bounding boxes on coarse pointers, and capture real before/after screenshots for the PR description.
