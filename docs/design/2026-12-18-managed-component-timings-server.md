# Managed Agent Session Component Timings (Server & CLI Opt-In)

[English](2026-12-18-managed-component-timings-server.md) | [简体中文](2026-12-18-managed-component-timings-server.zh-CN.md)

Status: Implemented (Slice S2 — Server collector, capability gate, read-only routes, and `managed-local` default opt-in)
Date: 2026-12-18

## Problem Statement

During early dogfooding of Managed Agent Usage & Time diagnostics, engineers need to see where latency is spent across inter-component hops inside a Session (Harness claim/exchange, Runtime worker calls and SSH endpoint resolution, Session Store commits and artifact/publication I/O, client-files relay, and event/turn dispatch) without deploying an external OpenTelemetry/OTLP backend and without modifying persisted Turn tables. At the same time, production deployments must be able to keep the feature completely disabled by default with zero runtime overhead and turn it off with a single configuration toggle.

## Goals & Non-Goals

### Goals

- Capture inter-component `managed_agent.*` span durations per `(tenantId, sessionId)` in bounded process-local memory via a `ManagedTracer` decorator (`ComponentTimingTracer`) without altering OpenTelemetry export behavior.
- Work independently when `qwen.managed-agent.telemetry.enabled=false` (no OTLP backend required), compose transparently over `OtelManagedTracer` when both flags are enabled, and stay strictly `ManagedTracer.NOOP` (zero overhead) when both flags are disabled.
- Propagate `(tenantId, sessionId, turnId)` across nested spans, detached spans (`startDetached()` + `makeCurrent()`), and cross-thread wrappers (`wrap(...)`, `inCurrentContext()`) so child spans such as `managed_agent.runtime.worker_call` and `managed_agent.runtime.ssh.resolve_endpoint` inherit their owning Session accurately while preventing cross-tenant or cross-session leakage.
- Gate visibility with `WebShellSessionCapabilities.componentTimings` (exposed as `true` only when `sessionComponentTimingsEnabled && visible && tasks`, omitted when disabled) and expose two read-only diagnostic routes backed by a dedicated controller (`ManagedComponentTimingsController`).
- Support optional external trace URL rendering on recent Turns via `qwen.managed-agent.telemetry.trace-url-template` with strict HTTP(S) scheme validation.
- Enable the feature by default in the `managed-local` CLI front door (`packages/cli/src/serve/managed-local-serve.ts`) while allowing explicit environment override (`QWEN_MANAGED_AGENT_TELEMETRY_SESSION_COMPONENT_TIMINGS_ENABLED=false`).

### Non-Goals

- Persisting component timing samples to MySQL/H2 or modifying `V1__managed_schema.sql` / Turn DAOs.
- Aggregating timings across multiple control-plane replicas (`scope` is explicitly `"process_memory"`).
- Implementing Web Shell UI panels (handled separately by Slice S3) or modifying `ManagedDiagnosticsController` (reserved for Slice S4).

## Architecture & Design Decisions

### 1. Configuration & Safe Trace URL Template

`ManagedAgentProperties.Telemetry` adds two properties (both exposed in `application.yml` and documented in `configuration-descriptions.json` / generated configuration references):

- `qwen.managed-agent.telemetry.session-component-timings-enabled` (env: `QWEN_MANAGED_AGENT_TELEMETRY_SESSION_COMPONENT_TIMINGS_ENABLED`, default `false`). Exposed to `control-plane` via `ManagedAgentSettings.isSessionComponentTimingsEnabled()`.
- `qwen.managed-agent.telemetry.trace-url-template` (env: `QWEN_MANAGED_AGENT_TELEMETRY_TRACE_URL_TEMPLATE`, default `""`).

`Telemetry.validate()` always validates `traceUrlTemplate` when non-blank (even when `telemetry.enabled=false`):

- Length capped at 1024 characters; control characters, whitespace, `<`, `>`, `"`, `'`, and `\` are rejected.
- Must start with `http://` or `https://` (case-insensitive), contain `{traceId}`, and contain no other `{` or `}` characters.
- Substituting `{traceId}` with a 32-hex sample must parse as a valid `java.net.URI` with scheme `http`/`https`, non-blank host, and `userinfo == null`.
- `renderTraceUrl(template, traceId)` fails closed (`null`) if `traceId` is not a valid non-zero 32-character lowercase hex W3C trace ID or if the template fails validation.

