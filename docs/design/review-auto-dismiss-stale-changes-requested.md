# Auto-Dismiss Superseded `/review` `CHANGES_REQUESTED` Reviews

[English](review-auto-dismiss-stale-changes-requested.md) | [简体中文](review-auto-dismiss-stale-changes-requested.zh-CN.md)

## Problem and goal

When a CI or CLI `/review` run confirms one or more Critical findings on a pull request, `qwen review submit` posts a GitHub `REQUEST_CHANGES` review (which GitHub records as `CHANGES_REQUESTED`). On repositories where the reviewing bot account holds write permissions (such as `qwen-code-review-bot` on `QwenLM/qwen-code`), GitHub treats that review as a blocking review in `latestOpinionatedReviews` and `reviewDecision`.

After the author fixes the blocking issues and pushes new commits, subsequent `/review` rounds frequently verify zero remaining Critical findings (`c === 0`) yet cannot emit `APPROVE` because of non-blocking caps or downgrades:

- Presubmit CI downgrade (`CI still running` or `CI failing`),
- Depth-only unreviewed dimension disclosures (such as `build-and-test` when a hardware-isolated sandbox is unavailable on the runner), or
- Remaining non-blocking Suggestions (`s >= 1`).

In all of those cases `compose-review` produces `COMMENT`. Because GitHub's `dismiss_stale_reviews_on_push` only dismisses stale `APPROVED` reviews (never `CHANGES_REQUESTED`) and `latestOpinionatedReviews` ignores `COMMENTED` reviews, the bot's earlier `CHANGES_REQUESTED` review stays active indefinitely until a human manually dismisses it — even after `submit` has already resolved every fixed Critical thread.

**Goal:** Automatically dismiss this account's own superseded `/review` `CHANGES_REQUESTED` reviews in `qwen review submit` after a clean, full-coverage GitHub `COMMENT` review lands, without ever touching human reviews, non-`/review` workflow reviews (such as `/triage`), or PRs with unproven coverage or remaining open Critical threads.

## Design decisions

### 1. Narrow provenance scope (`/review` reviews only)

Only prior `CHANGES_REQUESTED` reviews authored by the currently authenticated account (`currentUser()`, matched case-insensitively) that carry verifiable `/review` provenance are eligible for dismissal:

