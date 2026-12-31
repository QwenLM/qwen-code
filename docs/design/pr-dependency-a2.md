# Explicit dependencies on delivery PRs

[English](pr-dependency-a2.md) | [简体中文](pr-dependency-a2.zh-CN.md)

## Problem and scope

`dependsOnSessionIds` cannot identify either PR when a session has several. Keep those edges and branch inference independent. No body discovery, lifecycle decisions, status aggregation, Compare UI or new daemon endpoint.

## Contract and flow

`SessionPr`, `SessionPrInfo` and `DaemonSessionPrInfo` carry `dependsOnPrs?: readonly { number: number; url: string }[]` on the downstream binding. Use canonical HTTPS pull URLs (host, owner, repository and positive number), case-insensitive identity, no credentials or query. A2 writes one upstream per delivery, not a session-wide default.

`/pr depends <delivery-url> (<upstream-url> [--if-empty] | clear)` updates only an existing create/worktree binding under the core sidecar lock, matching stored bindings by canonical PR identity and canonicalizing the command's input tokens first. The guarded `--if-empty` mode is specified in [A3: PR body dependency candidates](pr-body-dependency.md); manual set and clear semantics stay unchanged. Reject non-HTTPS or non-pull-request routes (for example GitLab/Aone), review/verify, self, ambiguous or missing delivery and unreadable storage. Never create or replace a binding. `/pr` lists edges. Ignore malformed dependency metadata without losing unrelated bindings. Rebinding the same PR preserves its stored spelling when valid and its edge; switching repositories does not inherit either. Dependency writes stamp an independent dependency-update time so a newer set or clear wins split-pair merges without changing binding recency, while an equal-instant tie retains an existing edge. ACP reconciliation and catalog summaries take dependencies from disk, including clears, not from GitHub snapshot recency.

Archive and restore use the same pull URL identity as dependency edits, including stored `/files` and `.diff` variants. The catalog publishes the stronger source even when an upstream has no dependency history. A review or verify role on either copy excludes that binding from ownership.

Web Shell main and split chats forward `depends` to the built-in CLI instead of attempting a metadata rebind. Web Shell `session-stack.ts` indexes eligible PR owners in the same workspace. Only one matching owner contributes a stack edge; no number-only fallback. The graph uses session IDs, so it skips edges with ambiguous endpoint IDs after counting all owners. The existing cycle guard still applies. Partial catalogs may omit edges.

The hosted Managed Java `WebShellSessionPr` record is not extended in this slice. It tolerates and drops the optional field during its round trip, so managed-hosted sessions omit explicit edges until a follow-up updates that twin.

## Acceptance and open questions

Verify isolated CLI set/list/clear, split sidecar moves and bridge merges, multiple PRs, review exclusions, same numbers in different repositories, duplicate owners, reused session IDs across workspaces and legacy edges. No open decisions for this slice.
