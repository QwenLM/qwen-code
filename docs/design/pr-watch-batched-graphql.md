# Batch daemon PR watch observations

[English](pr-watch-batched-graphql.md) | [简体中文](pr-watch-batched-graphql.zh-CN.md)

Implemented in W3 for the daemon PR watch. This is a different surface from #16692, which tracks the GitHub channel's CI re-check leg and explicitly excludes the PR state read and the comment watch — the two legs batched here. The channel CI leg and slim listings stay untouched.

## Motivation

One workspace sweep can start 30 `gh pr view` processes plus 30 comment queries. Even serial requests repeatedly pay startup and network costs. The goal is fewer launches, not lower peak RSS per child.

## Scheduling and trust

After the watch-file precheck and host allowlist, rotate by `sweepStart`, skip duplicates, cooldowns and throttled scopes, and take up to 20 same-repository targets within the remaining 30-target window. Reserve dispatched slots even on rate limits; advance the offset by consumed results, counting repeated throttling once. Accept transfers with matching host and number under the original binding. Reject mismatches before comments or writes. Keep the lock, stale-view guard, transitions and storage format.

Batch within one workspace environment. Callers must allowlist hosts and provide a private working directory. The untrusted primary uses the daemon environment. Group by canonical endpoint including non-default port, case-insensitive owner and repository. Use `GH_HOST` for ports and `--hostname` otherwise. Keep tracked, cancellable `gh` execution and check generation and deadline before dispatch, including continuation and fallback calls. Custom single-view providers stay serial unless a batch provider is supplied.

## Queries and failures

- Use numeric PR aliases and variables for repository and cursors. Fetch `commits(last: 1)` and 100 contexts per PR per page. Project workflow names and use the single-view reducer, never aggregate `rollup.state`: cancellation alone is not failure. Continue unfinished aliases together. On head mismatch, missing pagination data, repeated cursor or more than 10 pages, discard the incomplete result and retry that PR individually.
- Query comments, threads and approvers separately for accepted open PRs, at most 15 per request within each view chunk. This bounds nested connections well below 500,000 nodes and preserves views when comments fail. Keep existing comment windows and parser. Each batch call has a 20-second timeout and the existing 16 MiB output limit.
- Read partial stdout even on exit 1. Missing PRs or repositories enter terminal cooldown (6 hours); generic permission denials remain transient without immediate retries. Isolate alias errors and retain complete siblings. Rate limits stop further calls for that host and credential scope this tick, including retries and comments. Missing CLI stops retries within the helper. Schema or transport failures use the existing single-PR path, also used for HTTP and singletons. After a batch timeout, another timeout stops retries in that chunk.

## Validation and acceptance

Test grouping, pagination, rollup parity, partial failure, fallback, throttling, cancellation, generation retirement, rotation and identity checks. Compare persisted state with serial providers using a real executable stub. With one page, one repository and no errors, 20 views require one launch. With comments, 30 open PRs require five launches: views 20 + 10, comments 15 + 5 + 10. Extra pages and fallback cost additional calls. No migration or configuration change is required.
