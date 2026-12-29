# Event Inbox Autonomy Optimizer (#22553, Slice D)

[English](inbox-autonomy-optimizer.md) | [简体中文](inbox-autonomy-optimizer.zh-CN.md)

Parent design: [Event Inbox autonomous orchestration (#22553)](inbox-autonomous-orchestration.md)

## Problem and current state

Event Inbox records decisions, episode outcomes, and user feedback, while operator policy remains the sole source of authority for autonomy bounds, workspaces, model pools, permissions, and budgets. Slice D needs a deterministic, replayable decision engine that evaluates routine history and recommends whether to hold, raise, or lower autonomy without ever expanding authority or mistaking a sent dispatch for a verified success.

## Goals

- Define a pure, zero-IO, zero-network autonomy optimizer in `packages/serve/src/inbox/autonomy-optimizer.ts`.
- Evaluate autonomy strictly across the ordered levels `observe` < `recommend` < `assisted` < `autonomous`.
- Strictly enforce `hardCeiling` and explicit authority boundaries (workspaces, model pools, permissions, and per-run cost budget).
- Require current `verified` outcomes for promotion and reject `dispatched`, `unverified`, and `stale` evidence.
- Block promotion on insufficient samples, conflicting or negative feedback, retries, or recent degradation, and immediately demote or flag `rollback` on failures, rollbacks, human intervention, or duplicate dispatches.
- Treat cost strictly as a tie-breaker among equal-quality candidates, never trading quality for lower cost.
- Produce deterministic, replayable outputs with explainable `reasonCodes`, `confidence`, `nextLevel`, `rollback`, `grantsAuthority: false`, and a canonical SHA-256 `fingerprint`.

## Scope boundaries

In scope:

- Pure functions `optimizeInboxAutonomy` and `selectInboxAutonomyCandidate` plus exported TypeScript contracts and `DEFAULT_INBOX_AUTONOMY_THRESHOLDS` in `packages/serve/src/inbox/autonomy-optimizer.ts`.
- Collocated unit tests in `packages/serve/src/inbox/autonomy-optimizer.test.ts`, `packages/serve/src/inbox/autonomy-optimizer.adversarial.test.ts`, and `packages/serve/src/inbox/autonomy-optimizer.review.test.ts`, with shared fixtures in `packages/serve/src/inbox/autonomy-optimizer.test-helper.ts`.
- Bilingual design documentation in `docs/design/inbox-autonomy-optimizer.md` and `docs/design/inbox-autonomy-optimizer.zh-CN.md`.

Out of scope (explicit non-goals for Slice D):

- Modifying existing settings schemas, UI components, SDK types, `episode-store.ts`, daemon HTTP routes, or executor wiring.
- Automatic policy mutation, automatic promotion application, or live provider pricing/quota lookups.

## Proposed design

### Autonomy levels and authority ceiling

`INBOX_AUTONOMY_LEVELS` defines the ordered ladder:

1. `observe`
2. `recommend`
3. `assisted`
4. `autonomous`

Every recommendation sets `grantsAuthority: false` and enforces `nextLevel <= hardCeiling`:

- Promotion advances at most one step per evaluation (`observe -> recommend -> assisted -> autonomous`) and never exceeds `hardCeiling`.
- If `currentLevel > hardCeiling`, the optimizer immediately clamps down to `hardCeiling` (`change: 'lower'`, `rollback: true`, primary reason `hard_ceiling`). If a rollback trigger is also present, it steps down one additional level from the clamped ceiling (floored at `observe`).
- In `selectInboxAutonomyCandidate`, each candidate's ceiling is clamped to `min(authority.hardCeiling, candidate.hardCeiling ?? authority.hardCeiling)`. Candidates that fall outside `authority.allowedWorkspaces`, `authority.allowedModelPoolIds`, `authority.allowedPermissions`, `authority.maxCostPerRun`, or `routineId` are rejected fail-closed with explicit rejection reasons rather than expanded or silently coerced.

### Verified outcomes vs unverified, stale, and dispatch-only samples

Dispatch is never treated as success:

- `outcome: 'dispatched'` is counted in `dispatchOnlyCount` and never counts toward `verifiedSuccessCount`, even if `verification: 'verified'`.
- `verification: 'unverified'` (or any unrecognized runtime `verification` value) on `outcome: 'success'` is counted in `unverifiedSuccessCount` and blocks promotion (`unverified_success`).
- `verification: 'stale'`, a supplied `currentHead` with a missing or mismatched `verifiedHead` (regardless of `verification`), or an explicitly supplied blank `verifiedHead` / `currentHead` is counted in `staleVerificationCount` and blocks promotion (`stale_verification`).
- `outcome: 'unknown'` is a valid neutral outcome: it counts toward `sampleCount` and rate denominators only (diluting the verified success rate) and is neither a verified success, a failure, nor a dispatch.
- A blank `sample.id` has no auditable identity: it cannot count as a verified success, is excluded from `sampleCount` and recent/earlier rate denominators, increments `blankIdSampleCount`, and independently blocks promotion (`missing_sample_id`), while its failure, rollback, human intervention, duplicate-dispatch, retry, conflict, and staleness signals still apply.
- Unrecognized runtime `outcome` values (including a missing `outcome`) fail closed as `'failure'`, so they neither count as verified success nor bypass rollback.
- Omitted `feedback` defaults to `'unknown'`; any present unrecognized runtime `feedback` value fails closed as `'conflict'` and blocks promotion (`conflicting_feedback`).
- `rolledBack` is treated as false only when omitted or strictly `false`; any other runtime value fails closed as rolled back.
- A sample counts as a clean verified success only when it has a non-empty `id`, `outcome === 'success'`, `verification === 'verified'`, non-stale verification, no `rolledBack`, `humanIntervention === 'none'`, `duplicateDispatches === 0`, and `feedback` is neither `'disagree'` nor `'conflict'`.
- Malformed runtime counts (`NaN` or `+Infinity` on `duplicateDispatches` or `attempts`) fail closed rather than collapsing to `0` / `1`, and counter additions saturate at `Number.MAX_SAFE_INTEGER`.

### Sample deduplication and contradiction handling

Samples are matched to the trimmed `routineId` and finite `recordedAt` within `[sampleWindow.startAt, sampleWindow.endAt]`, normalized, sorted deterministically, and deduplicated by canonical payload. A matching-routine sample with a non-finite or non-numeric `recordedAt` fails closed as a failure anchored at `sampleWindow.endAt` rather than being silently dropped.

- Exact replay duplicates collapse to one sample so repeated replay rows cannot inflate `sampleCount` or `verifiedSuccessCount`.
- Distinct records sharing the same `sample.id` are grouped as an ID conflict regardless of which field differs (including a cost-only difference): they count as one distinct sample, cannot contribute to `verifiedSuccessCount`, increment `conflictCount`, and preserve all negative signals (`failure`, `rolledBack`, `humanIntervention`, `duplicateDispatches`, `attempts`, and the group's maximum `cost`). Cost alone never alters autonomy level decisions for non-conflicting unique-ID samples.

### Conservative promotion and immediate demotion / rollback

Default thresholds (`DEFAULT_INBOX_AUTONOMY_THRESHOLDS`):

- `minSamples: 5` (positive finite values rounded up to an integer `>= 1`; non-positive or non-finite values fall back to default)
- `minVerifiedSuccesses: 4` (positive finite values rounded up to an integer `>= 1`; non-positive or non-finite values fall back to default)
- `minSuccessRate: 0.8` (sanitized to exact `(0, 1]`; non-positive or non-finite values fall back to default)
- `recentWindowMs: 7 * 24 * 60 * 60 * 1000` (sanitized to `>= 0`)
- `maxRecentNegativeSamples: 0` (sanitized to integer `>= 0`)

Decision rules:

- **Immediate demotion / rollback triggers**: Any sample in `sampleWindow` with `outcome === 'failure'` (verified or unverified, including malformed or missing runtime `outcome` values mapped fail-closed to `'failure'`), `rolledBack` true (including malformed non-`false` runtime values), `humanIntervention === 'takeover' | 'correction'` (or unrecognized non-`'none'` runtime values), or `duplicateDispatches > 0` steps down one level from `min(currentLevel, hardCeiling)` and sets `rollback: true`. When `currentLevel` is already `observe`, `nextLevel` remains `observe` (`change: 'hold'`) while `rollback` is still set to `true`.
- **Promotion blockers (hold at clamped level)**: Promotion is blocked if any of the following holds:
  - `sampleCount < minSamples` or `verifiedSuccessCount < minVerifiedSuccesses` (`insufficient_samples`)
  - Exact verified success ratio `< minSuccessRate` (`low_success_rate`; rate metrics are exact unrounded ratios so decisions match the reported values, while `confidence` remains rounded to 4 decimal places)
  - `dispatchOnlyCount > 0` (`dispatch_not_verified`), `staleVerificationCount > 0` (`stale_verification`), `blankIdSampleCount > 0` (`missing_sample_id`), or `unverifiedSuccessCount > 0` (`unverified_success`)
  - `conflictCount > 0` (`conflicting_feedback`, triggered by `feedback: 'conflict'`, mixed `agree` + `disagree`, or contradictory duplicate `sample.id`) or `disagreementCount > 0` (`negative_feedback`)
  - `retryCount > 0` (`multiple_attempts`)
  - `hasRecentDegradation` (`recent_degradation`): `recentNegativeCount > maxRecentNegativeSamples`, or an earlier verified baseline followed by an exact drop where `recentSuccess / recentSamples < minSuccessRate` and `recentSuccess * earlierSamples < earlierSuccess * recentSamples`.
- **Confidence**: `0` when `sampleCount === 0`, otherwise `round(min(1, sampleCount / minSamples) * (verifiedSuccessCount / sampleCount))` in `[0, 1]`.

### Quality-first candidate selection and cost tie-breaking

Inside `optimizeInboxAutonomy`, cost is recorded in `metrics.totalCost` (`0` when no sample reports a known cost) and `metrics.averageCost` (`null` when no sample reports a known cost; otherwise the mean of per-group maximum known costs, where each `sample.id` group contributes its maximum cost), and never alters `nextLevel`, `change`, or `rollback` for non-conflicting samples.

In `selectInboxAutonomyCandidate`, eligible candidates are ranked by a strict lexicographical total order:

1. **Quality first** (strictly dominates cost):
   - `rollback === false` over `rollback === true`
   - Fewer severe defects (`failureCount + rollbackCount + humanInterventionCount + duplicateDispatchCount`)
   - Absence of `recent_degradation` and lower `recentNegativeCount`
   - Sufficient verified evidence (not blocked by `insufficient_samples`) and meeting rate threshold (not blocked by `low_success_rate`) before raw rate
   - Higher exact verified success ratio (`verifiedSuccessCount / sampleCount`, compared via `BigInt` cross-multiplication)
   - Fewer `conflictCount`, `disagreementCount`, unverified/stale/dispatch samples, and `retryCount`
   - Higher exact `confidence` and higher authorized `nextLevel`
2. **Cost tie-breaker only**: Consulted only when two candidates are equal across every quality dimension above, comparing exact unrounded `effectiveCost` (exact decimal mean of per-group maximum observed costs when samples report cost, otherwise exact `estimatedCostPerRun`, lower wins) via decimal rational arithmetic so differences below 6 decimal places and beyond double precision are preserved (`metrics.totalCost` and `metrics.averageCost` remain 6-decimal display metrics). Unknown cost (`null`) never masquerades as `0` and ranks after known finite costs. `costTieBreakApplied: true` and `selectionReason: 'cost_tie_breaker'` are reported whenever cost decides between an equal-quality winner and runner-up, including a known cost beating an unknown cost.
3. **Deterministic fallback**: Code-unit ordering of `candidateId` (`selectionReason: 'deterministic_tie_breaker'`) when the winner and runner-up tie on quality and exact cost (or both have unknown cost).

Candidate rejection and dedupe follow the same normalization as evaluation: control `routineId`, sample `routineId`, candidate `routineId`, `candidateId`, workspace/model-pool ids, and permissions are trimmed consistently; omitted/blank `workspaceId`/`modelPoolId` and omitted/empty `permissions` are equivalent; omitted `hardCeiling` defaults to the effective authority ceiling; non-record candidates are each rejected individually as `invalid_candidate`; and non-finite-timestamp samples are normalized identically before dedupe. Candidates without any known cost telemetry under an explicit `maxCostPerRun` are rejected with `cost_unknown`, while known costs above budget use `budget_exceeded`.

### Determinism, replayability, and fingerprint

- No `Date.now()`, `Math.random()`, `process.env`, locale-dependent collation, filesystem access, or network calls. When `now` is omitted, `sampleWindow.endAt` is used. Control `routineId` is trimmed and persisted as the normalized `routineId` in outputs and fingerprints.
- Canonical JSON serializes whitelisted fields with keys in code-unit order, normalizes `-0` to `0`, omits `undefined` properties, and ignores unknown or prototype-pollution keys (such as own `"__proto__"` properties on parsed JSON inputs).
- `fingerprint` is a versioned SHA-256 hex digest over normalized inputs, thresholds, sorted deduplicated in-window samples (or candidate evaluations + canonical authority bounds), and outputs. Input permutation, out-of-window samples, foreign-routine samples, and identical replay duplicates do not change the result or `fingerprint`.

## Constraints, risks, and limitations

- **Caller-owned window reset**: Any severe rollback trigger inside `sampleWindow` keeps firing `rollback: true` until the caller advances `sampleWindow.startAt` past the resolved incident epoch.
- **Per-run budget semantics**: `authority.maxCostPerRun` validates both `estimatedCostPerRun` (if supplied) and exact unrounded per-group observed costs via decimal rational arithmetic (preventing both 6-digit rounding bypasses and binary floating-point false rejections such as `(0.1 + 0.2) / 2` vs `0.15`), and fails closed when cost is unknown or invalid (`NaN`, `Infinity`, `< 0`). A candidate with no known cost telemetry at all under an explicit budget is rejected as `cost_unknown`; known costs above the budget are rejected as `budget_exceeded`. If only a subset of samples reports cost, `averageCost` averages the per-group maximum known costs rather than rejecting missing telemetry on individual runs.
- **No live integration in Slice D**: Connecting episode-store readers, settings persistence, daemon HTTP routes, and executor gating belongs to follow-up slices.

## Validation plan

- Unit tests in `packages/serve/src/inbox/autonomy-optimizer.test.ts`, `packages/serve/src/inbox/autonomy-optimizer.adversarial.test.ts`, and `packages/serve/src/inbox/autonomy-optimizer.review.test.ts` covering all 7 hard contracts plus adversarial edge cases: level ladder, hard ceiling clamping, authority boundary rejection, verified vs dispatch/unverified/stale/head-mismatch/invalid-enum and malformed runtime outcome/feedback/rolledBack fail-closed discrimination, blank-ID exclusion and blocking, non-finite timestamp fail-closed handling, conservative promotion blockers, exact rate/degradation/budget and beyond-double rational cost tie-break precision, immediate demotion and `observe`-floor `rollback` flagging, replay deduplication, cost-only ID conflicts, and folded large-group aggregation, quality-first vs cost-tie-breaker selection and order-invariant rejection fingerprints, padded `routineId` normalization, representation-equivalent candidate dedupe and non-record rejection, prototype-pollution and extreme-value resilience, determinism without `Date.now()`, and fail-closed control parameter validation.
- Build and typecheck for `@qwen-code/serve`, plus Prettier, Oxlint, ESLint, test file size check, and `git diff --check`.

## Acceptance criteria

1. `optimizeInboxAutonomy` and `selectInboxAutonomyCandidate` are pure functions with zero IO, zero network calls, and zero modifications to existing settings, UI, SDK, or `episode-store.ts`.
2. `nextLevel` never exceeds `hardCeiling`, `grantsAuthority` is always `false`, and unauthorized workspaces/model pools/permissions/budgets are rejected fail-closed.
3. `dispatched`, `unverified`, and `stale` (including head mismatch or missing `verifiedHead` regardless of `verification`) never count as verified success and never trigger promotion; malformed runtime `outcome` / `feedback` / `rolledBack` values fail closed conservatively.
4. Insufficient samples, conflicting/negative feedback, retries, recent degradation, and blank-ID samples block promotion; failures, rollbacks, human intervention, and duplicate dispatches immediately demote or flag `rollback: true` (including at `observe`), while blank-ID failures still trigger rollback.
5. Cost breaks ties only between equal-quality candidates using exact unrounded decimal comparison (including known-cost precedence over unknown cost) and never selects a lower-quality candidate over a higher-quality one.
6. Replaying permuted inputs or duplicate rows produces identical outputs and `fingerprint`.
