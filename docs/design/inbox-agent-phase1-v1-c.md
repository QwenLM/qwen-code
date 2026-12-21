# Inbox Agent phase one: PR evidence (V1-C)

[English](inbox-agent-phase1-v1-c.md) | [简体中文](inbox-agent-phase1-v1-c.zh-CN.md)

## Gap and scope

[S6](inbox-agent-phase1-s6.md) needs synchronous evidence, not a summary or a receipt. V1-C supplies a local daemon adapter, not routes, scheduling or admission. Correlate GitHub.com developer PRs including ready and merged notifications. Only `pr_attention` on an open, non-draft PR can supply execution evidence. Missing, ambiguous or evicted evidence means wait, never success.

## Wiring and validity

`events.ts` and `collector.ts` keep an in-memory binding to the actual observation, runtime and event version. No URL is added to persistence or HTTP. After restart wait for re-observation. `createInboxPrEvidence({registry,inbox,store,service})` in `serve/inbox/pr-evidence.ts` exposes local `source(event)` for S3 and `fact(event)` for preview. Match the exact URL hash, number, provenance and all observed signals; never parse summaries. Preview grants no session authority.

Await `refresh(c)` before decide, execute and turn reconciliation. Pass `snapshot`, `result`, `targetCurrent` to S6. Receipt recovery and archive audit do not require GitHub. Call `invalidate(workspaceId?)` on removal, pause or shutdown. No autonomous polling. `refresh` returns false when unavailable. Use `resolvePr: evidence.source`, `preview: evidence.fact`, and an async wrapper that awaits `evidence.refresh(c)` (receipt comes from the store). Check `snapshot(c)` for availability. Cache for 30 seconds per stage, at most 4 concurrent refreshes and 60 reads per 5 minutes per instance; each PR and stage (plan, admit or result by turn) waits 5 minutes between requests even on failure. At most 1024 worktrees and 1024 sidecars, 1 MiB prompt ledger. Synchronous checks cost scales with local files. Validate S4 ownership and guard changes to live sessions, sidecars, clone watches, cron, settings and generation. Filesystem stamps are local invalidation witnesses, not distributed locks. Unknown sources or oversized scans block.

## Remote evidence and acceptance

Only after exact completed prompt ledger evidence (explicit matching terminal `turnId`, never inferred from `promptId`) may a new request supply a result. Require all current refs, matching head and last commit, explicit checks, mergeability, review decision and complete thread IDs. Reject partial GraphQL pages (>100 contexts or threads), errors and unknowns. Bound and coalesce reads; refresh again before admission. Remote changes after a sample remain possible. Verify with temporary repositories, controlled `gh`, real ledger and case storage, invalidation races and zero network on preview. Integrated daemon and restricted execution verification remain with V1-A/B.
