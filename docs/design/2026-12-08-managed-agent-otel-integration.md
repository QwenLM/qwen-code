# Managed Agent OpenTelemetry Integration

[English](2026-12-08-managed-agent-otel-integration.md) | [简体中文](2026-12-08-managed-agent-otel-integration.zh-CN.md)

Status: Phase 1 implemented, 2026-12-08. Current-state baseline checked against `main` at `cfd2193af7b`.

## 1. Problem and current state

Qwen Code's local CLI and `qwen serve` daemon already ship OpenTelemetry (OTel) tracing, metrics, and log correlation (`docs/developers/development/telemetry.md`, `docs/developers/daemon/19-observability.md`). In contrast, the Managed Agent stack — Java `managed-agent-server` (control plane + Runtime Broker), the pull-mode Node.js Hosted Harness (`qwen serve --profile hosted-harness`), and Runtime Workers — currently has no end-to-end distributed tracing:

1. **No OTel integration in `managed-agent-server`**:
   - `packages/managed-agent-server/server/pom.xml` declares only optional `spring-boot-starter-actuator` and `io.micrometer:micrometer-core`, exposing `/actuator/health`, `/actuator/info`, one health indicator (`harnessContractHealthIndicator`), and two claim-demand gauges (`managed.harness.claim.demand`, `managed.harness.claim.oldest_age`).
   - No `micrometer-tracing*`, `opentelemetry-*`, or OTLP exporter dependencies or `qwen.managed-agent.telemetry.*` configuration keys exist.
   - `RequestIdFilter` propagates only `X-Request-Id` into SLF4J MDC (`requestId`). Inbound W3C `traceparent` / `tracestate` headers are neither parsed nor forwarded.
   - `HarnessRequestChannel.HEADERS` allowlists only six protocol headers (`accept`, `accept-encoding`, `content-type`, `x-qwen-harness-protocol-version`, `x-qwen-harness-boot-id`, `x-qwen-client-id`), dropping `traceparent` / `tracestate` before queuing exchanges in `ma_harness_request`.
   - `HttpRuntimeTransport` and Runtime provisioners do not emit client spans or attach `traceparent` to Broker-to-Worker requests.
   - Existing `/v1/agents/sessions/{sessionId}/agent-trace`, `/stats`, `/context-usage`, and `/activity-stats` endpoints (`ManagedDiagnosticsController`) are SQL-projected business diagnostics, not OpenTelemetry traces or metrics.

2. **Tracing parity gaps inside Hosted Harness (`qwen serve --profile hosted-harness`)**:
   - Hosted Harness reuses `run-qwen-serve.ts` (`initializeTelemetry`, `daemonInboundTraceIdCaptureMiddleware`, `daemonTelemetryMiddleware`), so it can initialize the OTel SDK and extract inbound `traceparent`.
   - However, Hosted Harness executes turns through `packages/cli/src/serve/hosted-harness-session/turn.ts`, `hosted-harness-model.ts`, and `hosted-workspace-tool-turn.ts` rather than `GeminiClient.sendMessageStream`, `acp-integration/Session.ts`, or `CoreToolScheduler`. As a result, only `LoggingContentGenerator` (`qwen-code.llm_request`) and `HookEventHandler` (`qwen-code.hook`) emit core spans; **`qwen-code.interaction`, `qwen-code.tool`, `qwen-code.tool.execution`, `qwen-code.tool.blocked_on_user`, and `qwen-code.subagent` are not emitted**.
   - `POST /session/:id/prompt` replies `202` and runs the turn asynchronously; without handing the inbound parent context into `withInteractionSpan`, the background turn detaches from the request span.
   - Outbound calls from Hosted Harness back to internal control-plane services (`hosted-workspace-broker.ts` → Runtime Broker, `http-managed-session-store.ts` → Session Store) do not inject `traceparent`. Relying on the global OTel propagator does not work by default because `outboundCorrelation.propagateTraceContext` defaults to `false` to prevent leaking trace context to third-party LLM providers.
   - Several Hosted Harness–specific routes (such as `/session/:id/lifecycle`, `/session/:id/managed-runtime/continue`, `/session/:id/actions/:requestId/resolve`, and `/*/operations`) are missing from route classification in `packages/cli/src/serve/server/telemetry.ts`.

## 2. Goals and scope

The integration is organized into two complementary parts:

- **Part A — Serve-daemon parity**: Achieve end-to-end W3C trace stitching and GenAI/agent span parity with `qwen serve` + ACP child across `Caller → managed-agent-server → ma_harness_request → Hosted Harness → LLM / Tool / Hook / Subagent`, including log-trace correlation (`traceId` / `spanId` in MDC) and OTLP export.
- **Part B — Managed Agent–specific observability**: Instrument the distributed control plane, durable turn/operation scheduling, pull-claim queues, suspension/wake/takeover recovery, Runtime Broker provisioning and worker execution, Session Store commits, EventTransport (RocketMQ), Tool Publication / OSS, and MA orchestration extensions (Automation, Channels, Child Workspaces, Side Queries, Client Files Relay).

### Non-goals and constraints

- **Opt-in by default**: `qwen.managed-agent.telemetry.enabled` defaults to `false`. When disabled or when optional OTel JARs are excluded by an embedding host, runtime behavior, database bytes, and non-servlet embedding remain unchanged.
- **Module boundary compliance**: Preserve the Maven module dependency matrix enforced by `ModuleArchitectureTest` (`contracts`, `control-plane`, `runtime-*`, `persistence`, `adapters` must not gain Spring or OTel SDK compile dependencies; no split packages).
- **No new trace tables**: Reuse existing operational tables in `V1__managed_schema.sql` (in-place edit before formal release, no V2 migrations). Never write trace context into digest-protected payloads, idempotency digests, or `ma_session_journal_tx` hash chains.
- **Product-agnostic**: Keep DataWorks or other product-specific telemetry attributes and pipelines outside `managed-agent-server` (operators configure custom static tags via `resource-attributes` / `OTEL_RESOURCE_ATTRIBUTES`).
- **Worker security boundary**: Do not embed OTLP collector credentials or a heavy OTel SDK into untrusted/sandboxed local or SSH Runtime Worker processes. Preserve `LocalProcessRuntimeProvisioner.removeControlPlaneEnvironment`.
- **Sensitive content opt-in**: Never emit prompts, tool arguments/results, bearer tokens, signing keys, or credentials onto control-plane spans. Hosted Harness continues honoring `telemetry.includeSensitiveSpanAttributes` (default `false`).

