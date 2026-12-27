# Managed Agent Helm Chart Integration for External RocketMQ EventTransport

[English](2026-12-12-managed-agent-event-transport-helm.md) | [简体中文](2026-12-12-managed-agent-event-transport-helm.zh-CN.md)

Status: implemented (stacked on [EventTransport soft-degrade startup](2026-12-12-managed-agent-event-transport-soft-degrade.md) and [multi-replica Helm chart](2026-12-03-managed-agent-helm-multi-replica.md)), 2026-12-12.

## 1. Problem and Current State

The [multi-replica Helm chart](2026-12-03-managed-agent-helm-multi-replica.md) already separates the signed Managed Agent API Deployment (`<release>`, horizontally scalable via `server.replicas`) from the pull-only Hosted Harness Deployment (`<release>-harness`), and [EventTransport soft-degrade startup](2026-12-12-managed-agent-event-transport-soft-degrade.md) (`#14249`) ensures control-plane Pods boot and recover cleanly when RocketMQ is unreachable.

However, two gaps still prevented operators from turning on RocketMQ LiteTopic EventTransport in production Kubernetes deployments:

1. **Production RocketMQ client connectivity settings were missing in the Java server.** `RocketMqEventClients.clientConfiguration` only set `endpoints`, leaving RocketMQ's default `sslEnabled=true` non-configurable (so internal plaintext Kubernetes proxies had no toggle), with no `namespace` option for managed cloud RocketMQ 5.x instances and no ACL `access-key` / `secret-key` credential provider (`StaticSessionCredentialsProvider`). `application.yml` also lacked explicit `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*` environment-variable bindings for the `event-transport` block.
2. **The Helm chart had no `eventTransport` configuration surface.** Operators had no supported chart values to wire external RocketMQ 5.5+ endpoints, topic, groups, TLS toggle, optional namespace, or Kubernetes `Secret`-backed ACL credentials into server Pods while keeping `harness` and `web` containers isolated and keeping readiness probes decoupled from RocketMQ availability.

## 2. Goals and Non-Goals

### Goals

- Add four production connectivity properties to `qwen.managed-agent.event-transport`:
  - `namespace` (optional RocketMQ 5.x namespace, default `""`),
  - `ssl-enabled` (boolean gRPC TLS toggle, default `true` to match the RocketMQ Java client default),
  - `access-key` and `secret-key` (optional paired RocketMQ ACL credentials, default `""`).
- Bind all 12 `qwen.managed-agent.event-transport.*` properties to explicit `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*` environment variables in `application.yml`.
- Fail startup fast on blank `endpoints`/`topic` or half-configured ACL (`access-key` XOR `secret-key`), and never expose ACL credentials in logs, `toString()`, or Actuator health details.
- Add an opt-in `eventTransport` section (`enabled: false` by default) to `deploy/kubernetes/chart/values.yaml` connecting server Pods to an external RocketMQ 5.5+ broker.
- Inject EventTransport environment variables and optional ACL `secretKeyRef` entries **only** into the `server` container of `<release>` — never into the `web` sidecar or `<release>-harness`.
- Keep `eventTransport` excluded from `MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE` (`readinessState,db,harnessContract`) so `#14249` soft-degrade startup and background reconnect work as designed in Kubernetes.
- Validate required values fail-closed during Helm rendering and validate `access-key` / `secret-key` in `eventTransport.existingSecret` via cluster-connected `lookup` when available.

### Non-Goals

- Bundling a RocketMQ 5.5+ StatefulSet or NameServer/Proxy inside `deploy/kubernetes/chart/`. External broker lifecycle remains operator-managed.
- Passing plaintext ACL credentials through `values.yaml` or a Helm-managed `ConfigMap`/`Secret`.
- Replacing SQL `EventTailPoller` for cross-replica SSE or making MySQL optional; MySQL remains the durable source of truth.
- Implementing producer retry buffering (`#14250`) or wake-bootstrap LiteTopic sharding (`#14251`).

## 3. Design Decisions and Rationale

