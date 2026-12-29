# Web Shell PR Comment Excerpts and Head-Aligned Sandboxed Verification Signals

[English](2026-12-13-web-shell-pr-verification-signals.md) | [简体中文](2026-12-13-web-shell-pr-verification-signals.zh-CN.md)

**Status:** Implemented  
**Date:** 2026-12-13

## Problem Statement

Today, the daemon PR activity snapshot (`SessionPrActivity`) records only `{ id, createdAt, author? }` for `latestComment`. It drops the comment body and does not extract structured verdicts from `qwen-triage:verify` comments (`Sandboxed verification: ...`). This creates two practical gaps when triaging PRs from the Web Shell (especially on mobile):

1. **No comment preview, and read comments disappear completely**: Once a PR comment is baselined on first sight or acknowledged by clicking the badge, `hasNewComment` becomes `false` and the comment row vanishes from both the desktop tooltip and the mobile ActionSheet. Users cannot see what the latest comment actually said without opening GitHub.
2. **Failed sandboxed verification is invisible in PR attention signals**: Both `Qwen Triage / verify` and `publish-verify` GitHub CheckRuns finish with `SUCCESS` even when the published bot comment reports `Sandboxed verification: ❌ not passed — ...` (flaky tests, findings, blocked, or build failure). As a result, a PR with a failing verification verdict still looks green or gets obscured behind lower-priority states such as `Checks pending` or `Review required`.

## Goals

- **Zero additional GitHub API calls**: Piggyback on the existing `GH_PR_COMMENT_ACTIVITY_FIELDS` GraphQL query.
- **Layer 1 (Latest comment excerpt)**: Extract a sanitized, single-line plain-text excerpt (`latestComment.excerpt`, max 160 UTF-16 units) for the selected latest visible comment. Keep the latest comment row and excerpt visible in muted styling in details popovers and mobile ActionSheets even after unread acknowledgement/baselining (clearing only the unread indicator).
- **Layer 2 (Head-aligned sandboxed verification signal)**: Expand `comments(last: 1)` to `comments(last: 15)` in the same GraphQL query, parse the newest `<!-- qwen-triage:verify -->` comment into a strictly typed closed-enum `activity.verification` object, and surface it in the Web Shell aligned to `activity.headSha`:
  - Show a dedicated compact danger badge icon (`data-pr-signal="verification_failed"`) in `SessionPrBadge` **only** when `verification` matches the current `headSha` and `status === 'failed'`.
  - Promote current-head `verification_failed` in `PRIMARY_ATTENTION_PRIORITY` immediately after `changes_requested` and ahead of `unresolved_threads`, `behind`, `merge_blocked`, `ci_pending`, and `review_required`.
  - Demote stale-head verification verdicts (neither `headSha` prefixes the other, case-insensitive — the wire contract permits 7-64 hex chars on either side) to muted detail rows annotated with the previous commit's short SHA, with no compact badge or primary-slot alert.
  - Keep `verification` advisory: do **not** fold it into `checks` and do **not** alter `isMergeReady`.

## Scope Boundaries

- **No workflow edits in this PR**: Machine verdict markers (`<!-- qwen-triage:verify-verdict=<status>:<reason> -->`) in `.github/workflows/qwen-triage.yml` are delivered by a parallel workflow PR. This PR parses both the forward-compatible `verify-verdict` marker and the existing fixed English headlines (`**Sandboxed verification: ...**`) as a fallback.
- **No full discussion endpoint or sheet in this PR**: Fetching full PR comment timelines (`GET /workspaces/:workspace/github/prs/:number/discussion`, `PrDiscussionSheet`) is owned by a separate parallel PR. This PR does not modify `workspace-github-prs.ts` or `DaemonClient.ts`.

## Proposed Solution

### 1. Shared Closed-Enum Contract

All layers (Core, CLI watch store/refresh, ACP Bridge, TypeScript SDK, OpenAPI, and Web Shell) share the same closed-enum types:

