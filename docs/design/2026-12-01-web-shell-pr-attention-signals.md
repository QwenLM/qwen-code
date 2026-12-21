# Web Shell PR attention signals

**Status:** Implemented — landed in #18887 (`2e88527e66b`) on 2026-12-03
**Date:** 2026-12-01

**中文版本 / Chinese version:** [2026-12-01-web-shell-pr-attention-signals.zh-CN.md](2026-12-01-web-shell-pr-attention-signals.zh-CN.md)

## Background

The Web Shell session catalog currently shows a bound PR number and its lifecycle state (`open`, `merged`, or `closed`). The daemon refreshes that state every five minutes by default, but a developer still has to open GitHub to answer four common questions: does the PR conflict, is CI failing, has somebody commented, and has the remote head changed?

Two existing data paths partially overlap this need. The session PR refresh persists binding-side lifecycle state and exposes it through the session catalog. The daemon PR watch stores per-PR observations (`headSha`, CI rollup, mergeability, failing checks) before converting changes into optional prompt deliveries. The watch is a transition detector, not a UI read model: its first observation is deliberately silent, and `pending`, `delivered`, and `served` describe prompt delivery rather than current health or user read state. GitHub comment watching is another independent path; its cursors likewise describe delivery, not Web Shell acknowledgements.

## Goals

1. Show current merge-conflict and failing-CI signals on the GitHub PR badge in the Web Shell session catalog.
2. Show remote-head and new-comment signals relative to a per-session acknowledgement baseline, without confusing these signals with absolute PR state.
3. Reuse the daemon's per-PR observation, ownership, rotation, deduplication, and failure-isolation mechanisms rather than polling GitHub from the browser or once per session.
4. Publish observation changes through the existing session-catalog invalidation and catalog-revision paths.
5. Preserve old sidecars, watch files, Aone behavior, comment-delivery behavior, and the default absence of prompt subscriptions.
6. Keep the badge usable with a touch device, a keyboard, and a narrow viewport; expose freshness and failed-check details.

## Non-Goals

- GitLab or Aone observation changes. Their current session-PR refresh paths remain untouched and expose no attention snapshot until their own adapters are designed.
- Webhooks, real-time delivery guarantees, or changing the existing five-minute refresh default.
- Exact unread-comment counts or cross-device read-state synchronization.
- New prompt action templates, automatic PR verification, or automatic conflict resolution.
- A general multi-provider abstraction without a second provider consuming it.
- Treating a remote-head signal as proof that the local checkout is behind. It reports an unacknowledged remote change, including possibly the user's own push.

## Proposed Changes

### 1. Separate current observation from transition delivery

Observation runs whenever the session PR refresh timer runs and bound GitHub PRs exist. The existing host allowlist, per-workspace view cap, rotating window, cross-workspace deduplication, deadline, and failure isolation still apply. `QWEN_SESSION_PR_REFRESH_MINUTES=0` disables both observation and lifecycle refresh as before.

Prompt delivery remains independently gated by `serve.sessionPrWatch.events` or the deprecated channel alias. Building observation dependencies with no subscribed events must not enable drain, deliver legacy pending entries, wake sessions, or synthesize transitions. To avoid lock contention among unsubscribed daemons with different primary workspaces as well as with configured daemons sharing `HOME`, an unsubscribed daemon writes UI observations to a directory keyed by its primary workspace cwd (`serve/pr-watch-ui/<hash of primary cwd>`) and prunes unbound watch files only when coverage is complete (non-empty workspace list, no draining/transitioning entries, and no partial binding scan), while subscribed daemons continue to share `serve/pr-watch`. When a running daemon switches between subscribed and unsubscribed modes at runtime, it releases its `owner.pid` in the previous directory (if claimed) before claiming the new one, and suppresses transition detection per state file until that file's own first post-switch refresh. Suppression is keyed by file, not by tick: the per-workspace view cap, the shared half-interval deadline and failed views can leave files unrefreshed on the switch tick, and those files stay silent on later ticks so changes from the gap are never replayed. Both producers (the view sweep and the listing write) share the pending set, which is bound to the target watch directory and recomputed on directory mismatch; the full view retires a key after persisting its refresh, while the slim listing write retires suppression only when establishing a first baseline. The former `events.size === 0` shortcuts in view selection and listing records are removed for observation; the empty event set is still passed to transition detection so it records no prompt transitions.

