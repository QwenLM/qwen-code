# Web Shell: single session dependency (A1)

[English](web-shell-stack-a1.md) | [简体中文](web-shell-stack-a1.zh-CN.md)

## Problem and scope

An explicit dependency identifies a session but loses its PR blockers. A creation SHA also survives a successful rebase. Neither a dependency nor this snapshot proves current Git ancestry. Keep PR ref and Git branch precedence. PR-level selection (A2), multiple upstream aggregation (A4) and daemon changes are out of scope.

## Decision

For one declared upstream in the same workspace (after deduplicating IDs and dropping self), attach its sole delivery binding. For explicit-dependency binding, ignore review sources and review/verify roles; legacy bindings without state stay active. Baseline PR/Git edge rules are unchanged (role-aware selection there belongs to A2). Count delivery bindings before filtering by repository. Require a valid PR repository normalized without the protocol, accepting only `/files` or `/commits` suffixes, and sharing the repository with every downstream delivery; ignore review-only downstream bindings. Before a downstream delivery PR exists, the workspace is the only boundary: show blockers from the matched delivery without a sync action. A dependency-only blocked panel is headed by the blocker state with dependency-only summary copy, not a sync offer. Ambiguity (multiple or missing declared upstreams) exposes neither PR nor session blockers and must not borrow another PR. Terminal PRs contribute no PR-activity blockers.

Dependency-only edges expose blockers, not branch freshness or retarget actions. For the creation-relative stale signal on branch edges, retain the signal but verify the fetched branch tip matches the observed upstream commit and require a live ancestry check before rebasing onto that verified commit; a failed fetch or tip mismatch stops. A latest delivery binding that publishes a base but has an unrecognized URL stops base resolution instead of reviving an older base. Cycle exclusion traverses every declared same-workspace dependency path. A merged upstream whose downstream PR still targets its branch keeps the rebase-and-retarget flow; a PR on trunk needs no retarget.

## Acceptance

Exercise the pure lifecycle and sync queue with a failing delivery plus review/verify bindings, multiple deliveries, missing siblings, duplicate or self dependency IDs, invalid or malformed URLs, http/https repository spellings, different repositories, terminal PR activity, legacy state and a merged upstream with downstream on `main`. Only the unique eligible delivery contributes PR blockers. Verify a real branch match still offers sync and its prompt stops on included or unverifiable commits.