```ts
export type SessionPrVerificationStatus =
  | 'running'
  | 'passed'
  | 'passed_with_findings'
  | 'failed'
  | 'inconclusive'
  | 'incomplete';

export type SessionPrVerificationReason =
  | 'merge_ready'
  | 'findings'
  | 'blocked'
  | 'flaky'
  | 'build_failed'
  | 'cancelled'
  | 'timeout'
  | 'infra_error'
  | 'skipped'
  | 'unavailable'
  | 'inconclusive';

export interface SessionPrVerification {
  status: SessionPrVerificationStatus;
  reason?: SessionPrVerificationReason;
  headSha?: string;
  assertionsPassed?: number;
  assertionsFailed?: number;
  assertionsTotal?: number;
  updatedAt: string;
  commentId?: string;
}
```

`SessionPrCommentActivity` adds an optional `excerpt?: string` (1..160 UTF-16 units, trimmed, free of C0/C1 control characters, bidi overrides/isolates, zero-width marks, and lone surrogates). `SessionPrActivity` adds `verification?: SessionPrVerification`.

### 2. Core Extraction and Parsing (`packages/core/src/utils/pr-comment-insights.ts`)

- **`extractCommentExcerpt(rawBody)`**:
  - Advances linearly past leading HTML comments (`<!-- ... -->`), divider-only lines and leading collapsed `<details>` blocks, then slices a bounded prefix (`4,096` UTF-16 units) and parses it with `marked`'s CommonMark `Lexer` so inline code spans mentioning `<details>` or `<!--` remain verbatim. Pathological 65,536-char payloads (brackets, backticks and `<`-dense bodies) avoid quadratic rescans: the detail-depth tag-end scan skips non-tag `<` characters in O(1) and stops once no later `>` exists.
  - Excludes collapsed `<details>` bodies at all three levels — the leading source pre-pass, block-level HTML tokens, and inline HTML tokens — by counting depth over a length-preserving mask (`maskNonContent`) that blanks HTML comments, raw-text element bodies (`script`/`style`/`textarea`/`title`/`template`/…), CommonMark HTML block types 3–5 declaration spans (`<?…?>`, `<!DOCTYPE…>`, and case-insensitive `<![CDATA[…]]>` such as `<![cdata[`/`<![Cdata[`, blanked only in HTML-block context through their terminator or end of input), and quoted attribute values; same-line visible text after a declaration terminator is preserved; backtick code spans and fenced code (indented 0-3 spaces per CommonMark) are masked **only in Markdown context**, never inside a CommonMark HTML block (types 1–7, classified per line by `computeMarkdownContext`), where backticks and tildes are literal and a backticked `<details>`/`</details>`/`<summary>` is a real tag. The leading pre-pass uses the same block context, so a real Markdown fence stays masked while a backtick span inside an HTML block stays literal. Line predicates accept a trailing CR (`\r`) in blank-line, fence-close, non-paragraph-block, type-7 HTML-block and code-span-boundary checks, so a CRLF body terminates HTML blocks and blank lines exactly like LF. Code-span pairing is bounded to one Markdown block (blank line, HTML-block line, heading, list, quote, fence, or divider) and requires an equal-length backtick run, so an unmatched backtick cannot blank a later `</details>`. Tildes only delimit fences or strikethrough, never code spans, so a `</details>` wrapped in `~~…~~` stays a real closer; an unclosed fence or raw-text element swallows the remainder exactly as the CommonMark/HTML parsers do. The boolean `open` attribute is matched as an attribute **name** (`data-open`, any `*-open`, or a quoted value leaves the block collapsed). The full open-tag stack (expanded flags) and the open region's inner raw **persist across tokens**, so a nested expanded opener split off by a blank line keeps its flag and a `<summary>` split from its closer is still collected. `<summary>` bodies are masked for details-depth counting (`maskSummaryBodies`) with nested `<summary>` tags paired by depth; an unclosed summary closes implicitly just before its enclosing `</details>` (a stray later `</summary>` after a blank line does not rescue it), and a `</details>` inside a summary closes its enclosing details immediately the way the HTML parser pops the summary with the details (so the summary body ends before that closer and later text becomes visible). Summary text is extracted from the length-preserving mask by depth-paired direct-child matching (including implicit/unclosed summaries); non-HTML tokens inside an active collapsed region are walked recursively across block containers (lists, blockquotes, tables, code, headings/paragraphs) and inline containers (strong/em/del/link/image): leaf raw accumulates into the region raw/markdown-context mask, nested HTML tokens are processed in order so list-embedded or formatting-wrapped `<details>` closers close the region and visible text after the closer is preserved, with per-character source context persisted across tokens; a leading pre-pass leaves a leading `<details>` to the token walker when its closer lies in Markdown context (e.g. a link label `[</details>](…)`) so raw Markdown syntax is never split. A formatting delimiter opened before `</summary>` and closed immediately after it is dropped from a Markdown summary body as markup, while in a raw HTML-block summary those trailing delimiter characters are literal visible text and are kept (`<summary>a**</summary>**b` → `a**`). A non-leading collapsed region still open when the bounded scan ends (unclosed, closer masked by a comment or raw-text element, closer ignored inside a table cell, or closer beyond the 4,096-unit window) flushes its direct-child summaries as fallbacks; a leading invisible HTML block (e.g. `<div></div>`) is skipped through its details closures so a later visible line after a long collapsed block is still reached (`…<details>…4200 units…</details>…PUBLIC` → `PUBLIC`). Multiple blocks accumulated inside a collapsed summary carry block separators, so a multi-item list or a heading followed by a paragraph yields its first rendered block line (`item`, `Title`). An expanded `<details>` contributes a line boundary at its opener and closing tag so surrounding prose is not spliced, an unmatched stray `</summary>` is ignored like the HTML parser instead of acting as a block boundary, and removed comments/raw-text element spans are replaced with a NUL sentinel during tag/line scanning (so a literal `<` before the span and `br>` after it cannot fabricate a `<br>` boundary) and the sentinel is stripped at finalize so adjacent text nodes concatenate (`Visible<script>…</script>Tail` → `VisibleTail`). Direct-child fallback is gated by an HTML element stack: a `<summary>` wrapped in `strong`/`span`/`div`/`blockquote`/`section`/`table` is rejected while an implicitly closed `<p>` is accepted, only the first direct summary counts even when empty, and collapsed nested details inside a visible expanded summary are removed without splicing text (`<summary>A<details>…</details>D` → `AD`). Inline expanded `<details open>` tags create line boundaries inside a Markdown paragraph, HTML text whitespace (including raw HTML-block continuation after a skipped leading details and summary softbreaks) collapses to spaces, and unmatched closing block tags are ignored like the HTML parser (`Hello <details open>Body</details> World` → `Hello`, `<details>…```</summary>…</details>…``` VISIBLEMARK` → ` ``` VISIBLEMARK`). `<pre>`/`<listing>`/`<plaintext>` text preserves newlines instead of folding, a multiline inline HTML start tag does not create a line boundary while block-level HTML tags (including `<br ...>`) keep their boundary inside Markdown paragraphs; stray closing block tags without a matching tracked opener are ignored except `</p>` and `</br>`; comments/attribute values are masked before whitespace-tag tracking and `<br>` line-break detection; `<listing>`/`<plaintext>` are block-level names; entity-encoded newlines and CR fold as HTML whitespace outside `<pre>`, while `<pre>` keeps decoded content verbatim, table foster-parenting lets a `<summary>` under `table`/`tbody`/`thead`/`tfoot`/`tr`/`colgroup` count as direct child while a `td`-nested one stays hidden, heading tags `h1`–`h6` are block boundaries in summary text, and the continuation tag scan uses amortized-linear stack positions. A raw-HTML-block summary is rendered as literal HTML — nested collapsed `<details>` are replaced by their own direct summary line (or a line boundary when summary-less), block tags become line boundaries, comments/raw-text bodies/tags are stripped, and backticks/emphasis stay literal (``<details><summary>Use `npm test` now</summary>…``, ``View **2 findings** for `session_pr_service` ``, ``<details><summary>Fix `<details>` and `<!-- foo -->`</summary>…`` → ``Fix ` ``, and `<details><summary><details>X</details>Visible</summary>…` → `Visible`). A Markdown-context summary is parsed with the block lexer first, so block lists, ordered lists, tables and fenced code render plain text (`item` / `a` / `run`, no raw `- item` or pipe rows), with the inline lexer as fallback; ordinary summary code spans keep inline Markdown semantics (``Use `<details>` tag`` yields `Use <details> tag`). A collapsed region is removed while visible text sharing the same HTML block token is kept; block-level tags are stripped with a line boundary so adjacent blocks do not splice into one line (`<div>Fix A</div><details>…</details><div>Fix B</div>` → `Fix A`), while inline tags are removed without a boundary so prose stays intact (`Fix this … please`). Every HTML tag is stripped (not a fixed name list), declaration blocks that survive in a token are blanked through their terminator by the same HTML-only mask, a table's leading visible line is its first non-empty cell (not a pipe-separated row), and entities are decoded with the **complete HTML5 named table** plus the spec **windows-1252 remap** for numeric C1 references (`&#150;` → `–`, not a control character the sanitizer deletes). The collapsed-region scan is bounded to `4,096` units and each summary fallback is lexed within `1,024` units; summary detection runs on the HTML-block-aware mask (a `<summary>` between backticks inside an HTML block is a real summary) and is gated to **direct-child** summaries. When no meaningful text exists outside `<details>`, falls back **only** to direct-child `<summary>` text (including a summary implicitly closed by its enclosing `</details>`; returning `undefined` for summary-less collapsed blocks so hidden body text never leaks).
  - Drops raw-text element content (`script`/`style`/`textarea`/`title`/…): closed blocks are removed, then any remaining unterminated opener is dropped to the end of its HTML block, so embedded markup such as `<div><script>var x=1` never reaches the excerpt; inline raw-text elements are skipped token-wise so their bodies cannot leak as text.
  - Unwraps Markdown links, images, headings, blockquotes (including fenced code blocks inside blockquotes), lists, and emphasis noise; decodes named and numeric HTML entities **before** `sanitizeBoundedText(line, 160)` so numeric entities such as `&#7;` or `&#x202e;` cannot smuggle control or bidi characters past the sidecar validator.
