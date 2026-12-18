# Native session scanner: progressive backoff and background recovery probe

[English](2026-12-09-scanner-transient-backoff.md) | [简体中文](2026-12-09-scanner-transient-backoff.zh-CN.md)

- **Date:** 2026-12-09
- **Issue:** #19691
- **Prior art:** PR #19620 (merged as `14b79ec9e6`), [native session scanner design](2026-12-03-rust-session-scanner.md)

## Problem

The native scanner already stops retrying a helper that is repeatedly killed with empty output. It does not stop charging a user request for the recovery of a helper that is merely slow.

Two behaviors in `packages/core/src/services/session-scanner.ts` cause this:

1. **The arriving request pays for the probe.** `runSessionScanner` short-circuits to the JavaScript path while a cooldown is active. Once the cooldown expires, the next caller is handed the probe token and runs the helper itself, with the full 30-second scan timeout, on its own request path. On a slow host that request blocks for up to that budget.
2. **The wait never grows.** Every transient failure re-arms the same flat 60-second cooldown. A helper that stays slow is therefore retried at full cost once a minute for the entire life of the daemon.

Issue #19601 measured the consequence on an affected macOS host: 16.8% of session-list requests took at least 5 seconds, about 88% of total daemon request time, and session recovery averaged 10.1 seconds.

## Current state

| Concern                       | Today                                     | Location                                 |
| ----------------------------- | ----------------------------------------- | ---------------------------------------- |
| Transient state key           | `(resolvedBinary, subcommand, targetDir)` | `session-scanner.ts` `transientStateKey` |
| Failures before cooldown      | 2 consecutive                             | `SCAN_TRANSIENT_FAILURE_THRESHOLD`       |
| Cooldown length               | flat 60 s, re-armed on every failure      | `SCAN_TRANSIENT_COOLDOWN_MS`             |
| Who runs the recovery attempt | the first caller after expiry             | `runSessionScanner` probe-token branch   |
| Concurrent recovery attempts  | at most one per key                       | `probeOwner` symbol                      |
| Recovery success              | deletes the key's state                   | healthy-probe branch                     |

The four sibling scanners (search, artifact, usage, PR command) have no transient cooldown of their own. They gate on the resolved binary plus their own permanent retirement set, report a binary outcome, and fall back immediately.

## Proposed change

The transient decision moves into one small shared gate, and both the core scanner and the search scanner consult it. The gate owns the state that `runSessionScanner` owns today; neither caller keeps a second copy of the ladder.

### 1. Progressive cooldown

The cooldown grows with the number of consecutive transient failures instead of staying flat. The first cooldown remains 60 seconds, so a brief hiccup recovers just as quickly as it does today. Each further failure doubles the wait, up to a fixed ceiling of 15 minutes. A successful recovery attempt clears the state, which also resets the ladder.

The delay is computed by the existing shared policy helper `getRetryDelayMs` in `packages/core/src/utils/retryPolicy.ts`, rather than by new arithmetic in the scanner. That helper already caps the exponent and clamps the result to the largest delay a timer can represent.

### 2. Recovery probe runs in the background

When a cooldown has expired, the arriving caller no longer runs the helper. It marks the key as probing, receives the JavaScript fallback immediately, and the recovery attempt continues in the background. Later callers keep getting the fallback until that attempt succeeds; only then does the native path become available again.

The recovery attempt runs the same subcommand against the same target as before, so the meaning of "healthy" does not change. It is detached from the caller: it carries no caller abort signal, and a caller that cancels its own request cannot cancel the probe or skip its state update. One exception is unchanged from before: if spawning the helper throws synchronously, that error still reaches the triggering caller, because no attempt was ever started.

Every repeated failure climbs the ladder, including a probe that ends in an unclassified non-zero exit — except empty-output external `SIGKILL`, which re-arms only the flat 60-second base cooldown (preserving prior ladder credit) so a second real kill still lands inside the 5-minute binary-wide retirement window. A helper that keeps failing with an unknown exit code must back off like any other repeated failure rather than retry forever at the first rung.

No scheduling timer is introduced. The attempt is triggered lazily by the first request that arrives after expiry, which is the same shape the daemon already uses elsewhere for deferred work. If no request arrives, no attempt is made, because nothing needs the scanner.

### 3. Session content search consults the same gate

The search scanner has no transient cooldown today, so a slow helper charges every search request. It now asks the same gate before spawning, using its own subcommand and search directory as the key. While a cooldown is active it falls back to the JavaScript search immediately. When the cooldown expires it starts the recovery attempt in the background and still answers the caller with the JavaScript result; the background attempt's matches are discarded, because its only purpose is to decide whether the native path may be used again.

A search that the gate allows runs in the foreground exactly as it does today, so a healthy helper keeps its current latency.

