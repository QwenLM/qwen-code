# Managed Agent EventTransport Producer Bounded Retry Buffer (#14250)

[English](2026-12-14-managed-agent-event-transport-producer-retry.md) | [简体中文](2026-12-14-managed-agent-event-transport-producer-retry.zh-CN.md)

Status: Implemented, 2026-12-14 (fixes [#14250](https://github.com/QwenLM/qwen-code/issues/14250); stacked on [Wake-Bootstrap Sharding](2026-12-14-managed-agent-event-transport-wake-sharding.md)).

## 1. Problem and Background

Previously, both EventTransport publishers (`LiteTopicEventTransport` for `authoritative_journal` and `LiteTopicPublicEventTransport` for `public_event`) handed each envelope to `producer.sendAsync` and, once RocketMQ's built-in client attempts (~3 attempts × 3 s) failed — or while a node was started in `#14249` `DEGRADED_UNREACHABLE` state with `producer == null` — logged a `WARN` and dropped the envelope permanently.

Although SQL remains the authoritative source of truth (with `WakeRecovery` scanning pending wakes every 2 s since `#14116` closed, and `MessageMaterializer` sweeping public events on schedule), dropping every envelope on a surviving or degraded-started node during a broker restart or network blip longer than ~9 s left the §8 requirement ("producer retries with bounded buffer") unfulfilled and delayed cross-replica wake and materialization recovery unnecessarily.

## 2. Goals and Non-Goals

### Goals

- Add a shared, non-blocking, bounded in-memory producer retry buffer (`ProducerRetryBuffer`) owned by `RocketMqEventClients.Publisher` covering both `authoritative_journal` and `public_event` lanes.
- Keep the healthy hot path completely lock-free on the committing thread (zero lock acquisition when `producer != null` and nothing is buffered), preserving post-commit SSE latency bounds.
- Buffer pending sends both when `producer == null` (`#14249` degraded startup) and when `sendAsync` fails transiently (a `wake.requested` envelope routed to both its Session LiteTopic and a wake-bootstrap shard occupies two entries); drop-newest on overflow (`queue.size() + inFlight <= capacity`) and report all envelopes abandoned without delivery (overflow, permanent refusal or build failure, `capacity = 0` drops, and shutdown discards) via `droppedEnvelopes`.
- Drain buffered sends asynchronously with probe-first exponential backoff (1 s → 15 s) driven by a dedicated 1 s retry-flush schedule (decoupled from `owner-reconcile-interval`), and flush immediately when `RocketMqEventClients.reconnectIfNeeded()` transitions to `CONNECTED` or a probe succeeds.
- Drop permanent non-retryable 4xx `ClientException` refusals (`BadRequestException`, `UnsupportedException`, `UnauthorizedException`, `PaymentRequiredException`, `ForbiddenException`, `NotFoundException`, `PayloadTooLargeException`, `PayloadEmptyException`, `RequestHeaderFieldsTooLargeException`, `LiteTopicQuotaExceededException`, `LiteSubscriptionQuotaExceededException`), `IllegalArgumentException`, and message-build failures immediately so a poison pill cannot stall the buffer.
- Expose `qwen.managed-agent.event-transport.producer-retry-buffer-capacity` (`0..65536`, default `1024`; `0` disables buffering) in Java settings, `application.yml`, Helm chart, configuration reference, and Actuator `eventTransport` health details (`bufferedEnvelopes`, `droppedEnvelopes`).

### Non-Goals

- Building a durable SQL outbox table or adding per-commit database writes: EventTransport is explicitly a best-effort latency accelerator ([2026-10-04 design](2026-10-04-managed-agent-event-transport.md) §8: "MQ is not recreated as an outbox of truth"), and JVM crashes during an outage are already recovered from SQL by `WakeRecovery`, Turn dispatchers, and `MessageMaterializer`.
- Blocking JVM shutdown to flush against an unreachable broker: `close()` discards remaining buffered envelopes immediately and logs the count.

## 3. Design Decisions and Rationale

| Decision                                   | Choice                                                                                                                                                                                       | Rationale                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bounded in-memory buffer vs. SQL outbox    | Bounded in-memory buffer (`default 1024`)                                                                                                                                                    | Directly implements §8 without adding schema migrations, extra SQL writes per Turn, or polling amplification. Since `#14116` closed, SQL `WakeRecovery` and `MessageMaterializer` already recover envelopes lost to node crashes; the in-memory buffer covers the exact surviving-node and `#14249` degraded-start outage window. |
| Single shared buffer on `Publisher`        | One `ProducerRetryBuffer` shared by both journal and public transports                                                                                                                       | Eliminates duplicated retry state machines, guarantees a single global memory ceiling per server Pod, and integrates directly with `RocketMqEventClients.reconnectIfNeeded()` and `closePublisher()`.                                                                                                                             |
| Capacity invariant                         | Enforce `queue.size() + inFlight <= capacity` on enqueue; drop newest on overflow                                                                                                            | Matches house bounded-buffer discipline (`SessionEventHub`, `LiteTopicPublicEventTransport`) and guarantees that transiently failed in-flight retries can always re-queue at the front without losing already-accepted items or exceeding memory bounds.                                                                          |
| Probe-first backoff & iterative trampoline | Send 1 probe per backoff interval (1 s → 15 s) while failing; on success drain batches of up to 32 in flight iteratively                                                                     | Prevents retry storms against a struggling broker and prevents `StackOverflowError` when flushing large backlogs with synchronous futures.                                                                                                                                                                                        |
| Permanent failure classification           | Drop all permanent 4xx `ClientException` subclasses (all except `TooManyRequestsException`), `IllegalArgumentException`, and build errors                                                    | Prevents an invalid message, oversize payload, ACL/quota refusal, or missing topic from stalling valid sends behind it.                                                                                                                                                                                                           |
| Rate-limited episode logging               | Log `WARN` for the first 5 buffered/dropped sends and every 50th per outage episode (covering overflow, permanent drops, and `capacity = 0`); reset after clean drain or healthy direct send | Avoids flooding logs during sustained outages or systematic refusals while guaranteeing operator visibility at the start of every new outage episode.                                                                                                                                                                             |

## 4. Downstream Consumers and Boundaries

- **`packages/managed-agent-server/contracts`**: `ManagedAgentSettings.EventTransport` adds `getProducerRetryBufferCapacity()`.
- **`packages/managed-agent-server/adapters`**:
  - `ProducerRetryBuffer`: bounded non-blocking retry state machine (`MAX_CAPACITY = 65536`; default `1024` lives in `ManagedAgentProperties`).
  - `RocketMqMessages`: adds `onSuccess` overload of `publishAsync`, ending the producer trace span before invoking callbacks.
  - `RocketMqEventClients`: validates `producerRetryBufferCapacity`, owns the shared `ProducerRetryBuffer` inside `Publisher`, triggers immediate flush on `CONNECTED` transition, exposes `flushRetryBuffer()`, and reports `bufferedEnvelopes` / `droppedEnvelopes` in `StatusSnapshot`.
  - `LiteTopicEventTransport` & `LiteTopicPublicEventTransport`: delegate publishing to `ProducerRetryBuffer` (legacy direct constructors default to `capacity = 0`).
- **`packages/managed-agent-server/server`**: `ManagedAgentProperties.EventTransport` binds `producerRetryBufferCapacity` (default `1024`), `application.yml` binds `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_PRODUCER_RETRY_BUFFER_CAPACITY`, `EventTransportConfiguration` configures `eventTransportScheduler` with `poolSize(2)` and schedules a dedicated 1 s retry-flush task alongside the owner-reconcile task so slow broker RPCs on reconcile do not head-of-line block retries, and exposes `bufferedEnvelopes` / `droppedEnvelopes` in `eventTransportHealthIndicator`.
- **`deploy/kubernetes/chart/`**: `values.yaml` adds `eventTransport.producerRetryBufferCapacity: 1024`, `_helpers.tpl` validates integer `0..65536`, and `deployment.yaml` injects `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_PRODUCER_RETRY_BUFFER_CAPACITY` into `server` only.
- **Configuration reference**: `configuration-descriptions.json` and regenerated `docs/users/managed-agent-configuration-reference{,.zh-CN}.md`.

## 5. Verification Plan and Acceptance Criteria

### Verification Plan

- **Unit tests**: `ProducerRetryBufferTest` (healthy hot path, degraded buffering + reconnect flush, transient failure probe-first exponential backoff + drain, `queue.size() + inFlight <= capacity` overflow bound, permanent failure poison-pill eviction, 2,000-envelope synchronous flush without stack overflow, `capacity = 0` disabled mode and shutdown discard, per-episode `WARN` reset), `LiteTopicPublicEventTransportTest`, `RocketMqEventClientsTest`, `EventTransportConfigurationTest`, `ModuleArchitectureTest`, Checkstyle, and SpotBugs.
- **Helm & config checks**: `node scripts/generate-managed-agent-configuration-reference.mjs --check`, `helm lint`, and `deploy/kubernetes/*.test.mjs`.
- **Real broker & multi-node gates (CI)**: `EventTransportMultiNodeGate.aLongBrokerOutageStartsDegradedAndReconnectsWithoutRestart` verifies both (1) degraded-start node buffering during proxy freeze and flushing outage-committed wakes upon reconnect, and (2) already-connected node buffering failed sends past RocketMQ client retries and flushing both wakes and public notices when the proxy resumes, with commit-path hand-offs `< 250 ms` throughout.

### Acceptance Criteria

- Commit-path hand-offs remain non-blocking (`< 250 ms` during outages) with zero lock contention on the healthy hot path.
- Envelopes committed during a broker outage on a surviving or degraded-started node are buffered up to `producer-retry-buffer-capacity` pending sends and delivered asynchronously once the broker recovers, while abandoned sends (overflow, permanent refusal/build failure, `capacity = 0`, shutdown discard) are counted in `droppedEnvelopes`.
- Invalid capacities (`< 0` or `> 65536`) fail fast at startup and during Helm rendering; `0` cleanly disables buffering.
