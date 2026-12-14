# Managed Agent Worker and Harness Trace Phase Timings

[English](2026-12-14-managed-agent-trace-phase-timings.md) | [简体中文](2026-12-14-managed-agent-trace-phase-timings.zh-CN.md)

Status: implemented and locally verified for [issue #20537](https://github.com/QwenLM/qwen-code/issues/20537) (follow-on to the [Managed Agent OpenTelemetry integration](2026-12-08-managed-agent-otel-integration.md)); full CI acceptance pending.

## 1. Problem statement

Retained OpenTelemetry traces for Managed Agent Turns currently expose the total duration of `managed_agent.harness.exchange` and `managed_agent.runtime.worker_call`, but not their internal phase breakdown:

- **Harness pull exchange (`managed_agent.harness.exchange`)**: In an observed Turn, the client exchange span lasted ~151 ms while the Hosted Harness Prompt handler ran for ~37 ms. `JdbcHarnessRequestStore.find()` already computes database-clock `queueWaitMillis` (`delivered_at - gmt_create`) and `executionMillis` (`gmt_modified - delivered_at`), and `HarnessRequestChannel` already measures the exchange in Micrometer histograms (`managed.harness.exchange.queue.wait`, `managed.harness.exchange.execution`), but `ma_harness_request` rows are swept after deadline retention and on Session retirement. By the time a trace is inspected, per-request timings are gone unless carried on the span itself.
- **Worker HTTP call (`managed_agent.runtime.worker_call`)**: In the same Turn, Worker attestation took ~218 ms on the client span while the Worker gateway server span covered ~42 ms. `HttpRuntimeTransport.post()` currently resolves `endpoint(lease)` before opening the span and records no phase attributes separating request preparation, waiting for response headers, response body consumption, or adapter-level transport/endpoint setup.

## 2. Goals and non-goals

### Goals

1. Attach per-request phase timings and bounded outcome labels to `managed_agent.harness.exchange` (`enqueue_ms`, `queue_wait_ms`, `execution_ms`, `queue_outcome`, `execution_outcome`) while keeping existing Micrometer aggregates unchanged and consistent with span values.
2. Attach observed client phase timings and a bounded outcome label to `managed_agent.runtime.worker_call` (`prepare_ms`, `response_headers_ms`, `response_body_ms`, optional adapter-provided `dns_ms` / `connect_ms` / `tls_ms`, and `outcome`), moving `endpoint(lease)` inside the span so preparation covers endpoint resolution.
3. Introduce a narrow, zero-dependency HTTP adapter seam (`WorkerHttpAdapter` + `PhaseObserver`) in `runtime-http` backed by `java.net.http.HttpClient` by default, so custom/embedding HTTP adapters can report DNS, TCP connect, and TLS timings onto the same trace while leaving unavailable phases (and connection phases on reused connections) absent.
4. Keep adapter-specific preparation observable at the adapter boundary: trace `SshConnectionManager.resolveEndpoint()` as a child span (`managed_agent.runtime.ssh.resolve_endpoint`) under `managed_agent.runtime.worker_call` in `runtime-ssh`, without coupling `runtime-http` to SSH.

### Non-goals

- Replacing `java.net.http.HttpClient` or adding third-party HTTP client dependencies (OkHttp, Apache HttpClient 5, Reactor Netty) to `runtime-http` or `server`.
- Changing `ManagedTracer` SPI attribute types (all new durations use `long` milliseconds via existing `setAttribute(String, long)`).
- Adding database DDL changes, OpenAPI changes, or per-request high-cardinality labels (payloads, credentials, hostnames, socket paths, or per-request URLs).
- Changing legacy v2 non-managed-context `attest()` span structure (which intentionally injects the caller's span directly).

## 3. Proposed design

All new timing attributes use `long` milliseconds (`TimeUnit.NANOSECONDS.toMillis(Math.max(0L, nanos))` for monotonic measurements, and `Math.max(0L, millis)` for database timestamps) under the `managed_agent.*` namespace. Unavailable or unobserved phases are omitted rather than emitted as `-1` or synthetic zeros.

### 3.1 Harness exchange (`managed_agent.harness.exchange`)

Location: `packages/managed-agent-server/adapters/src/main/java/com/alibaba/qwen/code/managedagent/harness/HarnessRequestChannel.java`.

| Attribute                                          | Type     | Precedence / Source                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `managed_agent.harness.exchange.enqueue_ms`        | `long`   | Monotonic clock (`System.nanoTime()`) around `requests.enqueue(...)`, recorded in `finally` even if `enqueue()` throws. Can overlap `queue_wait_ms` because `gmt_create` is stamped inside the SQL transaction before return.                                                                                                                                                                                                                                                  |
| `managed_agent.harness.exchange.queue_wait_ms`     | `long`   | Mirrors `recordExchangeDurations()`: DB `outcome.queueWaitMillis()` (`delivered_at - gmt_create`, or `gmt_modified - gmt_create` on undelivered expiry) first; else monotonic `observedDeliveredAt - enqueueStartedAt` when delivery was observed; else monotonic `finishedAt - enqueueStartedAt` when never delivered (`negotiated`, `holder_changed`, `timed_out`, `expired`, `interrupted`). Omitted if neither DB timestamp nor monotonic boundary was observed.           |
| `managed_agent.harness.exchange.execution_ms`      | `long`   | Mirrors `recordExchangeDurations()` DB-first precedence for delivered requests: DB `outcome.executionMillis()` (`gmt_modified - delivered_at`, i.e., delivery-to-persisted-reply for `ANSWERED`, delivery-to-expiry for delivered `EXPIRED`) first; else monotonic `finishedAt - observedDeliveredAt` when delivery was observed. Omitted when never delivered (`executionOutcome == null`) or when delivery boundary was unobserved (e.g., `GONE` before observing delivery). |
| `managed_agent.harness.exchange.queue_outcome`     | `String` | Bounded: `delivered`, `negotiated`, `holder_changed`, `timed_out`, `expired`, `interrupted`.                                                                                                                                                                                                                                                                                                                                                                                   |
| `managed_agent.harness.exchange.execution_outcome` | `String` | Bounded (emitted only when delivered / execution phase applies): `ok`, `client_error`, `server_error`, `timed_out`, `expired`, `interrupted`.                                                                                                                                                                                                                                                                                                                                  |

Existing `ManagedMetrics` calls (`recordHarnessExchangeQueueWait`, `recordHarnessExchangeExecution`) keep their exact tags, precedence, and nanosecond values. When `JdbcHarnessRequestStore` backs the exchange, span `queue_wait_ms` / `execution_ms` agree identically with `Outcome.queueWaitMillis()` / `Outcome.executionMillis()` and with the Micrometer histograms.

### 3.2 Worker HTTP transport (`managed_agent.runtime.worker_call`)

Locations:

- `packages/managed-agent-server/runtime-http/src/main/java/com/alibaba/qwen/code/runtimebroker/adapter/WorkerHttpAdapter.java`
- `packages/managed-agent-server/runtime-http/src/main/java/com/alibaba/qwen/code/runtimebroker/adapter/HttpRuntimeTransport.java`

#### Pluggable HTTP adapter seam

`WorkerHttpAdapter` is a small functional interface in `runtime-http`:

- `CompletableFuture<HttpResponse<HttpRuntimeTransport.BoundedBody>> sendAsync(HttpRequest request, int responseLimit, PhaseObserver phases)`
- `default boolean followsRedirects()` returning `false`
- `PhaseObserver` callback methods: `recordDns(long durationNanos)`, `recordConnect(long durationNanos)`, `recordTls(long durationNanos)`, `recordResponseHeaders(long durationNanos)`, `recordResponseBody(long durationNanos)`, plus `PhaseObserver.NOOP`
- Static factories `WorkerHttpAdapter.fromHttpClient(HttpClient)` (default adapter for all existing `HttpRuntimeTransport` constructors) and `WorkerHttpAdapter.response(...)` (minimal `HttpResponse<BoundedBody>` builder for custom adapters)

`HttpRuntimeTransport` keeps all existing public/package constructors unchanged and adds constructors accepting `WorkerHttpAdapter` (with optional `endpointResolver`). The default JDK `HttpClient` adapter records:

- `response_headers` inside `HttpResponse.BodyHandler.apply(ResponseInfo)` (`System.nanoTime() - sendStartedAt`), which fires as soon as the response status line and headers arrive.
- `response_body` inside `BoundedBodySubscriber` immediately before `body.complete(...)` in `onComplete()` and bounded-overflow completion in `onNext()` (`System.nanoTime() - headersReceivedAt`), and NOT in `onError(...)`.
- Leaves `dns`, `connect`, and `tls` unset because `java.net.http.HttpClient` does not expose those hooks publicly.

#### Request preparation & completion lifecycle in `HttpRuntimeTransport.post()`

1. Capture `inCaller = tracer.inCurrentContext()` and `prepareStartedAt = System.nanoTime()` before starting the detached `managed_agent.runtime.worker_call` `CLIENT` span.
2. Activate `span.makeCurrent()` while running `endpoint(lease).resolve(path)`, building `HttpRequest`, injecting `traceparent`/`tracestate`, recording `prepare_ms`, and calling `adapter.sendAsync(httpRequest, responseLimit, timings)`. This ensures endpoint-resolution adapters and synchronous adapter-specific preparation execute under `managed_agent.runtime.worker_call` while downstream `exchange.whenCompleteAsync(..., inCaller)` stages still resume under the caller's span.
3. Attach all observed phase attributes and bounded outcome strictly before `span.end()`, guarded by the existing single-shot `spanEnded` atomic flag (or in the synchronous `catch` block if preparation or `sendAsync` throws).

| Attribute                                               | Type     | Availability                   | Meaning                                                                                                                  |
| ------------------------------------------------------- | -------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `managed_agent.runtime.worker_call.prepare_ms`          | `long`   | Expected (always)              | Endpoint resolution + `HttpRequest` build + trace injection (up to `sendAsync`, or up to prepare error).                 |
| `managed_agent.runtime.worker_call.dns_ms`              | `long`   | Opportunistic (adapter-driven) | DNS lookup duration; absent on JDK `HttpClient` and reused connections.                                                  |
| `managed_agent.runtime.worker_call.connect_ms`          | `long`   | Opportunistic (adapter-driven) | TCP connect duration; absent on JDK `HttpClient` and reused connections.                                                 |
| `managed_agent.runtime.worker_call.tls_ms`              | `long`   | Opportunistic (adapter-driven) | TLS handshake duration; absent on JDK `HttpClient`, plaintext HTTP, and reused connections.                              |
| `managed_agent.runtime.worker_call.response_headers_ms` | `long`   | Expected once headers arrive   | Time from `sendAsync` until response headers arrive; absent if failed/timed out/cancelled before headers.                |
| `managed_agent.runtime.worker_call.response_body_ms`    | `long`   | Expected once body completes   | Time from response headers until `BoundedBodySubscriber` completes (including overflow); absent otherwise.               |
| `managed_agent.runtime.worker_call.outcome`             | `String` | Expected (always)              | Bounded: `ok`, `http_error`, `overflow`, `protocol_error`, `prepare_error`, `timed_out`, `cancelled`, `transport_error`. |

### 3.3 Adapter-specific preparation boundary (`runtime-ssh`)

Locations:

- `packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/runtimebroker/spi/SshConnections.java`
- `packages/managed-agent-server/runtime-ssh/src/main/java/com/alibaba/qwen/code/runtimebroker/provisioning/ssh/SshConnectionManager.java`
- `packages/managed-agent-server/runtime-ssh/src/main/java/com/alibaba/qwen/code/runtimebroker/provisioning/ssh/SshRuntimeProvisioner.java`
- `packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/config/runtime/EmbeddedRuntimeBroker.java`

`SshConnections` gains a backward-compatible `default void configureTracer(ManagedTracer tracer) {}`. Both `SshRuntimeProvisioner.configureTracer(...)` and `EmbeddedRuntimeBroker.configureTracer(...)` forward the configured `ManagedTracer`, keeping `ManagedAgentConfiguration.managedSshConnections(ManagedAgentProperties)` unchanged.

`SshConnectionManager.resolveEndpoint(RuntimeLease)` opens an `INTERNAL` span `managed_agent.runtime.ssh.resolve_endpoint` (parented under the active `managed_agent.runtime.worker_call` span during `post()`). On failure it records only the exception simple class name (`setError(type, null)`), preserving existing exceptions and avoiding path/host leakage.

| Attribute                                  | Type      | Meaning                                                                                                |
| ------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------------ |
| `managed_agent.runtime.ssh.route_kind`     | `String`  | Bounded: `direct` or `forwarded` (omitted if lookup fails with unknown-lease conflict before routing). |
| `managed_agent.runtime.ssh.connection_ms`  | `long`    | Duration of `connection(route.node())` ControlMaster check/establish; present only for `forwarded`.    |
| `managed_agent.runtime.ssh.forward_reused` | `boolean` | `true` when an existing ready `-L` forward is reused, `false` otherwise; present only for `forwarded`. |
| `managed_agent.runtime.ssh.forward_ms`     | `long`    | Duration of establishing a `-L` port forward; present only when `forward_reused == false`.             |

## 4. Design decisions and constraints

- **Zero new dependencies**: `runtime-http` remains pure JDK 21 + `contracts` + `fastjson2`. Module dependency rules enforced by `ModuleArchitectureTest` stay intact (`contracts` does not import `java.net.http`; `runtime-http` does not depend on `runtime-ssh` or Spring).
- **Integer milliseconds (`long` `*_ms`)**: Matches `ManagedTracer`, `HarnessRequestStore.Outcome` (`Long` ms), and existing `qwen-code` `*_ms` attributes without widening `ManagedTracer`.
- **Single-shot attribute commit before `span.end()`**: `WorkerCallTimings` stores observed nanosecond durations in `AtomicLong` fields (`-1L` = unset) and flushes observed phases onto the span exclusively inside the `spanEnded.compareAndSet(false, true)` guard (or synchronous `catch`), eliminating late-mutation races on timeout/cancellation.
- **No sensitive or unbounded data**: No payloads, bearer tokens, lease secrets, SSH hostnames, socket paths, or per-request URLs are attached to any new span or attribute.

## 5. Validation plan and acceptance criteria

### Acceptance criteria

1. **Harness exchange**:
   - A successful pull-based Prompt trace (`POST /session/:id/prompt`) carries `managed_agent.harness.exchange.enqueue_ms`, `queue_wait_ms`, `execution_ms`, `queue_outcome=delivered`, and `execution_outcome=ok`.
   - `queue_wait_ms` and `execution_ms` match `HarnessRequestStore.Outcome` (`delivered_at - gmt_create`, `gmt_modified - delivered_at`) and remain visible on the span after `ma_harness_request` cleanup/deletion.
   - Failed, expired, holder-changed, negotiated, interrupted, and enqueue-failed exchanges report only the observed phases and bounded outcomes, while existing Micrometer histograms remain unchanged.
2. **Worker call**:
   - On the default JDK `HttpClient` adapter, a successful managed-context Worker `attest` trace carries `prepare_ms`, `response_headers_ms`, `response_body_ms`, and `outcome=ok`, while `dns_ms`, `connect_ms`, and `tls_ms` remain absent.
   - With a custom `WorkerHttpAdapter` that supplies DNS/connect/TLS on a fresh connection and omits them on a reused connection, the fresh-connection span carries those observed phases and the reused-connection span omits them.
   - Failed, timed-out (both before headers and mid-body), cancelled, HTTP-error, overflow, and prepare-error calls preserve the existing error/exception outcome and report only the phases observed before failure.
   - Trace context propagation (`traceparent`/`tracestate` injection and caller-span restoration across async continuations) continues to work identically.
3. **SSH adapter boundary**:
   - `SshConnectionManager.resolveEndpoint()` emits `managed_agent.runtime.ssh.resolve_endpoint` as a child of `managed_agent.runtime.worker_call`, recording `connection_ms` and `forward_ms` on initial forward setup (`forward_reused=false`) and omitting `forward_ms` on forward reuse (`forward_reused=true`).
4. **Module architecture & style**:
   - `ModuleArchitectureTest`, dual Checkstyle (`qwen-code-checks.xml` + `checkstyle.xml`), and SpotBugs pass for changed modules.

### Verification status

Local evidence (macOS aarch64, JDK 21.0.8, Maven 3.9.12, isolated `-Dmaven.repo.local`, sibling `qwencode-sdk` freshly installed):

- **Focused unit/H2 suites (all passing)**:
  - `HarnessRequestChannelTraceTest` (5/5), `HarnessExchangeMetricsTest` (3/3), `HarnessRequestChannelTest` (21/21)
  - `HttpRuntimeTransportPhaseTimingTest` (3/3), `HttpRuntimeTransportTest` (86 run, 0 failed, 1 pre-existing skip), `ManagedTracePropagationTest` (3/3)
  - `SshConnectionManagerTest` (17/17), `SshRuntimeProvisionerTest` (11/11), `SshRuntimeWiringTest` (4/4)
  - `ExternalWorkspaceProvisionerTest` (52/52), `ModuleArchitectureTest` (1/1)
- **Static analysis**: Dual Checkstyle (`qwen-code-checks.xml` + `checkstyle.xml`) passed with 0 violations across all 14 modules; SpotBugs passed with 0 findings across all 12 production modules.
- **Pending CI gates**: Full unfiltered Java reactor, MySQL integration profile, and Hosted integration/fault profiles remain owned by CI; final acceptance is pending those CI runs.
