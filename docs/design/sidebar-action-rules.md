# Current-daemon sidebar action rules (S1 + S4)

[English](sidebar-action-rules.md) | [简体中文](sidebar-action-rules.zh-CN.md)

## Problem and scope

A session badge or the highest-priority Inbox event cannot enumerate all work: one session can own several PRs and several workspaces can mention the same PR. The rules layer adds `client/components/sidebar/session-action-queue.ts` and its test in Web Shell; sibling design documents cover the [catalog](sidebar-action-catalog.md) and [view](sidebar-action-view.md) layers shipped alongside it. The caller supplies one daemon's reconciled session summaries, including children. Pagination, storage, subscriptions, dispatch and rendering remain outside this layer.

## Contract and decisions

`buildSessionActionQueue(sessions, context)` returns a flat list. A session-only item and each distinct PR item retain their own `state` and `reasons`. Count unique `getSessionIdentity(session)` values after filtering, not items. Archived sessions do not participate.

- Use `normalizePrUrlKey` for grouping and context maps. For fixing or human intervention prefer the matching watch session and workspace. Otherwise prefer a fix binding, then delivery bindings, legacy bindings and finally review-only references; ties keep input order. Decide activity independently of ownership. A merged or closed observation vetoes stale open copies. Reopening requires refreshing those copies.
- `headByPr` overrides the most recently observed activity head when provided. Never carry failures across heads. CI has no independent SHA: require a valid activity head. Use PR attention and suggestion rules for conflicts, failing checks, verification failures or findings, substantive change requests, fresh threads and new comments. Ignore noise, known `viewerLogin`, and rendered verification report comments. Detect unhandled comments via `isNewComment(sessionId, pr)` when provided, falling back to `newCommentIds.get(prKey) === comment.id`; when both are absent, no comment is treated as new. The sidebar view wires `isNewComment` from `derivePrAttention` and omits `viewerLogin`/`headByPr` per the view contract (no extra GitHub requests). No baseline writes or wall-clock expiry here.
- Supply `watchIndex` only from a loaded, healthy context. Use the same per-PR summary as `sessionWatchStatus`. Only matching-head fixing evidence allows `processing`; running a prompt, owning a fix binding or watching is insufficient. Human intervention and uncovered work stay `actionable`. With no work, pending checks, review requirements or running verification yield `waiting`. Quiet PRs disappear.
- Permission and question requests are live. Turn failures use the Inbox error fingerprint and optional `inboxAcks`; acknowledging an event does not resolve a PR blocker. Input coverage and freshness limit results; there is no inference from message text or tool errors.

## Acceptance

In `packages/web-shell` run `npm test -- session-action-queue.test.ts`. Check duplicate URLs, independent owners and heads, multiple reasons and PRs, stale or acknowledged signals, noise, and the difference between running and fixing. Integration must separately verify data coverage and navigation.
