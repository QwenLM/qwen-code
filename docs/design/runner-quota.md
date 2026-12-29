# R7.3: Runner REST budget

[English](runner-quota.md) | [简体中文](runner-quota.zh-CN.md)

## Problem and scope

In an earlier batch, shared Core exhaustion (403, remaining 0) left 90 jobs done and 10 queued. The remaining jobs required manual intervention. Independent retries ignore response headers. A denied JIT followed by failed reconciliation can leave an uncertain identity forever. This change covers one process and pool, not other consumers of the credential, production CI, Gateway schema or R9 UI.

## Decisions

- Q1–Q2: `manager.mjs` reads `gh api --include` on each request, including failures and individual list pages. No quota probes. Only numeric diagnostics leave the response parser, never raw headers, stderr, bodies or JIT data. Honor the later of numeric or HTTP-date Retry-After and an exhausted window's reset, with jittered fallback for 429 or explicit rate-limit markers (including abuse detection) on any status; implausible deadlines above two hours use the fallback. Ignore responses to requests started before a window expired; fresh responses still honor Retry-After even if their reset header is stale. Multi-slot pools stagger wakes after a shared reset by up to 5 s; a single slot wakes at the reset time. A permission 403 alone uses ordinary retry. Gate requests immediately; only the slot retry loop sleeps in interruptible slices.
- Q3: Share only an in-flight complete list within a manager. Detach it at mutation boundaries and on settlement. Require total_count on every page, consistent counts, unique IDs and a bounded page count; recheck lock ownership between pages and retain only the fields needed for reconciliation. Reject malformed or incomplete scans before acting. Keep identity, offline and ownership checks. External changes remain possible; GitHub can refuse deletion.
- Q4–Q5: Reserve two calls per slot (list and delete) ahead of provisioning and health probes. This is best effort: pagination, in-flight traffic and other clients can exhaust it. At zero retain cleanup anchors, not a sleeping API client. Drop unsent JIT intents; mark definitively rejected JIT intents as rejected and keep them only as cleanup anchors until reconciliation succeeds, so a failed cleanup can retry without stranding a missing registration. Ambiguous transport results remain uncertain. If filesystem failures prevent persisting the rejected marker, the manager remembers that identity in-process (shared across fleet manager replacements); after a restart the unmarked preflight still fails closed for manual reconciliation. `fleet.mjs` carries the budget across manager replacements; reports, lease expiration and drain deadlines do not wait for reset. No new runtime file or dependency.

## Acceptance and open item

Run `node --test scripts/ci/ephemeral-runner/{manager,fleet}.test.mjs` with isolated commands and virtual time. Require no early retries, no stale deletion, cleanup before replenishment, automatic recovery, shutdown during cooldown and no secret output. Q6 completed 100/100 jobs on 100 distinct runner IDs in one attempt without manual restart. The largest gap between consecutive job starts was 25 s. The manager issued 137 REST calls and cleanup left no registrations, containers or networks. No live throttling occurred. Only the isolated clock test verified automatic recovery at 515 s; do not induce exhaustion to repeat it.
