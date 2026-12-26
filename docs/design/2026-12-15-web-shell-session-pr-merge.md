# Web Shell Session PR Merge & Auto-Merge Actions

[English](2026-12-15-web-shell-session-pr-merge.md) | [简体中文](2026-12-15-web-shell-session-pr-merge.zh-CN.md)

Status: Implemented (2026-12-15).

## Problem and Current State

#20346 brought **Update branch** and **Dismiss requested changes** into Daemon Web Shell's session PR details surface (`SessionDetailsContent`, shared across desktop sidebar hover Popover, mobile `SessionActionSheet`, `SessionPrHeaderStatus`, split-view `ChatPane`, and `SessionOverviewPanel`).

Users still have to leave Daemon Web UI and open GitHub for the final landing step — especially on mobile where GitHub web loads slowly — when a PR is ready to merge or when CI is still running and they want to arm GitHub Auto-merge (or cancel a previously enabled Auto-merge).

## Goals

1. Let users **Merge** (Squash, Merge commit, or Rebase, filtered strictly to repository-allowed methods) and **Enable / Disable Auto-merge** directly from `SessionDetailsContent` across desktop Popover, mobile bottom Sheet, session header PR entry, `ChatPane`, and `SessionOverviewPanel`.
2. Gate the new merge routes behind a dedicated `session_pr_merge` capability so older daemons that only advertise `session_pr_actions` never receive 404 merge requests.
3. Enforce strict daemon security boundaries matching #20346 plus stronger merge protections:
   - trusted workspace scope (`requireTrustedRuntimeForWorkspaceRoute`), strict mutation middleware (`mutate({ strict: true })`), allowed GitHub host check (`allowWorkspaceRemote: false`), unique session-bound PR lookup with URL PR-number consistency check, and open generation guard;
   - **mandatory `expectedHeadSha`** on both immediate merge (`PUT .../pulls/{number}/merge` `sha`) and enable auto-merge (`expectedHeadOid`), preventing TOCTOU merges of unreviewed commits;
   - server-side GraphQL `pullRequestId` resolution for auto-merge mutations (the client never supplies raw GitHub node IDs);
   - mandatory confirmation dialog showing PR title, `head -> base` refs, head SHA, current GitHub `viewerLogin`, live mergeability status, and repository-allowed merge methods before any merge or auto-merge write.
4. Keep persisted PR sidecar (`SessionPrActivity`), 5-minute watch poll, ACP schema, and document export bundle size (`0 B` delta) unchanged; refresh the bound PR snapshot best-effort via `sessionPrRefreshBound` and reconcile the workspace catalog after every write.

## Non-Goals

- No admin bypass (`--admin`) or branch-protection override flags.
- No branch deletion toggle inside the merge dialog (repository auto-delete-head-branches settings continue to govern post-merge branch cleanup).
- No non-GitHub provider support (GitLab / Aone URLs do not show merge controls).
- No Managed Agent / hosted-harness support (`session_pr_merge` is excluded when `hostedHarness === true` and marked `NO_MANAGED_EQUIVALENT`).

## Proposed Solution

### Capability Gate

- Introduce `SESSION_PR_MERGE_CAPABILITY = 'session_pr_merge'` in `SERVE_CAPABILITY_REGISTRY` (`packages/sdk-typescript/src/daemon/capabilities.ts`), `CONDITIONAL_SERVE_FEATURES` (`packages/cli/src/serve/capabilities.ts`), `capability-parity.ts` (`NO_MANAGED_EQUIVALENT`), `packages/web-shell/client/daemon/chat-capabilities.ts`, `integration-tests/cli/qwen-serve-routes.test.ts`, and `docs/developers/qwen-serve-protocol.md`.
- Advertise `session_pr_merge` whenever `hostedHarness !== true` (both bootstrap and runtime `/capabilities`).

### Core GitHub PR Merge Helpers