- **`parseSandboxedVerificationFromComments(comments)`**:
  - Scans the issue-comment window (`comments(last: 15)`) in reverse chronological order (newest first).
  - Requires a trusted verification publisher login (`qwen-code-review-bot`, `qwen-code-review-bot[bot]`, `github-actions`, `github-actions[bot]`, case-insensitive), failing closed on `author: null` or arbitrary users so PR commenters cannot forge or overwrite verdicts. A marker-bearing comment from an untrusted login is reported through an optional `onUntrustedPublisher(login)` sink carrying the sanitized login; the PR-watch observation layer wires that sink to its `log` seam (daemon `daemonLog.warn`) and dedupes per (watch dir, login) across sweeps with a bounded seen-set, so one attacker-controlled comment cannot flood the log rotation while a rotated publishing identity stays distinguishable from "no verification was posted" in `daemon.log`.
  - Reads **only** the contiguous `<!-- ... -->` marker block starting at line 0 and stopping at the first non-comment line, preventing forgery from quoted text, code blocks, or unfolded verification reports.
  - Precedence:
    1. `<!-- qwen-triage:verify-state=running -->` -> `status: 'running'`.
    2. `<!-- qwen-triage:verify-flaky -->` -> `failed:flaky` (retaining one-way demotion authority over any verdict).
    3. `<!-- qwen-triage:verify-verdict=<status>:<reason> -->` (validated against the 5 non-running statuses and 11 reasons; out-of-enum markers are ignored and fall back to the headline).
    4. Fallback to the fixed English top-level headline (`**Sandboxed verification: ...**`) immediately following the header block.
  - **Substantive verdict over `incomplete` notice precedence**: Notice-class `incomplete` rounds (cancelled, timeout, infra error, skipped, unavailable) are retained only as a fallback when no earlier substantive verdict exists for the same head. A newer `incomplete` notice without a pinned head likewise does not override an earlier substantive verdict. A later `incomplete` notice on a **different** explicit head supersedes an older commit's verdict. An older stranded `running` marker behind an `incomplete` notice is ignored rather than returned.
  - Reads `<!-- qwen-triage:verify-head=<40hex> -->` (lowercased) and `Scripted assertions: X passed · Y failed · Z total` only from the trusted CI header region before `<details>`, `---`, or code fences. Assertion counts are accepted only when all three are non-negative integers within bounds (`<= 100_000`) and `passed + failed === total`.
  - Uses comment `updatedAt` (falling back to `createdAt`) so in-place edits by `publish-verify` advance `updatedAt`.

