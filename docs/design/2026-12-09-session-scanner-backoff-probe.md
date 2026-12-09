# Session Scanner Progressive Backoff & Background Health Probe

[English](2026-12-09-session-scanner-backoff-probe.md) | [简体中文](2026-12-09-session-scanner-backoff-probe.zh-CN.md)

- **Status:** Implemented (issue #19691, split out of #19601 expected-result 1)
- **Date:** 2026-12-09
- **Related Prior Art:** [Rust Dual-Track Session Directory Scanner](2026-12-03-rust-session-scanner.md) (PR #19011), the empty-output `SIGKILL` circuit breaker (PR #19620), issue #19601 (macOS EDR stall measurements)

## Problem Statement

The native session scanner (`qwen-session-scan`) is shared by session listing, session content search, and session recovery. When the helper fails transiently — it stalls until its own `30 s` timeout, or exits on a signal other than the empty-output `SIGKILL` case — the existing cooldown (PR #19011 / #19372) short-circuits requests to the JavaScript scanner for a fixed `60 s`, but the **first request after each cooldown expiry re-runs the helper on that request's own path**. On a host where the helper is persistently slow, that request blocks for up to the scanner's `30 s` stall budget, and the pattern repeats every minute for the whole life of the daemon.

Measured on a macOS host with enterprise EDR cloud scanning (#19601, `v0.29.7`, a workspace with 724 session transcripts):

- 31 of 185 session-list requests (16.8%) took ≥ 5 s in a 30-minute window, max 11,679 ms, accounting for ~88% of total request time across all daemon routes.
- Across three rotated daemon logs, that one workspace accumulated 2,379 stalls ≥ 5 s (max 22,008 ms, total 27,134.8 s).
- Session recovery averaged 10.1 s (max 15.75 s).

PR #19620 removed the recurring stall for consecutive empty-output `SIGKILL` exits by retiring the helper for the rest of the process. Every other transient failure still retried on the request path, so the stall remained reachable whenever the helper is slow rather than killed outright.

## Goals

1. **Progressive backoff:** grow the wait between retries instead of retrying on a fixed `60 s` cadence forever, so a persistently slow helper is not probed at full cost every minute.
2. **Background health probe:** determine whether the helper is usable again off the request path, with a short budget. A user request during an armed cooldown or an in-flight probe falls back to the JavaScript scanner immediately — it never waits out a probe.

## Non-Goals

- Permanent disablement of a helper that is still worth using. The empty-output `SIGKILL` circuit breaker (PR #19620) already handles helpers that should be retired; this change is about cheap recovery for helpers that are merely slow.
- Changing the per-`(resolvedBinary, subcommand, targetDir)` cooldown scoping, the `256`-entry bound, the `SIGKILL` streak window/threshold, or caller-abort semantics. Those are preserved exactly.

## Design Decisions

### Lazy background probe, not a persistent timer

Recovery is driven by the **first request that arrives after a cooldown expires**, not by a standing timer. That request still falls back to JS immediately (it never runs the helper while a cooldown is armed or a probe is in flight), and as a side effect launches a single detached health probe. Alternatives considered:

- _Persistent per-key timer_: would keep the event loop alive and spawn probes for workspaces nobody is querying, wasting budget on idle directories. Rejected.
- _On-request-path probe (the previous design)_: the triggering request waits out the probe. Even with a short probe budget this couples request latency to helper health. Rejected.

The lazy probe is detached so it never holds the event loop (see below), and at most one probe runs per key at a time (owner-token guard). If no request arrives after expiry, no probe runs — recovery is purely demand-driven.

### Probe shape: `--source-sha256`, 3 s budget, truly detached

The probe runs the helper with `--source-sha256` (a cheap, side-effect-free invocation that exercises spawn + startup without scanning a directory). A healthy exit proves the helper can spawn and run; it does **not** certify a real scan (see Risks). The budget is `3 s`, well below the `30 s` scan stall budget.

Detachment is deliberate: `ChildProcess.unref()` alone is not enough. `execFile` creates referenced stdout/stderr pipes, and the built-in `timeout` option installs a _referenced_ timer that holds the loop for the whole budget. The probe therefore unrefs the process handle **and** its stdout/stderr pipes, and bounds the budget with a **manual `unref`'ed timer** that sends `SIGTERM` at `3 s` (the built-in `timeout` option is deliberately not used). Measured on Node 22: a referenced `execFile` child holds the parent ~2000 ms; with handle + stdio unref and a manual unref'ed timer the parent drains in ~5 ms.

### Exponential backoff: 60 s × 2, capped per key

The initial cooldown after `2` consecutive transient failures stays `60 s`. Each **failed background probe** doubles the wait (`60 → 120 → 240 → 480 → 600 s`), capped at `10 min` for transient failures. The bound is **per `(binary, subcommand, targetDir)` key**, not per helper: each key backs off independently, so a daemon querying N workspaces can run up to N probes per interval (bounded by the `256`-entry map). The cap bounds the worst-case recovery latency for a single key at `10 min` plus one probe budget.

An **empty-output `SIGKILL` probe failure** caps the re-arm at the `SIGKILL` streak window (`5 min`) instead of `10 min`, so a second empty-`SIGKILL` probe still lands inside the window and can retire the helper. Without this, a backoff grown past `5 min` would let every kill start a fresh streak and the breaker would never fire.

## Mechanism

`TransientFailureState` gains a `backoffMs` field (the current cooldown duration for that key). The request path (`runSessionScanner`) and the probe (`maybeStartBackgroundProbe`) behave as follows:

- **Request path:** if a state exists with `probeOwner !== undefined` (probe in flight) **or** `cooldownUntil > 0` (cooldown armed, expired or not), the request emits a `cooldown short-circuit` debug line (subcommand, targetDir, and either `probe in flight` or the remaining cooldown), calls `maybeStartBackgroundProbe`, and returns `undefined` immediately — the JS fallback. A failure-count-only state (`cooldownUntil === 0`, no probe) still runs the helper so a healthy scan can reset the streak. Caller `AbortSignal` aborts still reject on the request path and never arm cooldown.
- **Probe admission:** `maybeStartBackgroundProbe` returns without spawning if there is no state, a probe already owns the key, or `Date.now() < cooldownUntil` (still cooling). Otherwise it claims an owner token and spawns the detached probe.
- **Probe healthy:** clears **only the probed key's** cooldown (`cooldownUntil = 0`, `probeOwner = undefined`) while **retaining** its `consecutiveFailures`/`backoffMs`/`epoch`, and resets the binary's `SIGKILL` streak. Sibling keys keep their own cooldowns and probe cycles. Because the credit is retained, a still-slow helper re-arms after one real request-path failure at the grown interval rather than resetting to the base `60 s`; a recovered helper's next real scan succeeds and clears the state.
- **Probe transient failure** (`killed`/`signal`, `ENOBUFS`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`, `ETIMEDOUT`): resets the `SIGKILL` streak and re-arms with `nextBackoff = min(backoffMs × 2, 10 min)`, bumps the epoch, logs `health probe failed … cooldown re-armed`.
- **Probe empty-output `SIGKILL`:** participates in the retirement streak via `recordEmptyOutputSigkill`; if it retires, the probe stops. Otherwise it re-arms with `nextBackoff = min(backoffMs × 2, 5 min)` (the streak window) so a second kill can still combine.
- **Probe unclassified non-zero exit** (e.g. a helper build predating `--source-sha256` exiting from its usage path): not a valid health signal. The probe clears the key's cooldown (`cooldownUntil = 0`, credit retained) and logs `health probe inconclusive … restored request-path scan`, so the next request runs a real scan instead of parking the helper on the JS fallback forever.
- **Probe permanent spawn error** (`ENOENT`/`EACCES`/`ENOEXEC`/`EPERM`/`126`/`127`): retires the binary for the process.
- **Probe synchronous exec throw:** caught internally, releases the probe slot without arming cooldown so the next request can probe again. The triggering request never rejects.
- **Stale-completion guards:** a stale pre-cooldown healthy-path failure cannot clobber a live probe's `probeOwner`; a stale probe completion whose owner token no longer matches is ignored (also narrows the state reference); a healthy-path success only clears a failure-count-only state when its epoch still matches the observed epoch.

## Preserved Invariants

- Cooldown scoping per `(resolvedBinary, subcommand, targetDir)` and the `256`-entry bounded map (with the same eviction order) are unchanged. A healthy probe clears only its own key, so it cannot erase a sibling workspace's or subcommand's armed cooldown.
- The empty-output `SIGKILL` circuit breaker (`2` consecutive within `5 min` → permanent retirement) is unchanged; the probe participates in the same streak via `recordEmptyOutputSigkill`, and its re-arm is capped at the window so the breaker remains reachable.
- Caller aborts never count toward cooldown or retirement.
- Retirement (permanent spawn error or `SIGKILL` streak) still clears all of a binary's transient entries via `deleteTransientStatesForBinary`; the `\0`-delimited key prefix prevents cross-binary clearing even when one resolved path is a literal prefix of another.

## Acceptance & Verification

- Unit coverage in `packages/core/src/services/session-scanner.test.ts` (57 tests): immediate request-path fallback during and after cooldown with a diagnostic line; exponential progression `60 → 120 → 240 → 480 s` and the `10 min` cap pinned by spawn-timing bounds; a detached probe with no built-in `timeout`, handle + stdio unref, and a manual `3 s` budget timer that kills at exactly `3 s`; per-key cooldown clearing on probe success with sibling survival; empty-`SIGKILL` probe backoff capped at the streak window so consecutive probe kills retire; unclassified probe exit restoring a real scan; permanent-spawn retirement via probe; stale in-flight completions unable to clobber a live probe; synchronous-throw slot release; and the preserved `SIGKILL` non-retirement negatives.
- Mutation witnesses: disabling the lazy fallback, the `probeOwner` guard, the doubling, the transient cap, the handle/stdio unref, the per-key clear, the empty-`SIGKILL` fall-through re-arm, the window cap, the unclassified restore, the probe's `SIGKILL`-streak participation, the manual budget kill, and the fallback log each kill at least one test. The probe's non-`SIGKILL` streak reset and the stale-probe owner-token guard are defensive (the streak window expires before a non-consecutive kill sequence could combine, and retirement races are already covered by the retired-binary check); they are retained for symmetry and type-narrowing rather than independently observable behavior.
- Real-environment verification against the vendored helper and a real filesystem/spawn (see the PR test report).

## Risks & Trade-offs

- The probe exercises spawn/startup (`--source-sha256`), not a real directory scan. A helper that spawns cleanly but stalls only on large directories passes the probe; the next real request then runs the helper and may stall **once** (up to the `30 s` scan budget) before re-arming the cooldown at the retained backoff. This matches the base behavior of one request-path stall per recovery cycle — the regression where a healthy probe wiped the failure/backoff credit (causing two stalls and a reset to `60 s`) is removed by retaining credit and clearing only the probed key. Exponential growth engages when the probe itself fails (helper slow to spawn/startup); for a helper that spawns fast but scans slowly the cadence stays at the retained interval.
- A helper that recovers just after a probe fails is not used again until the next cooldown expiry (up to `10 min` at the cap for transient failures). This is the intended trade-off: bounded recovery latency in exchange for never waiting out a probe on the request path.
- The backoff bound is per key, so a multi-workspace daemon's aggregate probe rate is the sum of its keys' schedules, not a single per-helper rate.
