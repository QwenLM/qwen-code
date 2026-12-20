# Managed Agent Personal NAT Worker (Self-Hosted & Multi-Tenant)

[English](2026-12-19-managed-personal-nat-worker.md) | [简体中文](2026-12-19-managed-personal-nat-worker.zh-CN.md)

- **Status:** Proposed (not yet implemented)
- **Date:** 2026-12-19
- **Scope:** `packages/managed-agent-server` (`contracts`, `control-plane`, `runtime-broker`, `persistence`, `adapters`, `server`, new `runtime-personal`), `packages/cli`, `packages/web-shell`

---

## 1. Problem Statement and Product Motivation

Today, Managed Agent Server separates execution into two roles, neither of
which supports a user behind NAT registering their own personal machine as a
private Runtime Worker:

1. **Runtime Workers require inbound reachability or static operator config.**
   `EmbeddedRuntimeBroker` and `HttpRuntimeTransport` always dial the worker
   over HTTP(S). The five built-in provisioners (`local-process`,
   `ssh-process`, `external-scratch`, `external-workspace`, `static`) either
   spawn local processes on the server host, connect outbound from the server
   over SSH to statically configured hosts (`runtime-broker.ssh.nodes`), or
   call an operator-run HTTP provider and then connect to the worker's HTTP
   origin. There is no user-facing dynamic worker enrollment API and no
   outbound worker transport.
2. **Hosted Harness pull mode is shared across all tenants.**
   `qwen serve --profile hosted-harness` polls
   `/internal/managed-harness-work/v1/poll` outbound (NAT-friendly), but it
   requires the server-wide internal `QWEN_MANAGED_AGENT_HARNESS_TOKEN`,
   claims pending Sessions across all tenants (`findClaimCandidates`), and does
   not execute local filesystem or Shell tools directly.
3. **`Client Files Relay` covers only ephemeral browser file access.**
   `/api/agent/web-shell/v1/client-files/*` and the `/acp` `local-files` bridge
   traverse NAT and are scoped to one `(tenantId, actorId, sessionId)`, but
   they die when the browser tab closes and intentionally provide only file
   tools (no Shell, Git, build toolchain, background processes, or terminal).

### Why this unlocks consumer (C-end) adoption

Supporting **Personal NAT Workers** turns Managed Agent into a "cloud brain +
local hands" personal agent platform:

- **Zero-ops local execution behind NAT:** Users run a single command (or
  future desktop tray app) on a Mac, Linux, or Windows machine behind home Wi-Fi
  or corporate NAT—no public IP, port forwarding, SSH daemon setup, or VPN.
- **Always-on cloud context, local compute & private environments:** Session
  history, memory, Channels (Feishu/DingTalk/Slack/etc.), Automations, and
  model orchestration remain 24/7 in the cloud and accessible from mobile Web
  Shell, while code edits, local builds, and private/intranet tools execute on
  the user's own machine.
- **Sustainable C-end unit economics:** Expensive per-user cloud sandboxes and
  persistent disks are offloaded to user-owned hardware (BYO Compute / BYO
  Workspace), while the cloud control plane stays lightweight.
- **One architecture for both self-hosted and multi-tenant deployments:** A
  single protocol and core codebase serves both a 1-node self-hosted server
  (embedded H2 or single MySQL, zero extra middleware) and a horizontally
  scaled multi-tenant cloud deployment (shared MySQL, optional RocketMQ LITE
  wakeup, optional OSS/S3 direct uploads, coexisting with `external-workspace`).

---

## 2. Goals, Non-Goals, and Deployment Matrix

### Goals

1. **Outbound-only NAT traversal:** Personal Workers open only outbound HTTPS
   (and optional WSS in S3) connections to the Managed Agent public surface.
2. **Strict personal ownership isolation:** Every enrolled worker node,
   directory probe, Workspace registration, command dispatch, and publication
   upload is bound to `(tenantId, actorId, nodeId)`. No other tenant or other
   actor in the same tenant can discover, register against, or dispatch work to
   a user's personal worker in the initial model.
3. **Unified core across self-hosted and multi-tenant:** Identical wire
   protocol, SQL schema (Flyway `V2` on top of frozen `V1`), and security
   invariants across both deployment modes. Zero mandatory third-party
   infrastructure beyond the existing database (H2 or MySQL).
4. **First-class backend coexistence:** `personal-worker` may run standalone
   (lightweight self-hosted control plane with zero server-side sandboxes) **or**
   coexist alongside `local-process`, `external-workspace`, or `ssh-process`
   via `RoutingRuntimeProvisioner`, so one user can switch seamlessly between
   cloud sandboxes and local machine Workspaces in the same Web Shell sidebar.
5. **Reuse proven Runtime Broker invariants:** Keep `managed-context/1`,
   attestation, generation fencing, lexical/canonical path confinement
   (`O_NOFOLLOW`), process-group cleanup, Hosted tool approvals, and fail-closed
   handling of unknown executions.
6. **Consumer-grade sleep/disconnect/restart UX:** Tolerate transient Wi-Fi
   switches seamlessly and provide an audited, user-confirmed recovery flow
   after a laptop reboot instead of stranding users in `operator_required` /
   `recovery_blocked`.

### Non-Goals

- Replacing the cloud Hosted Harness with a per-user local LLM orchestrator
  (model routing, Session journal, memory, Channels, and Automations remain on
  the cloud control plane).
- Multi-user/team sharing of one personal worker node (deferred to a future
  explicit ACL design; initial scope is strictly single-actor private).
- Editing the frozen `V1__managed_schema.sql` baseline.
- Shipping a native desktop menu-bar/tray shell or arbitrary local MCP proxy in
  S1 (tracked in S3–S4).

### Self-Hosted vs. Multi-Tenant Deployment Matrix