## 3. Architecture and design decisions

| Decision                                           | Choice                                                                                                                                                                                                                                                                                        | Rationale                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Java OTel integration model                        | Built-in optional Spring Boot 3.5 integration (`micrometer-tracing-bridge-otel` + `opentelemetry-exporter-otlp` in `server/pom.xml`, `<optional>true</optional>`; `micrometer-registry-otlp` deferred to Phase 2)                                                                             | Zero external agent setup for operators, unified Micrometer Observation + OTel context for MVC/Actuator/custom spans, while keeping Phase 1 trace-only and leaving embedded hosts free of forced dependencies.                                                  |
| Cross-module tracing abstraction                   | Zero-dependency SPI in `contracts` (`com.alibaba.qwen.code.managedagent.contracts.telemetry`: `TraceContext`, `ManagedTracer`, `SpanScope`) with `ManagedTracer.NOOP` default                                                                                                                 | Respects `ModuleArchitectureTest` (`contracts` and `runtime-*` cannot import Spring; sibling modules depend only on `contracts`), keeps production code testable with simple fakes, and avoids zero-cost abstraction leaks when disabled.                       |
| Sync vs. async trace stitching                     | Parent-child spans for synchronous calls and immediate Turn dispatch; **Span Links** for delayed wakes, takeover/crash recovery, idempotent replays, child Sessions, and scheduled/channel triggers                                                                                           | Keeps normal single-turn execution in one readable waterfall trace, while preventing hours-long parked/resumed turns or multi-turn recoveries from producing broken or oversized traces.                                                                        |
| Durable trace storage                              | Zero DDL on `ma_harness_request` (reuse `headers_json`); add nullable `traceparent VARCHAR(128)` and `tracestate VARCHAR(512)` to existing async unit tables (`ma_turn`, `ma_operation` in Phase 1; `ma_tool_execution`, `ma_delivery`, `ma_side_query`, `ma_schedule_occurrence` in Phase 2) | Reuses existing lifecycle retention/retirement cleanup automatically, avoids extra joins/tables, keeps hot/hash-chained tables (`ma_session_head`, `ma_public_event`, `ma_session_journal_tx`) untouched, and isolates trace metadata from idempotency digests. |
| First-party internal propagation in Hosted Harness | Explicit header injection (`traceparent`, `tracestate`) on internal Broker (`hosted-workspace-broker.ts`) and Session Store (`http-managed-session-store.ts`) requests when OTel SDK is initialized                                                                                           | Decouples internal control-plane tracing from `outboundCorrelation.propagateTraceContext` (default `false`), which protects third-party LLM endpoints and user shell commands from unintended trace leakage.                                                    |
| Noise filtering                                    | Exclude `/actuator/health*`, idle `/internal/managed-harness-work/v1/poll`, and heartbeats from server request spans; trace SSE/WebSocket handshakes and discrete RPC frames rather than open stream lifetimes                                                                                | Prevents 20 s long-polls and liveness probes from drowning the trace backend while keeping claim/delivery latency visible on Turn and exchange spans.                                                                                                           |
| Service topology naming                            | Java control plane defaults to `service.name=qwen-managed-agent-server`; Hosted Harness uses `OTEL_SERVICE_NAME` (recommended `qwen-hosted-harness`)                                                                                                                                          | Produces a clear service map distinguishing control-plane scheduling, Harness agent reasoning, Runtime Broker/Worker execution, and external LLM providers.                                                                                                     |
| Cardinality control                                | High-cardinality IDs (`session.id`, `managed_agent.turn_id`, `managed_agent.operation_id`, `managed_agent.tenant_id`) live on spans and logs only — never on default metric tags                                                                                                              | Matches Qwen Code's `telemetry.metrics.includeSessionId=false` policy and protects metric backends from time-series explosion.                                                                                                                                  |

## 4. End-to-end trace topology

### 4.1 Normal Turn execution (single trace tree)

```mermaid
flowchart TD
    C["Caller / WebShell / ACP Client"] -->|"HTTP/ACP + traceparent"| API["Java: HTTP Server Span + managed_agent.turn.admit"]
    API -->|"persist traceparent in ma_turn (HTTP 202)"| DISP["Java: managed_agent.turn.dispatch (parent = ma_turn.traceparent)"]
    DISP --> CLAIM["Java: managed_agent.turn.claim_wait"]
    DISP --> EX["Java: managed_agent.harness.exchange (enqueue ma_harness_request.headers_json)"]
    EX -->|"work-poll delivers headers_json (traceparent)"| HREQ["Hosted Harness: qwen-code.daemon.request (POST /session/:id/prompt, 202)"]
    HREQ -->|"handoff parentContext to async Turn"| INT["Hosted Harness: qwen-code.interaction"]
    INT --> LLM["Hosted Harness: qwen-code.llm_request"]
    INT --> TOOL["Hosted Harness: qwen-code.tool"]
    TOOL --> BLK["Hosted Harness: qwen-code.tool.blocked_on_user"]
    TOOL --> EXEC["Hosted Harness: qwen-code.tool.execution"]
    TOOL --> HOOK["Hosted Harness: qwen-code.hook"]
    EXEC -->|"internal fetch + traceparent"| BRK["Java Runtime Broker: managed_agent.runtime.tool_execute"]
    BRK --> PROV["Java Runtime Broker: managed_agent.runtime.provision / attest"]
    BRK -->|"HttpRuntimeTransport + traceparent"| WRK["Java: managed_agent.runtime.worker_call -> Runtime Worker"]
    INT -->|"internal fetch + traceparent"| STORE["Java Session Store: managed_agent.session_store.commit"]
```

