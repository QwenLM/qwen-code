# Managed Worker environment routing

[English](worker-environment-routing.md) | [简体中文](worker-environment-routing.zh-CN.md)

## Gap and scope

P0 control plane proposal. `SubmitHarnessTurn` has no metadata slot and can precede binding. `shellEnvironment` is user configuration, not Worker evidence. Web Shell environment events describe past lifecycle state. Neither JVM nor Harness OS describes remote execution. No SDK, Worker receiver, UI, storage or authorization changes.

## Routing

- In `packages/managed-agent-server/control-plane`, `WorkerEnvironmentRouting` accepts an optional `Source` bean. The receiver must return a fresh, sanitized observation of the exact live binding and lease, or nothing for legacy, unavailable or ambiguous Workers. Never warm on read. Without that bean omit the field without querying. `WorkerEnvironmentRouting` stays stateless with no last-known fallback.
- In `server`, `RuntimeBrokerHttpController` wires `RuntimeBrokerHttpProtocol`: add optional root `workerEnvironment` to `POST /internal/runtime-broker/v1/runtimes:warm` after authorized warm. This is where Hosted tool turns learn actual binding and generation. Preserve prompt digests. `warm()` in `packages/serve/src/hosted-workspace-broker.ts` clears stale evidence and consumes this alongside that identity.
- `EmbeddedRuntimeBroker` implements `Source`. Before context installation, an authenticated Managed Context attestation request with `X-Qwen-Managed-Worker-Environment: 1` obtains live labels without acquiring an execution lease or using the proof cache; `HttpRuntimeTransport.observeWorkerEnvironment` remains an uncached wire probe capped at a two-second HTTP timeout. `EmbeddedRuntimeBroker` deduplicates concurrent probes for the same lease and reuses a non-empty observation for up to 30 seconds (`DEFAULT_CONFIRM_FRESHNESS`) only while `RuntimeBrokerService.isBindingWarm` holds for that exact binding, generation and lease; cold, draining, unusable, replaced, clock-rewound, empty or failing observations evict immediately and probe live with no last-known fallback. Run the projection on the HTTP executor, not the Broker completion thread. The model waits up to five seconds for optional facts; a slow Worker may miss the first request.
- `ManagedAgentService` projects only after readable session admission on `POST /api/agent/web-shell/v1/sessions/get`, under the existing open `environment.workerEnvironment`, preserving event fields. Lists and metadata reads do not probe. No new route or schema type.
- Resolve with `findBindingForHarnessSession`, checking tenant, Workspace generation and storage for Web, session ownership or admitted shared isolation, READY, lease and no drain. Recheck identity and lease after observation. This is a snapshot, never a grant. Emit only `platform`, `arch` and optional `osVersion`, `shell`, `executionEnvironment` labels. Omit capabilities until effective permissions are proven. No paths, credentials, identifiers or raw maps.

## Acceptance and dependencies

Test both envelopes, missing evidence, wrong scope, drain, replacement, field filtering, bounded lease-scoped freshness reuse and eviction, and concurrent single-flight deduplication. Receiver and Hosted consumption remain joint acceptance dependencies; verify real first turn, offline and rebind with the parent session. Confirm the receiver's sanitized label vocabulary before rollout.