### 2. Extend the per-PR observation snapshot

The existing PR watch state keeps its transition fields and gains UI-safe observation data:

- `detailObservedAt`: the last successful full-detail view, distinct from the slim lifecycle listing's `observedAt`.
- `commentsObservedAt`: the last successful complete comment-and-thread query, preserved on comment-read failure or partial/schema-drifted payloads that omit `reviewThreads`, so "no comments/threads", "never read", and "read failing/incomplete" stay distinct.
- `isDraft`: whether GitHub reports the PR as a draft (cleared when the PR becomes ready for review; lifecycle `state` remains `open`).
- `mergeableObserved`: the latest raw interpretation, including `unknown`. The existing preserved `mergeable` remains the edge-detection baseline and is not used to present a fresh value for a new head whose mergeability is still `UNKNOWN`.
- `mergeStateStatus`: GitHub's authoritative merge-gate status (`behind`, `blocked`, `clean`, `dirty`, `draft`, `has_hooks`, `unknown`, `unstable`), cleared whenever a view omits it so a previous `clean` value never lingers across pushes.
- `failingChecks` (capped at 5 sanitized names) and `failingChecksTotal` (total distinct failures when greater than the capped list).
- `reviewDecision`: `approved`, `changes_requested`, or `review_required`.
- `approvedBy` (capped at 5 sanitized unique logins, newest approval first) and `approvedByTotal` (distinct total when greater than the capped list), read from `latestOpinionatedReviews(last: 20)` inside the existing GraphQL comment query. Preserved when a comment read fails or omits `latestOpinionatedReviews`; cleared when a read observes zero active `APPROVED` reviews, which persists as `[]` so a projection can tell it from a snapshot that never learned approvers.
- `changesRequestedBy` (capped at 5 sanitized unique logins, newest request first) and `changesRequestedByTotal` (distinct total when greater than the capped list), read from the same `latestOpinionatedReviews(last: 20)` connection with identical preserve/clear (`[]` vs. omitted) semantics.
- `latestComment`: the latest visible comment summary (`id`, `createdAt`, optional `author`). A failed comment read preserves the previous summary and its `commentsObservedAt`; a successful read advances `commentsObservedAt` and clears `latestComment` when no visible comment exists.
- `unresolvedReviewThreads`, optional `unresolvedReviewThreadsTruncated`, optional `unresolvedReviewThreadAuthors` (at most 5 `{ author, count }` entries ordered by count descending then login), and optional `unresolvedReviewThreadAuthorsTotal` (distinct author total when exceeding 5): count and initiating-author breakdown of unresolved submitted inline review threads in the bounded window (`reviewThreads(last: 100)` with `comments(first: 1) { nodes { author { login } pullRequestReview { state } } }`), skipping `PENDING` draft-review threads, with `unresolvedReviewThreadsTruncated: true` when `unresolvedReviewThreads > 0` and earlier pages exist (`pageInfo.hasPreviousPage`). Cleared on a successful read with 0 unresolved threads (and authors omitted when no known author login is present); preserved alongside `commentsObservedAt` when the comment query fails. Deliberate bounded-window tradeoff when `hasPreviousPage === true` and `count === 0`: clearing rather than retaining a prior count or permanently blocking `ready_to_merge` avoids pinning an un-clearable warning on long (>100-thread) PRs whose historical threads cannot be deleted on GitHub. In repositories enforcing conversation resolution, GitHub's `mergeStateStatus` still holds `blocked` if a pre-window thread remains unresolved; in repositories **without** that ruleset, an unresolved thread older than the most recent 100 threads is an accepted advisory-badge residual and can read as `0`.