Create `packages/core/src/utils/github-pr-merge.ts`, reusing shared URL parsing, host dispatch, working-directory validation, and error classification helpers exported from `github-pr-actions.ts`:

1. `fetchGitHubPullRequestMergeInfo(url, cwd, options)`:
   - Runs a read-only `gh api graphql` query (`15_000 ms` timeout) fetching `viewer { login }`, repository merge settings (`mergeCommitAllowed`, `squashMergeAllowed`, `rebaseMergeAllowed`, `autoMergeAllowed`), and `pullRequest(number)` (`state`, `isDraft`, `title`, `headRefOid`, `headRefName`, `baseRefName`, `mergeable`, `mergeStateStatus`, `viewerCanMergeAsAdmin`, `autoMergeRequest { enabledAt mergeMethod enabledBy { login } }`).
   - Returns normalized `allowedMergeMethods`, bounded sanitized `title`, normalized `mergeable`/`mergeStateStatus`, and `autoMergeRequest`.
2. `mergeGitHubPullRequest(url, cwd, options)`:
   - Validates `method` (`'merge' | 'squash' | 'rebase'`), required full-length `expectedHeadSha` (`/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i`), and optional `commitTitle` (`1..256` chars, no control chars or newlines) / `commitMessage` (`0..4000` chars, no disallowed control chars; disallowed when `method === 'rebase'`).
   - Calls REST `PUT repos/{owner}/{repo}/pulls/{number}/merge` (`30_000 ms` timeout) with `-f merge_method=<method>` and `-f sha=<expectedHeadSha>`, so GitHub enforces both repo/PR path binding and head-SHA optimistic concurrency.
3. `enableGitHubPullRequestAutoMerge(url, cwd, options)`:
   - Validates `method`, required full-length `expectedHeadSha`, and optional `commitTitle`/`commitMessage` (disallowed for `rebase`).
   - Resolves the session-bound PR's GraphQL `id` server-side (passing string variables with `-f` to prevent `gh -F` type coercion on numeric/keyword repo names or SHAs, and classifying GraphQL `NOT_FOUND` / `Could not resolve to a Repository|PullRequest` as `not_found`) while verifying `state === 'OPEN'`, `!isDraft`, `repository.autoMergeAllowed`, repository method allowlist, present live `headRefOid`, and strict full-SHA equality against `expectedHeadSha`.
   - Calls GraphQL `enablePullRequestAutoMerge(input: { pullRequestId, mergeMethod, expectedHeadOid, commitHeadline?, commitBody? })` (`30_000 ms` timeout) forwarding the client-confirmed `expectedHeadSha` via `-f expectedHeadOid=...`.
4. `disableGitHubPullRequestAutoMerge(url, cwd, options)`:
   - Resolves the session-bound PR's GraphQL `id` server-side while verifying `state === 'OPEN'` and `autoMergeRequest != null`.
   - Calls GraphQL `disablePullRequestAutoMerge(input: { pullRequestId })` (`30_000 ms` timeout).

### Daemon Routes (Selected-Runtime Scope)

Create `packages/cli/src/serve/routes/session-pr-merge-route.ts` and register it from `packages/cli/src/serve/routes/session.ts`:

1. `GET /workspaces/:workspace/session/:id/prs/:number/merge-info`
   - Ownership: **selected-runtime**; guarded by `requireTrustedRuntimeForWorkspaceRoute` and `applyReadHeaders`.
   - Returns `200 DaemonSessionPrMergeInfo`.
2. `POST /workspaces/:workspace/session/:id/prs/:number/merge`
   - Ownership: **selected-runtime**; guarded by `mutate({ strict: true })` and `requireTrustedRuntimeForWorkspaceRoute`.
   - Body: `{ method: 'merge' | 'squash' | 'rebase', expectedHeadSha: string, commitTitle?: string, commitMessage?: string }` (unknown keys rejected with `400`).
   - Executes `mergeGitHubPullRequest`, best-effort refreshes via `sessionPrRefreshBound`, returns `200 { merged: true, method, sha?, message, pr? }`.