### 2. Tracer Assembly & Zero-Overhead Default

`ManagedTelemetryConfiguration` registers a `SessionComponentTimingCollector` bean and wires `ManagedTracer` across all four flag combinations:

| `telemetry.enabled` | `session-component-timings-enabled` | `ManagedTracer` Bean                                       |
| ------------------- | ----------------------------------- | ---------------------------------------------------------- |
| `false`             | `false`                             | `ManagedTracer.NOOP` (zero overhead)                       |
| `false`             | `true`                              | `ComponentTimingTracer(ManagedTracer.NOOP, collector)`     |
| `true`              | `false`                             | `OtelManagedTracer(openTelemetry, inboundForceSampled)`    |
| `true`              | `true`                              | `ComponentTimingTracer(OtelManagedTracer(...), collector)` |

### 3. Cross-Span Context Propagation & Tenant/Session Isolation

`ComponentTimingTracer` maintains a `ThreadLocal<TimingFrame>` stack alongside the delegate tracer:

- Every started span (including non-collected parent spans such as `managed_agent.runtime.tool_execute`) exposes its live `volatile` `(ownTenantId, ownSessionId, ownTurnId)` so attributes populated after `start()` are immediately visible to child spans.
- Detached spans (`startDetached()`) capture their parent frame at creation time and activate themselves via `SpanHandle.makeCurrent()`, ensuring nested calls like `managed_agent.runtime.ssh.resolve_endpoint` inside `managed_agent.runtime.worker_call` inherit the Session even when `end()` executes on an asynchronous HTTP client thread.
- `wrap(Runnable)`, `wrap(Callable)`, `wrap(Supplier)`, `inCurrentContext()`, and `wrap(ExecutorService)` propagate the frame across threads and restore (or `remove()` when null) the worker thread's previous frame in `finally` to avoid thread-pool leakage.
- `root()`, explicit `parent(TraceContext)`, and `makeCurrent(TraceContext)` sever inheritance of ambient thread-local session identity.
- If a child span overrides `managed_agent.tenant_id` to a different tenant, it never inherits the parent's `session.id` or `managed_agent.turn_id`; if it overrides `session.id`, it never inherits the parent's `managed_agent.turn_id`.

### 4. Bounded In-Memory Collector & Sanitization

`SessionComponentTimingCollector` stores data strictly keyed by `(tenantId, sessionId)`:

- **Session LRU bound**: at most 256 active session buckets (`ConcurrentHashMap` + monotonic `accessSequence`; eviction runs under an isolated lock only when capacity is exceeded).
- **Per-session bounds**: bounded sample window threshold of 200 observations (sets `truncated=true` beyond 200 without retaining raw sample arrays), at most 5 fixed group accumulators, and at most 20 top slow calls ordered by `durationMs DESC, startedAt DESC`. Per-session synchronization eliminates cross-session lock contention.
- **5 fixed groups (21 target `managed_agent.*` spans)**:
  - `harness`: `managed_agent.turn.claim_wait`, `managed_agent.harness.exchange`
  - `runtime_worker`: `managed_agent.runtime.provision`, `managed_agent.runtime.worker_call`, `managed_agent.runtime.ssh.resolve_endpoint`, `managed_agent.runtime.observation_pull`, `managed_agent.package.prepare`, `managed_agent.child_workspace.git`
  - `session_store`: `managed_agent.session_store.commit`, `managed_agent.artifact.read`, `managed_agent.publication.upload`, `managed_agent.publication.verify`
  - `client_files`: `managed_agent.client_files.relay`
  - `event_dispatch`: `managed_agent.event_transport.publish`, `managed_agent.event_transport.consume`, `managed_agent.turn.admit`, `managed_agent.turn.dispatch`, `managed_agent.turn.wake`, `managed_agent.turn.recover`, `managed_agent.side_query.execute`, `managed_agent.operation.execute`
