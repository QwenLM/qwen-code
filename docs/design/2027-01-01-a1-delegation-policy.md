# A1: Bind managed delegation to the originating Turn

[English](2027-01-01-a1-delegation-policy.md) | [简体中文](2027-01-01-a1-delegation-policy.zh-CN.md)

## Boundary

The [cross-Workspace dispatch](2026-12-29-managed-cross-workspace-delegation.md) used the latest Session mode, and creation does not copy permission rules. A delayed request could gain authority. A1 changes admission only, not the wire format, schema, live policy changes after admission, or D9 directory selection. Same-Workspace dispatch remains refused.

## Decision

Read the ledger first. On a miss, resolve the immutable launch prompt in its tenant and Session. For an accepted or blocked child-outcome notification trace the successful ledger cause back to the original prompt; missing proof is not current authority. Check destination access before disclosing policy errors. Compare the frozen selection to the current one, refuse Plan sources and rules we cannot reproduce, and apply `DelegatedApprovalMode.of` in `SessionDelegationService`.

Carry the decision in `DelegationOrigin`. In the admission transaction lock the source, recompute the shared matrix with the resolved creation mode or fixed continuation mode, recheck eligibility, people, destination grants and policy including revision, then verify the actual target Turn before recording the answer. Like ordinary Turn submissions, follow-ups lock the tenant throttle row first, even if the cap has been lifted. They then lock the two Sessions in ID order. A mismatch rolls back admission; the ordinary refusal ledger competes with stop and success. A2 must pass the bound origin alongside the worktree plan, never hold SQL locks during Git preflight, and separately validate checkout identity. Rule transfer remains out of scope.

For delegated creation only, lock the selected Workspace, then lock the tenant's source Session `FOR UPDATE` before looking up the creation receipt. This serializes competing inserts for the same delegation without changing receipt replay or moving policy checks ahead of replay.

A newly created target follows the destination's ordinary session visibility, including private team Sessions (`owner_only`). Creation admission permits that new private target; follow-ups still require a public Session.

## Acceptance

The H2 and MySQL 8.4 dispatch and follow-up suites verify that mode changes including round trips, rules, revocation and stale decisions leave no target work. Recorded refusals and successes replay unchanged. MySQL also checks that a concurrent ordinary Turn can finish and a busy follow-up can retry without a deadlock. Preserve imported project defaults, root replay, result notifications, and stop races. Run `HostedSessionDelegationIT` for the real bridge.
