# Watch and Fix S2: daemon reconciliation

[English](waf-reliability-s2.md) | [简体中文](waf-reliability-s2.zh-CN.md)

## Problem and scope

A saved schedule can outlive its job. A first round can have no gate check. Neither a worktree file nor a cron fire grants authority or proves a successful check. S2 owns health and bounded reconciliation, not registration/persistence (S1), start/leases (S3), SDK/UI (S4), or enabling the central driver.

## Design

- `autofix-pr-watches.ts` projects optional `health` on primary, selected and batch reads, outside the clone cache. Keep `lastCheck`. A stopped PR or ended watch is `completed`; explicit pause is `paused`; current-head human decisions are `needs_human`; a fresh fix is `fixing`. Allow two intervals from preparation for `initializing`, then `stalled` without checks. Old checks are `stalled`; only recent checks with a confirmed job are `watching`. Missing evidence, uncertain time or failed recovery is `degraded`. Reads never repair.
- `run-qwen-serve.ts` starts `autofix-watch-reconciler.ts` on runtime readiness and stops it on drain. `server.ts` passes its projection to the routes. Every minute, read a complete daemon-owned snapshot. Without the adapter, inspect trusted runtimes' durable cron files four at a time using `pr-link-lifecycle.ts` to identify bound jobs. This is read-only: no match does not rule out a session-only or unbound job. Cache evidence by clone and generation for at most two minutes. Only scan clones with candidate records. Resolve only the active trusted owner runtime; require a unique host/repo/PR and exact workspace/session and generation (`watch.task`, not a cron id). Cross-check local state before recovery.
- Only an explicitly authorized, active, open PR with a confirmed missing job and idle owner may restore registration. Never dispatch a fix. Recheck under the shared lease at the adapter's commit point, including cancellation and runtime currency. Serialize sweeps, cap attempts at three per generation per process with exponential delay and respect rate limits. Successful registration does not manufacture a check.

## Risks and integration

The default snapshot also reads S1 intents. A native watch is the registration itself; the shared observer reads it again after restart. Never recreate authorization from missing cron data. Match the active PR binding and generation before projecting `nativeWorkspaceId` and the observer's `observedAt` as `lastCheck`. S3's shared lease takes precedence over stale timestamps. Stopped generations are terminal. Only an injected scheduler with independent evidence of a missing job can use the bounded repair path. Unknown legacy entries cannot be safely restarted.

## Acceptance

Use isolated HOME and loopback ports, no GitHub. Compare bundled listing before/after restart. Exercise dropped jobs, duplicate owners, rate limits, trust changes, cancellation and stop with injected boundaries. Verify single and batch health including cache hits, no duplicate repairs and no resurrection.
