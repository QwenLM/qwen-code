# Managed Local H2 diagnostics

[English](managed-local-db-diagnostics.md) | [简体中文](managed-local-db-diagnostics.zh-CN.md)

## Gap and scope

At 28-way concurrency on 0.31.1, observing a 75 ms commit P95 required JVM instrumentation. Pool gauges show current waiters, not durations; JDBC spans require active traces. Measure file H2 only. Leave MySQL, the URL, pool lifecycle, transactions, list queries, scheduling and HTTP surfaces unchanged.

## Collection and use

Start Managed Local with `QWEN_MANAGED_AGENT_TELEMETRY_METRICS_EXPORT_ENABLED=true` and `QWEN_MANAGED_AGENT_TELEMETRY_OTLP_METRICS_ENDPOINT=http://127.0.0.1:4318/v1/metrics` pointing to a trusted local OTLP HTTP receiver. This enables the existing server metrics stream, not just database metrics. No tracing required. Restart without the switch to disable.

`ManagedLocalConfiguration` installs `ManagedLocalDbDiagnostics` before pool initialization only when opted in. The Druid binder in `ManagedTelemetryConfiguration` connects it to Micrometer. Starting at binding, read timer counts and total durations (including failures):

- `managed.local.db.execute`: JDBC execute/query/update/batch calls, one per batch, excluding result consumption.
- `managed.local.db.commit`: explicit JDBC commits, not rollbacks or implicit commits. Read the approximate process-local sliding P95, not a fleet percentile.
- `managed.local.db.acquire`: pool checkout including wait, validation and connection creation, not just queue time.

With tracing active, `execute` also includes the tracing filter's SQL parsing and `commit` includes synchronous span-end work; compare H2 timings under the same tracing configuration.

`managed.local.db.file.bytes` reads the main MVStore file size only on gauge observation, without following a final symlink. Unavailable means NaN, not zero. The diagnostics parses no SQL, runs no extra queries, starts no threads and adds no diagnostic labels; meters carry no SQL text, parameters, paths or secrets. Only commit configures client-side percentiles. Disabled adds no filter or file probes.

## Acceptance

Run `ManagedLocalDbDiagnosticsTest` with private temporary file H2. Check disabled versus enabled wiring, exact deltas, failed SQL, rollback, saturation, percentile, safe gauge and bounded metadata. Compare warm queries with and without collection separately; timing is not a CI threshold. The historical P95 is context, not a target. No open decisions.