| Decision                                | Choice                                                                                                                                                                                                                                                                                                         | Rationale                                                                                                                                                                                                                                           |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Java `ssl-enabled` default              | Default `true` in `ManagedAgentProperties.EventTransport`, `application.yml`, and `values.yaml`.                                                                                                                                                                                                               | Matches RocketMQ Java client 5.1's `ClientConfigurationBuilder` default (TLS on) and preserves safe-by-default transport security; operators explicitly set `false` only for plaintext internal proxies on trusted networks.                        |
| ACL credential validation and redaction | Require `access-key` and `secret-key` to be either both set or both blank (`IllegalStateException` on startup otherwise); pass `StaticSessionCredentialsProvider` only when both are non-blank; redact secrets in `EndpointConfig.toString()` and omit them from `StatusSnapshot` / Actuator health.           | Prevents silent anonymous fallback when one key is misconfigured or missing from a Secret, and keeps secrets out of logs and health endpoints.                                                                                                      |
| External Secret only in Helm            | Expose `eventTransport.existingSecret` referencing a pre-existing Secret in the release namespace with keys `access-key` and `secret-key`. Reject setting `existingSecret` when `eventTransport.enabled` is `false`.                                                                                           | Avoids storing third-party broker credentials in Helm release history or `values.yaml` while matching the `credentials.existingSecret` and `internalTls.existingSecret` patterns already established in the chart.                                  |
| Cluster-connected `lookup` validation   | In `_helpers.tpl`, when `eventTransport.existingSecret` is set and `lookup "v1" "Secret"` returns an object, require non-empty `access-key` and `secret-key`. When `lookup` returns empty (offline `helm template` or RBAC-restricted dry run), render the `secretKeyRef` and print a reminder in `NOTES.txt`. | Mirrors `secret.yaml` and `secret-internal-tls.yaml`: catches missing keys early on live installs/upgrades without breaking offline GitOps rendering.                                                                                               |
| Server-only container injection         | Render `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*` only inside `deployment.yaml`'s `server` container; omit every `eventTransport` env var when `enabled: false`.                                                                                                                                                   | `harness` Pods and the `web` sidecar never talk to RocketMQ; minimizing secret blast radius follows least privilege and leaves default chart rendering unchanged when disabled.                                                                     |
| Readiness probe decoupling              | Keep `MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE=readinessState,db,harnessContract` unchanged when `eventTransport.enabled` is `true`.                                                                                                                                                                 | Ensures a RocketMQ outage does not pull healthy API Pods out of Service `<release>` or block rolling restarts; degraded status remains visible via server logs and the optional `eventTransport` Actuator health component (`DEGRADED` / HTTP 200). |
| Explicit `application.yml` env bindings | Map all 12 `qwen.managed-agent.event-transport.*` properties to `${QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*:...}` in `application.yml`.                                                                                                                                                                            | Keeps the generated configuration reference (`docs/users/managed-agent-configuration-reference{,.zh-CN}.md`) accurate and consistent with the rest of `managed-agent-server`, documenting exact environment variable names for operators.           |

## 4. Downstream Consumers and Security Boundaries

- **`packages/managed-agent-server/contracts`**: `ManagedAgentSettings.EventTransport` gains `getNamespace()`, `isSslEnabled()`, `getAccessKey()`, and `getSecretKey()` (pure interface, zero framework or RocketMQ imports).
- **`packages/managed-agent-server/server`**: `ManagedAgentProperties.EventTransport` implements the four properties with defaults (`""`, `true`, `""`, `""`); `application.yml` binds all 12 properties to `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*`. `ModuleArchitectureTest` remains green (`server` still does not import `org.apache.rocketmq.*`).
- **`packages/managed-agent-server/adapters`**: `RocketMqEventClients` carries the four fields in `EndpointConfig`, applies them in `clientConfiguration(...)` for both initial startup and `#14249` background reconnects, and fails fast on invalid coordinates or half-configured ACL.
- **`deploy/kubernetes/chart/`**:
  - `values.yaml`: adds `eventTransport` block (`enabled: false`).
  - `templates/_helpers.tpl`: adds `managed-agent.eventTransportEnabled` fail-closed validation helper.
  - `templates/deployment.yaml`: injects `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*` (and optional `secretKeyRef`) into the `server` container only.
  - `templates/NOTES.txt`: prints endpoints/topic/TLS summary, `mqadmin` pre-creation reminder, readiness isolation note, and external Secret reminder when enabled.
- **Documentation & configuration reference**:
  - `packages/managed-agent-server/configuration-descriptions.json` and generated `docs/users/managed-agent-configuration-reference{,.zh-CN}.md`.
  - `deploy/kubernetes/README.{md,zh-CN.md}`.

