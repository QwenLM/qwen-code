# S5.7f: Optional heap for the local Managed control plane

[English](managed-local-optional-heap.md) | [简体中文](managed-local-optional-heap.zh-CN.md)

**Proposal, not implemented, 2026-12-31.** Keep JVM ergonomics by default. Evaluate one explicit `-Xms64m -Xmx512m` preset for personal managed-only launches. The pair was measured together. `512m` is a candidate, not a supported setting, a safe minimum or a process memory limit.

## Evidence and limits

- [#23366](https://github.com/QwenLM/qwen-code/pull/23366): after one warm turn the heap-only arm used 205.4 MiB less Java PSS than baseline. Adding Serial GC saved another 14.1 MiB but saw a 167.926 ms Full GC.
- [#23394](https://github.com/QwenLM/qwen-code/pull/23394) ([report](../reports/s57c12.md)): with automatic CPU sizing, lowering the maximum from 768 to 512 MiB reduced four-way terminal PSS by 58.1 MiB but raised pauses from 13 to 18. Repeating the default shifted median turn time by 2160 ms. The lowest-PSS arm also changed CPU count.
- Local sanitized S5.7e ([#23409](https://github.com/QwenLM/qwen-code/blob/ca68c2d1c0bd9227c5ac03c9132c440300f9ec5d/docs/reports/s57e.md)), forward/reverse order: after four concurrent turns, Java PSS fell by 228.8/204.6 MiB with the original launcher and 233.7/309.3 MiB with lazy loading, each against its own default. Pauses rose from 2–3 to 21–25. Default warm readiness with the original launcher drifted by 13860 ms. Do not attribute heap savings to loading changes.

These are single-host Linux x64 snapshots with simulated model traffic, not peaks, sustained capacity or latency guarantees. Do not pool builds. Native memory, Harness, Worker and overlapping training still need headroom.

## Current launch paths

[Foreground](../../packages/serve/src/support/commands/serve.ts) `qwen serve --managed --managed-only` and [background](../../packages/serve/src/support/commands/daemon.ts) `qwen daemon start --managed --managed-only` converge on `runManagedLocalServe`. [Manual restart](../../packages/serve/src/support/commands/daemon-managed.ts) reconstructs arguments from discovery; [update restart](../../packages/serve/src/managed-local-serve.ts) uses `updateRestartArgv` and a rebuilt environment. The [standalone launcher](../../scripts/package-managed-agent-reference.mjs) under systemd and the [container](../../packages/managed-agent-server/Dockerfile) run Java directly. Their deployment environments are separate; arguments after the JAR are application arguments.

## Proposed contract

1. Only the personal managed-only Java server qualifies. Exclude team mode even when it implies managed-only, dual mode, Legacy, standalone deployments, Harness, Worker, probes, extraction and training. No forced CPU count or collector.
2. The [managed schema](../../packages/settings/src/config/managed-settings-schema.ts) has Java location and database settings, not heap options. Prefer its existing trusted scope merge (SystemDefaults, User, System) and [Java lookup](../../packages/serve/src/managed-local-runtime.ts) isolation: skip Workspace and environment files. Do not overload `managed.javaHome`. Resolve independently of Java selection on each launch, including restarts. No CLI or environment override, discovery persistence or live reload.
3. Absent means identical arguments, cache key and behavior. Accept only the exact approved preset; reject empty, malformed, wrong-type or unknown values and conflicting explicit heap flags before spawning Java. Report the setting and remedy, not raw input. Never split strings or pass arbitrary JVM options. Keep filtering `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS` and `_JAVA_OPTIONS`; these are not competing settings.
4. Apply the pair once before `-jar` alongside the existing AOT decision, on both initial launch and retry. Never silently relax the heap after failure.

## CDS and recovery

The [runtime cache](../../packages/serve/src/managed-local-runtime-cache.ts) keys on schema, server digest and Java path, size and mtime, not heap. Keep isolated post-start training (`-XX:ArchiveClassesAtExit`) unchanged. Reuse the cache only if default → preset → default works with the same archive. Verify positive `application.jsa` RSS in `smaps` after training completes and restarting; `-Xshare:auto` can skip sharing. If compatibility fails, withhold the preset pending a separate cache decision.

Preserve extracted-JAR startup without an archive and verified fat-JAR startup when caching is disabled or unavailable. On eligible cached startup failure only, stop the failed child, invalidate the entry and retry the verified fat JAR once with the same heap and AOT choice. Surface final failure; no OOM restart loop.

## Release and acceptance gates

- Before any opt-in pilot, test all launch and restart paths, missing and invalid inputs, scope conflicts, filtered environments, AOT on/off, cold/warm, corrupt cache and retry. Check actual JVM flags, unchanged excluded processes and unchanged defaults. Roll back by removing the effective choice and restarting; verify automatic sizing and existing sessions without deleting data.
- Pair identical builds in alternating order with repeated defaults on multiple host sizes. Run 1, 4 and higher concurrency, long contexts, large workspaces and sustained tool turns. Verify overlap, tool results and unique terminal events. Record readiness, p95/p99 turn latency, pause count/total/max, Full GC, Java and whole-tree PSS and peak memory.
- Step down isolated memory limits through training, load and recovery. Within the declared envelope require zero OOMs, kills, failed or lost turns and restart loops. Beyond it, require diagnosable failure and successful recovery after restoring headroom. Require repeatable Java PSS savings beyond baseline drift, no whole-tree peak regression and compliance with predeclared latency and GC budgets. Otherwise stop the pilot; passing does not change defaults.

## Open questions

Which setting name and preset label, if any, merit approval? Which JDKs, host limits, load duration, repetitions and numerical latency and pause budgets define the supported envelope? Agree before qualification.
