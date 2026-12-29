# Stack dependency satisfaction (A4)

[English](session-stack-dependencies.md) | [简体中文](session-stack-dependencies.zh-CN.md)

## Problem and scope

`session-stack-lifecycle.ts` selects one upstream for synchronization. That selection cannot answer whether every direct prerequisite landed. This independent Web Shell slice adds no UI, daemon field, protocol, branch matching or binding selection. It says nothing about the current PR's mergeability, base freshness or need to retarget.

## Decision

In `packages/web-shell/client/components/sidebar/session-stack-dependencies.ts`, `evaluateStackDependencies` takes one entry per direct edge, including unresolved edges. A1 owns resolution and A2 exact binding. Callers supply scoped candidate PRs, not an entire session catalog. Dropping unresolved edges would falsely indicate success.

Keep each edge and its reason in input order, even for repeated session IDs. Ignore review-only PRs. No delivery candidate means unknown (`missing-pr`); multiple mean unknown (`ambiguous-pr`), even when all are merged. A lone candidate without a state remains unknown (`missing-state`). A unique merged PR satisfies the edge; open or closed without merge blocks it. A known blocker outweighs uncertainty without hiding it. Only a nonempty set of satisfied edges succeeds; no edges yields `undefined`.

## Joining declarations

`assembleStackDependencyEdges(sessions, target)` consumes raw summaries, not the graph (which drops unresolved edges). Pass the complete catalog for one runtime. Match within a known workspace only. If another workspace reuses the same session ID, ignore its candidates and leave that edge's navigation ID empty while retaining local evidence. For each create/worktree delivery, resolve its single A2 reference by HTTPS host, repository and number. Exclude review sources and review/verify roles on both sides. Deduplicate by PR identity; two distinct prerequisites can share an owner. Retain an unowned or ambiguous reference as `upstreamPrRef` with an empty `upstreamSessionId` (no navigation), never a guessed session.

A different delivery in the target session can satisfy a PR reference without creating a session self-loop. Keep its `upstreamPrRef` but leave `upstreamSessionId` empty. A second owner makes the reference ambiguous, even if its snapshot says merged.

A session ID names a relationship, not a requirement that every PR of the parent must land. A unique exact match refines that ID: other deliveries from the same parent do not count unless separately referenced. For example, A owns merged PR 1 and open PR 2. T names A, PR 4 depends on PR 1, and PR 5 has no exact reference. T's declared prerequisites are satisfied, but this is **not** a verdict for PR 5. Considering PR 5 alone with the session ID leaves two candidates (unknown); without the ID there is no declaration. Never copy a session result to each delivery.

A2 writes canonical HTTPS pull URLs on both ends of an exact declaration. A declaration reference is exactly `{ number, url }`. A suffixed reference or an HTTP, uppercase-host, trailing-slash or malformed declaring URL is not a valid A2 declaration; leading-zero PR numbers are not renumbered. Ignore malformed metadata, but retain a valid reference even when its owner is missing. Legacy owner bindings without source provenance remain eligible; only review sources and review/verify roles are excluded. Malformed session dependency fields are ignored as in A1. Stored owner bindings may use equivalent spellings such as HTTP, path casing, `/files` or `.diff`; normalize them before comparing identities. For a session-only edge, follow A1 instead: compare repositories across HTTP and HTTPS, accepting only case-sensitive `/files` and `/commits` path suffixes. A URL usable by the PR command is not necessarily evidence for that edge.

Append remaining distinct non-self `dependsOnSessionIds`, including missing rows. As in A1, count deliveries before comparing repositories; a sole incompatible binding supplies no evidence. Do not infer additional prerequisites from sync branches. A5 can display the resulting evaluation directly. A7 still needs independent conflict and update evidence.

## Verification and follow-up

Run `npm test -- client/components/sidebar/session-stack-dependencies.test.ts` from `packages/web-shell`. Require two merged parents, mixed blocked and unknown evidence, order independence of the aggregate, and ambiguous bindings without arbitrary selection. Also run `npm test -- client/components/sidebar/session-stack-dependency-edges.test.ts` for mixed declarations, multi-PR owners, forks and workspace isolation. No transport change is planned.
