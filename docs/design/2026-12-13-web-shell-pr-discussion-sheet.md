# Web Shell On-Demand PR Discussion Sheet (Layer 3)

[English](2026-12-13-web-shell-pr-discussion-sheet.md) | [简体中文](2026-12-13-web-shell-pr-discussion-sheet.zh-CN.md)

**Status:** Implemented  
**Date:** 2026-12-13

## 1. Problem & Goal

Operators inspecting pull requests from Daemon Web Shell — especially on mobile
devices where direct GitHub navigation is slow — can already see compact PR
badges and attention cues across the sidebar, session header, and overview.
However, when a PR shows a failing sandboxed verification report or unresolved
inline review threads, the operator needs to read the actual finding summary,
unresolved review comments, and recent discussion before deciding whether to
merge or ask the coding session to fix issues.

This design introduces **Layer 3 — an on-demand, read-only in-app PR
discussion sheet** served through the daemon host's existing `gh` CLI channel:

1. **Zero background polling overhead**: data is fetched only when the user
   explicitly opens the sheet or clicks Refresh (`refresh=1`), backed by a
   short 30-second TTL cache and in-flight single-flight deduplication per
   `(workspaceId, cwd, prNumber, repo)`.
2. **Bounded, structured server-side extraction**: a single non-paginating
   GraphQL query returns bounded windows, and the core parser extracts a
   structured verification report summary, unresolved non-pending inline review
   threads, and recent top-level comments/reviews under hard character limits
   so multi-hundred-KB bot reports cannot overwhelm mobile clients.
3. **Unified three-entry access + local-only prompt prefill**: exposed from
   the sidebar (desktop popover & mobile action sheet), session header
   (`SessionPrHeaderStatus`), and session overview (`SessionOverviewPanel`).
   All three surfaces render the shared `SessionDetailsContent` PR rows — the
   overview reaches them through `SessionDetailsTooltip` on its session title
   (hover on desktop, tap on mobile) — so the inspect action lives in one
   place; optional one-click prompt prefill into an active writable session's
   composer (strictly client-side prefill, zero remote GitHub writes).

## 2. Parallel Slice Boundaries & Shared Contract

To remain conflict-free with sibling slices shipping in parallel:

- Does **not** modify `.github/workflows/**` or workflow meta-tests.
- Does **not** modify `SessionPrActivity`, `session-pr-service.ts`,
  `github-prs.ts` (reuses its exported helpers read-only), `pr-watch-*`,
  `session-pr-refresh.ts`, `prAttention.ts`, or `SessionPrBadge.tsx`.
- Shares the exact closed verification enums with sibling slices:
  - `status`: `'running' | 'passed' | 'passed_with_findings' | 'failed' | 'inconclusive' | 'incomplete'`
  - `reason`: `'merge_ready' | 'findings' | 'blocked' | 'flaky' | 'build_failed' | 'cancelled' | 'timeout' | 'infra_error' | 'skipped' | 'unavailable' | 'inconclusive'`
  - Machine markers (`<!-- qwen-triage:verify -->`,
    `<!-- qwen-triage:verify-verdict=<status>:<reason> -->`,
    `<!-- qwen-triage:verify-state=running -->`,
    `<!-- qwen-triage:verify-head=<sha> -->`) are honored **only** inside a
    contiguous HTML comment header starting on line 1 of the comment so body
    text or fenced code blocks cannot spoof verdicts. A header opening indented
    by four or more spaces (or a tab) is an indented Markdown code block, not an
    HTML block, and is rejected; up to three leading spaces remain valid per
    CommonMark, and blank lines between header comments are allowed. Legacy reports without
    `verify-verdict` fall back to parsing the top-level English headline and
    `Scripted assertions:` line outside fenced code blocks.

## 3. Core Layer (`packages/core/src/utils/github-pr-discussion-summary.ts`)

### 3.1 Single-Query GraphQL Fetch

Reuses `execTrackedGhSubprocess`, `ghEnv`, `resolveGhBinary`, `isSafeGhRepoArg`,
`canonicalGhRepoArg`, `ghErrorMessage`, and `sanitizeBoundedText` from
`github-prs.ts`.

