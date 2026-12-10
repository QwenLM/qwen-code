# Session Scanner Progressive Backoff & Background Health Probe

[English](2026-12-09-session-scanner-backoff-probe.md) | [简体中文](2026-12-09-session-scanner-backoff-probe.zh-CN.md)

- **Status:** Implemented (issue #19691, split out of #19601 expected-result 1)
- **Date:** 2026-12-09
- **Related Prior Art:** [Rust Dual-Track Session Directory Scanner](2026-12-03-rust-session-scanner.md) (PR #19011), the empty-output `SIGKILL` circuit breaker (PR #19620), issue #19601 (macOS EDR stall measurements)

## Problem Statement

The native session scanner (`qwen-session-scan`) backs session listing and session recovery through the `scan-catalog` and `scan-project-ids` subcommands. This change wires the transient cooldown / backoff / probe mechanism into those paths (`runSessionScanner`); session content search uses a separate scanner path and is not covered here (see Non-Goals). When the helper fails transiently — it stalls until its own `30 s` timeout, or exits on a signal other than the empty-output `SIGKILL` case — the existing cooldown (PR #19011 / #19372) short-circuits requests to the JavaScript scanner for a fixed `60 s`, but the **first request after each cooldown expiry re-runs the helper on that request's own path**. On a host where the helper is persistently slow, that request blocks for up to the scanner's `30 s` stall budget, and the pattern repeats every minute for the whole life of the daemon.

Measured on a macOS host with enterprise EDR cloud scanning (#19601, `v0.29.7`, a workspace with 724 session transcripts):

- 31 of 185 session-list requests (16.8%) took ≥ 5 s in a 30-minute window, max 11,679 ms, accounting for ~88% of total request time across all daemon routes.
- Across three rotated daemon logs, that one workspace accumulated 2,379 stalls ≥ 5 s (max 22,008 ms, total 27,134.8 s).
- Session recovery averaged 10.1 s (max 15.75 s).

PR #19620 removed the recurring stall for consecutive empty-output `SIGKILL` exits by retiring the helper for the rest of the process. Every other transient failure still retried on the request path, so the stall remained reachable whenever the helper is slow rather than killed outright.

## Goals

1. **Progressive backoff:** grow the wait between retries instead of retrying on a fixed `60 s` cadence forever, so a persistently slow helper is not retried at full cost every minute.
2. **Background health probe:** determine whether the helper is usable again off the request path, with a short budget. A user request during an armed cooldown or an in-flight probe falls back to the JavaScript scanner immediately — it never waits out a probe.

## Non-Goals

- Permanent disablement of a helper that is still worth using. The empty-output `SIGKILL` circuit breaker (PR #19620) already handles helpers that should be retired; this change is about cheap recovery for helpers that are merely slow.
- Changing the per-`(resolvedBinary, subcommand, targetDir)` cooldown scoping, the `256`-entry bound, the `SIGKILL` streak window/threshold, or caller-abort semantics. Those are preserved exactly.
- Session content search (`session-search-scanner.ts`) is **not** wired into this transient state; it still spawns per request with its own inactivity timeout. Extending the mechanism there is follow-up work, so the Problem Statement and PR scope are limited to `scan-catalog` / `scan-project-ids`.

## Design Decisions

### Lazy background probe, not a persistent timer

Recovery is driven by the **first request that arrives after a cooldown expires**, not by a standing timer. That request still falls back to JS immediately (it never runs the helper while a cooldown is armed or a probe is in flight), and as a side effect launches a single detached health probe. Alternatives considered:

- _Persistent per-key timer_: would keep the event loop alive and spawn probes for workspaces nobody is querying, wasting budget on idle directories. Rejected.
- _On-request-path probe (the previous design)_: the triggering request waits out the probe. Even with a short probe budget this couples request latency to helper health. Rejected.

The lazy probe is detached so it never holds the event loop (see below), and at most one probe runs per key at a time (owner-token guard). If no request arrives after expiry, no probe runs — recovery is purely demand-driven.

### Probe shape: `--source-sha256`, 3 s budget, truly detached

The probe runs the helper with `--source-sha256` (a cheap, side-effect-free invocation that exercises spawn + startup without scanning a directory). A healthy exit proves the helper can spawn and run; it does **not** certify a real scan, so the recovery handoff to the request path is single-flight (see Mechanism). The budget is `3 s`, well below the `30 s` scan stall budget.

Detachment is deliberate: `ChildProcess.unref()` alone is not enough. `execFile` creates referenced stdout/stderr pipes, and the built-in `timeout` option installs a _referenced_ timer that holds the loop for the whole budget. The probe therefore unrefs the process handle **and** its stdout/stderr pipes, and bounds the budget with a **manual `unref`'ed timer** that sends `SIGTERM` at `3 s` (the built-in `timeout` option is deliberately not used). Measured on Node 22: a referenced `execFile` child holds the parent ~2000 ms; with handle + stdio unref and a manual unref'ed timer the parent drains in ~5 ms.

### Exponential backoff: 60 s × 2, capped per key

The initial cooldown after `2` consecutive transient failures stays `60 s`. Each **repeat transient failure** — whether a failed background probe or a failed single-flight recovery scan on the request path — doubles the wait (`60 → 120 → 240 → 480 → 600 s`), capped at `10 min`. Growing on the request path as well as the probe is what makes a spawn-fast/scan-slow helper back off instead of stalling once per base cooldown. The bound is **per `(binary, subcommand, targetDir)` key**, not per helper: each key backs off independently, so a daemon querying N workspaces can run up to N probes per interval (bounded by the `256`-entry map).

An **empty-output `SIGKILL` and a probe budget-kill are decoupled from the exponential ladder**: an empty `SIGKILL` is evidence of an external killer (owned by the circuit breaker), and a `3 s` probe budget-kill only proves startup exceeded the probe's short budget, not that a real scan timed out. Both arm the flat base `60 s` cooldown via a single shared helper (`armFlatBaseCooldown`) and leave the retained exponential credit untouched. On an EDR host where every helper startup exceeds `3 s` and every real scan dies with empty-output `SIGKILL`, three budget-kills take ~`189 s` (`3 × (60 + 3 s)`) before restoring the second real scan, well inside the `5 min` streak window so the 2-kill breaker still fires (re-arming budget-kills on the `60 → 120 → 240 s` ladder would push the second kill to ~`429 s` and keep the breaker from ever firing). If the restored real scan times out with a non-`SIGKILL` failure instead, the request path doubles the retained credit as usual.

## Mechanism

`TransientFailureState` gains `backoffMs` (the current cooldown duration for that key) and `budgetKills` (consecutive probe budget-kills). All cooldown arms flow through `armCooldownState` / `armFlatBaseCooldown`. The request path (`runSessionScanner`) and the probe (`maybeStartBackgroundProbe`) behave as follows:

- **Request path fallback:** if a state exists with `probeOwner !== undefined` (probe or recovery scan in flight) **or** `cooldownUntil > 0` (cooldown armed, expired or not), the request emits a `cooldown short-circuit` debug line (subcommand, targetDir, and `recovery scan in flight`, `probe in flight`, or the remaining cooldown), calls `maybeStartBackgroundProbe`, and returns `undefined` immediately — the JS fallback. Caller `AbortSignal` aborts still reject on the request path and never arm cooldown.
- **Single-flight recovery scan:** a failure-count-only state (`cooldownUntil === 0`) at/above the threshold means a healthy probe cleared the cooldown but a real scan must confirm the helper. The first such request claims a request-path owner token and runs the helper; concurrent requests see the token and fall back, so a burst does not all spawn the (possibly slow) helper. A below-threshold state (a lone first failure) scans without a token, matching base.
- **Request-path re-arm:** a transient failure of the recovery scan re-arms with retained credit. The exponential credit doubles **once per recovery cycle** (a failure after a healthy probe cleared the cooldown), not per concurrent completion, so a cold-key burst arms the base interval instead of walking the ladder to the cap; the first arm stays at base. An empty-`SIGKILL` arms the flat base `60 s` and retains the credit (see above). A **non-transient** failure of a recovery scan (e.g. a stale build exiting non-zero) re-arms the base `60 s` with credit retained so the helper is not spawned once per request. A successful recovery scan clears the state.
- **Probe admission:** `maybeStartBackgroundProbe` returns without spawning if there is no state, a probe already owns the key, or `Date.now() < cooldownUntil` (still cooling). Otherwise it claims an owner token and spawns the detached probe.
- **Probe healthy:** clears **only the probed key's** cooldown (`cooldownUntil = 0`, `probeOwner = undefined`) while **retaining** its `consecutiveFailures`/`backoffMs`/`epoch`. Sibling keys keep their own cooldowns. It does **not** touch the binary-wide `SIGKILL` streak — a startup-only invocation is not a real scan, so streak resets belong to real helper runs. The next request is a single-flight recovery scan.
- **Probe transient failure** (`killed`/`signal`, `ENOBUFS`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`, `ETIMEDOUT`): non-budget transient probe failures re-arm with `min(backoffMs × 2, 10 min)` and bump the epoch, without resetting the `SIGKILL` streak.
- **Probe budget expiry settles itself:** the `3 s` budget timer does the accounting and releases the owner token _in the timer_, not in the `execFile` callback — a helper that traps `SIGTERM` or sits in uninterruptible I/O may never invoke the callback, and a still-claimed `probeOwner` would latch the key on the JS fallback until restart. It increments `budgetKills`; below `3` it arms the flat base `60 s` while retaining the exponential credit (so the bounded run finishes inside the `5 min` `SIGKILL` streak window), and on the `3`rd consecutive budget-kill it restores a real request-path scan (so a slow-to-start but usable helper is not parked forever). It then sends `SIGTERM` and escalates to `SIGKILL` after the same `PRUNE_CLOSE_GRACE_MS` grace the real-scan paths use, so the child is actually reaped. A late callback is ignored by the stale-owner guard.
- **Probe empty-output `SIGKILL`:** participates in the retirement streak via `recordEmptyOutputSigkill`; if it retires, the probe stops. Otherwise it arms the flat base `60 s` cooldown and retains the exponential credit, so a second kill still lands inside the streak window and combines.
- **Probe unclassified non-zero exit** (e.g. a helper build predating `--source-sha256` exiting from its usage path): not a valid health signal. The probe clears the key's cooldown (credit retained) and logs `health probe inconclusive … restored request-path scan`, so the next request runs a real scan instead of parking the helper on the JS fallback forever.
- **Probe permanent spawn error** (`ENOENT`/`EACCES`/`ENOEXEC`/`EPERM`/`126`/`127`): retires the binary for the process.
- **Probe synchronous exec throw:** caught internally, releases the probe slot without arming cooldown so the next request can probe again. The triggering request never rejects.
- **Stale-completion guards:** a stale completion cannot clobber a live probe's or another request's owner token (only the owner, or an unowned state, may re-arm); a stale probe completion whose owner token no longer matches is ignored; a healthy-path success only clears a failure-count-only state when its epoch still matches the observed epoch.
- **Capacity eviction:** at the `256`-entry bound, **below-threshold** failure-count-only entries (`cooldownUntil === 0` and `consecutiveFailures < threshold`, which carry no credit and lose nothing) are evicted first, then expired-but-armed entries (the keys waiting for their lazy probe). A `cooldownUntil === 0` entry at/above the threshold is a **recovery-pending** key (a healthy probe cleared it, credit + single-flight retained) and is NOT lossless, so it is not evicted in the first pass; it falls to the hard-cap pass only. This keeps inserting a new key from silently returning a cooled or recovery-pending key to an un-single-flighted request-path scan and discarding its grown backoff. Because every pass above spares owned entries, a final **hard cap** evicts the oldest entry regardless of ownership when the map is still full; dropping it invalidates its owner token, so the abandoned probe's late completion is ignored. The bound therefore holds even when all 256 entries are owned by in-flight probes.
- **Armed-duration logging:** both arm helpers return the interval they actually armed, and every re-arm site logs that returned value (including the non-transient recovery re-arm), so no call site re-derives the flat-base rule and no log can report a duration the key was not armed with.

## Preserved Invariants

- Cooldown scoping per `(resolvedBinary, subcommand, targetDir)` and the `256`-entry bound are unchanged. A healthy probe clears only its own key, so it cannot erase a sibling workspace's or subcommand's armed cooldown.
- The empty-output `SIGKILL` circuit breaker (`2` consecutive within `5 min` → permanent retirement) is unchanged; both the probe and real scans participate in the same streak via `recordEmptyOutputSigkill`, and empty-`SIGKILL` re-arms use the flat base interval (ample headroom under the window) so the breaker remains reachable. Only real helper runs reset the streak.
- Caller aborts never count toward cooldown or retirement.
- Retirement (permanent spawn error or `SIGKILL` streak) still clears all of a binary's transient entries via `deleteTransientStatesForBinary`; the `\0`-delimited key prefix prevents cross-binary clearing even when one resolved path is a literal prefix of another.

## Acceptance & Verification

- Unit coverage in `packages/core/src/services/session-scanner.test.ts` (75 tests, sharing file-local `makeScanExecFile` and `growBackoffTo480s` helpers across the probe/backoff cases): immediate request-path fallback with a diagnostic line distinguishing `recovery scan in flight` vs `probe in flight`; exponential progression and the `10 min` cap pinned by spawn-timing bounds; a detached probe with no built-in `timeout`, handle + stdio unref, and a manual `3 s` budget timer whose `unref` is itself pinned; a budget-killed probe that ignores `SIGTERM` and never calls back still settles (owner released, `SIGKILL` escalation, key probes again); per-key cooldown clearing with sibling survival and the `health probe healthy` debug line; retained backoff credit grown on the next request-path failure and not advanced or truncated by empty-`SIGKILL` or probe budget-kills; single-flight recovery scan under a concurrent burst, including token release on caller abort; a cold-key concurrent failure burst not walking the ladder to the cap; empty-`SIGKILL` and probe budget-kill flat-base re-arms so consecutive real kills retire inside the `5 min` window even on slow-startup EDR hosts; a healthy probe not resetting the streak; unclassified probe exit and a bounded run of budget-kills restoring a real scan; permanent-spawn retirement via probe; capacity eviction protecting recovery-pending keys (pass 1), preferring expired-but-armed entries over earlier active armed entries (pass 2), and holding the bound when every entry is probe-owned (hard cap); the logged arm duration equalling the interval actually armed, and the non-transient recovery re-arm keeping its debug record; stale in-flight completions unable to clobber a live owner; synchronous-throw slot release; and the preserved `SIGKILL` non-retirement negatives with flat-base waits.
- Mutation witnesses: disabling the lazy fallback, the owner-token guard, the recovery-cycle doubling, the transient cap, the handle/stdio unref, the budget-timer unref, the per-key clear, the `health probe healthy` log, the `recovery scan in flight` log distinction, the empty-`SIGKILL` flat-base arm (both paths), the probe budget-kill flat-base arm and credit retention, the credit retention (both paths), the unclassified restore, the probe's `SIGKILL`-streak participation, the manual budget kill, the fallback log, the single-flight token, the abort token release, the streak-reset removal, the eviction pass-1 recovery-pending guard, and the eviction pass-2 expired-armed preference each kill at least one test.
- Real-environment verification against the vendored helper and a real filesystem/spawn (see the PR test report).

## Risks & Trade-offs

- The probe exercises spawn/startup (`--source-sha256`), not a real directory scan. A helper that spawns cleanly but stalls only on large directories passes the probe; the next single-flight recovery scan then runs the helper and may stall **once** (up to the `30 s` scan budget) before re-arming at the grown backoff. Only one request per recovery cycle pays that stall (single-flight); concurrent requests fall back. Repeat failures double the interval, so a persistently scan-slow helper backs off rather than stalling once per base cooldown.
- A helper that recovers just after a probe fails is not used again until the next cooldown expiry (up to `10 min` at the cap for transient failures). This is the intended trade-off: bounded recovery latency in exchange for never waiting out a probe on the request path.
- A helper whose startup exceeds the `3 s` probe budget is budget-killed; after `3` consecutive budget-kills a real request-path scan is restored, so a slow-to-start but usable helper is not parked permanently.
- The backoff bound is per key, so a multi-workspace daemon's aggregate probe rate is the sum of its keys' schedules, not a single per-helper rate.