The existing full-detail view supplies head SHA, draft status, CI state, failing-check names/total, review decision, mergeability, and `mergeStateStatus` at zero extra API cost. The bounded GitHub GraphQL comment query (`comments(last: 1)`, `reviews(last: 20)`, nested `comments(last: 10)`, and `reviewThreads(last: 100)` with `comments(first: 1)` review-state probes — at most ~421 nodes) covers conversation comments, submitted review bodies, inline comments belonging to submitted reviews, and unresolved submitted inline review thread counts in the same single request. Review `body` is checked in memory solely to ignore empty review-only approvals and is never returned or persisted. Pending reviews, empty approvals, edits, and deleted-comment timestamps do not create new-comment activity or unresolved-thread counts. Among visible items, `(createdAt, nodeId)` chooses the current latest item deterministically.

Comment-query failure does not discard a successful CI/conflict/review/head observation. It preserves the previous comment summary and `commentsObservedAt` and logs the failure; the client surfaces stale/unavailable comment status instead of treating missing data as zero activity.

### 3. Project a read-only activity snapshot into each binding

Invalid or rehydrated session PR sidecars continue to accept legacy entries unchanged. A valid entry may gain an optional `activity` object containing:

- `observedAt`
- optional `commentsObservedAt`
- optional `headSha`
- optional `isDraft`
- optional `mergeable` (`mergeable`, `conflicting`, or `unknown`)
- optional `mergeStateStatus` (`behind`, `blocked`, `clean`, `dirty`, `draft`, `has_hooks`, `unknown`, or `unstable`)
- optional `checks` (`none`, `passing`, `failing`, or `pending`)
- optional bounded `failingChecks` (at most 5 sanitized names)
- optional `failingChecksTotal` (distinct total when exceeding the 5-name list)
- optional `reviewDecision` (`approved`, `changes_requested`, or `review_required`)
- optional bounded `approvedBy` (at most 5 sanitized unique approving reviewer logins, newest first) and optional `approvedByTotal` (distinct total when exceeding the 5-login list)
- optional bounded `changesRequestedBy` (at most 5 sanitized unique `CHANGES_REQUESTED` reviewer logins, newest first) and optional `changesRequestedByTotal` (distinct total when exceeding the 5-login list)
- optional `latestComment { id, createdAt, author? }`
- optional `unresolvedReviewThreads` (positive integer, `1..10_000`), optional `unresolvedReviewThreadsTruncated` (`true` only when paired with `unresolvedReviewThreads`), optional bounded `unresolvedReviewThreadAuthors` (1..5 `{ author, count }` entries only when paired with `unresolvedReviewThreads`), and optional `unresolvedReviewThreadAuthorsTotal` (distinct author total when exceeding 5, only when paired with `unresolvedReviewThreads`)

The existing session refresh copies a successfully stored full-detail watch snapshot into matching open session bindings, and propagates watch-observed lifecycle states bidirectionally (`open` after a reopen, or `merged`/`closed` without attaching `activity`) for foreign, beyond-limit, or issues-only PRs. Binding URL validation remains mandatory; a watch entry never changes a binding URL or targets a different repository, and a foreign PR never inherits a same-numbered workspace PR's lifecycle state (same-numbered bindings from different repositories are committed independently). A watch snapshot that never learned approvers or changes-requested reviewers (a fresh watch directory, comment reads failing since, or a file written before the field existed) keeps the sidecar's `approvedBy`/`approvedByTotal` and `changesRequestedBy`/`changesRequestedByTotal`; one carrying `[]` clears them. Similarly, older or unobserved comment refreshes keep the sidecar's entire comment-derived slice (`commentsObservedAt`, `approvedBy`/`approvedByTotal`, `changesRequestedBy`/`changesRequestedByTotal`, `latestComment`, `verification`, `unresolvedReviewThreads`/`unresolvedReviewThreadsTruncated`, and `unresolvedReviewThreadAuthors`/`unresolvedReviewThreadAuthorsTotal`) atomically, and both ACP bridge and Web Shell header-sync merges carry that complete slice whenever `commentsObservedAt` advances. Slim-only refreshes preserve prior activity and never advance `activity.observedAt`. Merged and closed badges do not display attention signals from historical activity.

