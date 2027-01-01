# Event Inbox: when to resurface a handled PR (S1–S4)

[English](event-inbox-pr-attention.md) | [简体中文](event-inbox-pr-attention.zh-CN.md)

Status · 2026-12-28 · Source baseline `origin/main@4e7a1e086b13708be210502aaafa528980fd794f`, not the older drafting worktree `5e03aefe10859`. S1 Daemon behavior below (PrAttention types, derivePrAttention, PrWatchState persistence, InboxEvents suppression and OpenAPI/SDK fields) is implemented in this change; S2–S4 remain proposals.

## Problem and scope

A user handles a PR in a session, then returns to an Inbox that still asks for action. The list should answer: What do I need to do? What changed since I last acted? Can I wait for an external result?

Use a historical observation of #21206 as an offline regression fixture: changes requested at 03:11 UTC on December 28, commit `7b00a36` at 04:36, zero unresolved threads, no conflict, a review check queued, and GitHub still reporting `CHANGES_REQUESTED`. This supports “new commit after review”, not proof of a fix. A queued check is not a request for re-review. The original Daemon snapshot was unavailable; this is not a definitive diagnosis of that card.

Only `pr_attention` is in scope. No transcript reads, model calls, automatic review requests or changes to autofix permissions. Merge readiness, post-merge cleanup, permissions, questions and other session errors stay independent, except that a confirmed same-head waiting review summary suppresses the merge-ready Inbox signal as specified in S1. Inferring ordinary session activity, timelines and preference learning belong to S5 or later.

## Current behavior and constraints

Paths refer to the baseline. `PrWatchState` in `packages/serve/src/server/pr-watch-store.ts` stores the head, check summary, review decision, thread count, truncation flag and observation times by source, not full thread history. `packages/serve/src/inbox/events.ts` raises attention for any failure, conflict, `changes_requested`, unresolved thread or `behind` status. Zero threads therefore do not override an old review. Head and check changes can also change the event version.

Under `packages/web-shell/client/components/event-inbox/`:

- `prAttentionInboxKey` in `event-inbox-model.ts` identifies events by session and fingerprints the PR, kind, count and optional head. `StoredAckEntry` stores the fingerprint and acknowledgement time. Equal counts need not mean equal problems.
- `event-inbox-pr-sync.ts` already synchronizes local acknowledgements from specific entry points and can cancel matching waiting cases using workspace, PR, `expectedHead` and `revision`. This neither proves completion in arbitrary sessions nor constitutes a reversible local acknowledgement.
- `event-inbox-attention.ts` adds case groups after conditional wake filtering to manual attention, which receives `prWatchNeedsHumanCount`. Changing the headline alone cannot align the badge.

**Decision: separate raw facts, the handled baseline and presentation.** Waiting never means approval, closure or cancellation. The Daemon owns facts and reason identity; Web Shell owns explicit acknowledgement in this browser and presentation. Execution, admission and verification still use raw evidence. Presentation grants no execution authority.

## S1: reconcile PR observations by reason

Collect evidence in existing `pr-watch-observation.ts` refreshes. Add a pure `derivePrAttention(previous, current, intervalMs, review?, ciKey?, commentsSkipped?)` under `packages/serve/src/inbox/`. Attach optional `inboxAttention` when constructing session PR activity, updating SDK Daemon types and serialization together. Event collection and the client consume the same result. No new routes, pollers or per-card GitHub calls.

```ts
type PrAttentionReason = {
  kind: 'review' | 'thread' | 'ci' | 'conflict' | 'behind';
  key: string;
  state: 'action' | 'waiting' | 'unknown' | 'cleared';
  evidence: string;
};
type PrAttention = {
  headSha: string;
  observedAt: string;
  validUntil: string;
  complete: boolean;
  reasons: PrAttentionReason[];
};
```

`reasons` holds at most one entry per `kind` and at most five entries; validators reject duplicate kinds or unknown keys.

`evidence` is a closed message-key vocabulary, not comment text: `rerequested` (review waiting), `head_updated` and `prior_review` (review evidence needs confirmation), `changes_requested` and `recheck_requested` (review action), `review_resolved`, `unresolved` and `threads_resolved` (review/thread clearance and action), `checks_failed`, `checks_passed` and `checks_pending` (checks), `conflicting` and `mergeable` (conflict), `behind` and `up_to_date` (base), and `incomplete` (uncertain evidence). `cleared` means a previously observed reason disappeared; do not create cards for healthy PRs. Retain the last transition without emitting another event on an identical observation. Return summaries only to existing subscribers authorized for that workspace.