1. A valid trailing `<!-- qwen-review-ledger {...} -->` marker (`parseLedger` succeeds and the last ledger marker closes at the end of the trimmed body, covering both attribution-on and attribution-off `/review` posts while refusing mid-body or fenced quotations), or
2. A canonical trailing `/review` attribution footer recognized by `stripReviewFooter(body) !== body` (covering pre-ledger `/review` posts while refusing plain prose mentions and fenced/indented code quotations via `review-footer.ts`'s CommonMark blanking).

Reviews from other accounts (human reviewers) and same-account reviews from other workflows without `/review` provenance (such as `/triage`) are never dismissed.

### 2. Strict fail-closed eligibility gate

Auto-dismissal runs only in `qwen review submit` after the Create Review POST and thread-lifecycle resolve loop succeed, and only when all of the following hold:

| Condition                 | Required value                                                           | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target platform           | GitHub (`!aoneWrite`)                                                    | Aone Code has no native `REQUEST_CHANGES` review state                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Publication mode          | Full submit (`!commentOnly`, `!dryRun`)                                  | `--comment-only` (isolated fork lane) never mutates review or thread state; `--dry-run` performs no writes                                                                                                                                                                                                                                                                                                                                                                                      |
| Posted event              | `event === 'COMMENT'`                                                    | `REQUEST_CHANGES` still blocks; `APPROVE` natively supersedes own prior `CHANGES_REQUESTED` on GitHub                                                                                                                                                                                                                                                                                                                                                                                           |
| Pre-cap base verdict      | `baseEvent !== 'REQUEST_CHANGES'`                                        | Blocks dismissal when confirmed or unverified Criticals were softened to `COMMENT` (`criticals-unverified`, `findings-unverified-at-compose`, or presubmit `downgradeRequestChanges`)                                                                                                                                                                                                                                                                                                           |
| Coverage & re-check proof | `!anchorFailsClosed(cappedBy, scopeUnproven, dimensionGapsAreDepthOnly)` | Reuses `compose-review`'s canonical coverage predicate: blocks dismissal on `cannot-tell-existing-critical`, `chunk-nobody-read`, `uncoverable-chunk`, `context-unavailable`, `unlicensed-deferral`, `scopeUnproven`, or any non-depth dimension gap (e.g., a missed diff lens), while allowing depth-only gaps (`build-and-test`, budget/round-cap depth disclosures), CI pending/failing downgrades, and non-blocking Suggestions                                                             |
| Open own Critical threads | Zero unresolved Critical threads by `currentUser()`                      | Checked lazily only when >= 1 stale `/review` `CHANGES_REQUESTED` exists; reuses pre-write `fetchReviewThreads` minus threads whose `resolveReviewThread` succeeded this pass (or fetches live threads when none were fetched earlier). Recognizes both attribution-on (`**[Critical]**`) and attribution-off (`<!-- qwen-review critical -->`) roots. If a Critical thread failed to resolve or remains open, dismissal is skipped fail-closed. Open Suggestion threads do not block dismissal |

### 3. Concurrency and multi-review cleanup

- **Concurrent review protection:** A prior `CHANGES_REQUESTED` review is skipped if `review.id >= postedReviewId` (posted concurrently at or after this Create Review) or if both the current review and the candidate carry a ledger and `candidateLedger.round >= currentRound` (concurrent same-or-newer round not observed by this round's `pr-context`).
- **Dismiss all matching stale reviews:** A multi-round PR can accumulate multiple `CHANGES_REQUESTED` reviews from the same bot account across earlier commits. Every matching superseded `/review` `CHANGES_REQUESTED` review (deduplicated by `id`) is dismissed via `PUT /repos/{owner}/{repo}/pulls/{pr}/reviews/{review_id}/dismissals` with a concise audit message naming the superseding round (when present) and commit SHA (`Superseded by round <N> /review at <shortSha>: 0 blocking Critical findings remain.`).
- **Best-effort isolation:** Exactly like `carriedReplies` / `fixedResolves`, review reads and dismissal calls run inside best-effort error handling after Create Review succeeds. Failures log `WARNING:` lines to stderr and increment `staleReviewDismissalFailures` in the stdout JSON without ever failing or invalidating the landed review.

### 4. Output contract

`qwen review submit` adds two optional numeric fields to its `posted: true` stdout JSON, omitted when zero (matching `threadsResolved` and `threadActionFailures`):

- `staleReviewsDismissed`: count of superseded `/review` `CHANGES_REQUESTED` reviews dismissed in this pass.
- `staleReviewDismissalFailures`: count of review-read, thread-read, or dismissal-API failures encountered during the pass.

## Scope and consumers

- **New module:** `packages/cli/src/commands/review/lib/stale-review-dismissal.ts` (eligibility predicate, provenance matcher, candidate selector, open-Critical thread guard, dismissal message formatter, and `gh` read/dismiss wrappers).
- **Wiring:** `packages/cli/src/commands/review/submit.ts` (exposes `baseEvent`, `scopeUnproven`, and `dimensionGapsAreDepthOnly` from `composeReview`, records successfully resolved thread IDs, invokes post-submit dismissal, and surfaces optional counts).
- **Docs:** `packages/core/src/skills/bundled/review/references/posting.md` (documents automatic dismissal and output fields).
- **Downstream compatibility:**
  - `.github/scripts/approval-gate.mjs` already excludes `qwen-code-review-bot` from human approver counts and independently checks open Critical threads and ledger body-Criticals; dismissing the bot's stale `CHANGES_REQUESTED` after a `C = 0` review does not weaken human approval enforcement.
  - `packages/cli/src/commands/review/cleanup.ts` audits reviews by `submitted_at`; dismissing an earlier review does not alter `submitted_at` and produces no false bypass warnings.
  - `.github/scripts/triage-publish.mjs` checks `own.some(r => r.state === 'CHANGES_REQUESTED')`; clearing all superseded `/review` reviews leaves no stale `/review` blockers while preserving `/triage`'s own `CHANGES_REQUESTED` reviews untouched.

## Acceptance criteria

1. A clean full-coverage GitHub `COMMENT` submission (including CI-downgraded, Suggestions-only, and depth-only `build-and-test` gap rounds) dismisses all earlier own `/review` `CHANGES_REQUESTED` reviews on the PR when no own Critical thread remains unresolved.
2. Same-account non-`/review` reviews (such as `/triage`) and foreign-account reviews (human reviewers) are never dismissed.
3. Any `REQUEST_CHANGES`, `APPROVE`, `--comment-only`, `--dry-run`, Aone target, softened `baseEvent === 'REQUEST_CHANGES'`, `anchorFailsClosed === true` (`cannot-tell-existing-critical`, unread chunk, `context-unavailable`, non-depth dimension gap, `scopeUnproven`), concurrent newer review (`id >= postedReviewId` or `round >= currentRound`), or remaining open own Critical thread (including a failed `resolveReviewThread` in the same pass) results in zero dismissals.
4. Transport or API errors during review listing, thread verification, or dismissal never fail a landed review and report `staleReviewDismissalFailures` alongside `posted: true`.