`updateSessionPrStates` preserves activity when no new snapshot is supplied and updates it only for the same canonical PR. A failed provider read therefore retains the last known observation and its original timestamp instead of turning it green. Existing cache invalidation and `markSessionCatalogChanged()` cover activity changes too.

SDK, ACP bridge, host, session-list merge, and runtime guards mirror the optional field. The bridge compares activity content when deciding whether PR metadata changed; otherwise live updates with identical lifecycle state would be silently dropped.

### 4. Keep acknowledgement client-local

The Web Shell stores an acknowledgement baseline in local storage, keyed by `sessionId` and canonical binding URL (with PR subpaths such as `/files`, `.diff`, and `.patch` stripped), cached in memory per ack version so renders do not re-parse storage. The value contains the last acknowledged head SHA, latest-comment identity/time, and whether a comment baseline has succeeded. It never contains CI or mergeability facts.

On first sight of an activity snapshot, the current head and latest comment initialize the baseline silently; historical head states and comment backlog do not produce alerts. If the first observation had no successful comment read (`commentsObservedAt` absent), a subsequent recovery back-fills any pre-existing comment (`createdAt <= baseline time`) silently while alerting on genuinely newer comments. A later different head produces `remote update`. A later `(createdAt, id)` comment produces `new comment`; deleting a newer comment cannot move the baseline backwards. Opening the PR acknowledges the currently displayed head and latest comment. A new push does not implicitly mark the head as synchronized: the badge means “unacknowledged remote change,” not “pull required.”

Storage read/write failures (including `QuotaExceededError` where `getItem` still returns `null`) switch that browser tab to an in-memory fallback so acknowledgements stay functional and never block rendering. Because the initial baseline is recorded in a post-paint effect on the first `activity` snapshot observed for a session/PR, if a session initially renders with no `activity` and the daemon's first full observation arrives while the page is open, any comment present in that first observation is intentionally absorbed into the initial baseline rather than triggering a first-load backlog alert. Acknowledgement is intentionally local to the Web Shell browser profile and does not synchronize across devices. No metadata write API is added, so clients cannot spoof daemon-derived observations.

### 5. Render compact attention signals

`SessionPrBadge` receives the session ID and renders the existing PR number/lifecycle icon plus shared `<PrAttentionSignals>` indicators for actionable and in-flight states only:

- draft state: muted `GitPullRequestDraft` icon in `SessionPrStateIcon` (replacing the open PR glyph with zero extra horizontal width) and a `Draft` state label when `isDraft` is true or `mergeStateStatus` is `draft`;
- conflict: visible danger warning-triangle icon (`TriangleAlert`) and accessible label;
- CI failure: visible danger cross icon (`CircleX`), exact failure count (`failingChecksTotal` when truncated), and failing-check names (+ omitted count) in the legend details;
- Checks pending: static muted dashed-dot circle icon (`CircleDotDashed`, no spinner animation so 5-minute snapshot freshness stays honest and never collides with session or autofix running indicators) when `checks` is `pending` (covering running, queued, waiting, and expected checks) and no check is failing, paired with `Checks pending` in the legend details;
- unresolved inline review threads: visible warning message icon (`MessageSquareWarning`) with the exact count (`N`, or `N+` when truncated past the 100-thread window); unlike the client-local new-comment dot, this reflects objective PR state and persists after clicking the PR until threads are resolved. When a later comment query fails, the last-known count is preserved conservatively alongside the stale-comments notice rather than silently clearing to zero;
- ready to merge: visible green check-circle icon (`CircleCheck`) when `!isDraft`, `mergeStateStatus` is `clean` or `has_hooks`, a fresh comment/thread observation exists (`commentsObservedAt` present and `>= observedAt`), and no conflict, failing/pending CI, `changes_requested`, `review_required`, or unresolved review threads are present. Requiring a fresh comment observation ensures neither a never-observed thread count nor a failed comment read (which could miss newly opened threads in repos without conversation-resolution rulesets) flashes a false-green ready badge. On the compact badge, `ready_to_merge` collapses the separate `approved` glyph so two green icons never crowd the sidebar row, while the legend details retain both `Ready to merge` and `Approved`;
- review decision: visible green reviewer-check icon (`UserCheck`) for `approved` (shown on the badge whenever the PR is not yet `ready_to_merge`, e.g., still awaiting another required approval, check, or fresh comment observation) and warning diff icon (`FileDiff`) for `changes_requested` (`review_required`, `behind`, and otherwise unexplained `blocked` merge rules — which also requires a fresh comment observation so unseen threads are not misattributed — stay in the legend details rather than adding badge clutter). The `@login` approver names render only while `reviewDecision` is `approved`, or `review_required` for a partial approval (where they stay in the legend details and out of the accessible label); `changes_requested` or a missing decision hides them, because the list is only replaced by a later comment read and can otherwise outlive the approval it describes;
- new comment: visible badged message icon (`MessageSquareDot`) and latest author plus localized relative comment time in the details;
- remote update: visible commit icon (`GitCommitHorizontal`) and short head SHA in the details.

