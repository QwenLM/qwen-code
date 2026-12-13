# Querying outgoing sub-session tasks

[English](sub-session-query.md) | [简体中文](sub-session-query.zh-CN.md)

## Problem and scope

A session can receive several prompts. A session link alone cannot identify which one finished. Expose the existing task ID from `create_sub_session` and let the caller inspect its own tracked work without sending another prompt. This does not cancel tasks, persist results across restart or change notification delivery.

## Design

Core registers `list_sub_sessions` and `wait_sub_sessions` only with a daemon query callback. With tool search enabled, all three schemas stay out of startup preload, including after `/clear`. Use `tool_search` and `tool_call` for discovery and invocation. The CLI ACP session supplies its identity; the bridge verifies ownership and routes to that runtime's launcher. Never accept a caller selector from the model. List returns metadata only. Wait takes 1–20 distinct `taskIds`, `mode` (`all` by default or `any`) and `timeoutMs` (0–300000, default 30000). Zero reads a snapshot.

Reuse the outgoing records in `create-sub-session.ts`. Cache up to 128 results per launcher, each limited to 8000 UTF-16 code units, separately from Web Shell snapshots. Eviction removes settled rows until the list holds 20, and never touches a running row, a row settling right now, or a row a parked wait still needs; the list therefore settles at max(20, running rows + pinned rows + 1). One wait's serialized JSON body is bounded to 24000 UTF-16 units, or to a smaller configured `truncateToolOutputThreshold`: the tool clamps to that setting itself, because both gates that would otherwise honour it stand down for a marked body. The per-task metadata is measured first, then the remaining room is shared across the results shortest-first, each sized in the form JSON emits it (escaping expands quotes and control characters). A shortened result keeps a tail-heavy head-and-tail split — 1/5 head, 4/5 tail, the ratio the repo's other model-facing truncators use — so the child's conclusion survives, and is marked `resultTruncated`. Metadata itself is not bounded here, so if it alone fills the budget the results are cut to empty strings. The rows a parked wait pins are selected by the same visibility rule as the snapshot. If only a final status is available (for example after a linked protocol v1 first-turn timeout or result-cache eviction while the task record remains tracked), wait returns `resultUnavailable: true` instead of partial text. Return `unavailable` for unknown, ambiguous or outgoing-evicted IDs; do not disclose other callers' work. Visibility is filtered before matching: person-initiated records (a user's `/send`, marked `byPerson`) are never visible, and an untrusted bridge also hides records outside its bound workspace (linked-daemon records are hidden even inside it); filtered-out IDs read as `unavailable` as well. Lost contact is not success. Listen for changes rather than polling; release listeners on settlement, timeout, cancellation and shutdown. Stopping a wait never stops the child.

## Acceptance

Test new and repeated prompts, caller isolation, invalid inputs, concurrent waits, timeout followed by successful reread, cleanup and bounded output. Verify registration through an isolated daemon with a local model fixture. No open design questions.