Executes one `gh api graphql` call (never paginating):

- PR metadata: `number`, `title`, `url`, `state`, `headRefOid`,
  `reviewDecision`
- `comments(last: 20)`: `id`, `url`, `createdAt`, `author { __typename login }`,
  `authorAssociation`, `body`
- `reviews(last: 20)`: `id`, `url`, `state`, `submittedAt`, `author { login }`,
  `body`
- `reviewThreads(last: 50)`: `pageInfo { hasPreviousPage }`, `id`,
  `isResolved`, `isOutdated`, `path`, `line`, `comments(first: 1)` (including
  `totalCount` and `pullRequestReview { state }`), and
  `lastComments: comments(last: 1)` so long threads expose the true first and
  latest comments without fetching unused middle comments.
- Port-qualified Enterprise hosts (`host:port/owner/repo`) are routed through
  `GH_HOST` rather than `--hostname`, matching sibling `github-prs.ts` helpers.
- The client keeps the host even for `github.com` URLs
  (`github.com/owner/repo`): a hostless slug would resolve against the
  workspace's `GH_HOST` and could surface a foreign same-numbered PR.

### 3.2 Structured Extraction & Hard Bounds

- **`verificationReport?`**: latest comment among the newest 20 whose
  contiguous leading HTML comment block includes `<!-- qwen-triage:verify -->`
  **and** whose author passes the fail-closed identity gate (`author.__typename
=== 'Bot'` or `authorAssociation` in `'OWNER' | 'MEMBER' | 'COLLABORATOR'`).
  The discussion root always carries `verificationReportWindowTruncated:
  boolean` (a required sibling of `verificationReport?`, `true` when no trusted
  report appears in the 20-comment window and older comments exist, else
  `false`). Extracts `status`,
  optional `reason`, `headSha`, `matchesHead` (case-insensitive prefix/exact
  match of length >= 7 against PR `headRefOid`), `assertionsSummary`,
  `targetedGatesSummary` (matching parenthetical `Targeted gates (...):` lines),
  `flakinessGateSummary`, `summaryMarkdown` (prefers a visible non-hollow
  Chinese `<details>` summary block when present — skipping folds containing
  only HTML comments, empty tags, or invisible/zero-width entities — else
  English overview with duplicate CI metrics stripped), and `findingsMarkdown`
  (`Findings` / `发现` ATX or setext section body outside code blocks, driven by
  `marked.Lexer` masked projection and balanced `<details>` spans so nested
  folds stay intact, prose/comment/blockquote/inline-code mentions never
  truncate a section, and malformed/unclosed Chinese folds never swallow
  subsequent sibling headings). Boundary HTML comments are stripped server-side
  across verification and thread markdown while preserving comments inside code
  blocks, blockquotes, and table cells. Combined report markdown is capped at
  **4,000 characters** with `truncated: boolean`.
- **`unresolvedThreads`**: filters to `isResolved === false` where the first
  comment is not from a `PENDING` review; prioritizes `critical` threads, then
  non-outdated and most recently active. Returns at most **20** threads plus
  `totalUnresolvedThreads` (in-window count), `unresolvedThreadsTruncated`
  (true when count > 20 or `reviewThreads.pageInfo.hasPreviousPage`), and
  `unresolvedThreadsWindowTruncated` (`hasPreviousPage`). Extracts `severity?:
'critical' | 'suggestion'` from leading or trailing anchored review markers
  and earliest-matching visible prose (ignoring inline/fenced/indented code,
  blockquotes, HTML comments, and non-severity markers via `marked.Lexer`), and
  only when the thread root author passes the same fail-closed identity gate;
  `PENDING` draft replies are never surfaced as the published latest reply.
  First and latest comments strip boundary markers (preserving 4+ column
  indented code blocks, fenced code, blockquotes, and table cells) and
  bidi/zero-width controls (Unicode `Cc`/`Cf`/`Cs` category filter) and are
  each capped at **1,200 characters** with per-comment `truncated`.