3. `POST /workspaces/:workspace/session/:id/prs/:number/auto-merge`
   - Ownership: **selected-runtime**; guarded by `mutate({ strict: true })` and `requireTrustedRuntimeForWorkspaceRoute`.
   - Body: `{ method: 'merge' | 'squash' | 'rebase', expectedHeadSha: string, commitTitle?: string, commitMessage?: string }` (unknown keys rejected with `400`).
   - Executes `enableGitHubPullRequestAutoMerge`, best-effort refreshes via `sessionPrRefreshBound`, returns `200 { autoMergeEnabled: true, method, enabledAt?, pr? }`.
4. `POST /workspaces/:workspace/session/:id/prs/:number/auto-merge/disable`
   - Ownership: **selected-runtime**; guarded by `mutate({ strict: true })` and `requireTrustedRuntimeForWorkspaceRoute`.
   - Body: `{}` (unknown keys rejected with `400`).
   - Executes `disableGitHubPullRequestAutoMerge`, best-effort refreshes via `sessionPrRefreshBound`, returns `200 { autoMergeDisabled: true, pr? }`.

All four routes share `resolveBoundSessionPr`, `createRequestAbortScope`, and `sendGitHubPrActionError` (with path redaction) from `session-pr-actions-route.ts`.

### SDK & Protocol Surface

- `packages/sdk-typescript/src/daemon/capabilities.ts`, `index.ts`, `src/index.ts`: export `SESSION_PR_MERGE_CAPABILITY`.
- `packages/sdk-typescript/src/daemon/session-pr-types.ts`: add merge & auto-merge request/response types.
- `packages/sdk-protocol/src/session-pr.ts` (re-exported from `index.ts`): runtime response validation guards.
- `packages/sdk-typescript/src/daemon/session-pr.ts` & `DaemonClient.ts`: add `getSessionPrMergeInfo`, `mergeSessionPr`, `enableSessionPrAutoMerge`, `disableSessionPrAutoMerge` using `SESSION_PR_ACTION_TIMEOUT_MS` (`60_000 ms`) for mutations and tuple `...args` forwarding in `DaemonClient.ts`.

### Web Shell UI

1. **Action factory** (`session-pr-actions.ts`):
   - Extends `SessionPrActionHandlers` with optional `merge` handlers (`getMergeInfo`, `merge`, `enableAutoMerge`, `disableAutoMerge`) gated independently on `session_pr_merge`.
2. **Entry points** (`SessionPrActionControls.tsx`):
   - **Direct inline button (no overflow menu)**: renders `Merge…` directly in the per-PR quick-action row whenever `prActions.merge` is available on a non-draft open GitHub PR (omitted on draft PRs where GitHub forbids merging and auto-merge). Uses `default` primary styling when `attention.isMergeReady && !attention.isDraft && !attention.hasConflict`, and lightweight `outline` styling with `Merge / Auto-merge…` tooltip in blocked, pending, unstable, behind, no-snapshot, or conflicting states so users can open `MergePrDialog` in one click to merge or enable/disable Auto-merge.
3. **Merge / Auto-merge confirmation dialog** (`MergePrDialog.tsx`):
   - Shared centered `Dialog` with `useWebShellPortalRoot()`, popover-layer z-index (`z-[calc(var(--web-shell-popover-z-index,1000)+1)]`), `44 px` mobile touch buttons, and hover Popover keep-alive (`data-web-shell-session-pr-action-open="true"`).
   - Fetches live merge info on open; handles loading, retryable error, and terminal-PR states.
   - Displays PR number, title, `head -> base`, short SHA, `viewerLogin`, live mergeability status, and existing Auto-merge banner (if enabled) with **Disable auto-merge**.
   - Lists only `allowedMergeMethods` (defaults to `squash` when allowed, otherwise first allowed method); provides optional commit title/message fields for `squash`/`merge`.
   - Disables **Merge now** and **Enable auto-merge** when draft or conflicting (and disables **Merge now** when no method is allowed); warns clearly when checks/reviews are still blocking and offers **Enable auto-merge** when `autoMergeAllowed && !autoMergeRequest && !isDraft && !hasConflict`.
   - Applies returned `result.pr` immediately and surfaces bounded 4s feedback via `showFeedback`.
