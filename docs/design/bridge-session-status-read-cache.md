# Daemon session status read cache

[English](./bridge-session-status-read-cache.md) | [简体中文](./bridge-session-status-read-cache.zh-CN.md)

## Motivation and scope

In a 4.5-hour trace, 30 of 234 context requests hit the 10 s deadline. Context polling took 374.7 s in aggregate. Sources and stats had P95 latencies of 1,181 ms and 156 ms respectively. Only stats already coalesced reads. W4 replaces that cache rather than layering another one over it. Parameterized context usage, session lists, CLI agents and HTTP response formats are unchanged.

## Lifetime and consistency

Each bridge keeps a weak map keyed by the live session event bus, not a reusable ID. Each kind has one slot with an optional snapshot and one shared RPC. Freshness starts at successful completion: 2 s for context and stats, 5 s for sources. The bridge clones the raw result on storage and separately for every caller. Workflow redaction remains a per-request route decision.

Expiry keeps the slot for a possible fallback. Invalidation removes it entirely. A read begun before a write may finish for its original caller, but cannot refill or join the replacement slot. Mutations invalidate before dispatch and again on settlement so reads racing the write cannot supply a subsequent read. Event invalidation runs before summary projection.

| Trigger                                                                                           | Invalidate                                                                |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Model, approval, config (including workflow), language, cwd, generated UI and runtime MCP changes | Context                                                                   |
| Reload, model provider, skills, extensions and workspace configuration changes                    | Context on affected channels, including sibling fan-out                   |
| Source upsert, removal or change notification                                                     | Sources                                                                   |
| Usage update, live transcript and recorded model usage                                            | Stats                                                                     |
| Prompt start and settlement, cancellation, rewind and message deletion                            | Context and stats                                                         |
| Active-work heartbeat reporting no holds                                                          | Stats; context on a hold release or the session's first recorded hold set |
| Session close, channel exit and shutdown                                                          | All slots                                                                 |

A cadence heartbeat repeats the hold-less branch for every idle session, so invalidating context there would discard a warm snapshot every 15 s and leave a wedged child with nothing to fall back on. A hold release changes the context payload, and the first hold set the daemon records for a session establishes its baseline once; every steady idle report after that leaves context alone. A conditional-close probe adopts a hold set too, so a probe answered before the first heartbeat can pre-empt that baseline — a narrow timing the 30 s staleness ceiling still bounds. A refused kill likewise keeps its snapshots: the child kept the session, so the last clean read is still current, and the closing bypass already covers the window while a close is in flight. Sibling shards are invalidated only for commands the fan-out actually forwards, using the fan-out's own predicate, so a command that reaches no sibling cannot force untouched channels to re-poll.

## Failure policy and limits

Only a bridge timeout or typed session-busy error can use a snapshot at most 30 s old at failure time. The control plane's daemon-owned work predicate must report work on the same child: a dispatched or queued prompt, a goal turn, a background turn, a side request, an agent notification, an MCP app call, or a parked deferred-restore question. These are daemon-side facts, so the predicate never asks the child that is failing to answer; the child's own hold report is deliberately not consulted, and neither is the health surface's "unknown reads as busy" term — a child that negotiated reporting and then went silent must fail closed, not arm its own fallback. Re-deriving a narrower prompt-flag set in the cache would miss the side work that loads the same pipe. The bridge checks session and channel identity, shutdown, closing, transport, quarantine, workspace fences and the daemon's trusted-owner callback. Source reads also check binding and client identity before lookup. Unsafe reads bypass the cache; non-transient errors are not masked. Fallback logs once per flight and never refreshes the timestamp. A new turn needs its own successful context and stats reads before either can fall back.

Timeout fallback does not shorten the deadline. Out-of-band changes without notifications can remain invisible until refresh. Memory scales with live sessions and payload sizes; there are no per-slot timers or persistent copies.

**The read deadline is the configurable handshake deadline.** A read that fails by _timing out_ waits `initTimeoutMs`, and the snapshot's age at failure includes that whole wait. Raising `--initialize-timeout-ms` above `SESSION_STATUS_STALE_MAX_AGE_MS` therefore makes the timeout fallback unreachable by arithmetic: the read still coalesces and still fails closed at its own deadline, but no snapshot is young enough to serve. This is deliberate — the 30 s staleness bound is not extended to match a longer deadline. The classifier also accepts a typed session-busy error, which is raised without waiting out the deadline and so would escape this arithmetic; no cached read produces one today, because every busy refusal lives on a control path, so the timeout branch is the only fallback a status read can currently reach. Operators who raise that timeout keep the RPC reduction and lose only the timeout fallback.

## Acceptance and verification

- Concurrent reads issue one RPC per kind; repeats inside TTL issue none. Mutating one result leaves the next intact.
- Freeze time across writes and notifications. Check the new value immediately, including when an older RPC completes late.
- Compare 20 requests per kind in bursts and serially. Warm during a prompt, expire all TTLs, then block the child for 11 s with a 10 s deadline. Count HTTP failures and RPCs. Check separately that invalidation, idle timeouts, quarantine, trust refusal and teardown prevent stale reads.
- Arm the fallback with side work that owns no prompt flag: hold a mod-row request open, expire the snapshot, stop the child answering, and poll over real HTTP. Repeat with no side work in flight and require every poll to fail closed on both the old and the new build.
