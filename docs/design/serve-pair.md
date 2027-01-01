# Local serve startup comparison

[English](serve-pair.md) | [简体中文](serve-pair.zh-CN.md)

## Purpose and usage

The [interactive and headless harness](2026-09-25-startup-benchmark-harness.md) measures client startup. The [Managed smoke test](../../scripts/run-managed-local-smoke.mjs) exercises functionality. Neither compares a legacy daemon with a standalone Managed gateway. This opt-in [script](../../scripts/startup-benchmark/serve-pair.mjs) reuses their Linux process readers, banner parser and JAR resolution. No CI gate or performance target.

Use Linux with `/proc`, `/usr/bin/bwrap` (Bubblewrap with user, network and PID namespaces enabled), a standalone JDK 21 (`JAVA_HOME`), Node 22+ and installed workspace dependencies. Prepare matching local artifacts first. With Maven dependencies and the matching Java SDK already cached:

```sh
npm run build && npm run bundle
mvn -o -f packages/managed-agent-server/pom.xml -pl server-local -am -Pmanaged-local-aot package -DskipTests -Dcheckstyle.skip=true -Dspotbugs.skip=true
node scripts/startup-benchmark/serve-pair.mjs
```

## Method and limits

- One JSON report, in order: legacy cold, legacy warm, managed-only cold, managed-only warm. Cold starts with a fresh project, HOME, QWEN_HOME and data; warm restarts a new process with the same mode's disk state after shutdown. Each launch gets a new `/tmp`. The script copies the Managed runtime artifacts once before sampling and mounts them read-only, outside `readyMs`. The timed launches perform no download or build and no JVM reuse; the host is not rebooted nor its page cache evicted. Inside `readyMs`, a Managed cold launch includes the CLI's JAR extraction and launch-cache preparation; a warm launch can reuse that cache even if CDS training did not finish. Fixed order and system load can bias results; repeat on a quiet host and retain raw samples.
- Both run the same bundled `serve --hostname 127.0.0.1 --port 0` in the empty project. Managed adds `--managed --managed-only --managed-data-dir /state/data`; its workspaces are not a legacy workspace binding. `readyMs` uses a monotonic clock from immediately before CLI spawn to the first HTTP 200 with `status: ok` from `/health` after the mode-specific banner. Only the Managed probe uses the temporary bearer token from its banner, on loopback without redirects. Timing includes probe overhead and measures front-door availability, not a model turn, worker capacity or UI rendering.
- After `idleMs` (5000 ms without workload), `idleRssMiB` sums `/proc` VmRSS across the CLI and its process tree, including Java and workers present at sampling. `processes` counts enumerated processes. Excludes the observer and sandbox. Shared pages count repeatedly; races with exiting processes can undercount. Not PSS, peak or long-run steady state. Probe again after sampling.

For Managed, “idle” means no user workload, not an idle JVM. The 5 s snapshot includes any running background application CDS training JVM. In three local runs the archive became available 16.6–19.0 s after readiness (median 17.5 s). Shutdown can cancel unfinished training. A warm restart reuses disk state but does not guarantee an `application.jsa` hit. The default run stops at this snapshot.

## Optional application CDS observation

Run `node scripts/startup-benchmark/serve-pair.mjs --post-cds` to add `cds` only to Managed samples. Readiness and the 5 s snapshot are unchanged. The longer cold run can change what the warm restart inherits; do not pool the two protocols.

- Cold: wait up to 60 s more for a nonempty `application.jsa` beside the extracted `app/` in the service cache. In this fresh state the launcher publishes it only after successful training exit. Require the trainer to be absent from the tree, then record `archivePresent: true` with `training: completed`, `afterReadyMs`, `rssMiB` and `processes` and probe again. This is a second snapshot, not steady state. `timeout` reports `training: timeout` and the observed `archivePresent` (`true` or `false`); `unknown` reports `archivePresent: null`. Neither has a second measurement.
- Warm: report `archivePresent` at observation separately from `hit`. Only positive `archiveRssKiB` for that exact archive in the service JVM's `/proc/<pid>/smaps` counts as a hit. Zero means no observed residency, not proof of why. Neither launch flags nor cache metadata prove use. Missing evidence (including ambiguous service identity or unreadable mappings) yields `null` for unknown values. No waiting for warm retraining.

## Isolation and acceptance

Each launch uses private PID and loopback-only network namespaces, an allowlisted environment, read-only build inputs and one writable temporary state bind. No host daemon discovery, credentials or external endpoints required. No fallback without isolation. Request SIGTERM on shutdown, escalate after 30 s; bound each sandbox to 210 s for cleanup, not scoring. A nonzero CLI exit or termination by signal (including SIGKILL) aborts the run before any warm restart can measure crash recovery. Namespace teardown covers detached children. Interrupts abort the run; an uncatchable kill can leave temporary files.

Run `npm run test:scripts:unit -- scripts/tests/serve-pair.test.js`. Verify four healthy samples, no tokens or raw service logs, and no surviving processes after success or interruption. Reject a hybrid Managed banner, failed probes or missing prerequisites rather than inventing measurements.