### 3. GraphQL Query, Persistence, and Refresh Projection

- **`packages/core/src/utils/github-prs.ts`**: Expands `GH_PR_COMMENT_ACTIVITY_FIELDS` to `comments(last: 15) { nodes { id createdAt updatedAt body author { login } } }` and adds `body` to `reviews.comments(last: 10)`. Raw bodies stay in memory only; `extractCommentExcerpt` runs only on the selected `latestComment`.
- **`packages/core/src/services/session-pr-service.ts`**: Validates `excerpt` (length `1..160`, non-blank, no control/bidi/zero-width/lone-surrogate characters) and `verification` (closed enums, hex `headSha`, all-or-none consistent assertion integers, valid `updatedAt`, safe `commentId`). Updates `sameSessionPrActivity` so edits that change only `latestComment.excerpt` or `verification` write through and invalidate the session catalog.
- **`packages/cli/src/serve/server/pr-watch-store.ts`**, **`pr-watch-observation.ts`**, and **`session-pr-refresh.ts`**:
  - Persist and validate `verification` and `latestComment.excerpt` using the core validators.
  - Distinguish authoritative empty observation (`verification: null`, which clears stale persisted `verification`) from a failed or skipped comment read (`verification: undefined`, which preserves the last snapshot).
  - Enforce a two-sided freshness guard in `watchProjectionForBinding`: when a watch snapshot carries an older or absent `commentsObservedAt` than the sidecar, the sidecar's whole comment-derived slice (`commentsObservedAt`, `latestComment`, `verification`, `approvedBy`/`approvedByTotal`, `unresolvedReviewThreads`) is preserved atomically so neither an older watch verdict nor repeated failing-comment sweeps can overwrite or self-certify and drop a fresher verdict, and a carried-forward approver list cannot republish under the sidecar's fresher stamp; clearing requires a strictly newer `commentsObservedAt`. At equal stamps a snapshot that lost `verification` restores the sidecar's, and the fresher `verification.updatedAt` wins.