4. **Localization**:
   - All new strings live in `pr-attention-messages.ts` (EN / ZH / RU), `i18n-zh-tw.ts`, and `i18n/ar-interactive.ts` (`0 B` document export bundle delta).

## Constraints and Risks

- **Accidental / stale-head merge**: Mitigated by mandatory confirmation dialog displaying live title/refs/SHA + mandatory `expectedHeadSha` enforced by GitHub REST/GraphQL.
- **Cross-PR node-ID confusion on GraphQL auto-merge**: Mitigated by never accepting a client-supplied node ID; the daemon always resolves `pullRequest.id` from the uniquely bound sidecar PR URL.
- **TS file size ratchet**: New logic lives in dedicated modules (`github-pr-merge.ts`, `session-pr-merge-route.ts`, `MergePrDialog.tsx`) and existing `packages/sdk-protocol/src/session-pr.ts`, keeping `routes/session.ts` (+7 lines) and `DaemonClient.ts` (+20 lines) well under limits.

## Validation Plan and Acceptance Criteria

1. **Core unit tests** (`github-pr-merge.test.ts`): GraphQL merge-info parsing, `-f` string-variable safety (including numeric repo names like `2048`), REST merge payload & full-SHA/method/title/message validation, rebase commit-field rejection, GraphQL enable/disable auto-merge server-side node-ID resolution, missing-`headRefOid` fail-closed guard, draft/disallowed/head-mismatch guards, host dispatch, GraphQL `NOT_FOUND` classification, timeout & `AbortSignal` cancellation, error classification.
2. **Daemon route & capability tests** (`session-pr-merge-route.test.ts`, shared `session-pr-actions-route.test.ts` / `session-pr-actions-route-guards.test.ts`, `server.test.ts`, `qwen-serve-routes.test.ts`): trusted workspace isolation, strict mutation enforcement, unknown-field/bad-SHA/short-SHA/bad-method 400s, unbound/URL-number-mismatch/disallowed-host/terminal fail-closed guards, 409 `pr_head_mismatch`, post-action refresh, error sanitization, shared generation/abort guards, and `session_pr_merge` advertisement (excluded on `hosted-harness`).
3. **SDK tests** (`DaemonClient.session-pr-merge.test.ts`, `daemon-public-surface.test.ts`): request shapes, explicit 60s mutation timeout (`timeoutMs: 60_000`), strict protocol response guards, `SESSION_PR_MERGE_CAPABILITY` export.
4. **Web Shell tests** (`MergePrDialog.test.tsx`, `session-pr-actions.test.ts`, `SessionPrActionControls.test.tsx`, `i18n.test.ts`): independent `session_pr_merge` capability gating, inline `Merge…` visibility on ready PRs, overflow menu access on blocked PRs (and absence when `merge` handlers are omitted), allowed-method filtering, immediate merge / enable auto-merge / disable auto-merge flows, draft & conflicting disabled states, terminal-state feedback retention, popover z-index, all 5 locales.
5. **Real-environment verification**: isolated real `dist/cli.js serve` + fake `gh` shim exercising all 4 routes end-to-end plus real headless Chromium Playwright driving the built Web Shell through Merge, Enable Auto-merge, and Disable Auto-merge flows.
6. **Repository gates**: build, bundle, typecheck, Prettier, ESLint, TS file-size ratchet, diff-scoped test size gate, and document export budget (`0 B` delta).

## Open Questions

None.
