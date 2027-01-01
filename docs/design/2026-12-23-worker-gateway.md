# Standalone Out-of-Process NAT Worker Gateway (`@qwen-code/worker-gateway`)

[English](2026-12-23-worker-gateway.md) | [简体中文](2026-12-23-worker-gateway.zh-CN.md)

Status: Implemented (Step 2A of the out-of-process external workspace architecture)
Date: 2026-12-23

## Problem Statement

Personal developer machines behind NAT or corporate firewalls cannot accept direct inbound HTTP/WebSocket connections from `packages/managed-agent-server`. At the same time, embedding public device-pairing flows, outbound WebSocket multiplexing, local SQLite state, or virtual-to-host path translation directly into the Java control plane would bloat `managed-agent-server` with public-facing transport concerns and database migrations.

Step 1 defined the companion `external-workspace` SPI (`ExternalRuntimeClient`, `privateOwnerActorId` / `ownerSelfRecovery` storage registration, strict-origin lease routing, `publication:stop-drained`, and interactive external Web Terminal relay). Step 2A delivers the standalone out-of-process Node.js gateway package `packages/worker-gateway` (`@qwen-code/worker-gateway`) that bridges that contract to Personal NAT Workers without modifying `managed-agent-server`, `packages/cli`, `packages/serve`, or `packages/web-shell`.

## Goals and Scope Boundaries

### Goals

- Provide a self-contained, zero-native-dependency Node.js (`>=22.13`) gateway package using built-in `node:sqlite` (WAL mode) and `ws`, independently buildable, testable, and deployable.
- Implement three strictly separated HTTP/WS listeners:
  1. **Public Worker & Management Surface** (`publicHost:publicPort`): OAuth2-style Device Flow pairing, one-time enrollment tokens, worker device management (`/v1/personal-workers/**`), outbound worker WSS stream (`/v1/worker/v1/stream`), and HTTPS long-poll fallback (`/v1/worker/v1/poll`, `/v1/worker/v1/reply`).
  2. **Java External Provider Surface** (`providerHost:providerPort`): `POST /provision`, `POST /observe`, `POST /reattach` authenticated with a shared Bearer `providerToken`, conforming to `ExternalHttpRuntimeClient` and `ExternalWorkspaceProvisioner`.
  3. **Single-Port HTTP + WS Lease Proxy Surface** (`proxyHost:proxyPort`): advertises a strict HTTP(S) origin (`proxyPublicOrigin`, no path prefix, query, fragment, credentials, or trailing slash) and routes lease-authenticated HTTP calls and `/internal/managed-runtime/v3/terminal` WebSocket upgrades to the owning worker.
- Enforce multi-tenant / single-actor isolation, bidirectional virtual-to-host path mapping (with traversal and host-path leakage prevention), reserved `terminal-attach:` namespace isolation, redirect refusal, bounded payloads/backpressure, and atomic SQLite transactions.

### Out of Scope

- Personal worker client CLI runtime implementation and Web Shell pairing UI (delivered in subsequent steps).
- Modifications to `packages/managed-agent-server`, `packages/cli`, `packages/serve`, or `packages/web-shell`.

## Proposed Solution and Design Decisions

### 1. Three-Surface Network Separation & Management Auth Posture

- Isolating the public worker/management port, the internal Java External Provider port, and the single-port lease proxy port lets operators bind provider and proxy ports to private VPC/loopback interfaces while exposing only the public worker surface through TLS termination.
- **Management-Surface Fail-Closed Guard**: management routes (`/v1/personal-workers/**`) accept tenant/actor identity via `X-Qwen-Tenant-Id` and `X-Qwen-Actor-Id` from operator-trusted control-plane proxies authenticated by `X-Qwen-Management-Token` (`WORKER_GATEWAY_MANAGEMENT_TOKEN`). Leaving `managementToken` unset is permitted only on loopback bindings (`127.x.y.z`, `::1`, `localhost`) for local development/tests; any non-loopback `publicHost` without `managementToken` fails closed at startup (`400 invalid_config`).
- All three `http.Server` instances enforce `headersTimeout = 30_000` ms and `keepAliveTimeout = 65_000` ms, reject malformed request URLs with HTTP `400` without crashing upgrade handlers, and return `Cache-Control: no-store` on JSON responses.