- **Bridge, SDK, and OpenAPI**: Mirror the fields in `packages/acp-bridge/src/bridgeTypes.ts`, `packages/sdk-typescript/src/daemon/session-pr-types.ts`, and `packages/sdk-protocol/src/session-pr.ts` (the neutral home of the pure guards, re-exported by `packages/sdk-typescript/src/daemon/session-pr.ts`; union-derived runtime guards pinned by cross-package Core ↔ SDK parity tests), `docs/developers/daemon-rest-api.openapi.json`, and `packages/cli/src/serve/rest-integration-docs-contract.catalog.test.ts`. The OpenAPI `SessionPrVerification` schema uses `dependentRequired` so the assertion triple is all-or-none exactly as both runtime validators require; a spec-conformant partial triple is rejected rather than silently dropped.

### 4. Web Shell State Merging and Presentation

- **`use-session-pr-header-sync.ts`**: When `other.commentsObservedAt` is newer than `base.commentsObservedAt`, `mergePrActivity` carries or clears `verification` alongside `latestComment` and `unresolvedReviewThreads`.
- **`prAttention.ts`**: Derives `verification`, `verificationMatchesHead` (case-insensitive `headSha` match when both are present), and `hasFailingVerification` (`verificationMatchesHead && verification.status === 'failed'`). Leaves `hasNewComment` acknowledgement and `isMergeReady` untouched.
- **`SessionPrBadge.tsx`**, **`SessionPrHeaderStatus.tsx`**, & **`SessionPrBadge.module.css`**:
  - Adds compact icon `data-pr-signal="verification_failed"` (`FlaskConicalOffIcon`, danger tone) only when `hasFailingVerification` is `true`.
  - Places `verification_failed` in `PRIMARY_ATTENTION_PRIORITY` after `changes_requested` and before `unresolved_threads`, `behind`, `merge_blocked`, `ci_pending`, and `review_required`.
  - Renders sandboxed verification in `PrAttentionDetailList` with status-matched tone (`danger` / `warning` / `success` / `info` / `muted`), reason, and assertion counts when head matches; demotes mismatched heads to `muted` with the previous commit's short SHA; treats unattributed `running` comments as `info` without fabricating a stale SHA.
  - Keeps unread comments (`comment`, `info` tone) and read/baselined latest comments (`latest_comment`, `muted` tone, excluded from `PRIMARY_ATTENTION_PRIORITY`, `ariaLabels`, `PrAttentionSignals`, and `SessionPrHeaderStatus` compact `statusLabels`) both displaying `latestComment.excerpt` as a subline. Muted passive `verification` rows (such as stale-head verdicts) are likewise excluded from `SessionPrHeaderStatus`'s accessible name while remaining visible in detail views.