The gate preserves the rules the core scanner already relies on: one recovery attempt per key, a stale attempt cannot clear a newer cooldown, caller cancellation never counts as a failure, and the state map stays bounded (preferring expired-armed, then unarmed, then oldest unowned entries, with a final unconditional oldest-entry eviction if all 256 slots are probe-owned so the bound still holds while the evicted probe's stale token safely no-ops).

Empty-output external `SIGKILL` exits are decoupled from the exponential ladder via a dedicated `'sigkill-empty'` gate outcome: once at threshold they re-arm only the flat `60 s` base cooldown while preserving the key's accumulated ladder credit, so a second real `SIGKILL` still lands inside the `5 min` binary-wide retirement window even if the directory had already climbed to `480 s` or `900 s`.

Both detached probes avoid keeping short-lived processes alive or leaking stuck children:

- **Core scanner probe (`session-scanner.ts`):** unrefs the child process and its stdio handles and enforces the `30 s` scan budget with a manual unref'd timer rather than `execFile`'s built-in `timeout` option (whose timer is referenced and only sends `SIGTERM`). On timeout the timer settles the probe slot immediately, resets the `SIGKILL` streak so subsequent `SIGKILL` escalation cannot cause false retirement, sends `SIGTERM`, and escalates to `SIGKILL` after `200 ms` (`PRUNE_CLOSE_GRACE_MS`) via an unref'd grace timer if the helper ignores `SIGTERM`.
- **Search probe (`session-search-scanner.ts`):** unrefs the detached child and its stdio handles alongside the unref'd inactivity watchdog and `5 min` total deadline, and escalates `SIGTERM` to `SIGKILL` after `200 ms` via the same shared child-termination helper. Because the inactivity watchdog resets on every line and is disarmed during TypeScript-side confirmation I/O, the total deadline aborts any probe stuck trickling output or waiting on confirmation, settles it as a transient timeout, releases the slot, and re-arms cooldown at the next ladder rung.

## Key decisions

| Decision                          | Rationale                                                                                                                                                                                                                   |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reuse `getRetryDelayMs`           | It is the only shared backoff helper in this package, and it already handles exponent overflow and the timer ceiling.                                                                                                       |
| No jitter                         | Recovery is single-flight per key and triggered by a request, so there is no synchronized retry storm to spread out. The closest precedent, the PR-watch failure ladder, also uses no jitter.                               |
| Ceiling of 15 minutes             | Cuts the worst-case retry rate by 15x while keeping recovery latency bounded. A constant, not a setting: this adds no environment variable, config key, or flag.                                                            |
| First cooldown stays 60 s         | Preserves today's recovery speed for a one-off hiccup; only repeated failures pay the longer wait.                                                                                                                          |
| Probe replays the same scan       | Keeps the definition of a healthy helper identical, and avoids inventing a second health command with its own failure modes.                                                                                                |
| Probe carries no caller signal    | A caller that already received its fallback must not be able to abort the probe, otherwise every request could start a fresh background attempt.                                                                            |
| Lazy trigger, no scheduling timer | Nothing to clean up on shutdown; both detached probes unref their child/stdio handles and use unref'd safety timers (core 30 s budget, search 5 min total deadline, and 200 ms `SIGKILL` escalation) cleared on completion. |
| One shared gate, two callers      | Search needs the same decision. Extracting it keeps a single ladder and a single set of invariants instead of a second copy that can drift.                                                                                 |
| Gate lives in its own module      | Both scanners import it, so neither depends on the other for transient state, and the core scanner file shrinks instead of growing.                                                                                         |
| Background search discards hits   | The attempt exists only to decide whether the native path may return. Reusing its matches would make a background task answer a user request, which is a different and larger change.                                       |
| Other three siblings untouched    | Artifact, usage, and PR-command scanning keep their current behavior. They have no transient cooldown today either; extending the gate to them is a separate follow-up.                                                     |

## Files affected

- New `packages/core/src/services/session-scan-gate.ts` — the shared transient gate: state map, ladder, single-flight recovery token, settlement rules.
- `packages/core/src/services/session-scanner.ts` — consult the gate instead of owning the state; run the recovery attempt in the background.
- `packages/core/src/services/session-search-scanner.ts` — consult the gate before spawning; fall back during cooldown; run the recovery attempt in the background.
- New `packages/core/src/services/session-scan-gate.test.ts` — ladder boundaries for both failure classes, single-flight, eviction, key isolation.
- New `packages/core/src/services/session-search-probe-deadline.test.ts` — detached search probe total deadline, rung-2 re-arming, and slot recovery.
- `packages/core/src/services/session-scanner.test.ts` — background recovery, caller-abort independence, and the search gate case (the search assertions live here, next to the existing sibling-scanner harness, rather than in `session-search-scanner.test.ts`, whose parity cases need the real binary).
- `docs/design/2026-12-03-rust-session-scanner.md` and its Chinese version — replace the flat-cooldown description and the deferred clause with the implemented behavior.

## Scope boundaries

- **In scope:** catalog listing and project-ID discovery (session listing and session recovery), plus session content search.
- **Out of scope:** artifact, usage, and PR-command scanning. They keep falling back per call without a cooldown.
- **Out of scope:** the empty-output `SIGKILL` retirement ladder, permanent spawn-error retirement, and the inactivity watchdog budgets. All keep their current behavior.
- **Out of scope:** new status fields. `/daemon/status` continues to report availability and retirement only. Cooldown and probe state are not surfaced anywhere an operator can read: the gate keeps its debug records, but the daemon's directory-scan path is not bound to a debug-log session, so those records never reach disk (measured during the baseline dry-run). Diagnosing a cooldown therefore means observing spawn behavior, not reading a log line. Making the ladder observable is a separate question.

## Open questions

- Whether the 15-minute ceiling is the right trade-off between retry cost and recovery latency on very large workspaces. It is a single constant and can be retuned with measurements.
- Whether the remaining three siblings should adopt the gate later, once this shape has run in production.