### 2. Device Pairing, Enrollment, and Atomic SQLite Persistence (`SqliteGatewayStore` + `WorkerService`)

- **Device Flow & Enrollment Tokens**: supports `POST /v1/worker/v1/pairing/start` (8-character bias-free `userCode`, high-entropy `deviceCode`), owner approval/denial via `POST /v1/personal-workers/pairings/{approve,deny}` (and alias `POST /v1/personal-workers/device-codes/{approve,deny}`), poll claiming via `POST /v1/worker/v1/pairing/poll`, and direct one-time enrollment tokens via `POST /v1/personal-workers/enrollment-tokens` + `POST /v1/worker/v1/enroll`. All secrets (`deviceCode`, `userCode`, `enrollmentToken`, `deviceToken`, `leaseToken`) are stored exclusively as SHA-256 hashes and verified with constant-time comparisons.
- **Transactional Quotas & One-Time Consumption**: `SqliteGatewayStore.runInTransaction` wraps `startPairing` pending-cap checks as well as `pollPairing` and `enrollWithToken` (`enforceQuotas` + `consumeApprovedPairing` + `insertNode`) inside `BEGIN IMMEDIATE` transactions. If an actor/tenant quota check fails, consumption rolls back cleanly so tokens are neither burned nor orphaned.
- **Single-Connection, Liveness & Revocation Fencing**: `WorkerStreamRegistry` enforces one active WSS stream per `(tenantId, nodeId)`, closing superseded streams with `4409` (`CONNECTION_REPLACED_CLOSE_CODE`) and immediately evicting rotated or revoked credentials with `4401` (`TOKEN_REVOKED_CLOSE_CODE`). Both `WorkerStreamRegistry` (`hasActiveStream`, request draining, and terminal admission) and `WorkerService.isNodeOnline` bound liveness by the latest accepted heartbeat within `offlineGraceMs` (default `45_000` ms, aligned with `markStaleNodesOffline` `< staleBefore` so an open half-dead WSS socket cannot advertise online or claim new work after expiry). A WSS stream uses the heartbeat timestamp persisted by `WorkerService.recordHeartbeat`, so node presence, stream expiry, terminal admission, and HTTP-poll takeover share one expiry instant. Relay claims and terminal channels are keyed by a per-stream ownership token rather than raw `connectionId` alone, so a worker reconnecting or falling back to HTTPS long-poll (whether after expiry or earlier with the same `connectionId`) evicts the superseded WSS stream without letting the old stream hijack, answer, or fail newer work; a fresh heartbeat on the original stream still recovers it cleanly even after expiry when not superseded. An HTTPS long-poll carrying a different `connectionId` does not close a still-fresh WSS stream (protecting a healthy stream from a stale poller); it pauses that stream's work draining and new terminal admission without closing the socket or its existing terminal channels until the stream's next accepted WSS heartbeat resumes it, while an expired stream is evicted on poll or replacement. Pre-dispatch admission still rejects new work after expiry, but an already claimed workspace Git request may finish on the same unreplaced connection after expiry once its reply passes workspace-binding, node ownership/status, token-generation, and connection-ownership checks (an offline sweep clearing the active connection ID does not discard that claimed result).

### 3. External Storage Registration & Deterministic Recovery (`HttpJavaWorkspaceClient`)