| Dimension                             | Shared Core Contract                                                                                             | Self-Hosted (Single Node / Docker / Light ECS)                             | Multi-Tenant Cloud (Multi-Replica + Gateway)                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **Worker client CLI & wire protocol** | Same `qwen worker` CLI and `/v1/worker/v1/**` HTTPS/WSS protocol                                                 | `qwen worker connect --server https://my.host`                             | `qwen worker connect --server https://cloud.host`                                   |
| **Management plane auth**             | Public / WebShell routes bound to `TenantContext(tenantId, actorId)`                                             | `signed` or reverse-proxied `open` mode (single user = one tenant/actor)   | Platform gateway HMAC signature injecting `(tenantId, actorId)`                     |
| **Worker data plane auth**            | Dedicated `WorkerTokenAuthFilter` on `/v1/worker/v1/**` (exempt from `SignatureAuthFilter`, like `/acp` tickets) | Device-scoped bearer token (never exposes internal Harness/Broker secrets) | Same device-scoped bearer token; strict cross-tenant isolation & audit              |
| **Persistence & multi-replica state** | JDBC tables via Flyway `V2__managed_personal_worker.sql` (H2 + MySQL compatible)                                 | Embedded H2 or single MySQL; **zero Redis/MQ required**                    | Shared MySQL across stateless server replicas                                       |
| **Dispatch wakeup**                   | SQL-backed bounded TTL queue (`ma_personal_worker_request`)                                                      | In-process wakeup listener on the same JVM (sub-millisecond, zero MQ)      | SQL poll fallback + optional `EventTransport` (RocketMQ LITE) cross-replica wakeup  |
| **Large tool output upload**          | Worker outbound HTTPS with scoped `publicationToken`                                                             | Public scoped upload endpoint backed by server SQL/local storage           | Same endpoint or presigned OSS/S3 direct upload URL when object store is enabled    |
| **Backend coexistence**               | `RoutingRuntimeProvisioner` dispatching by `ma_storage.storage_kind`                                             | Standalone `personal-worker` or `local-process + personal-worker`          | `external-workspace + personal-worker` (cloud sandbox + local machine side by side) |
| **Quotas & rate limits**              | Configured under `qwen.managed-agent.personal-worker.*`                                                          | Generous defaults (e.g., 16 nodes/actor, high queue headroom)              | Tight per-tenant / per-actor quotas, pairing rate limits, and payload caps          |

---

## 3. High-Level Architecture and Module Boundaries

```text
  Web Shell / Mobile / Public API Client
                 │  (TenantContext + SignatureAuth / Gateway)
                 ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ Managed Agent Server (1..N stateless replicas)                      │
  │                                                                     │
  │  Management APIs (/v1/agents/personal-workers/**,                   │
  │                   /api/agent/web-shell/v1/personal-workers/**)      │
  │        │                                                            │
  │  Control Plane (NodeService, WorkspaceService, RecoveryService)     │
  │        │                                                            │
  │  Embedded Runtime Broker                                            │
  │    ├─ RoutingRuntimeProvisioner                                     │
  │    │    ├─ local-process / external-workspace / ssh-process         │
  │    │    └─ personal-worker (runtime-personal module, SPI plugin)    │
  │    └─ OutboundRelayRuntimeTransport (implements RuntimeTransport)   │
  │        │                                                            │
  │  SQL Relay Store (H2/MySQL) ◄──► Optional EventTransport Wakeup     │
  │        ▲                                                            │
  │  Worker Outbound Surface (/v1/worker/v1/**, WorkerTokenAuthFilter)  │
  └────────┼────────────────────────────────────────────────────────────┘
           │  Outbound HTTPS long-poll (S1) / WSS multiplex (S3)
           │  + Outbound scoped Tool Publication upload
  ═════════╪═══════════════ NAT / Corporate Firewall ════════════════════
           │
  ┌────────▼────────────────────────────────────────────────────────────┐
  │ User Machine (macOS / Linux / Windows)                              │
  │  qwen worker start (Personal Worker Agent)                          │
  │    ├─ Local Policy Gate (~/.qwen/personal-worker.json, 0600)        │
  │    │    • allowedRoots hard enforcement                             │
  │    │    • shell enable/disable switch                               │
  │    ├─ Outbound Relay Loop (poll, heartbeat, reply, reconnect)       │
  │    └─ Supervised managed-context/1 Worker subprocesses              │
  │         (per Workspace/Session incarnation, lease, path confinement)│
  └─────────────────────────────────────────────────────────────────────┘
```

### Maven module boundaries (`ModuleArchitectureTest` & `ClassSizeRatchetTest`)

To preserve the existing module dependency matrix in
`packages/managed-agent-server/README.md` and keep every class in `persistence`
and `runtime-broker` below the 800-line ratchet:

