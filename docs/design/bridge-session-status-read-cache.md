# Daemon session status read cache

[English](./bridge-session-status-read-cache.md) | [简体中文](./bridge-session-status-read-cache.zh-CN.md)

## Motivation and scope

In a 4.5-hour trace, 30 of 234 context requests hit the 10 s deadline. Context polling took 374.7 s in aggregate. Sources and stats had P95 latencies of 1,181 ms and 156 ms respectively. Only stats already coalesced reads. W4 replaces that cache rather than layering another one over it. Parameterized context usage, session lists, CLI agents and HTTP response formats are unchanged.

## Lifetime and consistency

Each bridge keeps a weak map keyed by the live session event bus, not a reusable ID. Each kind has one slot with an optional snapshot and one shared RPC. Freshness starts at successful completion: 2 s for context and stats, 5 s for sources. The bridge clones the raw result on storage and separately for every caller. Workflow redaction remains a per-request route decision.

Expiry keeps the slot for a possible fallback. Invalidation removes it entirely. A read begun before a write may finish for its original caller, but cannot refill or join the replacement slot. Mutations invalidate before dispatch and again on settlement so reads racing the write cannot supply a subsequent read. Event invalidation runs before summary projection.

| Trigger                                                                                           | Invalidate                                                |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Model, approval, config (including workflow), language, cwd, generated UI and runtime MCP changes | Context                                                   |
| Reload, model provider, skills, extensions and workspace configuration changes                    | Context on affected channels, including sibling fan-out   |
| Source upsert, removal or change notification                                                     | Sources                                                   |
| Usage update, live transcript and recorded model usage                                            | Stats                                                     |
| Prompt start and settlement, cancellation, rewind and message deletion                            | Context and stats                                         |
| Active-work heartbeat reporting no holds                                                          | Stats; context only when the session previously held work |
| Session close, channel exit and shutdown                                                          | All slots                                                 |

A cadence heartbeat repeats the hold-less branch for every idle session, so invalidating context there would discard a warm snapshot every 15 s and leave a wedged child with nothing to fall back on. Only a hold release changes the context payload. A refused kill likewise keeps its snapshots: the child kept the session, so the last clean read is still current, and the closing bypass already covers the window while a close is in flight. Sibling shards are invalidated only for commands the fan-out actually forwards, using the fan-out's own predicate, so a command that reaches no sibling cannot force untouched channels to re-poll.

## Failure policy and limits

Only a bridge timeout or typed session-busy error can use a snapshot at most 30 s old at failure time. A prompt must be active on the same child. The bridge checks session and channel identity, shutdown, closing, transport, quarantine, workspace fences and the daemon's trusted-owner callback. Source reads also check binding and client identity before lookup. Unsafe reads bypass the cache; non-transient errors are not masked. Fallback logs once per flight and never refreshes the timestamp. A new turn needs its own successful context and stats reads before either can fall back.

Timeout fallback does not shorten the deadline. Out-of-band changes without notifications can remain invisible until refresh. Memory scales with live sessions and payload sizes; there are no per-slot timers or persistent copies.

**The read deadline is the configurable handshake deadline.** A read that fails by _timing out_ waits `initTimeoutMs`, and the snapshot's age at failure includes that whole wait. Raising `--initialize-timeout-ms` above `SESSION_STATUS_STALE_MAX_AGE_MS` therefore makes the timeout fallback unreachable by arithmetic: the read still coalesces and still fails closed at its own deadline, but no snapshot is young enough to serve. This is deliberate — the 30 s staleness bound is not extended to match a longer deadline. The scope is the timeout branch only: a typed busy error is raised without waiting out the deadline, so a snapshot younger than 30 s can still cover it under a longer handshake timeout. Operators who raise that timeout keep the RPC reduction and lose only the timeout fallback.

## Acceptance and verification

- Concurrent reads issue one RPC per kind; repeats inside TTL issue none. Mutating one result leaves the next intact.
- Freeze time across writes and notifications. Check the new value immediately, including when an older RPC completes late.
- Compare 20 requests per kind in bursts and serially. Warm during a prompt, expire all TTLs, then block the child for 11 s with a 10 s deadline. Count HTTP failures and RPCs. Check separately that invalidation, idle timeouts, quarantine, trust refusal and teardown prevent stale reads.