- Registering a personal workspace (`POST /v1/personal-workers/workspaces`) first probes and validates the host directory on the owning worker, computes a deterministic `physicalKey` (`pwk_<48 hex>`), derives a deterministic `workspaceId` (`pw_<16 hex>`), builds a canonical virtual `mountRoot` (`/personal/<workspaceId>`, matching Java's `/[A-Za-z0-9._-]+` segment rule), and calls:
  - `POST /internal/managed-workspaces/v1/storage:register-external` with `privateOwnerActorId: actorId` and `ownerSelfRecovery: true`
  - `POST /internal/managed-workspaces/v1/workspace:materialize-external` with `registeredAliasId: workspaceId` and `ownerActorId: actorId`
- Because `workspaceId`, `virtualMountRoot`, `physicalKey`, and default `idempotencyKey` are deterministic for `(tenantId, actorId, nodeId, canonicalRoot)`, retrying after a partial failure between step 1 and step 2 replays the exact same alias rather than triggering a permanent `409 alias_conflict`.
- `HttpJavaWorkspaceClient` validates `baseUrl` (HTTP/HTTPS, no credentials/query/fragment), sets `redirect: 'manual'`, rejects any `3xx` redirect with `502 java_redirect_refused` (preventing operator Bearer token leakage), enforces a 1 MiB response ceiling, and propagates upstream `409` conflicts (including `external_workspace_conflict`) verbatim.

### 4. Bidirectional Virtual-to-Host Path Mapping & Attestation Translation (`path-mapping.ts`)

- Java only ever observes canonical virtual mount roots (`/personal/<workspaceId>`); host filesystem paths (`canonicalRoot`, POSIX or Windows with spaces and non-ASCII segments) stay confined to the gateway-to-worker boundary.
- `translateBootForWorker` validates `boot.storage.mountRoot`, `boot.mountRoot`, and `boot.storage.physicalKey`, rewriting `mountRoot` to `canonicalRoot` before dispatching `PROVISION` to the worker.
- `translateAttestRequestBody` / `translateAttestResponseBody` translate `mountRoot` and `workspaceCwd` across `/internal/managed-runtime/v2/attest` and `/v3/attest` (including case/separator normalization on Windows host paths).
- `mapVirtualPathToHost`, `mapHostPathToVirtual`, and `isValidCanonicalHostPath` reject null bytes, control characters, UNC paths (`\\`, `//`, and `/\`), drive-relative paths, `..` traversal (including Windows trailing dot/space segments such as `.. `), and sibling-prefix escapes (e.g., `/personal/pw_1_other`).

### 5. External Provider SPI & Lease Proxy Contract (`ExternalProviderService` + `gateway-server.ts`)

- **Object & String Handles**: accepts both Java's object handle (`{"requestId":"..."}`) and legacy string handles, canonicalizing object keys with `Object.create(null)` (preventing `__proto__` collisions), separating `str:` / `json:` storage namespaces, and returning the original handle shape on `/provision`, `/observe`, and `/reattach`.
- **Provision Verification**: verifies `tenantId`, `workspaceId`, `storage.physicalKey`, `storage.providerId`, `storage.registrationRevision`, `scope.workspaceCwd`, cross-handle `leaseId` uniqueness (`409 lease_conflict`), and worker `ready` envelope matching (`runtimeInstanceId`, `runtimeIncarnation`, `leaseId`, and `epoch`).
- **Observe / Reattach Semantics**: returns `UNKNOWN` without `storage` when the personal worker is offline (preserving adoptability across transient disconnects), `RUNNING` with `storage.continuity = "confirms"` and strict `endpoint` origin only when the worker explicitly returns matching `runtimeInstanceId` and `runtimeIncarnation`, and `GONE` when stopped, absent, missing/mismatched runtime identity, or revoked.
- **Lease Authentication & Fencing**: requires `Authorization: Bearer <leaseToken>`, `X-Qwen-Managed-Lease-Id`, and `X-Qwen-Managed-Lease-Epoch` on both HTTP proxy requests and `/internal/managed-runtime/v3/terminal` WebSocket upgrades; when `X-Qwen-Managed-Runtime-Incarnation` or `X-Qwen-Managed-Storage-Revision` headers are supplied (such as on `publication:*` calls), they must match the active lease (`403` otherwise).
- **`publication:stop-drained` Accuracy**: marks a lease `STOPPED` only when `POST /internal/managed-runtime/v2/publication:stop-drained` returns HTTP `200` with JSON `state === "drained"`. Responses with `state === "undrained"` or `state === "unknown"` leave the lease active so Java Broker can finish draining and retry.
- **Reserved `terminal-attach:` Namespace**: ordinary tool execution routes (`/internal/managed-runtime/v2/execute`, `/v3/execute`, `/v3/executions`, `/v3/shells`, `/v3/user-shell`, `/v3/monitors`, canonicalized after percent-decoding, slash-collapsing, and dot-segment resolution) reject any request body carrying `executionCallId`, `callId`, `operationId`, `executionId`, or `processOf` prefixed with `terminal-attach:` at any JSON nesting depth (`400 reserved_execution_call_id`, using an explicit iterative stack), while keeping `/v3/terminals`, `/v3/terminal`, and observation/control routes unaffected.
- **No Proxy Redirects or Cookie Injection**: proxy responses with `3xx` status are refused (`502 personal_worker_redirect_refused`); `location` and `set-cookie` headers are stripped from proxied worker responses.

### 6. Web Terminal WSS Multiplexing & Resource Bounds (`WorkerStreamRegistry`)

- `/internal/managed-runtime/v3/terminal` upgrades require `GET`, strict lease-header authentication (browser-side bearer-ticket/origin enforcement lives in Java `TerminalRelayHandshakeInterceptor`; the gateway validates `proxyPublicOrigin` as a strict origin string via `requireStrictOrigin` rather than checking an HTTP `Origin` header on the server-to-gateway terminal hop), valid `terminalId` / `sessionId` (`^[A-Za-z0-9._:-]{1,128}$`), optional `replay` in `{0,1,true,false}`, and strict `cwd` validation: `/...` paths go through `mapVirtualPathToHost`, while non-slash `cwd` is accepted as Java `TerminalRelayHandler`'s `sessionId` only when `sessionId` is unset and `cwd` is a safe identifier without `..` (blocking `cwd=../../etc/passwd`).
- Enforces per-node concurrent terminal channel limits (`maxTerminalChannelsPerNode`, default `32`, returning `429`), handshake timeout (`terminalOpenTimeoutMs`, default `15_000` ms, closing with `4003 terminal_open_timeout`), pending pre-open buffer limits (`64` frames / `1 MiB`), strict `utf8`/`base64` encoding and `1 MiB` frame limits, and `4 MiB` WebSocket send-buffer backpressure limits.

## Constraints, Risks, and Trade-offs

- **SQLite Single-Writer Model**: `node:sqlite` in WAL mode supports single-instance gateway deployments with low operational overhead; horizontally scaled multi-replica gateways would require replacing `SqliteGatewayStore` behind the existing `GatewayStore` interface.
- **Node.js `>=22.13` Requirement**: relies on unflagged `node:sqlite` (consistent with `packages/qwen-live` and CI Node 22.x).
- **Relay In-Flight Durability**: in-flight HTTP relays and open terminal channels live in memory; if the worker or gateway restarts, `RelayCoordinator` fails in-flight calls promptly (`503`) and `observe`/`reattach` surfaces `UNKNOWN`/`GONE` so Java Broker applies its lease/recovery state machine.

## Validation Plan and Acceptance Criteria

- **Package & Monorepo Checks**:
  - `npm --workspace=@qwen-code/worker-gateway run build` and `typecheck` pass with zero errors.
  - `packages/worker-gateway` unit/integration suites (`path-mapping`, `store`, `e2e`, `terminal-security`, `contract-hardening`) pass under `vitest run` (`test:ci` registered in `scripts/tests/unit-vitest-configs.test.ts` and `@qwen-code/worker-gateway` registered in `.pnpmfile.mjs`).
  - `oxlint`, `eslint`, `prettier --check`, `scripts/check-lockfile.js`, and root workspace/script tests pass.
- **Real Out-of-Process End-to-End Verification**:
  - Launch the built `dist/cli.js` binary in a real subprocess backed by an on-disk SQLite database, real HTTP/WSS transport, and a mock Java workspace control plane, verifying: Device Flow pairing, multi-tenant/cross-actor isolation (`404` on non-owner), virtual/host path mapping (spaces, non-ASCII, traversal refusal), `terminal-attach:` blocking, terminal WSS relay + hostile `cwd` / redirect rejection, and worker disconnect/reconnect + `publication:stop-drained` (`undrained` -> `drained` -> `GONE`).