| Module                     | Changes                                                                                                                                                                                                                                                                   | Constraints preserved                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts`                | Add `RuntimeProviderKinds.PERSONAL_WORKER = "personal-worker"`; define `PersonalWorkerAccess`, `PersonalWorkerRelayPort`, `PersonalWorkerNodeRecord`, and `PersonalWorkerStorage` SPI types; extend `RuntimeProviderDependencies` with `personalWorker()` default method. | Zero Spring, zero SQL.                                                                                                                              |
| `runtime-personal` _(new)_ | Implement `PersonalWorkerProviderFactory` (registered in `META-INF/services/com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory`), `PersonalWorkerRuntimeProvisioner`, and `OutboundRelayRuntimeTransport`.                                                    | Depends only on `contracts` (and `runtime-http` if sharing wire codecs); zero Spring, zero SQL; exclude `target/` from Git/ESLint/Prettier.         |
| `runtime-broker`           | Generalize `RuntimeBackendSelection` and `RoutingRuntimeProvisioner` so `personal-worker` can be either the primary provisioner or an auxiliary companion routed alongside `local-process`, `external-workspace`, or `ssh-process`.                                       | Zero Spring, zero SQL; split new helpers to stay `< 800` lines.                                                                                     |
| `control-plane`            | Add `PersonalWorkerNodeService`, `PersonalWorkerWorkspaceService`, `PersonalWorkerRelayService`, and `PersonalWorkerRecoveryService`; extend `WorkspaceRuntimeResolver` with the `PERSONAL` storage branch.                                                               | Zero SQL; all persistence via `contracts` ports.                                                                                                    |
| `persistence`              | Add Flyway migration `V2__managed_personal_worker.sql` (do **not** edit frozen `V1__managed_schema.sql`); add compact JDBC stores (`JdbcPersonalWorkerNodeStore`, `JdbcPersonalWorkerPairingStore`, `JdbcPersonalWorkerRelayStore`, `JdbcPersonalWorkerWorkspaceStore`).  | Each class `< 800` lines; H2 + MySQL strict `sql_mode` compatible.                                                                                  |
| `adapters`                 | Optional RocketMQ LITE wakeup publisher/subscriber for personal-worker request notifications and optional OSS presigned publication grant generator.                                                                                                                      | Only `adapters` touches RocketMQ / OSS SDKs.                                                                                                        |
| `server`                   | Add `PersonalWorkerSettings` (`@NestedConfigurationProperty` under `ManagedAgentProperties`), `WorkerTokenAuthFilter`, Public/WebShell/Worker controllers, `EmbeddedRuntimeBroker` wiring, and `PublicSurface` / `TenantContextFilter` exemptions.                        | Server compiles without `runtime-personal` on compile classpath (optional runtime artifact, bundled in standalone `server` JAR).                    |
| `packages/cli`             | Add `qwen worker` subcommands (`connect`, `start`, `status`, `logout`), local policy gate, outbound poll/reply loop, and local `managed-context/1` child worker supervisor.                                                                                               | Reuses existing `managed-context-worker` route surface and `managed-workspace-binding` contract.                                                    |
| `packages/web-shell`       | Add Personal Devices management & pairing confirmation UI, extend Workspace registration dialog to list online personal devices alongside SSH nodes, and render user-confirmed device-restart recovery prompts.                                                           | Regenerate API types via `npm run generate:managed-agent-api --workspace=packages/web-shell`; preserve daemon-free `managed-host` bundle invariant. |

---

## 4. Identity, Pairing, and Security Boundaries

### 4.1 Two Enrollment Flows, One Device Credential

Both flows produce the exact same device record and credential type, keeping
self-hosted and multi-tenant worker clients identical:

1. **Flow A — Interactive Device Flow (default for C-end & desktop):**
   1. Local CLI runs `qwen worker connect --server <url> [--name "MacBook Pro"]`.
   2. CLI sends anonymous `POST /v1/worker/v1/pairing/start` with `displayName`,
      `platform`, `clientVersion`, and `protocolVersion`.
   3. Server creates a short-lived `ma_personal_worker_pairing` row
      (`kind = 'DEVICE_CODE'`, default TTL `10m`) and returns `deviceCode`,
      human-readable 8-character `userCode` (e.g., `ABCD-EFGH`), `verificationPath`,
      `pollIntervalSeconds`, and `expiresAt`. Only SHA-256 hashes of
      `deviceCode` and `userCode` are stored.
   4. User opens Web Shell (already authenticated as `(tenantId, actorId)`),
      reviews the device name/platform, and approves via
      `POST /api/agent/web-shell/v1/personal-workers/pairings/approve` (or
      Public API equivalent), transitioning the row `PENDING -> APPROVED` and
      binding `tenant_id` and `actor_id`.
   5. CLI polls `POST /v1/worker/v1/pairing/poll` with `deviceCode`. Once
      `APPROVED`, the server atomically transitions `APPROVED -> CONSUMED`,
      mints the fresh device bearer token, inserts `ma_personal_worker_node`
      with `token_hash = sha256(token)`, and returns the plaintext token **once**
      over TLS. The pairing table never stores a device token (neither plaintext
      nor encrypted).
2. **Flow B — Pre-Issued One-Time Enrollment Token (self-hosted / headless Linux / NAS):**
   1. Authenticated user requests an enrollment token via Web Shell or Public
      API (`POST /v1/agents/personal-workers/enrollment-tokens`, default TTL
      `15m`, strictly scoped to caller's `(tenantId, actorId)`).
   2. Server records a `ma_personal_worker_pairing` row with
      `kind = 'ENROLLMENT_TOKEN'`, `state = 'APPROVED'`, and `device_code_hash`
      set to the SHA-256 of the enrollment token.
   3. Headless machine runs `qwen worker connect --server <url> --token <tok>`
      (`POST /v1/worker/v1/enroll`), which atomically consumes the token,
      creates `ma_personal_worker_node`, and returns the permanent device
      credential once.

### 4.2 Device Credential Model and Filter Isolation

- **Format:** `qw_wrk_<nodeId>.<32-byte-base64url-secret>`.
- **Storage:** Server persists only `token_hash` (SHA-256 hex, 64 chars) and a
  monotonic `token_generation`. Plaintext secrets are never logged or
  serialized in `toString()`.
- **HTTP filter boundary:**
  - `PublicSurface.covers(path)` does **not** include `/v1/worker/v1/**`, and
    both `SignatureAuthFilter` and `TenantContextFilter` explicitly bypass
    `/v1/worker/v1/**` (matching the existing `terminalUpgrade` and
    `acpTicketUpgrade` exemption pattern).
  - `/v1/worker/v1/**` is **not** under `/internal/**` (it is exposed on the
    public listener so NAT machines can reach it over standard HTTPS 443) and
    never accepts `QWEN_MANAGED_AGENT_HARNESS_TOKEN` or
    `QWEN_MANAGED_RUNTIME_BROKER_TOKEN`.
  - A dedicated `WorkerTokenAuthFilter` authenticates device routes by hashing
    the `Authorization: Bearer` token, loading the `ACTIVE` node row, comparing
    hashes in constant time, and binding an immutable
    `AuthenticatedWorkerNode(tenantId, actorId, nodeId, tokenGeneration)`
    principal. Workers cannot supply or override `X-Qwen-Tenant-Id` or
    `X-Qwen-Actor-Id`.
- **Revocation and rotation:** Revoking a device sets `state = 'REVOKED'` and
  increments `token_generation`. In-flight long polls and future requests fail
  closed with `401 worker_token_revoked`; active Broker bindings on that node
  are refused on next call without waiting for heartbeat expiry. Token rotation
  is supported via an explicit rotate endpoint that advances
  `token_generation` on receipt confirmation.

### 4.3 Local Hard Security Boundary (Defense Against Cloud Compromise)

Even if a user's cloud account or the cloud server is compromised, the local
worker enforces hard local boundaries from `~/.qwen/personal-worker.json`
(mode `0600`, written only by local CLI/user):

- `allowedRoots`: Explicit list of canonical local directories authorized for
  cloud access. The CLI refuses to authorize filesystem roots (`/`, `C:\`,
  drive roots) or the full home directory unless the user passes an explicit
  opt-in flag (`--allow-unsafe-root`).
- `allowShell`: Boolean (default `true`); when `false`, the worker advertises
  only file capabilities and refuses any Shell execution request locally.
- `maxConcurrentExecutions` and `maxCommandTimeoutSeconds`: Local resource caps
  that bound cloud-triggered work.
- Any request referencing a path outside `allowedRoots`, a symlink escaping
  `allowedRoots`, or a disabled capability is rejected locally (fail-closed)
  with deterministic code `local_policy_denied`.

### 4.4 Ownership and Anti-Leakage Rules

- In S1–S2, a Workspace backed by a Personal Worker (`storage_kind = 'PERSONAL'`)
  is strictly private to the enrolling `(tenantId, actorId)`:
  - `WorkspaceRuntimeResolver` checks both `node.tenantId == session.tenantId`
    and `node.actorId == session.ownerActorId` (and rejects any access grant
    attempting to delegate a personal-worker Workspace to another actor).
  - Missing, revoked, or foreign nodes/workspaces collapse to a single `404`
    error envelope (`personal_worker_not_found` / `workspace_not_found`) with
    no cross-tenant or cross-actor existence oracle.

---

## 5. Data Model and Flyway Migration (`V2__managed_personal_worker.sql`)

**Frozen V1 rule:** `V1__managed_schema.sql` and `ManagedSchema.FROZEN_V1_SHA256`
remain untouched. All new DDL lives in
`packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V2__managed_personal_worker.sql`,
following repository DDL conventions (no foreign keys, `TINYINT UNSIGNED` for
`is_*` booleans, `BIGINT UNSIGNED` epoch-millisecond timestamps, `pk_`/`uk_`/`idx_`
constraint naming, `InnoDB` + `utf8mb4_bin`, H2 + MySQL strict `sql_mode`).

### 5.1 `ma_storage` Reuse Note

`ma_storage.storage_kind` is `VARCHAR(16)` in frozen `V1`. Personal Worker
Workspace registrations use `storage_kind = 'PERSONAL'` (8 chars, safely within
16 chars). `registration_json` stores the verified storage identity:
`{ "version": 1, "nodeId": "...", "actorId": "...", "canonicalRoot": "...", "platform": "...", "markerId": "..." }`,
and `physical_id` hashes `(tenantId, "PERSONAL", nodeId, canonicalRoot)` so
duplicate registrations of the same directory on the same machine remain fenced
by `ma_storage_owner`.

### 5.2 New Tables in `V2__managed_personal_worker.sql`

Three focused tables are sufficient (user-confirmed recovery records reuse
`ma_operation` + `ma_runtime_binding.loss_evidence_json`, avoiding a fourth
table):

1. **`ma_personal_worker_node`** — Enrolled personal devices and live presence
   - Business key: `uk_ma_pw_node_business_key (tenant_id, node_id)`
   - Lookup indexes: `idx_ma_pw_node_owner (tenant_id, actor_id, state)`,
     `uk_ma_pw_node_token_hash (token_hash)`
   - Key columns:
     - `tenant_id VARCHAR(36) NOT NULL`
     - `actor_id VARCHAR(36) NOT NULL`
     - `node_id VARCHAR(64) NOT NULL`
     - `display_name VARCHAR(256) NOT NULL`
     - `token_hash CHAR(64) NOT NULL`
     - `token_generation BIGINT UNSIGNED NOT NULL DEFAULT 1`
     - `state VARCHAR(16) NOT NULL` (`ACTIVE`, `REVOKED`)
     - `online_state VARCHAR(16) NOT NULL` (`ONLINE`, `OFFLINE`)
     - `connection_id VARCHAR(64)` (current active poll/stream connection)
     - `agent_boot_id VARCHAR(64)` (changes whenever the local worker daemon restarts)
     - `host_boot_id VARCHAR(128)` (OS boot identity when available, for restart evidence)
     - `protocol_version INT UNSIGNED NOT NULL DEFAULT 1`
     - `client_version VARCHAR(64) NOT NULL`
     - `platform VARCHAR(32) NOT NULL` (`darwin`, `linux`, `win32`)
     - `capabilities_json LONGTEXT NOT NULL`
     - `allowed_roots_json LONGTEXT NOT NULL` (advisory summary for UI; local file stays authoritative)
     - `connected_at BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `last_heartbeat_at BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `revoked_at BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `gmt_create BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `gmt_modified BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT` (`pk_ma_pw_node_id`)

2. **`ma_personal_worker_pairing`** — Ephemeral pairing sessions & one-time enrollment tokens
   - Business key: `uk_ma_pw_pairing_business_key (pairing_id)`
   - Lookup indexes: `uk_ma_pw_pairing_device_code (device_code_hash)`,
     `idx_ma_pw_pairing_user_code (state, user_code_hash)`,
     `idx_ma_pw_pairing_expiry (state, expires_at)`
   - Key columns:
     - `pairing_id VARCHAR(64) NOT NULL`
     - `kind VARCHAR(24) NOT NULL` (`DEVICE_CODE`, `ENROLLMENT_TOKEN`)
     - `device_code_hash CHAR(64) NOT NULL`
     - `user_code_hash CHAR(64)` (`NULL` for `ENROLLMENT_TOKEN`)
     - `tenant_id VARCHAR(36)` (`NULL` until approved in `DEVICE_CODE` flow)
     - `actor_id VARCHAR(36)` (`NULL` until approved in `DEVICE_CODE` flow)
     - `display_name VARCHAR(256) NOT NULL`
     - `platform VARCHAR(32) NOT NULL`
     - `client_version VARCHAR(64) NOT NULL`
     - `protocol_version INT UNSIGNED NOT NULL DEFAULT 1`
     - `state VARCHAR(16) NOT NULL` (`PENDING`, `APPROVED`, `CONSUMED`, `DENIED`, `EXPIRED`)
     - `node_id VARCHAR(64)` (assigned once consumed)
     - `attempt_count INT UNSIGNED NOT NULL DEFAULT 0`
     - `expires_at BIGINT UNSIGNED NOT NULL`
     - `gmt_create BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `gmt_modified BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT` (`pk_ma_pw_pairing_id`)

3. **`ma_personal_worker_request`** — Bounded TTL outbound command relay queue
   - Business key: `uk_ma_pw_req_business_key (tenant_id, node_id, request_id)`
   - Lookup indexes: `idx_ma_pw_req_drain (tenant_id, node_id, state, id)`,
     `idx_ma_pw_req_expiry (state, expires_at)`
   - Key columns:
     - `tenant_id VARCHAR(36) NOT NULL`
     - `node_id VARCHAR(64) NOT NULL`
     - `request_id VARCHAR(64) NOT NULL`
     - `binding_id VARCHAR(128)` (`NULL` for node-level control calls like directory probe / workspace register)
     - `runtime_generation BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `kind VARCHAR(32) NOT NULL` (`RUNTIME_HTTP`, `PROVISION`, `OBSERVE`, `PROBE_DIR`, `REGISTER_STORAGE`)
     - `method VARCHAR(8) NOT NULL`
     - `path VARCHAR(2048) NOT NULL`
     - `headers_json LONGTEXT NOT NULL` (carries per-request headers without logging secrets; bearer credential for worker attestation is encrypted or injected from lease on read/delivery, never persisted in plaintext if avoidable—see §6.1)
     - `body_ciphertext LONGTEXT` (encrypted using existing Runtime Broker credential encryption key so boot tokens and lease tokens in `PROVISION` / `RUNTIME_HTTP` bodies are never stored in plaintext in SQL)
     - `credential_key_id VARBINARY(2048)`
     - `state VARCHAR(16) NOT NULL` (`QUEUED`, `CLAIMED`, `ANSWERED`, `FAILED`, `EXPIRED`)
     - `claimed_connection_id VARCHAR(64)`
     - `response_status INT UNSIGNED`
     - `response_headers_json LONGTEXT`
     - `response_body LONGTEXT`
     - `error_code VARCHAR(128)`
     - `expires_at BIGINT UNSIGNED NOT NULL`
     - `gmt_create BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `gmt_modified BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT` (`pk_ma_pw_req_id`)

### 5.3 Required Schema Gate Registrations

When landing `V2__managed_personal_worker.sql`, synchronize:

- `ManagedSchemaContract` (register `V2` tables and version)
- `ManagedSchemaTest.BUSINESS_KEYS`
- `ManagedSchemaTimeContractTest.TIMESTAMPS`
- `ManagedLocalH2MigrationTest` (verify fresh V1 → V2 upgrade continuity on H2)
- `RuntimeBrokerFlywaySchemaTest` & `ManagedSchemaIncrementalDdlTest`

---

## 6. Outbound Transport, Multi-Replica Routing, and Tool Publication

### 6.1 Unified Outbound Relay (`OutboundRelayRuntimeTransport`)

All Broker-to-Worker operations—directory probing, storage registration,
provisioning/adopting a local `managed-context/1` worker subprocess,
attestation, `acquire`, `installContext`, `executeV4`, `statusV4`, `cancelV4`,
`acknowledgeV4`, and `release`—flow through a single request/response relay
contract:

1. **Enqueue (any server replica):**
   - Broker checks node state (`ACTIVE`, `ONLINE`, heartbeat fresh) and
     atomically enqueues a row into `ma_personal_worker_request` under the
     node's bounded queue depth (`max-queue-depth`, default `64`).
   - Sensitive request payloads (boot documents carrying lease tokens, and
     `Authorization` headers for runtime leases) are encrypted with the existing
     Runtime Broker encryption key (`body_ciphertext` + `credential_key_id`)
     and decrypted only when delivered to the authenticated owner device.
   - Wakeup:
     - **In-process fast path:** notify any local waiting poller for `(tenantId, nodeId)` immediately.
     - **Optional multi-replica wakeup:** when `qwen.managed-agent.event-transport.enabled=true`, publish a lightweight wakeup notice (`{tenantId, nodeId}`) on a sharded RocketMQ LITE topic; replicas holding an active poller for that node wake immediately. When `event-transport` is disabled (self-hosted or MySQL-only clusters), pollers wake on a bounded SQL poll interval (default `100ms`).
2. **Long Poll (S1 baseline — works through every corporate HTTP proxy & reverse proxy):**
   - Local worker calls `POST /v1/worker/v1/poll` with `{ connectionId, agentBootId, hostBootId, maxItems, waitMillis, capabilities, allowedRoots, liveRuntimeIds }`.
   - Server refreshes `last_heartbeat_at`, marks `online_state = 'ONLINE'`, binds
     `connection_id` (fencing stale poll connections), and holds the request up
     to `25s` until `1..maxItems` requests are atomically transitioned
     `QUEUED -> CLAIMED` for `claimed_connection_id`.
   - If the worker drops mid-poll before answering, claimed requests are
     either expired at their deadline or classified as `UNKNOWN` by the Broker
     (never silently re-delivered as a second execution for non-idempotent tool
     invocations; idempotent `OBSERVE`/`ATTEST`/`STATUS` calls can be retried
     by Broker logic as today).
3. **Reply:**
   - Local worker executes the request against its supervised local
     `managed-context/1` worker process (or local node handler for `PROBE_DIR` /
     `REGISTER_STORAGE` / `PROVISION` / `OBSERVE`), then sends
     `POST /v1/worker/v1/requests/{requestId}:reply` with `{ connectionId, status, headers, body }`.
   - Server verifies `tenantId + nodeId + claimed_connection_id`, marks
     `ANSWERED`, and wakes the awaiting Broker waiter (in-process fast path or
     short waiter-poller sweep, mirroring `ClientFilesRelayService`).
   - Broker runs the exact same response validation,
     `X-Qwen-Managed-Runtime-Incarnation` check, attestation digest verification,
     and bounded response size enforcement (`60 KiB` default for control frames,
     configurable up to `1 MiB` for standard tool results; larger outputs use
     Tool Publication).
4. **WSS Multiplex Upgrade (S3 enhancement):**
   - `GET /v1/worker/v1/stream` (WebSocket with `Sec-WebSocket-Protocol: qwen-ws`
     and `Authorization: Bearer` header—CLI supports standard WS headers, no
     browser ticket workaround needed) carries the same request/reply envelopes
     at lower latency **plus** multiplexed binary streams for
     `TerminalRelayHandler` (Web Terminal PTY).
   - If WSS is blocked by a proxy, the CLI transparently falls back to HTTPS
     long-poll and advertises `terminal/1` as unavailable.

### 6.2 Protocol and Capability Negotiation

Unlike `ssh-process` (which pins exact `qwenVersion`), C-end clients upgrade
asynchronously:

- Worker reports `protocolVersion` (integer, starting at `1`), `clientVersion`
  (semver), `platform`, and `capabilities` (e.g., `files/1`, `fg-shell/1`,
  `bg-shell/1`, `terminal/1`).
- Server enforces configurable `min-protocol-version` (default `1`) and
  optional `min-client-version` floor. Below the floor, `/v1/worker/v1/poll`
  returns `426 upgrade_required` with minimum required version.
- Within supported versions, the server intersects negotiated capabilities with
  deployment settings and local policy (`allowShell`), selecting the matching
  `capabilityDigest` and surfacing a non-blocking "update available" hint in
  Web Shell when `clientVersion < recommendedClientVersion`.

### 6.3 Public Scoped Tool Publication (Self-Hosted & Multi-Tenant)

`ToolPublicationController` currently serves `/internal/managed-tool-publications/v1/**`
on the internal listener. Personal NAT Workers cannot reach `/internal/**` and
have no SSH `-R` tunnel:

- Add `/v1/worker/v1/publications/{publicationId}/segments/{streamId}/{ordinal}`,
  `/v1/worker/v1/publications/{publicationId}/resources/{kind}/{slot}`, and
  `/v1/worker/v1/publications/{publicationId}:finish` on the Worker Outbound
  Surface.
- Admission requires **both** a valid `AuthenticatedWorkerNode` principal **and**
  a matching single-execution `X-Qwen-Tool-Publication-Token` +
  `X-Qwen-Tool-Publication-Operation` bound to that exact `(tenantId, sessionId, bindingId, nodeId)` grant.
- **Self-hosted (no OSS):** Segments and resources write straight through
  `ToolPublicationDataStore` to SQL/local storage.
- **Multi-tenant (with OSS/S3 enabled):** Grant issuance may optionally include
  presigned direct-upload URLs so large artifacts/outputs bypass control-plane
  bandwidth, with `:finish` still verifying digests before commit.

---

## 7. Runtime Broker Integration and Backend Coexistence

### 7.1 Relaxing `RuntimeBackendSelection`

Currently, `RuntimeBackendSelection.from(settings)` allows only a single
primary provisioner or `local-process + ssh-process`. This design extends
`RuntimeBackendSelection` as follows:

- `personal-worker` may be selected as `qwen.managed-agent.runtime-broker.provisioner=personal-worker`
  (standalone mode—ideal for lightweight self-hosted deployments with zero
  server-side sandboxes).
- Alternatively, enabling `qwen.managed-agent.personal-worker.enabled=true`
  registers `RuntimeProviderKinds.PERSONAL_WORKER` as a companion backend
  alongside **any** compatible primary provisioner (`local-process`,
  `external-workspace`, or `ssh-process`).
- `RoutingRuntimeProvisioner` routes by storage kind:
  - `ma_storage.storage_kind == 'PERSONAL'` → `personal-worker`
  - `ma_storage.storage_kind == 'SSH'` → `ssh-process`
  - Otherwise → primary provisioner (`local-process` / `external-workspace`)
- `EmbeddedRuntimeBroker` supplies a composite `RuntimeTransport` dispatcher so
  `personal-worker` bindings invoke `OutboundRelayRuntimeTransport` while
  existing backends continue to use `HttpRuntimeTransport` untouched.

### 7.2 Local Worker Architecture (`packages/cli`)

On the user's machine, `qwen worker start` runs a lightweight **Personal Worker
Agent** supervisor:

- Loads `~/.qwen/personal-worker.json` (credentials + `allowedRoots` +
  `allowShell`) and persists a stable `nodeId` + fresh per-process
  `agentBootId`.
- Maintains the outbound poll/stream loop with exponential backoff + jitter
  (resetting immediately on OS network-change / wake detection).
- For each provisioned `(workspaceId, bindingId, runtimeGeneration)`, spawns a
  local child `managed-context/1` worker subprocess bound to loopback inside the
  user's machine (reusing the exact same `managed-context-worker` route surface,
  boot-v2 attestation, directory confinement, and process-group teardown as
  `local-process` / `ssh-process`).
- Reuses live child workers across transient network drops: because the child
  worker stays alive locally while the laptop switches Wi-Fi, its
  `runtimeInstanceId` and `runtimeIncarnation` survive intact and re-attest
  cleanly upon reconnect.

---

## 8. C-End Lifecycle: Sleep, Disconnect, and User-Driven Recovery

Laptops sleep, drop Wi-Fi, and reboot frequently. The state machine preserves
Managed Agent's strict safety invariant (**never silently replay an unknown
side-effecting execution**) while removing operator-only dead ends:

| Scenario                                                                                     | Control-Plane State                                                                                                                                                                                                                                    | Behavior & User Experience                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Normal online**                                                                            | `node.online_state = ONLINE`, `binding = READY`                                                                                                                                                                                                        | Tools execute over outbound relay; Hosted approvals work identically to cloud Workspaces.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Brief network blip / Wi-Fi switch (< `offline-grace-period`, default `45s`)**              | Node remains `ONLINE` during grace; in-flight tool call may time out to `UNKNOWN`                                                                                                                                                                      | Local child worker stays alive with the same `incarnation`. Once poll reconnects, Broker re-attests the existing `incarnation` and reads the settled result (`statusV4`). **Zero data loss, no user intervention.**                                                                                                                                                                                                                                                                                                                            |
| **Laptop asleep / offline (> `offline-grace-period`)**                                       | Sweep sets `node.online_state = OFFLINE`                                                                                                                                                                                                               | Session history, pure-text turns, and memory remain readable/usable. Any tool call targeting the offline personal Workspace fails fast with `503 personal_worker_offline` (including `nodeId`, `displayName`, `lastSeenAt`); Web Shell shows an inline offline banner with reconnect status.                                                                                                                                                                                                                                                   |
| **Laptop rebooted or worker daemon killed (old `incarnation` gone, no uncertain execution)** | `agent_boot_id` changed; `OBSERVE` reports `GONE` with `liveRuntimeIds` proof                                                                                                                                                                          | If no tool execution was left `UNKNOWN` on the previous binding, Broker records deterministic `loss_evidence_json` (`agent_boot_changed_idle`) and provisions a new generation automatically on next turn.                                                                                                                                                                                                                                                                                                                                     |
| **Laptop rebooted while a side-effecting tool execution was in flight (`UNKNOWN`)**          | Binding enters `RECOVERY_BLOCKED`; `SessionRecovery` projects `state = "user_action_required"`, `reasonCode = "personal_worker_restarted_during_execution"`, with `actions.confirmPersonalWorkerReattach = true` and the last interrupted tool summary | Broker does **not** auto-replay. In Web Shell, the owner sees a clear prompt: _"Your device 'MacBook Pro' restarted while running `run_shell_command (npm test)`. Confirm to abandon the old process and reconnect this session to your device."_ Clicking confirm invokes `confirm-personal-worker-reattach`, persists an audited `ma_operation` + `loss_evidence_json` (`user_confirmed_device_restart`, `actorId`, `newAgentBootId`, `hostBootId`), marks the old binding `LOST`, and allows the next turn to provision a fresh generation. |

---

## 9. API Surface, `SurfaceRegistry`, and Configuration

### 9.1 Proposed Routes

All routes must be registered in `SurfaceRegistry`, `managed-surface.txt`,
`SurfaceAdmissionAcceptanceTest`, `managed-agent-public-api.openapi.json`, and
`capability-parity` fixtures in the slice that introduces them.

#### Management Plane — Public (`/v1/agents/personal-workers/**`) & WebShell (`/api/agent/web-shell/v1/personal-workers/**`)

| Operation                        | Public Route                                                                     | WebShell Route                                                                    | Rule Class                       |
| -------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------- |
| List caller's nodes              | `GET /v1/agents/personal-workers`                                                | `POST /api/agent/web-shell/v1/personal-workers/list`                              | `PERSONAL_WORKER_OWNER`          |
| Get / rename / revoke node       | `GET/PATCH/DELETE /v1/agents/personal-workers/{nodeId}`                          | `POST /api/agent/web-shell/v1/personal-workers/{get,update,revoke}`               | `PERSONAL_WORKER_OWNER`          |
| Approve / deny device pairing    | `POST /v1/agents/personal-workers/pairings/{approve,deny}`                       | `POST /api/agent/web-shell/v1/personal-workers/pairings/{approve,deny}`           | `PERSONAL_WORKER_OWNER`          |
| Mint one-time enrollment token   | `POST /v1/agents/personal-workers/enrollment-tokens`                             | `POST /api/agent/web-shell/v1/personal-workers/enrollment-tokens/create`          | `PERSONAL_WORKER_OWNER`          |
| Probe directory on personal node | `POST /v1/agents/personal-workers/{nodeId}/check-directory`                      | `POST /api/agent/web-shell/v1/personal-workers/check-directory`                   | `PERSONAL_WORKER_OWNER`          |
| Register directory as Workspace  | `POST /v1/agents/personal-workers/{nodeId}/workspaces`                           | `POST /api/agent/web-shell/v1/personal-workers/workspaces/register`               | `PERSONAL_WORKER_OWNER`          |
| Get registration operation       | `GET /v1/agents/personal-workers/workspace-operations/{opId}`                    | `POST /api/agent/web-shell/v1/personal-workers/workspace-operations/get`          | `PERSONAL_WORKER_OWNER`          |
| Confirm restart reattach         | `POST /v1/agents/sessions/{sessionId}/recovery:confirm-personal-worker-reattach` | `POST /api/agent/web-shell/v1/sessions/recovery/confirm-personal-worker-reattach` | `PERSONAL_WORKER_RECOVERY_OWNER` |

#### Worker Outbound Surface (`/v1/worker/v1/**`, `Surface.WORKER`)

| Route                                                 | Auth / Rule Class                            | Purpose                                                             |
| ----------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------- |
| `POST /v1/worker/v1/pairing/start`                    | `WORKER_PAIRING_ANONYMOUS` (IP rate-limited) | Start Device Flow pairing                                           |
| `POST /v1/worker/v1/pairing/poll`                     | `WORKER_PAIRING_DEVICE_CODE` (rate-limited)  | Poll approval & exchange once for device credential                 |
| `POST /v1/worker/v1/enroll`                           | `WORKER_ENROLLMENT_TOKEN`                    | Exchange pre-issued one-time enrollment token for device credential |
| `POST /v1/worker/v1/poll`                             | `WORKER_DEVICE`                              | Heartbeat + long-poll claim of queued control/runtime requests      |
| `POST /v1/worker/v1/requests/{requestId}:reply`       | `WORKER_DEVICE`                              | Return response fenced by `connectionId`                            |
| `POST /v1/worker/v1/token:rotate`                     | `WORKER_DEVICE`                              | Explicit credential rotation advancing `token_generation`           |
| `POST /v1/worker/v1/publications/{publicationId}/...` | `WORKER_DEVICE` + scoped `publicationToken`  | Public-surface tool output upload (S2)                              |
| `GET /v1/worker/v1/stream`                            | `WORKER_DEVICE` (WS upgrade)                 | Low-latency multiplexed RPC + Web Terminal PTY relay (S3)           |

### 9.2 Configuration Properties (`qwen.managed-agent.personal-worker.*`)

All settings default to safe, feature-flagged-off values (`enabled=false`), so
existing deployments have zero behavior change. All keys must be documented in
`packages/managed-agent-server/configuration-descriptions.json` and regenerated
via `node scripts/generate-managed-agent-configuration-reference.mjs`.

| Key                              | Default (Self-Hosted Friendly) | Multi-Tenant Recommended              | Meaning                                                                             |
| -------------------------------- | ------------------------------ | ------------------------------------- | ----------------------------------------------------------------------------------- |
| `enabled`                        | `false`                        | `true`                                | Enables personal NAT worker routes, tables sweep, and companion provisioner routing |
| `max-nodes-per-actor`            | `16`                           | `5`                                   | Max `ACTIVE` personal nodes per `(tenantId, actorId)`                               |
| `max-nodes-per-tenant`           | `0` _(unlimited)_              | Per-tier quota                        | Hard cap across a tenant                                                            |
| `pairing-ttl`                    | `10m`                          | `5m`                                  | Lifetime of Device Flow pairing codes                                               |
| `enrollment-token-ttl`           | `15m`                          | `10m`                                 | Lifetime of pre-issued enrollment tokens                                            |
| `poll-hold-timeout`              | `25s`                          | `25s`                                 | Max long-poll hold duration                                                         |
| `offline-grace-period`           | `45s`                          | `45s`                                 | Heartbeat silence threshold before marking node `OFFLINE`                           |
| `max-queue-depth-per-node`       | `64`                           | `32`                                  | Bounded in-flight relay requests per node                                           |
| `request-ttl`                    | `120s`                         | `120s`                                | Expiration ceiling for queued relay requests                                        |
| `max-payload-bytes`              | `1048576` _(1 MiB)_            | `262144` _(256 KiB)_                  | Inline request/response payload cap (larger outputs use Tool Publication)           |
| `min-protocol-version`           | `1`                            | `1`                                   | Minimum accepted worker protocol version                                            |
| `min-client-version`             | `""`                           | Semver floor                          | Optional minimum CLI version floor                                                  |
| `allow-anonymous-device-pairing` | `true`                         | `true` _(with gateway IP rate limit)_ | Whether `pairing/start` is open; operators may disable to force Flow B only         |

---

## 10. Phased Delivery Plan (S1–S4)

### S1 — Core Pairing, Outbound Relay, and Files + Foreground Shell MVP

- **Server (`contracts`, `runtime-personal`, `runtime-broker`, `control-plane`, `persistence`, `server`):**
  - Flyway `V2__managed_personal_worker.sql` + JDBC stores;
  - Device Flow & Enrollment Token pairing + `WorkerTokenAuthFilter` + device CRUD/revoke;
  - `OutboundRelayRuntimeTransport` (HTTPS long-poll + SQL queue + in-process fast wakeup);
  - `RuntimeBackendSelection` companion coexistence (`personal-worker` standalone, with `local-process`, and with `external-workspace`);
  - Personal directory probe & idempotent Workspace registration (`storage_kind = 'PERSONAL'`);
  - `managed-context/1` file tools + foreground Shell + Hosted approvals end to end.
- **CLI (`packages/cli`):**
  - `qwen worker connect`, `qwen worker start`, `qwen worker status`, `qwen worker logout`;
  - Local policy gate (`~/.qwen/personal-worker.json` with `allowedRoots` and `allowShell`);
  - Supervised local `managed-context/1` child worker lifecycle.
- **Web Shell (`packages/web-shell`):**
  - Device pairing approval dialog & Personal Devices list (online/offline status, revoke);
  - Workspace registration dialog supporting personal devices alongside SSH nodes.

### S2 — C-End Resilience, Protocol Negotiation, and Scoped Tool Publication

- Seamless reconnect across transient Wi-Fi drops (re-attest surviving local `incarnation`).
- Idle-restart automatic reprovisioning vs. audited user-confirmed recovery (`confirm-personal-worker-reattach`) for mid-execution restarts.
- Protocol/capability negotiation (`min-protocol-version`, `min-client-version`, non-blocking upgrade banner).
- Public scoped Tool Publication (`/v1/worker/v1/publications/**`) + optional OSS/S3 presigned upload path for multi-tenant deployments.
- Optional RocketMQ LITE cross-replica wakeup integration in `adapters`.

### S3 — Full Developer Surface (WSS Multiplex, Background Shell, Web Terminal)

- `GET /v1/worker/v1/stream` WSS multiplexed transport with automatic fallback to HTTPS long-poll.
- Background Shell & Monitor support over the outbound channel.
- Web Terminal PTY relay (`TerminalRelayHandler` bridged over the worker WSS stream; single-replica direct relay + optional multi-replica sticky/gateway routing).
- Multi-device switcher and capability badges in Web Shell.

### S4 — Consumer Packaging and Local Ecosystem

- Lightweight menu-bar/tray desktop companion (login/pairing, directory allowlist picker, live activity monitor, one-click kill switch).
- Opt-in local MCP server exposure through the same scoped worker boundary.
- Windows native process-group containment parity (Job Objects) and standalone single-binary distribution without requiring pre-installed Node.js 22.

---

## 11. Validation Plan and Acceptance Criteria

### Automated Verification Matrix

1. **Architecture & static gates (`packages/managed-agent-server`):**
   - `ModuleArchitectureTest` (verifying `runtime-personal` has zero Spring/SQL dependencies and `server` compiles without backend compile-time coupling);
   - `ClassSizeRatchetTest` (all new `persistence` / `runtime-broker` classes `< 800` lines);
   - `mvn checkstyle:check checkstyle:check@runtime-broker-checkstyle` and `mvn compile spotbugs:check`.
2. **Schema & migration continuity:**
   - `ManagedSchemaTest`, `ManagedSchemaTimeContractTest`, `RuntimeBrokerFlywaySchemaTest`, `ManagedSchemaIncrementalDdlTest`, `ManagedLocalH2MigrationTest` (proving frozen `V1` upgrades cleanly to `V2` on H2 and MySQL without editing `V1`).
3. **API & surface admission contracts:**
   - `SurfaceRegistryGateTest`, `SurfaceAdmissionAcceptanceTest`, `ManagedAgentApiContractTest`;
   - Cross-tenant and cross-actor negative admission tests proving 404 isolation for nodes, directory probes, Workspace registration, and recovery actions;
   - `node scripts/generate-managed-agent-configuration-reference.mjs --check` and `npm run test:scripts:unit`.
4. **Real MySQL 8.4 integration (`-Pmysql-integration`):**
   - Concurrent multi-replica enqueue/claim/reply races across two server instances sharing one MySQL database;
   - Token revocation fencing against in-flight polls and delayed replies;
   - Bounded queue depth refusal and TTL expiration cleanup;
   - `external-workspace + personal-worker` coexistence routing verification.
5. **Real-process NAT & fault gates:**
   - End-to-end test using bundled `dist/cli.js` (`qwen worker start`) connecting strictly outbound (verified zero inbound listening ports reachable from the server) against a real Spring Boot `managed-agent-server` + Hosted Harness;
   - Local `allowedRoots` and symlink escape refusal (`local_policy_denied`) even when a test harness injects an out-of-bounds server request;
   - Network drop + reconnect re-attestation without losing running child worker `incarnation`;
   - Simulated laptop reboot mid-tool-execution: verify fail-closed `user_action_required`, zero automatic replay, and clean recovery after explicit `confirm-personal-worker-reattach`.
6. **CLI & Web Shell verification:**
   - `packages/cli` unit tests for `qwen worker` policy gate, token storage permissions (`0600`), and backoff loop;
   - Regenerated `packages/web-shell` OpenAPI client types, unit tests, and `managed-host` bundle check (zero daemon imports).

### S1 Exit Criteria

- A self-hosted single-node server (H2 or MySQL, zero MQ/OSS/Redis) and a
  2-replica MySQL multi-tenant deployment both run the exact same `qwen worker`
  binary behind NAT end to end.
- A user pairs a local machine, registers a local directory as a Workspace,
  runs file reads/edits and a Hosted-approved foreground Shell command from Web
  Shell, and sees zero cross-actor visibility from another user in the same
  tenant.
- Enabling `personal-worker` alongside `external-workspace` or `local-process`
  does not regress any existing backend tests; disabling `personal-worker`
  leaves all existing routes and behavior unchanged.

---

## 12. Risks and Open Questions

### Key Risks and Mitigations

- **Device token exfiltration:** Mitigated by `0600` local file permissions
  (OS keychain integration in S4), hash-only server storage, single-node scope,
  one-click Web Shell revocation, and local `allowedRoots` / `allowShell`
  enforcement.
- **SQL relay table write amplification in large multi-tenant clusters:**
  Mitigated by bounded TTL queues (`max-queue-depth-per-node`), aggressive
  retention deletion of settled rows, optional RocketMQ LITE wakeup (eliminating
  idle SQL polling), and the clean `PersonalWorkerRelayPort` seam that allows
  swapping in a dedicated stateless Relay Gateway in S3+ without changing
  worker wire semantics.
- **Corporate proxies terminating long-lived HTTP polls:** Mitigated by keeping
  `poll-hold-timeout` at `25s` (well below typical 60s proxy idle timeouts),
  returning HTTP 200 empty batches on timeout, and falling back cleanly from
  WSS (S3) to HTTPS long-poll.
- **Windows execution parity:** POSIX process groups (`-pgid`) and `O_NOFOLLOW`
  behave differently on Windows; S1 targets macOS and Linux first, with Windows
  Job Object confinement explicitly scoped for S4 unless prioritized earlier.

### Open Questions

1. **Windows priority:** Should Windows support (files + Job Object Shell
   containment) be pulled forward into S2, or stay in S4 after macOS/Linux
   stabilize?
2. **Multi-replica Web Terminal routing (S3):** Should S3 route PTY WSS traffic
   through a lightweight optional Relay Gateway (holding both browser and worker
   WS legs) or via internal replica-to-replica forwarding?
3. **Distribution footprint for C-end users:** Should S4 package a standalone
   native/bundled `qwen-worker` binary (no Node.js 22 prerequisite), or ship as
   part of the desktop companion app?
4. **Future team-shared nodes:** Is strict single-actor ownership sufficient for
   S1–S3, or do self-hosted small teams need opt-in multi-actor node ACLs
   sooner?