### 4.2 Delayed wake, takeover recovery, and async operations (Span Link)

```mermaid
flowchart LR
    T0["Original Turn Admission (ma_turn.traceparent)"] -.->|"Span Link"| WK["Java: managed_agent.turn.wake / recover"]
    WK -->|"new traceparent in ma_harness_request"| CONT["Hosted Harness: POST /session/:id/managed-runtime/continue"]
    CONT --> INT2["Hosted Harness: qwen-code.interaction (resumed)"]
    ACT["Approval HTTP Request (ma_operation.traceparent)"] -.->|"Span Link"| OP["Java: managed_agent.operation.execute (ACTION_RESPONSE)"]
    OP -.->|"Span Link to ma_turn.traceparent"| T0
```

## 5. Detailed design

### 5.1 Configuration (`qwen.managed-agent.telemetry.*`)

Add a nested `Telemetry` configuration group to `ManagedAgentProperties` (with read-only view `ManagedAgentSettings.Telemetry` only if consumed outside `server`; SDK setup stays strictly inside `server`) and document every property in `packages/managed-agent-server/configuration-descriptions.json` plus `docs/users/managed-agent-configuration-reference.md` via `scripts/generate-managed-agent-configuration-reference.mjs`:

| Property                                             | Env var (precedence: `QWEN_*` then `OTEL_*`)                                               | Default                     | Notes                                                                                                                                                                                               |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qwen.managed-agent.telemetry.enabled`               | `QWEN_MANAGED_AGENT_TELEMETRY_ENABLED`                                                     | `false`                     | Master switch for built-in OTel tracing/export.                                                                                                                                                     |
| `qwen.managed-agent.telemetry.service-name`          | `QWEN_MANAGED_AGENT_TELEMETRY_SERVICE_NAME` / `OTEL_SERVICE_NAME`                          | `qwen-managed-agent-server` | Exported as OTel `service.name`.                                                                                                                                                                    |
| `qwen.managed-agent.telemetry.otlp-endpoint`         | `QWEN_MANAGED_AGENT_TELEMETRY_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT`               | `http://127.0.0.1:4318`     | Base OTLP endpoint (for HTTP, appends `/v1/traces` only when no signal path suffix such as `/v1/traces` or `/api/otlp/traces` is present).                                                          |
| `qwen.managed-agent.telemetry.otlp-protocol`         | `QWEN_MANAGED_AGENT_TELEMETRY_OTLP_PROTOCOL` / `OTEL_EXPORTER_OTLP_PROTOCOL`               | `http/protobuf`             | Supports `http/protobuf` (default, optimal for L7 proxies and Aliyun AgentLoop / ARMS), `http` (alias normalized to `http/protobuf`), and `grpc`. Invalid values fail startup.                      |
| `qwen.managed-agent.telemetry.otlp-traces-endpoint`  | `QWEN_MANAGED_AGENT_TELEMETRY_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | `""`                        | Verbatim per-signal override for traces (no suffix appended; supports non-standard Aliyun AgentLoop / ARMS paths such as `/adapt_<token>/api/otlp/traces` or `/apm/trace/opentelemetry/v1/traces`). |
| `qwen.managed-agent.telemetry.otlp-headers`          | `OTEL_EXPORTER_OTLP_HEADERS`                                                               | `{}`                        | Auth/routing headers for OTLP export (e.g., `Authentication`, `x-arms-license-key`, `x-cms-workspace`); never logged or exposed in preflight output.                                                |
| `qwen.managed-agent.telemetry.sampling-ratio`        | `QWEN_MANAGED_AGENT_TELEMETRY_SAMPLING_RATIO`                                              | `1.0`                       | Validated `0.0..1.0`; uses `ParentBased(TraceIdRatioBased)`.                                                                                                                                        |
| `qwen.managed-agent.telemetry.inbound-force-sampled` | `QWEN_MANAGED_AGENT_TELEMETRY_INBOUND_FORCE_SAMPLED`                                       | `true`                      | Mirrors `qwen serve`'s forced sampling for valid inbound `traceparent`; set `false` to honor caller `sampled=0`.                                                                                    |
| `qwen.managed-agent.telemetry.resource-attributes`   | `OTEL_RESOURCE_ATTRIBUTES`                                                                 | `{}`                        | Static resource attributes merged with `OTEL_RESOURCE_ATTRIBUTES` (config overrides env on key conflict, matching `qwen-code`). `service.version` is reserved.                                      |

_(OTLP metrics properties — `otlp-metrics-endpoint` and `metrics-export-enabled` — are deferred to Phase 2 alongside `micrometer-registry-otlp`.)_

### 5.2 Java module architecture and context propagation

#### Contracts SPI (`packages/managed-agent-server/contracts`)

Introduce package `com.alibaba.qwen.code.managedagent.contracts.telemetry` with pure JDK 21 types only:

- **`TraceContext`**: Immutable record `(String traceparent, String tracestate)` with static `parse(String traceparent, String tracestate)` validating W3C format (matching `packages/core/src/telemetry/daemon-tracing.ts`: version `00` strictly 55 chars with non-zero 32-hex `traceId` and non-zero 16-hex `spanId`, future versions `01..fe` allowed, rejected `ff`, `tracestate` trimmed and bounded to `<= 512` visible ASCII bytes). Invalid inputs return `null` without throwing.
- **`ManagedTracer`**: Narrow port with `ManagedTracer.NOOP` singleton:
  - `Optional<TraceContext> currentContext()`
  - `TraceContext extract(Function<String, String> headerGetter)`
  - `void inject(BiConsumer<String, String> headerSetter)` (and `inject(TraceContext, BiConsumer<String, String>)`)
  - `SpanBuilder spanBuilder(String name)` supporting `.kind(SpanKind)`, `.parent(TraceContext)`, `.link(TraceContext)`, `.attribute(String, String|long|boolean)`, and `.start()` returning `SpanScope extends AutoCloseable`.
  - `Runnable wrap(Runnable task)` / `<T> Supplier<T> wrap(Supplier<T> task)` / `Executor wrap(Executor executor)` for explicit cross-thread propagation.
- **`SpanScope`**: `AutoCloseable` with `setAttribute(...)`, `recordError(Throwable)`, `setErrorStatus(String errorType, String boundedMessage)`, `setOkStatus()`, and `Optional<TraceContext> traceContext()`.

#### Server Auto-Configuration (`packages/managed-agent-server/server`)

- Add `<optional>true</optional>` dependencies to `server/pom.xml` (versions inherited from `spring-boot-starter-parent:3.5.16`):
  - `io.micrometer:micrometer-tracing-bridge-otel`
  - `io.opentelemetry:opentelemetry-exporter-otlp`
  - _(Phase 2)_ `io.micrometer:micrometer-registry-otlp`
- New `ManagedTelemetryConfiguration` in `server`:
  - Guarded by `@ConditionalOnClass(name = {"io.opentelemetry.api.OpenTelemetry", "io.micrometer.tracing.Tracer"})` and `@ConditionalOnProperty(prefix = "qwen.managed-agent.telemetry", name = "enabled", havingValue = "true")`.
  - Configures `OpenTelemetry` SDK (`BatchSpanProcessor` with bounded queue/export timeout so collector outages never stall business threads), W3C `W3CTraceContextPropagator`, resource attributes, sampler, and bridges into Spring Boot's Micrometer `ObservationRegistry` + `OtelTracer` so Spring MVC HTTP server observations and custom `ManagedTracer` spans share one active OTel `Context`.
  - Registers an `ObservationPredicate` to skip noise routes: `/actuator/health*`, `/internal/managed-harness-work/v1/poll`, and heartbeat endpoints.
  - Provides `@ConditionalOnMissingBean(ManagedTracer.class)` fallback returning `ManagedTracer.NOOP` so disabled mode and embedded hosts without optional JARs stay completely unaffected.
- **MDC & `RequestIdFilter` integration**:
  - Keep `RequestIdFilter` owning `X-Request-Id` / MDC `requestId`.
  - Micrometer Tracing automatically populates MDC `traceId` and `spanId` when tracing is enabled. For disabled/unsampled requests that carry a valid inbound `traceparent`, a lightweight pre-auth capture in `RequestIdFilter` (or an adjacent filter) can optionally populate `traceId` in MDC for log-join parity with `daemonInboundTraceIdCaptureMiddleware`.
  - Update `server/src/main/resources/application.yml` `logging.pattern.correlation` to emit `[%X{requestId}]` and `[%X{traceId},%X{spanId}]` only when present, preserving clean log lines when empty.
- **Virtual threads and `CompletableFuture` propagation**:
  - `HarnessCoordinator`, `HarnessPoolConnector`, `RuntimeBrokerService`, and `HttpRuntimeTransport` dispatch work across virtual threads, named executors, and `CompletableFuture` pipelines.
  - Wrap managed task executors via `ManagedTracer.wrap(Executor)` in `ExecutionConfiguration`, and pass explicit `TraceContext` values (loaded from DB or captured before async dispatch) whenever starting background coordination or `CompletableFuture` callbacks so parent context is never silently dropped across threads.

### 5.3 Database schema reuse (`V1__managed_schema.sql`)

No new tables are created. All changes are in-place edits to `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql`:

1. **Zero-DDL reuse — `ma_harness_request`**:
   - Existing `headers_json MEDIUMTEXT NOT NULL` carries allowlisted headers for pull-mode exchanges.
   - Extend `HarnessRequestChannel.HEADERS` with `"traceparent"` and `"tracestate"` (both validated via `TraceContext.parse` before insertion).
   - `hosted-harness-work-poll.ts` already forwards all non-`LOCAL_HEADERS` entries in `request.headers` directly into local Express dispatch, so `traceparent` / `tracestate` reach `daemonTelemetryMiddleware` with zero protocol version bump.

2. **Phase 1 nullable columns**:
   - **`ma_turn`**:
     ```sql
     traceparent VARCHAR(128) COMMENT 'Optional W3C traceparent captured at Turn admission; trace-only and excluded from payload_digest.',
     tracestate VARCHAR(512) COMMENT 'Optional W3C tracestate captured at Turn admission; trace-only and excluded from payload_digest.',
     ```
   - **`ma_operation`**:
     ```sql
     traceparent VARCHAR(128) COMMENT 'Optional W3C traceparent captured at operation admission; trace-only and excluded from request_digest.',
     tracestate VARCHAR(512) COMMENT 'Optional W3C tracestate captured at operation admission; trace-only and excluded from request_digest.',
     ```

3. **Phase 2 nullable columns** (same two columns, added when instrumenting each subsystem):
   - `ma_tool_execution` (correlates background tool execution and `ma_runtime_stage` observation pulls back to the originating Turn/Tool span). Stored at execution admission and read back with each background run the observation puller finds, so `observation_pull` can link to it.
   - `ma_delivery` (correlates Channel delivery retries). `SESSION_MESSAGE` and `CHILD_RESULT` rows leave both columns `NULL`: scan workers write them, and no span reads them.
   - `ma_side_query` (correlates async BTW/recap preparation and execution with the admission).
   - `ma_schedule_occurrence` (correlates scheduled and manual Automation trigger retries).

4. **Strict persistence invariants**:
   - `traceparent` and `tracestate` MUST NEVER enter `payload_digest`, `request_digest`, `ma_session_journal_tx`, or any canonical digest calculation.
   - Idempotent replays (`Idempotency-Key` hits) MUST NOT overwrite the stored `traceparent`/`tracestate`; the replay HTTP span may add a Span Link to the stored original context.
   - Hot/hash-chained tables (`ma_session_head`, `ma_public_event`, `ma_session_journal_tx`) stay unchanged. Wake recovery looks up the original context via `ma_turn` (keyed by `prompt_id` / `turn_id`) or `ma_operation`.

### 5.4 Part A: Hosted Harness parity (TypeScript)

1. **Turn root span (`qwen-code.interaction`)**:
   - In `packages/cli/src/serve/hosted-harness-session/turn.ts`, capture the active OTel `Context` (re-parented from inbound `traceparent` by `daemonTelemetryMiddleware`) during `admitPrompt` before returning `202`.
   - Wrap the background turn execution (`runHostedHarnessTextTurn` / `runHostedWorkflowTurn` and pre-model resumed tool batches) in `withInteractionSpan(...)` (from `packages/core/src/telemetry/session-tracing.ts`, widening its first parameter from `Config` to a narrow structural view providing `getSessionId()`, `getApprovalMode()`, and optional `getTelemetryUserId()` so `turn.ts` can open the span before `hosted-harness-model.ts` runs `loadCliConfig`) using the captured parent context, setting standard GenAI attributes (`gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name=qwen-code`, `gen_ai.conversation.id=sessionId`, `session.id`, `qwen-code.prompt_id`, `qwen-code.approval_mode`, `qwen-code.turn_status`).
   - Do the same in `takeover-routes.ts` (`POST /session/:id/managed-runtime/continue`) for resumed turns, passing the recovery request's parent context so resumed `qwen-code.interaction` attaches cleanly to Java's `managed_agent.turn.wake` / `recover` span.
   - Because `LoggingContentGenerator` already creates `qwen-code.llm_request` from the active OTel context, every LLM call inside `hosted-harness-model.ts` automatically parents under `qwen-code.interaction`.

2. **Tool, approval wait, and subagent spans (`qwen-code.tool*`, `qwen-code.subagent`)**:
   - In `packages/cli/src/serve/hosted-workspace-tool-turn.ts`, wrap each tool call lifecycle with the existing `session-tracing.ts` helpers:
     - `startToolSpan(...)` covering full tool lifecycle (`gen_ai.operation.name=execute_tool`, `gen_ai.tool.name`, `gen_ai.tool.call.id`, `tool.call_id`, `session.id`, `tool.failure_kind`).
     - `startToolBlockedOnUserSpan(...)` around live approval polling and parked approval / user-question waits (`decision`, `source`). A wait that parks ends its spans at the park: `decision=parked`, the tool span without an outcome, and the interaction span as `ok`. The resumed Turn opens new spans.
     - `startToolExecutionSpan(...)` around the actual execution phase (Broker dispatch / workspace tool execution / MCP execution), executing inside `runInToolSpanContext` so outbound Broker calls parent under `qwen-code.tool.execution`.
   - Wrap Hosted child-agent launches (`agent` tool / foreground & background child invocations) with `startSubagentSpan(...)` (recording `qwen-code.subagent.*` attributes and parenting child creation calls to Java under it).
   - Respect `telemetry.includeSensitiveSpanAttributes` (default `false`) consistently through `session-tracing.ts` without duplicating redaction logic.

3. **First-party internal trace propagation**:
   - Add a small helper in `packages/core/src/telemetry/trace-context.ts` (e.g., `getInternalTracePropagationHeaders()`) that formats `traceparent` (and `tracestate` when present) from the active span whenever `isTelemetrySdkInitialized()` is `true`, **independent of `outboundCorrelation.propagateTraceContext`**.
   - Attach these headers in `packages/cli/src/serve/hosted-workspace-broker.ts` (line ~1424) and `packages/core/src/managed-runtime/http-managed-session-store.ts` (lines ~3081, ~4047) on requests sent to the first-party Runtime Broker and Managed Session Store.
   - Outbound third-party LLM `fetch` calls remain governed strictly by `outboundCorrelation.propagateTraceContext` (default `false`).

4. **Hosted Harness route classification**:
   - Update `packages/cli/src/serve/server/telemetry.ts` so Hosted Harness–specific routes (`/session/:id/lifecycle`, `/session/:id/managed-runtime/continue`, `/session/:id/managed-runtime/cancel`, `/session/:id/actions/:requestId/resolve`, `/session/:id/automations/operations`, `/session/:id/children/operations`, `/session/:id/messages/operations`, `/session/:id/channels/operations`, `/session/:id/hooks/operations`, `/session/:id/mcp/operations`, `/session/:id/events/push`, `/side-queries*`) receive canonical low-cardinality `http.route` templates instead of falling through unclassified.

5. **Multi-tenant user identity guard**:
   - Do not set a process-wide `QWEN_TELEMETRY_USER_ID` on multi-tenant Hosted Harness instances (consistent with `docs/developers/development/telemetry.md`). If per-actor `gen_ai.user.id` is needed later, it must be an explicit opt-in per-session/turn pseudonymous identifier, not a process global.

### 5.5 Part B: Managed Agent–specific spans and attributes

All MA-specific spans use the `managed_agent.*` namespace and attach low-cardinality correlation attributes (`managed_agent.tenant_id`, `session.id`, `managed_agent.turn_id`, `managed_agent.operation_id`, `managed_agent.operation_kind`, `managed_agent.request_id` where applicable):

| Layer                                       | Span name                                                                                                                                                                                                      | Kind                    | Key attributes & linkage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public / WebShell / ACP HTTP                | Standard `http.server.request` (enriched)                                                                                                                                                                      | `SERVER`                | `managed_agent.surface` (`public`/`webshell`/`acp`/`internal`), `managed_agent.tenant_id`, `session.id`, `managed_agent.request_id`                                                                                                                                                                                                                                                                                                                                                                                                      |
| Turn admission                              | `managed_agent.turn.admit`                                                                                                                                                                                     | `INTERNAL`              | `session.id`, `managed_agent.turn_id`, `managed_agent.prompt_id`, `managed_agent.replayed` (bool; links to original `ma_turn.traceparent` on replay)                                                                                                                                                                                                                                                                                                                                                                                     |
| Turn dispatch                               | `managed_agent.turn.dispatch`                                                                                                                                                                                  | `INTERNAL`              | Parent = `ma_turn.traceparent` on first dispatch (Span Link on retries/recovery); `managed_agent.attempt`, `managed_agent.turn_status`                                                                                                                                                                                                                                                                                                                                                                                                   |
| Harness claim wait                          | `managed_agent.turn.claim_wait`                                                                                                                                                                                | `INTERNAL`              | Child of `turn.dispatch` when waiting for a pull poller to claim & load a released/unassigned Session; `managed_agent.placement_epoch`, `managed_agent.harness_instance_id`                                                                                                                                                                                                                                                                                                                                                              |
| Harness pull exchange                       | `managed_agent.harness.exchange`                                                                                                                                                                               | `CLIENT`                | Wraps `HarnessRequestChannel` enqueue → poll delivery → reply; injects `traceparent`/`tracestate` into `ma_harness_request.headers_json`; attributes: `http.request.method`, `http.route`, `http.response.status_code`, `managed_agent.harness.queue_wait_ms`, `managed_agent.harness.boot_id`, `managed_agent.harness.turn_start`                                                                                                                                                                                                       |
| Turn settle / wake / recover                | `managed_agent.turn.settle`, `managed_agent.turn.wake`, `managed_agent.turn.recover`                                                                                                                           | `INTERNAL`              | `wake`/`recover` link to `ma_turn.traceparent`; attributes: `managed_agent.recovery_kind` (`parked_approval`/`background_hold`/`lease_expired`/`takeover`), `managed_agent.turn_status`                                                                                                                                                                                                                                                                                                                                                  |
| Durable operations (`ma_operation`)         | `managed_agent.operation.admit`, `managed_agent.operation.execute`                                                                                                                                             | `INTERNAL`              | `managed_agent.operation_id`, `managed_agent.operation_kind`, `managed_agent.attempt`, `managed_agent.operation_state`; `execute` links to `ma_operation.traceparent` (and `ma_turn.traceparent` when Turn-related, e.g. `ACTION_RESPONSE`/`CANCEL`)                                                                                                                                                                                                                                                                                     |
| Session Store                               | `managed_agent.session_store.commit`, `managed_agent.session_store.snapshot`                                                                                                                                   | `SERVER` / `INTERNAL`   | Parent extracted from Harness `traceparent`; `session.id`, `managed_agent.journal_revision`, `managed_agent.event_count`                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Runtime Broker lifecycle                    | `managed_agent.runtime.provision`, `attest`, `adopt`, `drain`, `mcp_reclaim`                                                                                                                                   | `INTERNAL`              | `managed_agent.runtime.provisioner` (`local-process`/`ssh-process`/`external`/`static`), `managed_agent.runtime.binding_id`, `managed_agent.runtime.isolation_class`, `managed_agent.runtime.generation`; `mcp_reclaim` is a root span that also attaches `session.id` and `managed_agent.runtime.reclaimed` (`true`/`false`)                                                                                                                                                                                                            |
| Runtime Broker tool & observation           | `managed_agent.runtime.tool_execute`, `managed_agent.runtime.observation_pull`                                                                                                                                 | `SERVER` / `INTERNAL`   | `tool_execute`: parent extracted from Harness `traceparent`, and only for the requests that admit or start a tool call (`POST /executions`, `/executions:prepare`, `/executions/{id}:start`); other Broker routes are `managed_agent.runtime.broker_request`. `observation_pull`: root span per worker poll of a background run, linked to the run's `ma_tool_execution.traceparent`; `managed_agent.runtime.binding_id`, `managed_agent.runtime.generation`, `managed_agent.execution_call_id`, `managed_agent.observation.entry_count` |
| Broker → Worker HTTP                        | `managed_agent.runtime.worker_call`                                                                                                                                                                            | `CLIENT`                | In `HttpRuntimeTransport`; injects `traceparent`/`tracestate` on Worker HTTP requests; `http.request.method`, `http.route`, `http.response.status_code`, `managed_agent.runtime.binding_id`                                                                                                                                                                                                                                                                                                                                              |
| EventTransport (RocketMQ, Phase 2)          | `managed_agent.event_transport.publish` / `consume`                                                                                                                                                            | `PRODUCER` / `CONSUMER` | Standard `messaging.system=rocketmq`, `messaging.destination.name`, `messaging.operation.type`; propagates `traceparent`/`tracestate` in RocketMQ message user properties                                                                                                                                                                                                                                                                                                                                                                |
| Storage / Publication / Artifacts (Phase 2) | `managed_agent.publication.upload`, `verify`, `managed_agent.artifact.read`, `managed_agent.package.prepare`                                                                                                   | `INTERNAL` / `CLIENT`   | `managed_agent.publication_id`, `managed_agent.artifact_id`, `managed_agent.byte_length`                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Orchestration extensions (Phase 2)          | `managed_agent.automation.fire`, `managed_agent.channel.ingress`, `managed_agent.channel.deliver`, `managed_agent.side_query.execute`, `managed_agent.client_files.relay`, `managed_agent.child_workspace.git` | `INTERNAL`              | Links to the stored `ma_schedule_occurrence` / `ma_delivery` / `ma_side_query` context; `session.id`, `managed_agent.run_id`, `managed_agent.delivery_id`, `managed_agent.delivery_step` (`claim` / `receipt` / `resend` / `reconcile`), `managed_agent.child_workspace_state`                                                                                                                                                                                                                                                           |

### 5.6 Metrics integration (Phase 2, aligned with existing Micrometer setup)

- Phase 1 exports **Traces only** and keeps existing `managed.harness.claim.demand` and `managed.harness.claim.oldest_age` gauges unchanged (`HarnessClaimDemandGauges`).
- In Phase 2, add optional `micrometer-registry-otlp` with `metrics-export-enabled` / `otlp-metrics-endpoint` to push Micrometer meters over OTLP alongside Spring Boot's standard HTTP/JDBC/JVM metrics, and add low-cardinality MA operational meters: Turn claim-wait histogram, Harness exchange queue-wait histogram, dispatch retry counter (by outcome/reason), Runtime provision duration histogram (by `provisioner_kind`, `outcome`), and wake/takeover recovery counter.

## 6. Phased rollout

### Phase 1 (MVP — Serve parity + core Turn/Operation/Broker end-to-end trace)

1. `contracts`: `TraceContext`, `ManagedTracer`, `SpanScope`, `ManagedTracer.NOOP`.
2. `server`: optional OTel/Micrometer tracing dependencies, `ManagedTelemetryConfiguration`, `ManagedAgentProperties.Telemetry`, MDC correlation pattern, noise-route filtering, `ExecutionConfiguration` context wrapping, and config docs update.
3. `persistence`: add nullable `traceparent` / `tracestate` columns to `ma_turn` and `ma_operation` in `V1__managed_schema.sql`; thread read/write through Turn and Operation stores while excluding them from digests.
4. `adapters` / `control-plane` / `runtime-broker` / `runtime-http`:
   - `HarnessRequestChannel.HEADERS` allowlist for `traceparent` / `tracestate` (reusing `ma_harness_request.headers_json`) + `managed_agent.harness.exchange` span.
   - Turn spans (`admit`, `claim_wait`, `dispatch`, `settle`, `wake`/`recover` with Span Links) and generic `ma_operation` spans (`admit`, `execute`).
   - Session Store commit span + Runtime Broker `tool_execute` / `provision` / `HttpRuntimeTransport` (`worker_call` + `traceparent` injection).
5. TypeScript (`packages/cli` + `packages/core`):
   - `withInteractionSpan` in `hosted-harness-session/turn.ts` and `takeover-routes.ts`.
   - `startToolSpan` / `startToolBlockedOnUserSpan` / `startToolExecutionSpan` / `startSubagentSpan` in `hosted-workspace-tool-turn.ts`.
   - Internal `traceparent` / `tracestate` header injection in `hosted-workspace-broker.ts` and `http-managed-session-store.ts`.
   - Hosted Harness route classification in `packages/cli/src/serve/server/telemetry.ts`.

### Phase 2 (Full MA subsystem coverage + OTLP metrics)

1. `V1__managed_schema.sql`: add `traceparent` / `tracestate` to `ma_tool_execution`, `ma_delivery`, `ma_side_query`, `ma_schedule_occurrence`.
2. Deep Runtime Broker spans (`attest`, `adopt`, `drain`, `observation_pull`, `mcp_reclaim`), EventTransport (RocketMQ) context propagation, Tool Publication / OSS / Artifact / Package Preparation spans.
   - `observation_pull` covers every poll the Broker's observation puller makes for a background run, including the acknowledgement-only polls. Each poll is a root span linked to the run's stored context, with the poll's `worker_call` as its child. Polls are long polls, so an idle run still yields one small trace per poll, as its `worker_call` alone did before.
   - `tool_execute` names only the requests that admit or start a tool call. Status reads, batch reads, cancels, acknowledgements and the unsupported `:resolve` are `broker_request`, so a polled execution no longer reads as repeated executions.
   - `attest` covers every Broker worker attestation (`transport.attest` and its identity validation): under `provision` during durable provisioning, under `drain` when drain resumes provisioning, under `adopt` when session adoption recovers a binding, and under the Broker request during reconciliation or extension-owner observation.
   - `adopt` covers adopting a persisted `READY` Session (and recovering its live binding when needed) into a Broker process that does not yet hold it in memory; warm hits on an already-live Session emit no `adopt` span.
   - `drain` covers claiming and draining a non-`RELEASED` binding, parenting its session releases, stop proof, retired-holder clears, and any resumed provisioning attestation under one span.
   - `mcp_reclaim` is a root span for each parked MCP reclamation attempt owned by this Broker replica, carrying `session.id` and `managed_agent.runtime.reclaimed`, and parenting its sweep, `reclaimMcp`, and `releaseMount` calls. Non-owning or stale-generation skips emit no span. Like `observation_pull`, `attest`, `adopt`, `drain`, and `mcp_reclaim` record failures by exception type only.
3. Automation, Channels, Child Workspace Git operations, Side Queries, Client Files Relay spans:
   - Scan-driven work (`automation.fire` from the scanner, `channel.deliver` reconcile, `child_workspace.git`) and `side_query.execute` start their own trace. Retries and later steps link to the stored context instead of extending the first trace.
   - A manual Automation run and the Channel and Client Files calls are children of the HTTP request that made them.
   - `child_workspace.git` covers Git work only after the Workspace hold is acquired, so a busy Workspace creates no spans. It has no link; the parent Session and child run id correlate it.
   - A failure is recorded by its type only. Exception messages may quote payload, Git output, or provider answers. The occurrence key is never an attribute, because it can hold the caller's `Idempotency-Key`.
4. OTLP metrics export + low-cardinality MA operational meters.

### Phase 3 (Hardening & operations)

1. Benchmark latency and CPU/GC overhead under sustained Turn load (verifying disabled = 0% impact, enabled within budget).
2. Reference deployment guides (Docker / systemd / Helm / ARMS / Jaeger) showing coordinated `managed-agent-server` + `qwen-hosted-harness` OTel setup.

## 7. Constraints, risks, and mitigations

| Risk                                                                                            | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Collector outage or slow OTLP export blocks control-plane threads**                           | Use OTel `BatchSpanProcessor` with bounded queue size (`maxQueueSize`), short exporter timeout, and drop-on-full semantics. Never let telemetry exceptions escape into business or transactional code.                                                                                                                                                                                                                 |
| **Virtual-thread / `CompletableFuture` context loss or cross-request contamination**            | Wrap managed executors with `ManagedTracer.wrap(Executor)`; restore explicit `TraceContext` from DB or closure on async boundaries; always close `SpanScope` in `try-with-resources`.                                                                                                                                                                                                                                  |
| **Idempotency or journal hash regressions**                                                     | Keep `traceparent` / `tracestate` in separate nullable columns outside all `payload_digest`, `request_digest`, and `ma_session_journal_tx` bytes; add regression tests asserting different `traceparent` headers produce identical digests and replay hits.                                                                                                                                                            |
| **High span volume from 20 s work-poll, health checks, or 50 ms ticks**                         | Suppress HTTP server spans on `/actuator/health*`, `/internal/managed-harness-work/v1/poll`, and heartbeats; trace only actual work exchanges (`managed_agent.harness.exchange`) and non-empty claim/dispatch work.                                                                                                                                                                                                    |
| **Accidental leakage of `traceparent` to third-party LLM providers or OTLP secrets to workers** | Keep Hosted Harness third-party propagation gated behind `outboundCorrelation.propagateTraceContext=false`; inject headers explicitly only on first-party Broker/Session Store clients; preserve `LocalProcessRuntimeProvisioner.removeControlPlaneEnvironment`.                                                                                                                                                       |
| **Rolling upgrade skew between Java server and Hosted Harness**                                 | Header propagation is strictly additive: older Hosted Harness ignores `traceparent` in `headers_json` (or passes through safely), and older Java leaves `traceparent`/`tracestate` null without failing any request. Re-polling or redelivering the same pull-queue request intentionally replays the stored `headers_json.traceparent` so retry attempts stay causally correlated with the originating dispatch span. |
| **Broken embedding-host builds when optional OTel JARs are absent**                             | Gate all OTel/Micrometer tracing beans with `@ConditionalOnClass` + `@ConditionalOnProperty`, fall back to `ManagedTracer.NOOP`, and verify in the embedding-host test fixture.                                                                                                                                                                                                                                        |

## 8. Validation plan and acceptance criteria

### Automated checks

- **Architecture & packaging**: `ModuleArchitectureTest` passes; `contracts`, `control-plane`, `runtime-*`, `persistence`, and `adapters` compile with no Spring/OTel/Micrometer regressions; embedding-host test passes without optional OTel JARs; executable JAR packages cleanly.
- **Java unit & H2/MySQL tests** (using an in-memory OTel `SpanExporter` in `verification`):
  - Disabled mode (`enabled=false`) emits zero spans and produces byte-identical digests and responses.
  - W3C `traceparent`/`tracestate` parsing rejects malformed values safely; idempotent retries on `ma_turn` and `ma_operation` preserve the original `traceparent`, produce identical digests, and link replay spans.
  - Virtual-thread and `CompletableFuture` propagation preserves parent span across `HarnessCoordinator` → `HarnessPoolConnector` → `HarnessRequestChannel` → `HttpRuntimeTransport`.
  - Noise filter verifies `/actuator/health` and `/internal/managed-harness-work/v1/poll` produce no spurious server spans.
  - Real MySQL 8.4 integration verifies `V1__managed_schema.sql` initialization and Turn/Operation trace column persistence.
- **TypeScript unit tests** (`packages/cli` & `packages/core`):
  - Hosted Harness turn tests verify `qwen-code.interaction`, `qwen-code.llm_request`, `qwen-code.tool`, `qwen-code.tool.execution`, `qwen-code.tool.blocked_on_user`, and `qwen-code.subagent` are emitted with GenAI attributes under an inbound `traceparent`.
  - `hosted-workspace-broker.ts` and `http-managed-session-store.ts` tests verify `traceparent` injection works with `outboundCorrelation.propagateTraceContext=false`, while third-party LLM calls still omit `traceparent`.
  - `packages/cli/src/serve/server/telemetry.test.ts` verifies Hosted Harness routes are classified with canonical `http.route` templates.
- **End-to-end Hosted integration test**:
  - Real `managed-agent-server` + real `qwen serve --profile hosted-harness` exporting to a local OTLP collector/stub receiver:
    1. Submit a Turn with an inbound `traceparent` → verify one connected trace spanning Java HTTP → `turn.admit` → `turn.dispatch` → `harness.exchange` → Hosted Harness `daemon.request` → `qwen-code.interaction` → `qwen-code.llm_request` + `qwen-code.tool` → `qwen-code.tool.execution` → Runtime Broker `runtime.tool_execute` → `runtime.worker_call` → Session Store `session_store.commit`.
    2. Trigger an approval-parked Turn + approval resolution + wake resume → verify `turn.wake` and resumed `qwen-code.interaction` carry a Span Link to the original `ma_turn.traceparent`.
- **Configuration & docs checks**: `scripts/generate-managed-agent-configuration-reference.mjs` check passes; root `npm run build && npm run typecheck` passes for TypeScript changes; Java Checkstyle and SpotBugs pass.

### Acceptance criteria

1. With `telemetry.enabled=false`, existing unit, MySQL, Hosted, and embedding-host suites pass with no regressions.
2. With `telemetry.enabled=true` on both Java and Hosted Harness, a single `traceId` stitches the full request-to-tool-to-LLM lifecycle in an OTLP backend, and Hosted Harness emits the same core GenAI/agent span taxonomy as `qwen serve`.
3. Delayed wake/recovery and durable `ma_operation` executions link cleanly back to their originating admission trace without breaking idempotency digests or journal hash chains.
4. No credentials, tokens, or unrequested sensitive prompt/tool payloads are exported.

## 9. Resolved scope decisions

1. **Java OTLP default protocol**: `http/protobuf` by default (best fit for Aliyun AgentLoop / ARMS HTTP endpoints and L7 proxies), normalizing alias `http` to `http/protobuf` and supporting `grpc`. Per-signal `otlp-traces-endpoint` is used verbatim without appending `/v1/traces`.
2. **Phase 1 Runtime Broker scope**: Includes `tool_execute` + `provision` + `worker_call` (`HttpRuntimeTransport` `traceparent` injection) so cold-start provisioning and tool execution are visible end-to-end in Phase 1.
3. **Phase 1 signal scope**: Traces only. OTLP metrics export (`micrometer-registry-otlp`, `metrics-export-enabled`, `otlp-metrics-endpoint`) is deferred to Phase 2.
4. **Follow-up note for Hosted Harness HTTP encoding**: Node.js `qwen-code` currently uses OTLP/HTTP JSON when `otlpProtocol="http"` and gRPC/protobuf when `otlpProtocol="grpc"`. If a specific AgentLoop gateway requires HTTP/protobuf from Node.js as well, adding an `@opentelemetry/exporter-trace-otlp-proto` option in `packages/core/src/telemetry/sdk-exporters-http.ts` can be evaluated as a small follow-up.