- **`recentComments`**: merges top-level issue comments and non-empty submitted
  review bodies (`state !== 'PENDING'`), classified as `'verify' | 'review' |
'comment'`, sorted descending by timestamp, capped at **10** entries with
  `recentCommentsTruncated`. Each entry includes bidi-sanitized bounded `body`
  (<= **2,000 characters** + `truncated`).
- Every outbound URL is validated to `http:` or `https:`.

## 4. Daemon Route, Security & Capabilities

### 4.1 Route Ownership & Security Gates

- Route: `GET /workspaces/:workspace/github/prs/:number/discussion-summary`
- Ownership classification: **`selected-runtime`** (strictly scoped to the
  `:workspace` runtime; never falls back to the primary runtime).
- Query parameters: optional `cwd`, `sessionId` (validates that the supplied
  `cwd` belongs to that session; ignored when `cwd` is absent), `repo`
  (`[host/]owner/repo`), and `refresh` (`1` / `true` to bypass TTL cache).
- Mirrors every security gate of `GET /workspaces/:workspace/github/prs/:number/files`:
  1. `applyReadHeaders(res)` hoisted to handler entry so all responses (200,
     400, 403, 404, 502, 503) carry `Cache-Control: no-store` and
     `X-Content-Type-Options: nosniff`.
  2. `resolveWorkspaceRuntimeFromParam` (unknown/removed -> fail-closed `400 workspace_mismatch` / `404` / `503`).
  3. `requireTrustedWorkspaceRuntime` (untrusted -> 403 `untrusted_workspace`).
  4. `runtime.generationGuard?.assertOpen()` before work and after every async
     boundary (draining/stopped -> fail-closed).
  5. Positive safe integer PR number validation and `isSafeGhRepoArg` check.
  6. `resolveSessionManagedGitCwdForRoute` confinement for `cwd`/`sessionId`.
  7. Explicit host allowlist check via `isAllowedPrSelectorHost(repoHost, cwd,
runtime.env.effectiveEnv)` followed by `generationGuard?.assertOpen()`.
  8. Server-side `debugLogger.debug` logging of raw errors; wire errors
     sanitized through `redactKnownValue` (only for absolute fallback binary
     paths, never the bare `'gh'` name), `sanitizeMessage` (both `workspaceCwd`
     and `gitRoot`), `sweepAbsolutePaths`, and bounded length.

### 4.2 Bounded TTL Cache & Single-Flight Coalescing

- Closure-local cache keyed by `(workspaceId, cwd, prNumber, canonicalRepo)`
  with a **30-second TTL** (bounded to 100 entries, evicting oldest) and
  in-flight promise deduplication.
- Only `kind: 'ok'` responses populate the cache; non-`ok` settlements (and
  rejections) evict any older cached `ok` entry guarded by the monotonic
  sequence counter so failed refreshes never leave stale snapshots masked.
- `refresh=1` bypasses the TTL cache, starts a fresh fetch (with a monotonic
  sequence guard so an older in-flight response cannot overwrite a newer
  refresh), and refills or evicts the cache on settle.
- Follows the `#21785` read-route convention: 200 responses carry a weak
  `ETag` via `sendJsonWithWeakEtag` (matching `If-None-Match` answers 304), and
  the SDK issues conditional GETs (`conditionalGet: true`).

### 4.3 Capability & OpenAPI Contract

- Capability tag: `workspace_github_pr_discussion_summary` (`since: 'v1'`), registered in
  `SERVE_CAPABILITY_REGISTRY`, `capability-parity.ts` (`standing: 'absent'`),
  `packages/serve/src/__tests__/server-test-fixture.ts`, and
  `DAEMON_CHAT_CAPABILITY_MAP`.
- Documented in `docs/developers/daemon-rest-api.openapi.json` (additive path
  and discussion schemas only; `SessionPrActivity` untouched),
  `docs/developers/rest-api-integration.md`,
  `docs/developers/daemon-rest-api-reference.md`, and
  `docs/developers/qwen-serve-protocol.md`, pinned by
  `rest-integration-docs-contract.test.ts` and
  `rest-integration-docs-contract.discussion.test.ts`.

## 5. TypeScript SDK (`packages/sdk-typescript`)