- **i18n**: Places all new copy in `pr-attention-messages.ts` (EN/ZH-CN/RU), `i18n-zh-tw.ts`, and `i18n/ar-interactive.ts` so `pr-attention-messages.transcript-stub.ts` and the `web-templates` document export bundle size remain unaffected.

## Design Decisions and Rationale

- **Header-only marker parsing**: `publish-verify` can embed unfolded agent reports that quote bot markers verbatim. Restricting marker detection to contiguous line-0 HTML comments eliminates body/code-block spoofing.
- **Closed enums only in `verification`**: No free-form bot prose enters `SessionPrVerification`, preventing untrusted strings from bypassing localization or layout bounds while keeping `latestComment.excerpt` independently sanitized.
- **Separate `latest_comment` kind for read comments**: Keeping `latest_comment` out of `PRIMARY_ATTENTION_PRIORITY`, `ariaLabels`, and `PrAttentionSignals` ensures clicking a PR badge still clears the unread dot/alert while preserving the readable context inside the tooltip and mobile ActionSheet.
- **Advisory verification**: Failing sandboxed verification raises visibility in the badge and primary attention slot without falsely claiming GitHub checks failed or blocking `isMergeReady`.

## Constraints and Risks

- **Trusted publisher allowlist**: Only `qwen-code-review-bot`, `qwen-code-review-bot[bot]`, `github-actions`, and `github-actions[bot]` (case-insensitive) are accepted as sandboxed verification publishers; comments from arbitrary PR participants or with `author: null` fail closed so verdicts cannot be spoofed via issue comments.
- **15-comment window and `incomplete` fallback**: If more than 15 top-level issue comments are posted after the latest `qwen-triage:verify` comment, the verification comment scrolls out of `comments(last: 15)` and `verification` clears on the next authoritative comment observation. Within the window, a later `incomplete` notice on the same head (or without a pinned head) falls back to the newest substantive verdict for that head, whereas an `incomplete` notice pinned to a newer commit supersedes older-commit verdicts.
- **Unattributed head**: A `running` or failed verification comment without `verify-head` never triggers `hasFailingVerification`, preventing false alarms after a new push.
- **Bundle & ratchet budgets**: New i18n keys stay in interactive-only catalogs to preserve the `web-templates` document export budget; new test suites use dedicated topic `*.verification.test.ts(x)` files to respect the diff-scoped test file size gate.

## Validation Plan and Acceptance Criteria

- Unit tests covering `extractCommentExcerpt`, `parseSandboxedVerificationFromComments` (all markers, fallback headlines, assertion math validation, code-block/body spoofing immunity), GraphQL parsing, sidecar validation and equality, watch-store/observation/refresh preservation vs. clearing, SDK runtime guards, OpenAPI catalog contract, `mergePrActivity`, `derivePrAttention`, `SessionPrBadge` / `SessionPrHeaderStatus` rendering, multi-locale i18n parity, and `chat-core` boundary checks.
- Mutation checks against core parser, refresh preservation, and head-matching/priority branches confirming tests fail when guards are removed.
- Real Chromium visual verification on desktop (`1280x800`) and mobile (`390x844`) comparing before/after states.
- Full `npm run build`, `npm run typecheck`, ESLint/oxlint/Prettier, TS file-size ratchet, and diff-scoped test file size checks pass cleanly.
