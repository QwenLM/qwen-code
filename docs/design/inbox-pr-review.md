# Offline Inbox PR review

[English](inbox-pr-review.md) | [简体中文](inbox-pr-review.zh-CN.md)

## Boundary

The scheduler and Docker lease exist independently. `createGitHubPrExecutor` runs only `review` in a fresh private session, never `verify-pr`, host execution or publication. Require a unique repository mapping, trusted active workspace generation, matching origin, pinned head and confirmed Flash model. Record the session before dispatch and recheck policy across asynchronous steps.

A policy revision can replace the generation wrapper during restart. Dispatch, receipt ownership and evidence reads must keep checking live authorization but pin the generation ID, open guard, runtime and bridge, not wrapper identity. Bound the review turn, failed-spawn teardown, cancellation wait and session close with finite deadlines so stalled agents cannot hold the lease. Read the configured origin URL directly so `url.<base>.insteadOf` rewrites cannot pass the origin gate.

## Evidence and acceptance

Bind output to one prompt ID. Neither `end_turn` nor a partial stream proves success. The lease supplies its pinned base, head, zero-context patch and raw-byte `patchSha256` to `verifyAction`; the caller must use `checkReview` there and echo the pinned patch hash. Require a single strict JSON report, consistent verdict and findings on changed head lines. Preserve the original text and its SHA-256. Test rejection, cancellation, budget errors and disposal with local fixtures. Live PR rechecks and wiring belong to the caller; no daemon, route or UI changes.
