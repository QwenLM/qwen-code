# Daemon Access-Log stderr Mirror Policy

[English](2026-12-09-daemon-access-log-stderr-mirror.md) | [简体中文](2026-12-09-daemon-access-log-stderr-mirror.zh-CN.md)

- **Status:** Implemented
- **Date:** 2026-12-09
- **Issue:** [QwenLM/qwen-code#19603](https://github.com/QwenLM/qwen-code/issues/19603)
- **Scope:** `qwen serve` daemon logger stderr mirroring of routine HTTP access records

## Problem

The access-log middleware emits one `request completed` record per HTTP request that is not excluded or aggregated: INFO below status 400, WARN at or above it. (`304` revalidations were later moved to a periodic summary — see [Access-Log 304 Poll Aggregation](2026-12-09-access-log-304-aggregation.md).) `DaemonLogger`'s tee mirrors every `info` / `warn` / `error` record to stderr unconditionally, in every log mode.

The rotating file sink is bounded (10 MiB active, four archives). An external supervisor capture is not: `launchd`, `systemd`, or a shell redirection such as `qwen serve > ~/qwen-serve.log 2>&1` appends forever. On a live v0.29.7 daemon with eight registered workspaces and an open Web Shell client, that capture reached 442.3 MB, dominated by routine INFO access records.

Before the follow-up aggregation, idle polling stayed below the access-log token bucket (burst 60, refill 2 records/second), so the bucket did not collapse it: roughly ten `304` responses every 10 seconds plus 5-second status polls each produced an individual record, and each record was mirrored. The aggregation design linked above supersedes that per-request `304` behavior.

## Decision

The daemon logger owns the stderr mirror policy. A routine access record is file-only while the stable file sink is healthy and still accepting file records. The emitter opts in explicitly with `info(message, ctx, { accessLog: true })`; the policy reads that flag, not the message text, so an unrelated caller that logs the same words keeps its stderr copy. The file record itself is unchanged.

| Record                                               | Logger state                         | stderr | file |
| ---------------------------------------------------- | ------------------------------------ | ------ | ---- |
| INFO `request completed` / `access polls aggregated` | `stable`, health `ok`, accepting     | no     | yes  |
| INFO `request completed` / `access polls aggregated` | `stable`, health `degraded`          | yes    | yes  |
| INFO `request completed` / `access polls aggregated` | `stable`, after `close()`            | yes    | no   |
| INFO `request completed` / `access polls aggregated` | `fallback`                           | yes    | yes  |
| INFO `request completed` / `access polls aggregated` | `stderr-only` (opt-out or init fail) | yes    | no   |
| WARN / ERROR `request completed` (status >= 400)     | any                                  | yes    | yes  |
| Any other INFO / WARN / ERROR record                 | any                                  | yes    | yes  |

"Health `ok`" is the public `getStatus().health`, i.e. no logger issue at all (`init_failed`, `rotation_failed`, `retention_failed`, `queue_overflow`, `write_failed`, `lease_compromised`). An unrelated boot retention failure therefore keeps mirroring. That is deliberate: any doubt about the file copy restores the stderr copy, so the policy does not hide a loss the daemon can observe.

After `close()` the logger stops accepting file copies but structured stderr calls remain usable, so a late access record still reaches stderr instead of vanishing.

Health at emit time is not the whole guarantee. The file copy is submitted after the mirror decision, and the sink can still refuse or lose it: the pending queue can overflow, a poisoned or compromised sink refuses mutation, and an append can fail or return `dropped`. A suppressed record therefore carries a drop-point fallback — `submitFileRecord` takes an `onLost` callback that re-emits the same stderr line when the record is refused synchronously or settles as anything other than `written`. The first table row describes the healthy outcome; whenever the running daemon observes a file copy not landing, the record reaches stderr instead of disappearing from both sinks. Loss accounting (`droppedRecords`, `droppedBytes`, the issue warning) is unchanged. The guarantee is bounded by process lifetime: a record still in the pending queue when the process exits has no second copy (see Constraints).

The opt-in is an optional third argument on `info`, so `warn`, `error`, `raw`, and every existing call site keep their signatures, and a caller that does not pass it is unaffected. Because only `info` accepts it, a WARN or ERROR record cannot be suppressed at all — that guarantee is structural rather than another policy term. An earlier revision keyed the policy on the shared message literal instead; that made any `info('request completed', …)` file-only regardless of emitter, which is invisible to the next author. The flag costs one optional parameter and removes that coupling. It also made an explicit `level !== 'INFO'` term redundant — no call path can carry the flag on a non-INFO record — so that term was removed rather than left as an untestable guard.

This narrows the "daemon log is additive, never substitutive" rule from the [original daemon logger design](2026-05-26-daemon-logger-design.md) for exactly two opted-in access INFO record classes: per-request `request completed` and aggregate `access polls aggregated`. Every other stderr write is preserved.

## Scope boundaries

- No change to the access-log token bucket, its exclusions (`GET /health`, `POST */heartbeat`, successful `GET */events`), the five suppression counters, or the WARN `access logs suppressed` summary.
- No change to file format, record truncation, rotation, retention, leases, or the daemon status payload.
- No new environment variable, setting, or CLI flag. `QWEN_DAEMON_LOG_FILE=0|false|off|no` still selects `stderr-only`, where every access record keeps its stderr copy.
- Issue part 2 (omit or aggregate steady-state `304` records) was out of scope here and shipped separately as [Access-Log 304 Poll Aggregation](2026-12-09-access-log-304-aggregation.md). Dropping `304` outright was rejected during triage because it is the signal that a client polls correctly; the follow-up aggregates instead.

## Constraints and risks

- An operator who tails stderr for access records must read the file instead: `tail -F ~/.qwen/debug/daemon/daemon.log`, reopening the pathname after rotation.
- Suppression is fail-open at both points a running daemon can observe: a degraded stable run mirrors again at emit time, and a refused or lost file copy re-emits the record at the drop point.
- The exit window is the deliberate cost of a file-only record. A suppressed record's only copy lives in the in-memory pending queue until its append settles. If the process exits first — SIGKILL or OOM, the second-signal forced exit after its 250 ms flush budget, or `process.exit()` after `close()` hit its 2 s drain budget on a stalled sink — that record is absent from both sinks. Before this change the unconditional synchronous stderr copy survived such an exit. No code can cover SIGKILL, so the guarantee is stated as bounded rather than absolute; the last requests before a kill may be missing from both destinations, and `droppedRecords` does not count them.
- stderr itself can fail. `process.stderr.write` throws on EPIPE or a closed descriptor and can fail on a full capture volume, and the logger does not swallow that for ordinary records. Two consequences, measured rather than assumed. For a suppressed record this change is strictly safer: the file copy is submitted without an emit-time stderr write, so a throwing stderr can no longer cost the record its file copy — before this change the emit-time write ran first and its throw abandoned the file submit entirely. The remaining exposure is a record whose file copy is lost _and_ whose fallback stderr write also fails; both sinks are then gone, which is the same outcome the unconditional tee produced when both writes failed. The fallback write is guarded so a dead supervisor pipe cannot turn a logging call into an exception in the request path.
- One pre-existing stderr write is still unguarded and out of scope here: the one-time `daemon log queue limit reached` banner in the drop accounting. A throwing stderr on that banner propagates out of the logging call, exactly as it did before this change.
- Issues are cumulative for the run (`issues` is only ever added to), so one transient `rotation_failed`, `queue_overflow`, or boot `retention_failed` restores per-request mirroring for the rest of that daemon's life. The optimization is per-run, not self-healing; clearing issues would change the public `logHealth` / `logIssues` semantics, which this change explicitly leaves alone. `logIssues` and the `daemon_log_degraded` status field are the operator's signal that it is off.
- A recovered copy is written when the loss is known, which for a queued record is after the records queued behind it. Only suppressed access records can be reordered this way; every other record keeps its synchronous stderr order, as the [original daemon logger design](2026-05-26-daemon-logger-design.md) requires.
- The fallback belongs to the suppressed record only. `raw()` passes no `onLost`, so a dropped child-stderr or file-drop-summary record is counted and gone, never re-emitted. That is a statement about the log record, not about the child's output: the bridge's stderr forwarder writes every child line to `process.stderr` itself before handing it to `raw()`, so a chatty ACP child remains an unbounded producer on an external capture and this change does not address it.
- The policy keys on the emitter's per-call opt-in, not on the message text. `info` gains one optional argument; `warn`, `error`, `raw` and every existing call site keep their signatures.

## Verification

Unit coverage lives in `packages/cli/src/serve/daemon-logger.test.ts` (`access-log stderr mirror policy`, 17 cases): file-only on a healthy stable sink, trace context preserved on the file-only record, WARN and ERROR access records still teed, degraded stable restoring the copy, fallback keeping it, opt-out keeping it, and post-`close()` keeping it. Four cover the drop-point fallback: the first record after the sink fails, the record that triggers queue overflow, records already queued when the sink poisons, and a record dropped by a failed rotation. One pins the breadth of the health term — a boot `retention_failed` on a still-writable sink mirrors again, which a `write_failed`-only condition would not. One pins the fallback's scope: records that already mirrored at emit time reach stderr exactly once even when their file copy is dropped, in emit order. Three cover the review's second reservation: an unrelated caller logging the same message text without the flag still mirrors, a throwing stderr write does not cost a suppressed record its file copy, and a throwing stderr write inside the fallback does not propagate to the caller.

The seam itself is covered by `packages/cli/src/serve/server/access-log.stderr-mirror.test.ts`, which installs the real middleware on a real `initDaemonLogger` logger with a capturing stderr sink: twenty routine requests plus a 404 leave zero access INFO and one WARN on stderr while the file holds all 21; the opt-out arm puts all three routine requests back on stderr and creates no file; a fallback family mirrors all three and still writes them. Dropping the emitter's `{ accessLog: true }` reds the first case with twenty access lines back on stderr — the exact regression the issue is about, caught at the wiring rather than at the policy.

Each policy term and each fallback path has a distinguishing case, re-run on the final code shape. Removing one mirror term at a time reds exactly the matching cases; removing the whole fallback reds exactly the four drop-point cases; removing only the asynchronous settle callback reds the three async ones and leaves the synchronous overflow case green; narrowing the health term to `write_failed` reds only the breadth case; passing the fallback unconditionally reds only the exactly-once case, with a doubled stderr line; keying the policy on the message string instead of the flag reds only the unrelated-caller case; removing the fallback's throw guard reds only the propagation case; and removing suppression altogether (the pre-change behaviour) reds four cases including the throwing-stderr one, which is the measurement behind the claim that this change removes an exposure rather than adding one.

Process verification uses a built bundle and an isolated `QWEN_RUNTIME_DIR` with stderr redirected to an external file: steady-state polling in `stable`/`ok` adds no access INFO to the external file while the rotating file keeps every record; a 404 WARN and the lifecycle lines still appear on stderr; `QWEN_DAEMON_LOG_FILE=0` keeps every access INFO on stderr; `fallback` and a degraded stable run keep mirroring. Making the active log unwritable mid-run exercises the drop-point fallback: twelve concurrent requests whose file copies were all lost produced twelve stderr access records and `droppedRecords=11`, matching the one poisoning record that settles `unknown` and is not counted.

## Acceptance criteria

- A healthy `stable` daemon writes routine INFO access records to the rotating file only.
- A routine access record whose file copy is refused or lost while the daemon runs still reaches stderr; no loss the running daemon observes leaves a record absent from both sinks. The exit window above is disclosed, not promised away.
- WARN/ERROR access records, lifecycle records, `fallback`, `stderr-only`, and every degraded state keep their stderr behavior.
- File records, rotation bounds, and the status payload are byte-for-byte unchanged.
- `docs/users/qwen-serve.md` and `docs/developers/daemon/19-observability.md` state which records reach stderr and which are file-only.