## 5. Constraints, Risks, and Operational Notes

- **Pre-created RocketMQ metadata**: The broker must run RocketMQ 5.5.0+ with `enableLmq=true`, `enableMultiDispatch=true`, and the RocksDB store, and operators must pre-create the LITE parent topic and all three LITE consumer groups (`capability-probe`, `wake-bootstrap`, `owner`) before enabling. A reachable broker missing these resources fails server Pod startup fast.
- **ACL key rotation**: Changing `access-key` or `secret-key` in `eventTransport.existingSecret` requires rolling `deployment/<release>` (`kubectl rollout restart`) because Kubernetes environment variables populated from `secretKeyRef` are read at container start.
- **Pull-only `OwnerSubscriptions` scope**: In pull-only multi-replica mode, each server Pod subscribes to Sessions currently tracked in its local `HarnessPoolConnector.attachedSessions()`. After a server Pod restart, Sessions not yet attached to that Pod continue falling back safely to SQL materialization until subsequent activity attaches them.
- **No bundled RocketMQ in tests**: Local Helm tests validate rendered manifests, security isolation, fail-closed errors, and server-side `--dry-run=server` Secret lookup against a controlled Kubernetes API peer; live multi-replica cluster + real RocketMQ 5.5+ validation remains an explicit cluster acceptance gate documented in `deploy/kubernetes/README.md`.

## 6. Validation Plan and Acceptance Criteria

### Validation Plan

- **Java unit tests + static checks** (`packages/managed-agent-server`):
  - `RocketMqEventClientsTest` (namespace, `sslEnabled` toggle, `StaticSessionCredentialsProvider` ACL propagation, blank `endpoints`/`topic` and half-configured ACL fail-fast, plus existing `#14249` reconnect/degrade coverage),
  - `EventTransportConfigurationTest` (Spring property binding for namespace/TLS/ACL, secret redaction in Actuator health, half-configured ACL startup failure, plus existing flag-off and degraded startup coverage),
  - `LiteTopicEventTransportTest`, `LiteTopicPublicEventTransportTest`, `EventTransportTraceTest`, `ManagedAgentPropertiesTest`, `ModuleArchitectureTest`,
  - `checkstyle:check` and `spotbugs:check`.
- **Configuration reference drift check**: `node scripts/generate-managed-agent-configuration-reference.mjs --check`.
- **Helm lint and chart tests**:
  - `helm lint deploy/kubernetes/chart` (default and `eventTransport.enabled=true` values),
  - `node --test deploy/kubernetes/chart.event-transport.test.mjs deploy/kubernetes/chart.test.mjs deploy/kubernetes/smoke.test.mjs deploy/kubernetes/runtime.test.mjs` covering default omission, multi-replica rendering, server-only env/Secret isolation, readiness probe isolation, `NOTES.txt`, fail-closed value validation, and cluster-connected `--dry-run=server` `lookup` validation of `eventTransport.existingSecret`.
- **Formatting**: Prettier check on `values.yaml`, `chart.event-transport.test.mjs`, `configuration-descriptions.json`, generated configuration references, READMEs, and design docs.
- **Real-cluster acceptance (separate gate)**: Multi-replica Kubernetes deployment (`server.replicas: 2`, `harness.replicas: 2`) against a live RocketMQ 5.5+ proxy with normal smoke + egress-blocked soft-degrade restart + unblock auto-reconnect verification.

### Acceptance Criteria

- With `eventTransport.enabled: false` (default), rendered manifests contain zero `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_*` environment variables and zero RocketMQ Secret references across `server`, `web`, and `harness`.
- With `eventTransport.enabled: true`, `server` receives the configured endpoints, topic, optional namespace, TLS flag, groups, reconcile interval, and optional `secretKeyRef` for `access-key` / `secret-key`, while `web` and `harness` receive none and `MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE` remains `readinessState,db,harnessContract`.
- Invalid chart inputs (non-boolean `enabled`/`sslEnabled`, `existingSecret` while disabled, blank required fields while enabled, or cluster-visible `existingSecret` missing `access-key` or `secret-key`) fail Helm rendering closed with clear messages.
- In Java, `namespace`, `ssl-enabled`, and paired `access-key`/`secret-key` are applied identically during startup and `#14249` background reconnects; half-configured ACL fails startup fast; secrets never appear in Actuator health details or `EndpointConfig.toString()`.