- All wire types, query construction, and strict runtime response validation
  live in `packages/sdk-typescript/src/daemon/github-pr-discussion-summary.ts` to keep
  `DaemonClient.ts` well within the TS file-size ratchet, and
  `packages/sdk-typescript/src/daemon/types-sync.ts` pins every SDK union and
  interface to Core's producer types at compile time.
- `WorkspaceDaemonClient.getGitHubPullRequestDiscussionSummary(number, options?)` is a
  thin delegating method (~10 lines) in `DaemonClient.ts`.

## 6. Web Shell UI & Three-Entry Integration

- **`PrDiscussionSheet`** (`packages/web-shell/client/components/pr/`):
  - Built on shared UI primitives (`Dialog`, `Drawer`, `Tabs`, `Button`,
    `Badge`, `Skeleton`), which internally own `useWebShellPortalRoot()` for
    CSS scoping and theme isolation; React 18/19 ref-safe.
  - Desktop renders an inset-aware `Dialog`; mobile/coarse pointers render a
    full-height scrollable `Drawer` (`!` max-height override + coarse-pointer
    44px touch targets) and reset scroll position on tab switches.
  - Default tab selection: `verification` when current-HEAD verification
    failed (`matchesHead && status === 'failed'`); else `threads` when
    unresolved threads exist; else `verification` for non-passing current-HEAD
    verification (`passed_with_findings`, `inconclusive`, `incomplete`); else
    `comments`.
  - Renders bounded Markdown via Web Shell's existing safe `<Markdown />`
    component (no `rehype-raw`, safe URL transforms) and validates external
    links through `useExternalLinkOpener()` + `isExternalOpenUrl()`.
  - Header controls: Refresh (`refresh: true`), Open on GitHub, and Close.
  - Clear loading, unavailable, error-with-retry, and per-tab empty states.
  - "Insert into composer" (`onPrefillPrompt`): shown only when the host
    supplies a callback for an active writable matching session; pre-fills the
    composer input with structured PR/file/line/summary context without
    auto-sending.
- **Three-entry wiring**:
  - `SessionDetailsContent` consumes `PrDiscussionContext` directly and renders
    the inspect action only when `workspace_github_pr_discussion_summary` is advertised,
    the session's workspace scope is trusted/operable (not untrusted or
    standalone), and the PR URL is a parseable GitHub PR URL.
  - `PrDiscussionProvider` mounts once in `App.tsx`, keeping `App.tsx` line
    growth minimal while serving all three entry surfaces: sidebar (desktop
    `SessionDetailsTooltip` & mobile `SessionActionSheet`), session header
    (`SessionPrHeaderStatus`), and session overview (`SessionOverviewPanel`).
    The header and overview surfaces reach the inspect action indirectly:
    both render `SessionDetailsTooltip`, whose shared `SessionDetailsContent`
    owns the PR rows and the inspect button.
- **i18n**: independent `prDiscussion.*` namespace across EN, JA, ZH-CN, RU
  (in `pr-discussion-messages.ts` with a Vite transcript stub), ZH-TW, and AR,
  preserving zero byte growth in the `web-templates` document runtime bundle.

## 7. Acceptance Criteria

1. Core parser handles machine markers, rejects forged body/code-block markers,
   falls back to legacy headlines, filters `PENDING` review threads, and
   enforces all hard bounds (4,000 / 1,200 / 2,000 chars; 20 threads / 10
   comments).
2. Daemon route enforces `selected-runtime` isolation, trust, generation guard
   (pre/post await), host allowlist, 30s TTL caching, single-flight coalescing,
   `refresh=1` bypass, and error redaction.
3. SDK runtime guard validates responses and rejects malformed payloads.
4. Web Shell shows the entry button only when capability + workspace trust +
   parseable PR URL hold, renders all three tabs and states on desktop and
   mobile, and pre-fills the active writable session composer without sending.
5. `npm run build`, `npm run typecheck`, targeted unit suites, i18n/boundary/
   OpenAPI contract tests, lint/format/ratchet checks, core mutation tests,
   isolated real-daemon round-trip, and desktop/mobile Chromium E2E all pass.
