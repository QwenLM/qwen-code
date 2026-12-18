# EventTransport Soft-Degrade Startup and Background Reconnect

[English](2026-12-12-managed-agent-event-transport-soft-degrade.md) | [简体中文](2026-12-12-managed-agent-event-transport-soft-degrade.zh-CN.md)

Status: implemented (fixes [#14249](https://github.com/QwenLM/qwen-code/issues/14249), MQ3 finding 3), 2026-12-12.

## 1. Problem and Current State

With `qwen.managed-agent.event-transport.enabled=true`, every runtime EventTransport path is best-effort: commits never block on the broker, consumers reconcile against SQL, and an already-running node continues serving Turns through a RocketMQ outage. However, startup previously failed the Spring application context whenever the broker was unreachable:

1. `RocketMqEventClients.producer()` ran `verifyLiteTopicCapability()`, built the RocketMQ `Producer`, and ran `verifyTopicAcceptsLiteMessages()` synchronously before returning the bean.
2. `RocketMqEventClients.owner()` and `RocketMqEventClients.wake()` built `LitePushConsumer` instances (whose `startAsync().awaitRunning()` fetches topic routes synchronously) and subscribed `wakeBootstrapLiteTopic`.
3. `verifyLiteTopicCapability()`, `verifyTopicAcceptsLiteMessages()`, and `wake()` caught broad exceptions and wrapped transport timeouts (`DEADLINE_EXCEEDED`, `UNAVAILABLE`) into the same `IllegalStateException` messages used for misconfigured brokers (missing LITE group or NORMAL topic).

As a result, any node crash restart, scale-out, or rolling deploy during a RocketMQ outage refused to boot until operators manually disabled the feature flag.

## 2. Goals and Non-Goals

### Goals

- Distinguish an **unreachable** broker (nothing answered at the gRPC/network layer) from an **incapable/refused** broker (broker answered and refused LiteTopics, the LITE topic type, or a required LITE group).
- When the broker is unreachable at startup, allow the control-plane node to start cleanly with EventTransport in `DEGRADED_UNREACHABLE` state: producers drop envelopes with a warning on the best-effort path, consumers remain idle, and a background reconnect loop retries with exponential backoff (1s to 15s).
- Preserve `#13200` fail-fast behavior for an incapable or misconfigured broker at startup (including TLS/protocol mismatches and ambiguous failures, failing closed).
- Re-run both capability probes (`verifyLiteTopicCapability` and `verifyTopicAcceptsLiteMessages`) during background reconnect before attaching the producer or consumer lanes, so a broker that comes back misconfigured is never silently given traffic; instead, transition to `DEGRADED_MISCONFIGURED` with an `ERROR` log and health detail without crashing the running node, and recover automatically once the broker configuration is fixed.
- Expose an optional Actuator `eventTransport` `HealthIndicator` (status `UP` when connected, custom `DEGRADED` status mapping to HTTP 200 when degraded) without adding it to the Kubernetes `readiness` group.
- Invert `EventTransportMultiNodeGate`'s long-outage row to assert degraded startup during a frozen proxy and automatic reconnection without restart once the proxy resumes.

### Non-Goals

- Adding a producer retry buffer (`#14250`) or sharding the shared wake bootstrap LiteTopic (`#14251`).
- Adding new operator-facing RocketMQ ACL/TLS/namespace configuration properties or Helm Chart `eventTransport` values (tracked in a follow-up PR).
- Altering flag-off (`enabled=false`) behavior: when disabled, no EventTransport beans, scheduled tasks, or `HealthIndicator` are registered.

## 3. Design Decisions

| Decision                                                      | Choice                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Rationale                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Failure classification (`RocketMqEventClients.isUnreachable`) | Return `true` only when the cause chain contains no concrete RocketMQ `ClientException` subclass (from `StatusChecker`) and no `SSLException`, and contains a shaded gRPC `StatusRuntimeException` / `StatusException` with `DEADLINE_EXCEEDED` or `UNAVAILABLE`, or a JDK network/timeout exception (`ConnectException`, `UnknownHostException`, `NoRouteToHostException`, `SocketTimeoutException`, `TimeoutException`). Everything else fails closed (`false`). | Separates transient connectivity outages from permanent broker refusals and non-gRPC/TLS mismatches without silently degrading misconfigured deployments (`#13200`).                                                                                         |
| Lifecycle coordination                                        | Keep lazy-delegating `Publisher` (`Supplier<Producer>`) and `EventSubscriptions` wrappers owned by `RocketMqEventClients`. On startup unreachability at any of the five broker touchpoints, detach and close any already-built RocketMQ clients and enter `DEGRADED_UNREACHABLE`.                                                                                                                                                                                  | Avoids partial half-connected states, prevents leaking RocketMQ channels on mid-startup failures or shutdown races, and keeps `EventTransportConfiguration`, `LiteTopicEventTransport`, and `LiteTopicPublicEventTransport` free of RocketMQ retry plumbing. |
| Background reconnect & re-probe                               | Drive `provider.reconnectIfNeeded()` from the existing `eventTransportOwnerReconcileTask` on `eventTransportScheduler` with exponential backoff (`1s` initial, `15s` cap). Build and probe all clients into local variables outside the lock, commit atomically only if not closed, and run `owners.reconcile()` immediately upon transitioning to `CONNECTED`.                                                                                                    | Reuses the isolated EventTransport scheduler thread with zero overhead when connected (`volatile` fast-path), guarantees both capability probes run before traffic resumes, and subscribes held Sessions immediately after recovery.                         |
| Health & readiness isolation                                  | Register an optional `eventTransportHealthIndicator` (`@ConditionalOnClass` on Actuator `HealthIndicator`) reporting `UP` (`CONNECTED`), `Status("DEGRADED")` (`DEGRADED_UNREACHABLE` / `DEGRADED_MISCONFIGURED`), or `UNKNOWN` (`IDLE` / `CLOSED`) with `state`, `endpoints`, `topic`, `reconnectAttempts`, and `lastError`. Keep it out of `MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE`.                                                                 | Spring Boot's default `SimpleHttpCodeStatusMapper` maps custom `DEGRADED` to HTTP 200 so aggregate `/actuator/health` and readiness probes stay up during a broker outage while exposing full diagnostic details.                                            |

## 4. Downstream Consumers and Boundaries

- `adapters` (`RocketMqEventClients`, `LiteTopicEventTransport`, `LiteTopicPublicEventTransport`): own all RocketMQ/shaded-gRPC classification, lazy delegation, and reconnect state transitions, preserving `ModuleArchitectureTest` (`server` never imports `org.apache.rocketmq.*`).
- `server` (`EventTransportConfiguration`): wires `provider.reconnectIfNeeded()` into `eventTransportOwnerReconcileTask` (after both consumer lanes are constructed) and adds the optional `TransportHealth` indicator.
- `verification`:
  - `RocketMqEventClientsTest`: pins `isUnreachable` classification, exponential backoff, full capability re-probe on reconnect, mid-startup cleanup, misconfigured-after-outage recovery, and concurrent close safety.
  - `EventTransportConfigurationTest`: pins flag-off zero-bean isolation (including `HealthIndicator`), TLS mismatch fail-fast, degraded startup with `DEGRADED` health status, and background reconnect recovery.
  - `EventTransportMultiNodeGate`: inverts the long-outage row to verify degraded flag-on startup while the proxy is frozen and automatic wake publication/consumption after resume without restart.
  - `EventTransportBrokerGate`: keeps `aMisconfiguredBrokerFailsStartup` passing unchanged for NORMAL topics and missing LITE groups.
- Configuration docs (`packages/managed-agent-server/configuration-descriptions.json` and generated `docs/users/managed-agent-configuration-reference{,.zh-CN}.md`) and prior EventTransport design docs (`2026-10-04-managed-agent-event-transport{,.zh-CN}.md`, `2026-10-14-managed-agent-event-transport-mq3{,.zh-CN}.md`): updated in both languages.

## 5. Risks and Operational Notes

- **Typo in `endpoints` pointing at an unreachable port:** Because TCP connection refusal and DNS failures are classified as `DEGRADED_UNREACHABLE`, a typo pointing at a dead host/port starts degraded instead of crashing the process. Operators observe this via the startup `WARN` (`event-transport broker unreachable at <endpoints>`) and `components.eventTransport` (`status: DEGRADED`).
- **Classic 4.x broker that immediately drops TCP connections without replying:** If a non-gRPC peer responds with non-TLS bytes or HTTP/2 errors (`SSLException`, `INTERNAL`, `UNIMPLEMENTED`), startup fails closed immediately. If a peer silently resets TCP before sending any bytes, the client sees `UNAVAILABLE` and stays degraded without carrying traffic until fixed.

## 6. Validation Plan and Acceptance Criteria

### Validation Plan

- Focused unit tests + Checkstyle + SpotBugs in `packages/managed-agent-server`:
  `RocketMqEventClientsTest`, `EventTransportConfigurationTest`, `LiteTopicEventTransportTest`, `LiteTopicPublicEventTransportTest`, `EventTransportTraceTest`, `ModuleArchitectureTest`.
- Configuration reference drift check: `node scripts/generate-managed-agent-configuration-reference.mjs --check`.
- CI meta-test check: `npx vitest run scripts/tests/event-transport-multi-node-ci.test.js`.
- Real broker + multi-node gates (`EventTransportBrokerGate` and `EventTransportMultiNodeGate` in SDK Java CI workflow `event-transport-broker` and `event-transport-multi-node`).

### Acceptance Criteria

- A node started with `qwen.managed-agent.event-transport.enabled=true` while RocketMQ is unreachable boots cleanly, serves Turns with bounded post-commit hand-offs, logs `event-transport broker unreachable at <endpoints>`, and reports `DEGRADED` (`DEGRADED_UNREACHABLE`) in `eventTransportHealthIndicator`.
- When RocketMQ returns healthy, the node re-runs both capability probes in the background, attaches its producer and both consumer lanes, subscribes held Sessions, transitions to `UP` (`CONNECTED`), and publishes/consumes wakes without restarting.
- When RocketMQ returns misconfigured after an outage, the node refuses to carry traffic, transitions to `DEGRADED` (`DEGRADED_MISCONFIGURED`) with an actionable `ERROR` log, does not crash, and activates automatically once the broker is repaired.
- A broker that answers at startup and refuses LiteTopics, the LITE topic type, or the wake bootstrap LITE group still fails startup fast with the existing specific messages.
