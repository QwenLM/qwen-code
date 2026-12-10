# Session recency ordering

[English](session-recency.md) | [简体中文](session-recency.zh-CN.md)

## Problem and contract

`updatedAt` measures persisted mutations or runtime completion, so restoring a question or writing internal metadata can move an old conversation. Preserve that contract and add optional ISO `recencyAt` plus opt-in `sortBy: recencyAt`. Default API sorting remains unchanged. Web Shell recent views adopt the new capability; older servers retain their previous behavior.

## Ownership and persistence

The core recorder owns recency persistence. Both the unified LlmClient and the legacy ACP send path mark admitted logical turn start after hook, Goal, budget, and cancellation checks. UserQuery, Cron, Goal, Notification and Teammate starts advance it; Retry, ToolResult, Hook, Steer and pending-question restoration do not. A queued input advances only when dispatched as a new UserQuery; steering an existing turn does not. Regeneration that retries the original turn retains its timestamp; edited/resubmitted user input starts a new turn. User answers and permission responses continue the same turn. Completion and ordinary metadata writes never change recency.

Sidecar timestamps use canonical UTC ISO strings with four-digit years (0000–9999). Out-of-range or malformed records are treated as absent: reads fall back to canonical history, and a real new turn repairs the sidecar. If the previous timestamp has no successor in that range, the new turn uses its current time. Ordinary future timestamps are not clamped against the wall clock, preserving monotonicity across clock rollback.

A small versioned per-session JSON sidecar uses the existing atomic-write/no-follow storage pattern beside the transcript. It records only the latest timestamp and turn identity, not execution history. The recorder queues the captured start time on its existing write barrier and checks the writer lease or archive generation before writing, then emits the persisted timestamp to the ACP bridge; live state remains memory-only. Memory-only sessions retain creation time in memory until durable history exists. Sidecars follow archive, unarchive, workspace move and deletion. A new fork initializes its own time rather than inheriting copied history. Rewind retains the last observed new-turn time; the next new request advances it.

Legacy sessions are initialized from the existing canonical last-user-prompt projection, with creation time as the stable fallback and lower bound. This is approximate for historical automatic turns and forks without reliable creation records. The checkpoint is created without overwriting a concurrent new-turn stamp. No migration rewrites historical transcript timestamps. Downgrades may omit the new field; turns executed by old binaries cannot update it until upgraded. Missing or unreadable sidecars degrade to canonical history/creation, never changing file mtime as a recency source. Persistence failures are best-effort and do not claim restart durability.

## API and consumers

SDK and Serve expose `session_recency_sort`, propagate recency through summaries, status and live state, and use the same timestamp plus session identity for sorting and cursors. Catalog reads hydrate recency before sorting. Live/persisted merges retain the later valid recency. Managed execution does not advertise this legacy capability. Web Shell queries, in-memory merge ordering and date groups use recency when selected; explicit question-time/updated-time sorts remain available. Desktop adoption is downstream.

## Validation and acceptance

This change uses the [file-size ratchet's explicit ceiling-review exception](2026-12-03-ts-file-size-ratchet.md#ratchet-discipline) for seven integration owners, reconciled against the merged main: ACP Session (22021 lines), session control plane (18396), config (15017), core client (6915), recorder (5912), session service (7548), and daemon client (11157). Config and daemon client shrank with main, so their pins are lowered accordingly. The standalone storage implementation is already extracted. The remaining additions connect turn admission, private writer/archival ownership, session lifecycle, and capability negotiation to that implementation; splitting those existing owners solely to meet a line count would widen this fix. Each pin is set to the exact measured size with no spare headroom; the global ceiling and other pins stay unchanged.

Follow-up integration (#19762): the merged tree measures session service at 7498 lines, daemon client at 11149, and the Web Shell sidebar at 12126. Following the ratchet discipline that ceilings only go down, this change lowers those three pins to the measured sizes (7548 → 7498, 11157 → 11149, 12129 → 12126), so the exact-size/zero-headroom statement above holds for the current tree as well.

Verify new turns advance monotonically once; recovery, internal retry, steering, tool results and completion do not. Verify cold legacy recovery and maintenance stability, fork and archive/move/delete lifecycle, concurrent initialization, SDK capability and cursor compatibility, Web Shell old-server fallback and live reordering. Run focused core/bridge/Serve/SDK/Web Shell tests, build, typecheck and bundle. The public API probe uses isolated runtime data; fixture results are not real-model or Windows acceptance.
