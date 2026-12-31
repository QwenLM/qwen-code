# On-Demand AI PR Review Guide

[中文版本](./2026-12-22-pr-review-guide.zh-CN.md)

Status: Implemented on local branch `feat/pr-panel-review-guide`.

## Motivation

The Web Shell right-hand PR panel (`PrPanelView`, built on `workspace_github_pr_decision`, `workspace_github_pr_actions`, and `workspace_github_pr_discussion`) lets reviewers inspect PR metadata, CI checks, discussions, and flat file lists side by side with a chat session on desktop and in a bottom drawer on mobile.

Reviewing medium-to-large pull requests from a flat file list remains slow—especially on mobile—because reviewers must reconstruct reading order, identify high-risk decision points, and filter out lockfiles, snapshots, and generated code manually.

An on-demand **Review Guide** turns a PR into an ordered tour of review stops while strictly respecting token budgets, workspace isolation, and GitHub API quotas.

## Goals

1. **Structured guide schema & deterministic normalization (`packages/core`)**:
   - Define a compact guide contract: `headSha`, `baseSha?`, `generatedAt`, `model?`, `summary`, ordered `stops` (`id`, `title`, `summary`, `files`, `changes`, optional `lookClosely` risk/decision callout, optional `questions`), `mechanicalFiles`, `totalFiles`, and `filesTruncated?`.
   - Deterministically classify mechanical files (lockfiles, snapshots, generated/minified outputs, pure zero-diff renames) and fold them out of the main tour.
   - Normalize and validate LLM output with strict bounds, deduplication, authoritative GitHub file metadata re-attachment, hallucinated path filtering, and **100% changed-file coverage fallback** (any real changed file omitted by the model is automatically surfaced—never silently dropped).
2. **Daemon workspace-scoped generation, single-flight dedup & `headSha` cache (`packages/serve/src`)**:
   - Reuse existing workspace stateless generation (`runtime.bridge.generateWorkspaceContent`) with a bounded UTF-8 prompt budget (`<= 28,000` bytes, strictly under `GENERATION_MAX_PROMPT_BYTES = 32 KiB`) and existing GitHub CLI helpers (`resolveWorkspacePullRequestUrl`, `ghHostDispatch`, `runGhRaw`) fetching bounded PR metadata and paginated file patches (max 3 pages / 300 files, per-file patch truncation; no unbounded diff caching in memory).
   - Coalesce concurrent `POST` generation requests on the same `(workspaceId, host, repo, prNumber, headSha)` key via reference-counted single-flight deduplication.
   - Persist generated guides per `(workspaceId, host, repo, prNumber)` indexed by `headSha` under `<runtime.sessionRuntimeBaseDir>/serve/pr-review-guides/` (`0700` directory, `0600` atomic `noFollow` files, bounded history per PR and bounded total files).
   - Clearly surface staleness (`status: 'stale', stale: true`) when the PR moves to a new `headSha` while keeping the previous guide readable until the reviewer explicitly triggers regeneration.
3. **SDK & Web Shell integration (`packages/sdk-typescript`, `packages/web-shell`)**:
   - Advertise conditional capability `workspace_github_pr_review_guide` (bound to `workspaceGenerationOptionsAvailable`, registered as `NO_MANAGED_EQUIVALENT` in `capability-parity.ts`).
   - Add an on-demand **Guide** tab alongside **Summary** and **Changes** in `PrPanelView`. Opening the tab only reads cached state (`GET`, zero model tokens); generation requires explicit user click (`POST`).
   - Render stop-by-stop navigation, `Look closely` callouts, key changes, clickable file rows that jump straight into the **Changes** tab filtered to that file, collapsible mechanical files, stale-head banner with regenerate action, and per-stop **Ask about this stop** (reusing `pr-add-to-chat.ts` to populate the chat composer without auto-sending).

## Non-Goals

- No SQLite tables or new persistence engines.
- No temporary `git checkout` / worktree subprocesses; reuse GitHub PR metadata and bounded REST file patches.
- No automatic stacked-PR detection (deferred to future work).
- No automatic background LLM consumption when opening a PR or pushing commits.
- No writing comments or reviews back to GitHub.
- No new chat sessions or mutations to session transcript history.

## Architecture & Key Decisions

### 1. Route Ownership & Security Boundaries

Both routes are mounted under the existing lazy GitHub PR route bundle (`/workspaces/:workspace/github/prs/...`) and belong strictly to the **`selected-runtime` (workspace-scoped)** ownership class:

| Route                                                    | Method | Gate                                     | Purpose                                                                                                                                                                              |
| -------------------------------------------------------- | ------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/workspaces/:workspace/github/prs/:number/review-guide` | `GET`  | Read (`applyReadHeaders`)                | Return cached guide state (`ready`, `stale`, or `empty`) and `inFlight` status without invoking any model.                                                                           |
| `/workspaces/:workspace/github/prs/:number/review-guide` | `POST` | `mutate()` (non-strict, token cost only) | Fetch authoritative PR metadata & bounded diffs, deduplicate concurrent runs per `(workspaceId, host, repo, prNumber, headSha)`, generate, normalize, persist, and return the guide. |

Boundary invariants enforced on every request:

- `resolveWorkspaceRuntimeFromParam`: unknown, removed, bootstrapping, or draining runtimes fail with standard workspace errors and **never fall back to the primary runtime**.
- `requireTrustedWorkspaceRuntime`: untrusted workspaces are rejected (`403`).
- `runtime.generationGuard?.assertOpen()`: closed generations return `503`.
- `resolveSessionManagedGitCwdForRoute`: optional `cwd` / `sessionId` selectors must stay within the resolved workspace runtime.
- `isAllowedPrSelectorHost`: explicit `[host/]owner/repo` selectors and resolved GitHub hosts are checked against the workspace host allowlist before spawning `gh api`.
- `POST` verifies `runtime.bridge.generateWorkspaceContent !== undefined` (`501 workspace_pr_review_guide_unavailable` otherwise).

### 2. Persistence & Single-Flight Caching

- **Storage root**: `<runtime.sessionRuntimeBaseDir>/serve/pr-review-guides/` (per-runtime isolated, mode `0700`).
- **File key**: `sha256("${workspaceId}\0${host}\0${repo}\0${prNumber}").json` (mode `0600`, written via `atomicWriteJSON` with `forceMode: true` and `noFollow: true`).
- **Bounded retention**: Up to 3 recent `headSha` snapshots per PR file and up to 200 PR files per runtime directory (oldest pruned by mtime on write).
- **Cache lookup semantics (`GET`)**:
  - When the caller passes both a validated `repo` slug and a valid 40-hex `headSha`, the route checks disk cache directly without spending a GitHub API call.
  - Otherwise it resolves canonical PR metadata (including authoritative `headSha`) via `gh`.
  - Exact `headSha` match returns `status: 'ready', stale: false, cached: true`.
  - Missing exact match with an earlier cached `headSha` returns `status: 'stale', stale: true, cached: true, guide: latestCachedGuide`.
  - No cache returns `status: 'empty', stale: false, cached: false, guide: null`.
- **Single-flight deduplication (`POST`)**:
  - `POST` always fetches authoritative PR metadata (including `headSha`) first—never trusting a client-supplied `headSha` for generation.
  - If `force !== true` and disk cache already holds that `headSha`, return cached immediately with zero model call.
  - Otherwise look up `inFlight` by `("${workspaceId}\0${host}\0${repo}\0${prNumber}\0${headSha}")`. Concurrent callers subscribe to the same promise; the underlying `AbortController` aborts only if all subscribers disconnect or the workspace generation guard closes. Failed generations are never cached and always clean up in `finally`.

### 3. Normalization & 100% File Coverage Guarantee

1. Parse model JSON strictly (allowing an outer fenced `json` block). Unparseable or non-object output fails generation (`502`) rather than caching garbage.
2. Reconcile every file path in `stops` and `mechanicalFiles` against the authoritative GitHub PR file map (normalizing leading `./`, `a/`, `b/`). Drop hallucinated paths, overwrite file stats/status with authoritative GitHub metadata, and deduplicate globally so each path appears at most once.
3. Clip all counts and strings to strict upper bounds (max 12 stops, max 6 changes/stop, max 4 questions/stop, bounded title/summary/note lengths).
4. Compute `uncovered = authoritativeFiles - seenPaths`:
   - Deterministic mechanical files (`lockfile`, `snapshot`, `generated`, `rename_only`) are appended to `mechanicalFiles`.
   - Remaining non-mechanical files are grouped into a fallback trailing stop (`id: 'other-changes'`, `title: 'Other changed files'`), ensuring 100% coverage of all fetched PR files.

### 4. Web Shell Footprint & Zero-Daemon Isolation

- `PrReviewGuideSection.tsx` and `PrReviewGuideSection.module.css` keep `PrPanelView.tsx` below the 2,000-line soft limit while keeping `server.ts` untouched (`0` net lines).
- `pr-add-to-chat.ts`, `pr-link.ts`, and `pr-tab-persistence.ts` remain free of daemon runtime imports so `managed-host` and `transcript` bundles preserve zero daemon runtime coupling.
- All new UI copy lives in `pr-panel-messages.ts` across all 6 locales (`en`, `zh-CN`, `zh-TW`, `ja`, `ru`, `ar`) with existing transcript-stub parity intact.

## Acceptance Criteria

- Pure normalization tests verify JSON extraction, deduplication, hallucination filtering, mechanical classification, prompt UTF-8 byte budget (`<= 28,000` bytes), and 100% file coverage fallback.
- Daemon route tests verify `GET` cache hit/stale/empty, `POST` generation + persistence, `headSha` staleness & regeneration, concurrent single-flight coalescing (1 model call for N concurrent requests), subscriber abort safety, untrusted/unknown/closed/cross-workspace rejection without primary fallback, and disallowed host rejection.
- SDK tests verify request/response validation and capability registration.
- Web Shell tests verify on-demand empty state (no automatic `POST`), generation flow, stale banner & regenerate, stop navigation, `Look closely` rendering, collapsible mechanical files, file click jumping to `Changes` with filter applied, and **Ask about this stop** populating chat input without sending.
- Builds, typechecks, lint/format checks, `managed-host` bundle, and `ts-file-size-ratchet` pass cleanly.