To make every icon self-explanatory without guessing, `SessionPrBadge` wraps its anchor in the shared Radix `Tooltip` primitive (200 ms delay, hoverable content enabled, respecting `SidebarHoverSuppressionContext`, without a duplicate native `title` attribute) displaying a structured `<PrAttentionDetailList>` legend where each row pairs the exact same icon and color with its localized label, failing checks, comment author/time, short head SHA, localized relative full observation time, and comment staleness/unavailability notice. Both the badge legend and `SessionDetailsTooltip` constrain their inner scroll container to Radix's available viewport height so long failing check names remain reachable via scrolling without pushing later signals off-screen. Badge tooltips and `SessionDetailsTooltip` coordinate bidirectionally across pointer hover and keyboard focus so only one overlay stays open at a time (including when focusing a PR badge via Tab and then hovering the same or another session row's title). No signal is rendered for `unknown` mergeability, passing/none CI, a missing activity snapshot, or merged/closed PRs. PR number and lifecycle icon remain visible on touch layouts; compact mode shrinks only `.attentionItem svg` while keeping the lifecycle icon at 12px.

Component tests cover legacy badges, every signal, icon-to-legend parity, overlay deconfliction, first-sight baselining, acknowledgement, subsequent activity, comment deletion ordering, merged and closed suppression, and malicious URLs. `SessionDetailsTooltip` (including the mobile sheet) renders the shared `<PrAttentionDetailList>` expanded directly under each bound PR row so both desktop hover and touch detail views read clearly without secondary hovering, and acknowledges on open.

## Implementation Order

1. Core activity type/parser and GitHub latest-comment query.
2. Observation/store refresh changes and session-sidecar projection, with catalog diff/merge wiring.
3. SDK and UI propagation.
4. Badge acknowledgement and rendering, followed by mock-daemon E2E coverage and screenshots.

Each step must leave existing Aone and GitLab behavior unchanged and run its focused tests before the next step.

## Testing & Verification

### Unit tests

- Core sidecar validation, round trip, preservation, same-URL updates, and catalog projection.
- GitHub GraphQL parsing across conversation, review-body, inline, empty, pending-review, invalid-node, and deletion-order cases; explicit host forwarding and CLI failure mapping.
- Watch schema backwards compatibility, detail timestamp, `UNKNOWN` mergeability, comment-read failure preservation, successful-empty clearing, and no-event observation without drain.
- Session refresh projection and no-change catalog behavior.
- SDK/ACP/live-list runtime parsing and changed-activity detection.
- Badge rendering, local acknowledgement, keyboard/touch accessibility, and absence of activity.

### E2E tests

The mock daemon supplies a session with a bound GitHub PR and mutable activity. A desktop scenario verifies the initial silent baseline, updated conflict/CI/comment/head signals, details, acknowledgement, and a later activity change. A touch scenario verifies PR number, lifecycle, and attention icons remain visible and actionable at a narrow viewport. The daemon-side test uses real sidecar files and injected GitHub CLI fixtures; it does not require live GitHub traffic.

