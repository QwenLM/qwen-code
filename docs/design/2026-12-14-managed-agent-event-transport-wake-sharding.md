# Managed Agent EventTransport Wake-Bootstrap Sharding (#14251)

[English](2026-12-14-managed-agent-event-transport-wake-sharding.md) | [简体中文](2026-12-14-managed-agent-event-transport-wake-sharding.zh-CN.md)

Status: Implemented, 2026-12-14 (fixes [#14251](https://github.com/QwenLM/qwen-code/issues/14251)).

## 1. Problem and Background

In the RocketMQ 5.5+ LiteTopic EventTransport topology ([2026-10-04 design](2026-10-04-managed-agent-event-transport.md) §11, MQ2c), per-Session events are isolated on each Session's own LiteTopic, while `wake.requested` envelopes are additionally published to a shared wake-bootstrap LiteTopic (`qwen-wake-bootstrap`) so any surviving control-plane node can discover and activate an unowned cold Session.

Because RocketMQ LiteTopic delivers each LiteTopic strictly FIFO to one consumer member at a time within its consumer group, sharing a single wake-bootstrap LiteTopic creates cluster-wide head-of-line blocking on node crashes: if the node holding an unacknowledged wake crashes (`SIGKILL`, OOM, or `Runtime.halt`) before acknowledging, the broker waits for dead-client expiry (~2 minutes, `removeCompleteSubscription`) before redelivering that LiteTopic, stalling every Session's bootstrap wake across the cluster during the outage.

## 2. Goals and Non-Goals

### Goals

- Partition the shared wake-bootstrap lane across a configurable fixed number of LiteTopic shards (`qwen.managed-agent.event-transport.wake-bootstrap-shards`, range `1..256`, default `16`).
- Route each `wake.requested` envelope deterministically by `sessionId` to its shard (`<base>-0` .. `<base>-(N-1)` when `N > 1`, or bare `<base>` when `N == 1` for backward compatibility).
- Subscribe every control-plane node's shared `wake-bootstrap` consumer to all configured shards on startup and `#14249` background reconnect, without requiring any new RocketMQ topics or consumer groups.
- Keep invalid shard counts (`< 1` or `> 256`), blank `wake-bootstrap-lite-topic`, and derived shard names exceeding RocketMQ's 64-character LiteTopic limit (`<base>` at `1` shard or `<base>-(N-1)` when sharded) fail-closed at startup and in Helm rendering.
- Verify in `EventTransportMultiNodeGate` that while a crashed node's shard waits on broker dead-client expiry, an unrelated Session on a different shard activates immediately on the surviving node.

### Non-Goals

- Changing broker-side dead-client expiry settings (`channelExpiredTimeout`, 2 minutes by default — documented as an operator tuning note in `deploy/kubernetes/README.md`) or introducing a separate NORMAL RocketMQ topic.
- Eliminating the ~2-minute broker redelivery window for the single shard that the crashed node held (SQL `WakeRecovery` continues to bound recovery for pending wake inputs independently of RocketMQ).
- Implementing producer retry buffering (tracked separately in `#14250`).

## 3. Design Decisions and Rationale

| Decision                              | Choice                                                                                                                                             | Rationale                                                                                                                                                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default shard count                   | `16` (configurable `1..256`)                                                                                                                       | Cuts crash blast radius by 16× (6.25% of cold Sessions per unacked crash) while consuming only 16 LiteTopic subscriptions per node (<1% of typical 2,000 per-client quotas) and adding negligible startup subscribe time.               |
| Single-shard compatibility            | `shards == 1` uses bare `<wake-bootstrap-lite-topic>`; `shards > 1` uses `<base>-0` .. `<base>-(N-1)`                                              | Preserves byte-identical naming for deployments or tests that explicitly opt into a single lane (`1`), while avoiding ambiguous mixed naming when sharded.                                                                              |
| Deterministic hash function           | `Math.floorMod(h ^ (h >>> 16), shards)` where `h = sessionId.hashCode()`                                                                           | `String.hashCode()` is specified by the JLS and identical across all JVMs; bit-spreading distributes evenly for power-of-two shard counts; `Math.floorMod` safely handles `Integer.MIN_VALUE` without overflow.                         |
| Zero extra broker provisioning        | All shards live under the existing LITE parent topic and existing `wake-bootstrap` LITE consumer group                                             | Operators do not need additional `mqadmin updateTopic` or `mqadmin updateSubGroup` commands; LiteTopics auto-create on first send/subscribe.                                                                                            |
| Partial subscription failure          | Close the partially subscribed `LitePushConsumer` and report the exact failing shard name                                                          | Prevents leaked consumer subscriptions and preserves `#14249` unreachable-vs-refusal classification.                                                                                                                                    |
| Rolling upgrade & shard count changes | Rolling across different shard counts temporarily splits traffic across old/new lanes; SQL `WakeRecovery` (2 s scan) covers any stranded cold wake | Consumers already deduplicate against SQL `wake_covered_sequence`, so cross-lane duplicates are harmless (`DUPLICATE`). Operators wanting zero temporary split can pin `wake-bootstrap-shards=1` during upgrade and raise it afterward. |

## 4. Downstream Consumers and Boundaries

- **`packages/managed-agent-server/contracts`**: `ManagedAgentSettings.EventTransport` adds `getWakeBootstrapShards()`.
- **`packages/managed-agent-server/adapters`**:
  - `WakeBootstrapLanes`: canonical validation, shard enumeration, and deterministic per-Session routing.
  - `LiteTopicEventTransport`: routes `wake.requested` through `WakeBootstrapLanes.liteTopicFor(...)` (existing 4-arg constructors default to `1` shard for backward compatibility).
  - `RocketMqEventClients`: validates `wakeBootstrapLiteTopic` and `wakeBootstrapShards` in `clientConfiguration(...)`, wires shard count into `LiteTopicEventTransport`, and subscribes all shards in `buildAndSubscribeWakeConsumer(...)` on startup and reconnect.
- **`packages/managed-agent-server/server`**: `ManagedAgentProperties.EventTransport` binds `wakeBootstrapShards` (default `16`); `application.yml` binds `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_SHARDS`.
- **`deploy/kubernetes/chart/`**: `values.yaml` adds `eventTransport.wakeBootstrapShards: 16`, `_helpers.tpl` validates integer `1..256` (supporting Helm 3.18+ `json.Number` and Helm 4.x numeric types) and enforces the 64-character maximum on the longest derived shard name, and `deployment.yaml` injects `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_SHARDS` into the `server` container only.
- **Configuration reference**: `configuration-descriptions.json` and regenerated `docs/users/managed-agent-configuration-reference{,.zh-CN}.md`.

## 5. Verification Plan and Acceptance Criteria

### Verification Plan

- **Unit tests**: `LiteTopicEventTransportTest` (shard naming, determinism, `Integer.MIN_VALUE` hash safety, multi-UUID spread, invalid shard bounds), `RocketMqEventClientsTest` (1-shard and 16-shard subscriptions, mid-loop partial failure cleanup and shard error naming, reconnect re-subscribing all shards, fail-fast validation), `EventTransportConfigurationTest` (default 16-shard Spring binding, `shards=1` and `shards=4` overrides, out-of-range fail-fast), `ModuleArchitectureTest`, Checkstyle, and SpotBugs.
- **Helm & config checks**: `node scripts/generate-managed-agent-configuration-reference.mjs --check`, `helm lint`, and `deploy/kubernetes/*.test.mjs` (including `application.yml` ↔ Helm env parity and invalid `wakeBootstrapShards` rejection).
- **Real broker & multi-node gates (CI)**: `EventTransportBrokerGate` and `EventTransportMultiNodeGate` (`aWakeWhoseReceiverCrashesBeforeProcessingActivatesOnTheOtherNode` verifies an unrelated Session on another shard activates within `DELIVERY` while the crashed node's shard is stalled waiting for broker dead-client expiry).

### Acceptance Criteria

- Default enabled deployments subscribe all 16 shards (`qwen-wake-bootstrap-0` .. `qwen-wake-bootstrap-15`) and route every `wake.requested` deterministically by `sessionId`.
- Setting `wake-bootstrap-shards=1` uses bare `wake-bootstrap-lite-topic`; values outside `1..256`, or combinations whose longest derived LiteTopic name exceeds 64 characters, fail fast at startup and during Helm template rendering.
- In `EventTransportMultiNodeGate`, crashing a node with an unacknowledged wake delays only its shard; an unrelated Session on another shard activates immediately on the surviving node.
