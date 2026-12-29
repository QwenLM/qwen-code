# Stack layer diff in PR detail (A6)

[English](stack-layer-diff.md) | [简体中文](stack-layer-diff.zh-CN.md)

## Gap and scope

PR detail lists changed files, sometimes truncated. A stack position or non-default base alone cannot identify the preceding PR. Add links in `GitHubPrDetailViewContent` without replacing that list, adding requests, or changing the daemon, managed adapter or A2 protocol.

## Decisions

- Reuse the workspace session page in `github-prs-session-links-daemon` through `GitHubPrsDialog` and its content. Managed receives no daemon data. Missing sessions (including pagination) are not evidence of independence.
- `PrDiffLinks` builds the full `/files` link from validated HTTPS PR identity. Require unique open deliveries in the same workspace and repository (`create` or `worktree`, excluding review/verify). The selected PR’s A2 `dependsOnPrs` names one upstream by canonical HTTPS URL and number, even within one session or when both target main. Never substitute another delivery, session creation base or branch guess for an invalid explicit edge. Only without explicit metadata retain the existing unique branch/worktree path. Suppress ambiguous or retargeted edges.
- Compare upstream to selected downstream with three dots. Full 40-digit head SHAs pin an observed snapshot; PR head refs follow pushes even from forks. Mark conflicting head observations or a different recorded creation base as potentially stale, not proof of ancestry. Missing evidence must not imply freshness. Both comparisons show changes from the merge base to the downstream head. Even two full SHAs do not prove ancestry. Label these as upstream/downstream comparisons that may include other changes, without probing the network or recommending a rebase.

## Acceptance and follow-up

Exercise identity, ambiguity, missing and conflicting SHA evidence, mobile wrapping, keyboard links, managed isolation and file-list regressions. Verify desktop and phone views with isolated fixtures. Verify A2 #23009 (`1a949100e6d15`) with multiple PRs, both targeting main, invalid references and role-only exclusions. A `dependsOnPrsUpdatedAt` timestamp without a dependency records an explicit clear: do not restore Compare from matching branches.