- **13 extracted phase keys**: `claim_wait_ms` (from `turn.claim_wait` duration), `enqueue_ms`, `queue_wait_ms`, `execution_ms`, `provision_ms` (from `runtime.provision` duration), `prepare_ms`, `dns_ms`, `connect_ms`, `tls_ms`, `response_headers_ms`, `response_body_ms`, `ssh_connection_ms`, `ssh_forward_ms`.
- **Sanitization**: `route` accepts only low-cardinality `http.route` paths starting with `/` (max 128 chars, rejecting `://`, `?`, `#`, `@`, `\`, `..`, `.sock`, `/tmp/`, `/var/run/`, whitespace/control chars). `outcome` accepts only `[A-Za-z0-9._-]{1,64}`. No payloads, tokens, hostnames, or socket paths are retained.

### 5. Capability Gate & Read-Only API Contract

- `ApiModels.WebShellSessionCapabilities` adds `@JsonInclude(JsonInclude.Include.NON_NULL) Boolean componentTimings` with a backwards-compatible constructor overload. `ManagedAgentService` sets it to `Boolean.TRUE` only when `sessionComponentTimingsEnabled && visible && tasks` (otherwise `null`, omitted from JSON).
- `ManagedComponentTimingsController` mounts:
  - `GET /v1/agents/sessions/{sessionId}/component-timings`
  - `POST /api/agent/web-shell/v1/session-component-timings/query` (reusing `WebShellSessionRequest`, which rejects unknown JSON fields via `@JsonAnySetter`)
- Both routes require `TenantContext.requireActorId()` and `sessions.requireReadableSession(tenantId, actorId, sessionId)`, return `Cache-Control: no-store, private`, and respond with `schemaVersion: 1`, `scope: "process_memory"`, and:
  - When disabled: `availability: "disabled"`, `capturedSince: null`, `updatedAt: null`, `truncated: false`, empty `groups`/`slowCalls`/`recentTurns` without querying the collector or turn store.
  - When enabled: `availability: "available"` or `"not_recorded"`, collector groups/slowCalls, and up to 20 recent Turns read from `AgentStateStore` (`listTurns` + `findTurn` to read `TurnRecord.traceContext()`).

### 6. CLI `managed-local` Front-Door Default

`packages/cli/src/serve/managed-local-serve.ts` injects `'qwen.managed-agent.telemetry.session-component-timings-enabled': true` into `SPRING_APPLICATION_JSON` unless the user explicitly sets `QWEN_MANAGED_AGENT_TELEMETRY_SESSION_COMPONENT_TIMINGS_ENABLED` in the process environment, so dogfooding works out of the box while still allowing one-flag opt-out via environment variable.

## Constraints & Risks

- **Process-local scope**: Readings reflect only the handling server instance's in-memory buffer since boot (or LRU eviction), never durable history. Clients must display `scope: "process_memory"` and `truncated` honestly.
- **N+1 Turn lookup bounded at 20**: Resolving `TurnRecord.traceContext()` for up to 20 recent turns issues at most 20 primary-key lookups per diagnostic query; this endpoint is an on-demand diagnostic route and never sits on the Turn hot path.
- **OpenAPI & TypeScript client sync**: Slice S3 / parent integration should regenerate Web Shell / SDK TypeScript types from `managed-agent-public-api.openapi.json` if generated types are used.

## Validation & Acceptance Criteria

- Java unit/contract/architecture tests pass: `SessionComponentTimingCollectorTest`, `ComponentTimingTracerTest`, `ManagedComponentTimingsControllerTest`, `ManagedTelemetryIntegrationTest`, `ManagedAgentSessionCapabilitiesTest`, `ModuleArchitectureTest`, `SurfaceRegistryGateTest`, `ManagedAgentApiContractTest`, `SurfaceAdmissionAcceptanceTest`, `ManagedAgentPropertiesTest`.
- Dual Checkstyle (`checkstyle-google`, `checkstyle-alibaba`) and SpotBugs pass with zero violations across all 14 Maven modules.
- `node scripts/generate-managed-agent-configuration-reference.mjs --check` and `node --test scripts/tests/generate-managed-agent-configuration-reference.test.mjs` pass.
- CLI tests pass: `managed-local-serve.test.ts`, `managed-local-serve.frontdoor.test.ts`, `capability-parity.test.ts`, plus ESLint and TypeScript typecheck.
