# S5.7c: managed-only control-plane JVM measurements

[English](2026-12-30-managed-local-s57c.md) | [简体中文](2026-12-30-managed-local-s57c.zh-CN.md)

## Decision

This experiment does not justify changing the defaults. Following the [restart study](../reports/s57.md), we compared control-plane proportional set size (PSS) across JVM settings. D had the lowest PSS at all three checkpoints on this host, but it changed both the heap and the JVM processor count. The result neither isolates their effects nor predicts performance under load. B changed only heap settings. C saved relatively little over B after the turn and incurred a long full collection.

## Experimental controls

2026-12-30 UTC · Linux x86_64 · [Measured revision `40370ac804f4`](https://github.com/QwenLM/qwen-code/commit/40370ac804f404ee8e6bcc88ba2a418ba39ffc80)

Temurin 21.0.9+10 and Maven 3.9.11 built the server offline. The Java SDK from the same revision was installed in an isolated Maven repository and matched the embedded JAR. Node 26.12.1 and pnpm 11.24.0 built the CLI and execution Worker offline with a frozen lockfile. Incomplete offline metadata prevented the release-age check; optional keytar failed to build. All groups used the same bundles and `managed-local-aot` server. No production, CI or user configuration changes.

One exclusive lock covered the entire final A → B → C → D → R sequence. Each boot used Bubblewrap with separate PID and loopback-only network namespaces, synthetic machine identity, credentials and model, private disk HOME, state and temporary files. Only the test control plane received the following options plus identical GC/CPU logging. Extraction, CDS training, Worker and Harness were not tuned.

- A and R: JVM defaults, R measured last.
- B: `-Xms64m -Xmx512m`.
- C: `-Xms64m -Xmx512m -XX:+UseSerialGC`.
- D: `-Xms64m -Xmx768m -XX:ActiveProcessorCount=2`. Not CPU affinity or a machine quota.

Each group initialized independently without a turn, waited for the trainer to exit and the archive to appear, shut down, then restarted in place with the entire initialized state including H2. No cold timings enter the comparison. The five state inventories had 114–115 regular files and distinct hashes. Each warm workspace ID and archive SHA-256 matched its own initialization. The five archives had distinct hashes. Neither state nor archives are assumed interchangeable.

## Warm starts and residency

Ready is elapsed time from launching `serve --managed --managed-only` to an authenticated `/health` returning 200 and `ok`, after the managed-only banner. `jcmd VM.flags -all` ran after the final memory sample. Heap fields are actual initial and maximum sizes, not usage. CPUs are JVM `initial active`, not the default flag value of -1. All five JVMs had AOT and the expected archive argument. CDS is summed RSS for the exact `application.jsa` mapping in `/proc/<pid>/smaps` at idle, in flight and after the turn. It is not extra PSS or a count of loaded classes.

| Run | Ready ms | Heap MiB [initial,max] | CPUs | GC     | CDS KiB [idle,flight,post] |
| --- | -------- | ---------------------- | ---- | ------ | -------------------------- |
| A   | 5505     | [2048.0,30208.0]       | 64   | G1     | [84752,84800,84808]        |
| B   | 5988     | [64.0,512.0]           | 64   | G1     | [84712,84756,84764]        |
| C   | 5339     | [64.0,512.0]           | 64   | Serial | [84764,84796,84800]        |
| D   | 5906     | [64.0,768.0]           | 2    | G1     | [84852,84892,84892]        |
| R   | 6352     | [2048.0,30208.0]       | 64   | G1     | [84760,84788,84788]        |

## PSS in MiB

Idle: 25 s after readiness, after workspace lookup. Flight: on the first marked streaming chat request, before waiting 2600 ms. Post: after observing completion, waiting 1800 ms and querying the transcript. `smaps_rollup` PSS divided by 1024, with process start ticks checked. Tree sums include launcher, control plane, Harness, Worker when present and its unclassified child after the turn. They exclude the probe/model and namespace supervisor. These sequential reads are neither atomic nor peaks. Table values are rounded individually to one decimal; differences are calculated from unrounded KiB samples and then rounded.

| Run | JVM idle | JVM flight | JVM post | Tree idle | Tree flight | Tree post |
| --- | -------- | ---------- | -------- | --------- | ----------- | --------- |
| A   | 496.5    | 527.9      | 628.6    | 891.7     | 958.4       | 1130.1    |
| B   | 364.8    | 387.8      | 423.1    | 758.8     | 817.0       | 927.6     |
| C   | 332.3    | 372.7      | 409.0    | 729.8     | 808.5       | 919.3     |
| D   | 293.8    | 312.4      | 332.3    | 688.4     | 743.3       | 840.5     |
| R   | 491.0    | 489.8      | 619.2    | 882.0     | 921.4       | 1119.8    |

## Pauses and request timing

Times in ms. Count, sum and max cover GC `Pause` records from JVM start through post, not concurrent phases or all safepoints. GC timestamps use JVM uptime, while request timings are relative to launcher startup. C's longest pause is a 167.926 ms Full GC logged at 31708 ms on the JVM-uptime clock; the retained records do not determine its position relative to the first marked model request. ΔGC is the sum between idle and post, not just the turn. Create ends at response headers. Turn starts before `sessions/create` and ends at the first observed `completed`, including model wait and polling every 400 ms plus request time. Loop spans sending the tool call to receiving its result in the next model request. Glob is only `measurements.executionDurationMs` from `session-activity/query`.

| Run | Pauses | Sum     | Max     | ΔGC     | Create | Turn | Loop | Glob | HTTP |
| --- | ------ | ------- | ------- | ------- | ------ | ---- | ---- | ---- | ---- |
| A   | 7      | 54.005  | 17.501  | 14.327  | 130    | 6307 | 1387 | 15   | 19   |
| B   | 29     | 146.766 | 21.061  | 42.597  | 117    | 6195 | 1449 | 21   | 19   |
| C   | 25     | 503.416 | 167.926 | 244.734 | 119    | 8158 | 1393 | 16   | 23   |
| D   | 18     | 220.985 | 33.245  | 81.034  | 121    | 6170 | 1406 | 17   | 19   |
| R   | 7      | 76.551  | 36.143  | 14.978  | 121    | 7142 | 1457 | 16   | 21   |

No errors in 101 warm health and Web Shell requests (including 76 polls); 5/5 turns completed with transcript proof. Each real read-only `glob` used a wildcard, returned the expected synthetic filename to the model and recorded success. HTTP counts exclude model and internal traffic.

## Interpretation and limits

- R minus A: readiness +847 ms, turn +835 ms, JVM PSS −5.5/−38.1/−9.4 MiB. This includes initialization differences, not a confidence interval. B and D turn differences from A are smaller than this drift.
- Relative to A, B's JVM PSS was 131.7 MiB lower idle and 205.4 MiB lower post; D's was 202.7 and 296.3 MiB lower. C's JVM PSS was only 14.1 MiB lower than B's post. C's 167.926 ms full pause does not explain the entire 1963 ms turn difference versus B: request to first marked model arrival alone took 3677 versus 1792 ms. No causal attribution.
- One warm turn per candidate, two defaults, fixed order on a shared host. No concurrency, sustained load, tail percentiles, real provider, large workspace, heap exhaustion, CPU isolation, cold comparison or cross-host validation. No production recommendation or CI acceptance.

## Evidence and cleanup

Only the final sequence is reported. The first attempt placed the fixture outside the managed workspace, so `glob` returned no match. The second completed A–D but R failed before model dispatch (`workspace_unavailable` despite matching copied file hashes). Neither attempt contributed samples. All 10 launchers in the final sequence exited normally. Workers still alive 5 s later were stopped after verifying process identity. No live processes remained in the test namespaces. Raw records and scripts are not included.