| Reason   | Action required                                 | Waiting or cleared                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review   | New requests, requests against the current head | Wait only if all active requests predate an observed head update, a complete thread sample contains zero unresolved threads, and every active blocking reviewer has an explicit pending re-review request created after the daemon first observed the current head (and after that reviewer's blocking review). Dismissal or approval clears the corresponding request. A new head and a re-review request first observed together, or an active request against an older head without per-reviewer coverage of the current head, is `unknown` (Needs confirmation: `prior_review` without an observed head update, `head_updated` after one), not action or waiting. |
| Thread   | Any known unresolved thread                     | Only a complete observation of resolution clears that thread.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| CI       | Failure on current head                         | Wait while a previously failing check reruns; clear on success. Not run does not mean passed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Merge    | Conflict or behind base                         | Explicit mergeability and no longer being behind clear their respective reasons independently.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Terminal | No further open-PR tasks                        | Confirmed closure or merge clears old reasons; keep cleanup separate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Extend existing queries to extract active review IDs, target commits, review submission times, unresolved thread IDs and latest reply IDs, failing check run IDs, job IDs and attempt numbers. Associate re-review with a head only when the source confirms it. Keep existing sample limits. Do not guess when fields are unreliable, samples overflow or query heads disagree. Author commit dates alone are insufficient, and GitHub's commit push timestamp is deprecated and unsupported (it returns null), so ordering relies on the daemon's own observation order: the stored first-observation time of the current head (captured when the response reporting that head arrives, not when the read started) establishes when a later re-review request can cover that head. Requests spanning multiple polls on the same head are evaluated against that preserved baseline; where ordering cannot be established, keep the conservative `unknown` (Needs confirmation) result. This comparison assumes the daemon host clock is synchronized with GitHub's server clock; clock skew shifts the effective threshold (a slow daemon clock shifts it earlier and can admit requests older than the first observation; a fast clock shifts it later and delays confirmation).

Check freshness per reason: required components must be successful, untruncated and for the same head. Set `validUntil` to the earliest expiry among only the observations the present reasons require, where each expiry is that observation time plus two current polling intervals: review/thread reasons require a comments observation, while ci/conflict/behind reasons require a detail observation. A review or thread reason carried forward on an unchanged remarks fingerprint (`commentsSkipped`) is backed by that poll's `detailObservedAt` instead; a comment query that runs and fails leaves no valid sample and cannot renew it. Expiry, out-of-order responses, failures, `unknown` or missing data must not auto-clear. Discard older responses, retain known blockers and label other uncertain reasons “Needs confirmation”. Recompute on client expiry without fetching. Known failures outrank uncertainty. If an older Daemon omits the entire field, retain legacy behavior rather than inventing zeros.

**Exit criteria:** replay #21206 with proof of re-review for waiting and with only the historical facts for confirmation. Add a failing check to the same snapshot and require action. The daemon keeps the raw review decision but suppresses its Inbox alert and merge-ready signal while a complete, unexpired same-head summary confirms re-review. An unchanged fingerprint renews that evidence on a scheduled detail-only poll, and a fingerprint-matched quiet tick may renew a complete waiting summary's `validUntil` without new queries; a failed comment read cannot. Expiry is checked when processing observations, not by a separate timer.

## S2: resurface only new problems

Correlate sessions by workspace ID, normalized host and repository, and PR number using `buildInboxPrCorrelationKey`. Additionally isolate browser storage by Daemon instance. Do not merge across sessions if identity is ambiguous. Preserve `eventRefs`, event UUID versions and execution head guards. Compare problems by `key`, not timestamps, order or totals.

- Identify reviews by review ID, threads by thread ID and latest relevant reply ID, and CI by check identity, run ID, job ID and attempt. A new failure with the same name must resurface.
- Give conflicts and behind status independent occurrence generations. Persist current reason keys and generations in the same PR Watch record. Rotate on recurrence after confirmed clearance, not on restart. Failed observation never resets the record. Without identity, acknowledge only the exact version, never the next one.
- Extend the raw fingerprint in `events.ts` with sorted active problem keys to catch replacements at equal counts. Include them only when reliable; observation time must not rotate versions. Read-only presentation never mutates case lifecycle.

Reuse `ACK_STORAGE_KEY` and its pruning limit of 500 entries. Add namespaced PR entries retaining `fingerprint` and `ackedAt` with optional `handledKeys` and `headSha`. Store only explicitly acknowledged visible reason keys, never text. Match legacy entries only by their original fingerprints; do not upgrade them to permanent suppression. Opening a session, speaking, pushing or ending a turn never writes an acknowledgement. Existing PR sync entry points add a baseline only when identity and expected head match.

Always recompute from raw observations, not filtered cards:

1. `newKeys = currentActionKeys − handledKeys`. Surface any new key immediately. Say “Needs action” without a previous acknowledgement and “New” only against a comparable baseline.
2. Suppress matching reasons only. Head changes alone, bot progress, pending checks or reordering do not wake old problems. Retire keys on complete evidence of clearance, never on unknown data. Fall back to exact versions without reliable identity.
3. Waiting and clearance are derived, not user acknowledgements. Automatic clearance remains visible only within existing history retention. With storage unavailable, acknowledgement lasts for this page only. Cross-device sync is out of scope.

**Exit criteria:** after acknowledging A and B, observing B and C highlights only C. Reopening resolved A and a new same-name CI failure both resurface. Sessions agree within a workspace, not across workspaces. Cover old caches, restart, reordering and truncation.

## S3: explanatory cards and reversible acknowledgement

Use one presentation model and localized messages in `EventInboxPanel.tsx` and `EventInboxSidePane.tsx`. Lead with the action, then evidence, short SHA and observation time. Show remaining reasons and sources in details. Display deltas only for comparable observations.

> PR #21206 · Waiting for re-review
>
> New commit `7b00a36` after review · 0 unresolved threads · Re-review requested
>
> View evidence · Open session · Mark this update handled

Without proof of re-review, ask “New commit after review. Already handled?” With a new failure, lead with “1 new CI failure” and keep waiting for review secondary. Never label waiting as fixed.

Before “Mark this update handled”, compare the rendered workspace, PR, head, reason keys and event versions to current values. On mismatch refresh and require a new selection. Write only the S2 local baseline, reusing `InboxUndoToast` and acknowledgement change notifications. Undo restores the prior entry only if no later write superseded it. Always recompute current problems. Offer “Restore to needs action” in details. Explain the browser-local scope.

Do not call `decideInboxCase(cancel)` or stop sessions or watches. Independent human decisions still show “Decision required” and use their original actions. Existing remote cancellation retains `revision`, `expectedHead`, conflict and event-reference checks; do not offer false undo. Preserve keyboard access, focus restoration, non-color cues and narrow layouts.

**Exit criteria:** inject a new thread between acknowledgement and undo; neither action may hide it. Assert zero network writes for local acknowledgement and continued access to real decisions.

## S4: share grouping between list and badge

Extract a pure selector in `event-inbox-attention.ts` for both surfaces. Scope to trusted workspaces first, reuse `partitionSnoozedCases` and `groupInboxCases`, then combine cards, cases and PR Watch sources by S2 identity. Extend the upstream input behind `prWatchNeedsHumanCount` with correlatable records; a number alone cannot be deduplicated. Preserve legacy calculation for count-only sources rather than subtracting estimates.

| Order | Group              | Rule                                                                                    | Red badge                |
| ----- | ------------------ | --------------------------------------------------------------------------------------- | ------------------------ |
| 1     | Needs action       | Independent human decision, uncovered new problem or outstanding task without execution | 1 per group              |
| 2     | Needs confirmation | Insufficient evidence and no definite blocker                                           | Separate quiet indicator |
| 3     | In progress        | A `running` or `verifying` case exactly covers the current problem                      | 0                        |
| 4     | Waiting            | Only external results remain                                                            | 0                        |
| 5     | Handled            | Explicit acknowledgement or reliable clearance of all reasons                           | 0                        |

Subtract execution coverage for the same version and reason before taking the first matching row. A busy session alone covers nothing. Cases that merely repeat a PR signal follow its group; explicit authorization or choice requests are never suppressed by local acknowledgement. Keep action entry points; do not change scheduling. Snooze applies only within its existing scope; new problems cannot inherit old acknowledgements. Non-PR counting remains unchanged.

Expand action and confirmation by default, collapse other groups. Search, workspace filters, bulk operations and keyboard navigation use visible rows. The sidebar counts across the trusted scope regardless of panel search. Preserve manual sources when decision APIs are unavailable. Reuse `MAX_RESOLVED_EVENTS` (200) for handled history, not a new history store.

**Exit criteria:** three sources for the same PR count once. Waiting to new failure changes the badge from 0 to 1 even with the panel closed. Test permissions remaining visible, wake conditions, unavailable decision APIs, narrow layouts and screen reader labels.

## Delivery and validation

Ship S1 → S2 → S3 → S4. S2 supplies comparison, S3 connects cards and S4 replaces aggregate counting. Never subtract from the old badge as an intermediate fix. Roll back selectors and cards first, then stop emitting optional summaries. Ignore added baselines while preserving raw watches, cases and legacy acknowledgements.

- Serve: use fake clocks and fixed GitHub responses for consecutive polls, expiry, restart, equal-count replacement and permission isolation. Assert no extra requests per tick and that presentation never replaces raw evidence or execution gates.
- SDK: round-trip old and new responses, distinguish missing, zero and truncated data, and exclude text. Web Shell: table-driven selector and component interaction tests for each exit criterion and storage failure.
- Implementation record: the S1 tests use fake clocks and fixed GitHub responses for consecutive polls, expiry, restart, equal-count replacement and permission isolation; the isolated Daemon + Chromium plan under `.qwen/e2e-tests/` replays #21206: old review → new head with zero threads → explicit re-review → new failure → acknowledge → new thread → undo → merge, asserting title, reasons, group, badge, reload persistence and cleanup access at each step without touching a live PR.

The main risk is treating missing evidence as completion. If existing queries cannot reliably link a re-review or identify checks, keep confirmation or exact-version fallback. Do not substitute extra query budget, transcript scanning or silent cancellation for evidence.