### Build and static gates

Run focused package tests, Web Shell Playwright scenarios, `npm run build && npm run typecheck`, formatting, lint on the changed files, and the diff-format check. Inspect both design versions for structural parity when the implementation evolves.

## Constraints

- The browser never receives GitHub credentials or calls GitHub directly.
- The pre-listen serve fast path does not statically import the new provider code.
- The comment query remains bounded and stays inside the current per-PR rotation/dedup budget. The implementation records the additional request in tests so its cost is explicit.
- No pending/delivered/served transition field is reused as a UI read marker.
- Unknown, unavailable, and unsupported observations are not presented as healthy state.
- Last-known snapshots retain their original observation time; freshness is never inferred from a later failed read.
- Existing user changes outside this feature's files are not reverted or reformatted.

## Evolution

- **2026-12-01:** Initial design; scope limited to GitHub after the user deferred GitLab/Aone adapters.
- **2026-12-01:** Added `reviewDecision` (`approved`, `changes_requested`, `review_required`) from the existing `gh pr view` request at zero extra API cost, with an in-memory acknowledgement fallback when `localStorage` is restricted.
- **2026-12-02:** Added `failingChecksTotal` so badges display the exact total failure count while keeping hover lists capped at 5 names (+ omitted count), isolated sidebar attention messages behind a transcript build stub so exported HTML documents take zero extra bytes, preserved `activity` on live bridge same-PR re-binds, fixed `QuotaExceededError` fallback reads, and switched GraphQL `owner`/`repo` CLI arguments from typed `-F` to raw `-f`.
- **2026-12-03:** Landed in #18887 (`2e88527e66b`). Added freshness ordering to watch-to-sidecar projection and client remote-head comparisons (`>=` so equal-timestamp head updates still alert while strictly older projections stay silent), bound switch-suppression state to the target watch directory, gated desktop left-click acknowledgements on external-link opener completion (`onOpened`), and truncated sanitized check names on a UTF-16 code-point boundary within the 512-unit limit. Non-blocking review notes, deferred hardening, and GitLab/Aone Code adapter work are tracked in #19065.
- **2026-12-04:** Improved icon discoverability after post-merge feedback: replaced ambiguous glyphs (`TriangleAlert` for conflicts, `FileDiff` for changes requested, `UserCheck` for approved so it is distinct from passing CI, `MessageSquareDot` for new comments), replaced the slow native `title` on `SessionPrBadge` with a low-delay shared Radix `Tooltip` legend (`<PrAttentionDetailList>`) that avoids overlapping `SessionDetailsTooltip`, and expanded the same icon+text detail list directly beneath each PR row inside `SessionDetailsTooltip` (desktop popover and mobile sheet).
- **2026-12-08:** Landed in #19503 (`098781c3f3e`). Surfaced pending CI (`activity.checks === 'pending'`) at zero extra GitHub API cost using a static muted `CircleDotDashed` badge icon paired with a matching entry in both the badge tooltip legend and `SessionDetailsTooltip` so developers can distinguish pending checks from settled or approved-and-ready PRs without introducing spinner animations over five-minute snapshots.
- **2026-12-08 (follow-up):** Aligned the pending-checks label across all five locales to `Checks pending` (accurately reflecting queued/waiting/expected rollups in addition to running jobs, and aligning the Chinese `GitHubPrsDialog` label in sync) and extended the Playwright static-icon guard to assert `animationName === 'none'` across the leaf `<svg>`, `[data-pr-signal="ci_pending"]` wrapper, `[data-web-shell-pr-attention]` group, and badge anchor.
- **2026-12-09 (follow-up):** Replaced the three divergent copies of the static-icon probe with one shared helper that walks the icon and every ancestor up to a per-site boundary selector, so all three render sites follow the same rule instead of a hand-maintained layer list. The badge walks to the badge anchor, the tooltip legend to the tooltip body, and the session-details list to the detail-list root; the walk stops below the Radix tooltip content node, which carries an intentional enter/exit animation. The helper also fails when the boundary is never reached, so a renamed container cannot silently shrink coverage.
- **2026-12-08:** Added unresolved inline review thread counts (`unresolvedReviewThreads` + overflow truncation via `reviewThreads(last: 100)` inside the existing GraphQL comment query, skipping `PENDING` draft-review threads) and structured merge-readiness / draft status (`mergeStateStatus` + `isDraft` via the existing `gh pr view` request), both at zero extra GitHub API requests. Free-text comment keyword matching for "Merge Ready" was deliberately rejected to avoid stale false-green states and repository-specific heuristics; instead, `ready_to_merge` derives strictly from GitHub's `clean`/`has_hooks` merge-gate status with local blocker guards, collapses `approved` on the compact badge while preserving both in legends, surfaces unexplained `blocked` / `behind` states in legends only, and renders draft PRs with the muted `GitPullRequestDraft` state icon.
- **2026-12-09:** Landed in #19564 (`b35b1253282`). Follow-up to #19564 review & verify findings: gated `isMergeReady` and unexplained `isMergeBlocked` on a fresh comment/thread observation (`commentsObservedAt` present and `>= observedAt`) so never-observed or stale comment reads stay conservative instead of assuming zero unresolved threads; removed the unread `mergeStateStatus` field from derived `PrAttentionState`; narrowed `unresolvedReviewThreadsTruncated` across persisted/wire types to `true` to match all runtime guards; and pinned untruncated positive thread counts, `isDraft` bridge round-trips, and truncation-flag clearing in unit tests.
- **2026-12-09 (post-merge follow-up):** Closed the remaining non-blocking P3 review note from #19564: `detectPrTransitions` now requires a finite `unresolvedReviewThreads` observation before advancing `commentsObservedAt`, so a partial or schema-drifted `ok` comment payload that carries `latestComment` without `reviewThreads` preserves the previous freshness timestamp and thread count instead of allowing a `CLEAN` PR to flash `Ready to merge` without a thread read.
- **2026-12-11:** Added active approving reviewer logins (`approvedBy`, capped at 5 sanitized unique logins ordered newest-first, plus `approvedByTotal` when truncated) via `latestOpinionatedReviews(last: 20)` inside the existing GraphQL comment query at zero extra GitHub API requests. Rather than guessing bot vs. human reviewers with brittle repository-specific heuristics (GitHub machine users such as `qwen-code-review-bot` report `__typename: "User"`), the badge keeps its existing compact icon and renders the exact `@login` approver names in the shared attention details (badge tooltip, desktop popover, mobile action sheet, and accessible labels) so developers can immediately see who approved a PR. The names render only while GitHub's decision still counts an approval (`approved`, or `review_required` for a partial one), an observed-zero read persists as `[]` so a projection cannot confuse it with a snapshot that never learned approvers, and the parser and the watch clean logins through one shared sanitizer.
- **2026-12-21:** Extended the same zero-extra-request reviewer attribution to `changes_requested` and `unresolved_threads`. Added bounded `changesRequestedBy` / `changesRequestedByTotal` from the already-fetched `latestOpinionatedReviews(last: 20)` connection and bounded `unresolvedReviewThreadAuthors` / `unresolvedReviewThreadAuthorsTotal` by adding `author { login }` inside the already-fetched `reviewThreads(last: 100) { nodes { comments(first: 1) } }` probe (zero extra GraphQL connections or API calls). `derivePrAttention` gates `changesRequestedBy` on `reviewDecision === 'changes_requested'` and `unresolvedReviewThreadAuthors` on `unresolvedReviewThreadsCount > 0`. Shared attention details (`PrAttentionDetailList`, `SessionDetailsTooltip`, `SessionPrBadge` tooltip, mobile `SessionActionSheet`, and accessible labels) render the `@login` subline under both signals—omitting a redundant count when a single author accounts for all untruncated unresolved threads, keeping per-author counts when multiple authors, partial attribution, or overflow truncation apply, and rendering zero placeholders for legacy snapshots. Both `acp-bridge` and Web Shell `mergePrActivity` were also updated to carry the full comment-derived attribution slice atomically with `commentsObservedAt`.
