# Dynamic Remote Compute Nodes for Managed Local Mode (S1–S5)

[English](2026-12-19-managed-local-remote-compute-nodes.md) | [简体中文](2026-12-19-managed-local-remote-compute-nodes.zh-CN.md)

- **Status:** Proposed
- **Date:** 2026-12-19
- **Scope:** Slice S1 (Dynamic Compute Node Registry & `managed-local` Unlock), Slice S2 (Remote `session-worktrees` on `SSH_LOCAL`), Slice S3 (Capacity Probing, Git Mirror Pool & Auto-Placement Scheduler), Slice S4 (WebShell Compute Nodes Card), Slice S5 (Multi-Worker Local Hosted Harness Pool)
- **Related Designs:**
  - [Managed Local Serve](2026-10-20-managed-local-serve.md)
  - [Managed SSH Runtime](2026-10-15-managed-ssh-runtime.md)
  - [Managed Workspace Concurrency](2026-10-21-managed-workspace-concurrency.md)

## 1. Problem Statement & Current State

Users running Managed Agent in local mode (`qwen serve --managed`, and the upcoming `--managed-only` / `qwen daemon` lifecycle integration) increasingly treat the local control plane as a high-concurrency batch execution engine running dozens of concurrent engineering sessions (builds, test suites, git operations, PR reviews, and verifications). On a single host, heavy tool execution quickly hits local CPU, RAM, disk I/O, and `inotify` limits even when other Linux/macOS developer or build machines are idle on the same private network.

The current codebase already has strong distributed execution primitives in `packages/managed-agent-server`, but four structural gaps prevent using additional machines from `managed-local`:

1. **`managed-local` locks out remote execution:** `ManagedLocalConfiguration` (`packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/config/ManagedLocalConfiguration.java`) requires `runtime-broker.provisioner=local-process`, rejects `runtime-broker.ssh.enabled=true`, and rejects any non-empty `runtime-broker.ssh.nodes`. Likewise, `packages/cli/src/serve/managed-local-serve.ts` strips external `QWEN_MANAGED_AGENT_*` / `SPRING_*` env vars and hard-pins `local-process`.
2. **SSH nodes are static startup-only configuration:** Although `SshRuntimeProvisioner` already resolves nodes dynamically via `Function<String, SshRuntimeNode>` and `SSH_LOCAL` already supports concurrent sessions in the same directory, public child agents, file browse/upload, and `ManagedExtensionExecutionProfile` (MCP/Hooks), `SshWorkspaceService` loads nodes into an immutable `Map.copyOf(catalog)` at boot from `qwen.managed-agent.runtime-broker.ssh.nodes[]`. Adding, draining, or updating a machine requires editing static config and restarting the server, and `EmbeddedRuntimeBroker` only mounts `RoutingRuntimeProvisioner(local + ssh)` when at least one static node exists at boot (`RuntimeBackendSelection.from`).
3. **No remote `session-worktrees` isolation:** `SessionWorktreeService.enabled()` requires `"local-process".equals(broker.getProvisioner())`, `SessionWorktreeGit` executes `git` directly on the Java control-plane host's filesystem, and `packages/cli/src/serve/managed-runtime-bootstrap.ts` rejects `sessionFileScope` for `SSH_LOCAL` storage. Without per-session remote worktrees, concurrent write sessions on the same remote repository collide in one working tree.
4. **No pool-level scheduling across machines:** Every Workspace is statically bound to a single `ma_storage` row (`LOCAL` or one fixed `SSH_LOCAL` `nodeId`). Users cannot let the control plane pick the least-loaded machine and materialize an isolated worktree automatically.

## 2. Goals & Non-Goals

### Goals

- **Zero-restart dynamic node management in `managed-local`:** Register, probe, update capacity limits, drain, re-enable, and remove remote SSH compute nodes at runtime via HTTP API and CLI (`qwen daemon node ...`) without restarting the control plane.
- **Preserve the `managed-local` loopback security boundary:** Keep the Java control plane, Session Store, and embedded Runtime Broker bound strictly to loopback (`127.0.0.1`), using outbound SSH ControlMaster tunnels (`-L` / `-R`) so no internal Java listener is exposed to the LAN.
- **Full remote worktree isolation (`S2`):** Run concurrent `session-worktrees` on `SSH_LOCAL` nodes with the same canonical path containment, lease renewal, inspection, file-scope, and cleanup-blocker semantics as `LOCAL`.
- **Automatic multi-machine parallelism (`S3`):** Maintain independent per-node Git mirrors under each node's `allowedRoots`, probe live node headroom over multiplexed SSH sockets, and automatically place `node=auto` sessions (and sub-session fan-outs) onto the least-loaded healthy node.
- **Transport-agnostic schema seam:** Model nodes and scheduling with an explicit `transport_kind` (`SSH` first) so a future Pull-mode Node Agent (`PULL_AGENT`) can plug into `RuntimeProviderFactory` SPI without redesigning tables, scheduling, or APIs.

### Non-Goals (Deferred to Follow-Up Work)

- **Pull-mode Node Agent (`qwen node join`) for NAT/Windows/container hosts:** Not part of S1–S5; remains follow-up work.
- **MySQL 8 bootstrap:** MySQL 8 support is tracked separately (PR #21277).
- **Cross-machine sync of uncommitted local working-tree edits:** Under the chosen per-node Git mirror model, cross-machine auto-placement operates on Git refs reachable from configured remotes (or pushed branches), not uncommitted dirty files on the control host.
- **Remote Web Terminal (`terminalCapable` on `SSH_LOCAL`):** Out of scope for S1–S5; existing refusal semantics remain unchanged.

## 3. Architecture Overview & Key Design Decisions

```text
                      Browser / Mobile / CLI
                               │
                 Frontdoor (qwen daemon / --managed-only)
                               │  127.0.0.1 (loopback)
                ┌──────────────▼──────────────┐
                │   managed-agent-server      │  H2 (light) / MySQL 8 (heavy)
                │  ┌───────────────────────┐  │
                │  │  ComputeNodeRegistry  │  │  ma_runtime_node (YAML + DB)
                │  │  PlacementScheduler   │  │  ma_workspace_pool_member
                │  └──────────┬────────────┘  │
                │  ┌──────────▼────────────┐  │
                │  │ RoutingRuntimeBroker  │  │  Local + SSH always wired
                │  └────┬─────────────┬────┘  │
                └───────┼─────────────┼───────┘
        127.0.0.1       │             │  SSH ControlMaster (-L worker / -R pub)
   ┌────────────────────▼──┐   ┌──────▼──────────────┐   ┌────────────────────┐
   │ Local Harness         │   │ Remote Node A (SSH) │   │ Remote Node B (SSH)│
   │ + Local Workers       │   │ • Git mirror(s)     │   │ • Git mirror(s)    │
   │ + Local Worktrees     │   │ • Session worktrees │   │ • Session worktrees│
   └───────────────────────┘   └─────────────────────┘   └────────────────────┘
```

### Decision 1: Dynamic SSH Compute Nodes First (Route A)

We evolve the existing `runtime-ssh` + `Local+SSH` routing path instead of building a brand-new Pull-mode node protocol in phase 1:

- **Reuses proven durability machinery:** `SshRuntimeProvisioner` already implements idempotent `ensureResource`, startup observation, `reconcile`, `stopDrained` with `cleanProof`, and `SshConnectionManager` already maintains multiplexed ControlMaster sockets with `-L` worker forwarding and `-R` reverse publication forwarding.
- **Zero daemon installation on worker hosts:** Adding a Linux/macOS compute machine requires only `sshd`, Node.js `>= 22`, `git`, and an installed `qwen` CLI.
- **Future-proof SPI boundary:** Persisting `transport_kind` in `ma_runtime_node` and routing placement through `ComputeNodeRegistry` keeps `PULL_AGENT` additive via `RuntimeProviderFactory`.

### Decision 2: Keep Java Control Plane Strictly on Loopback in `managed-local`

`SshConnectionManager` initiates outbound SSH connections from the control-plane host and forwards remote worker callbacks back to local `127.0.0.1` via `-R`. Therefore, enabling remote SSH compute nodes under `managed-local` **does not** require binding `server.address` or `internal-server.address` to a non-loopback interface, nor managing an internal TLS CA. All existing `ManagedLocalConfiguration` loopback and HMAC `signed` auth invariants remain intact.

### Decision 3: Per-Node Independent Git Mirror + Remote Worktree

For cross-machine auto-scheduling (S3), each participating compute node maintains its own bare or mirror-style base repository inside its `allowedRoots` (e.g., `<allowedRoot>/.qwen-mirrors/<repoKey>`). When a session is scheduled onto a node, the control plane executes `git fetch` (bounded timeout) followed by `git worktree add` inside `<mirrorParent>/.qwen-managed-worktrees/<worktreeId>`.

- **Rationale:** Zero dependency on NFS/JuiceFS, avoids network filesystem I/O stalls and cross-host `.git/index.lock` contention, and matches branch/PR-centric parallel engineering workflows.
- **Trade-off accepted:** Uncommitted working-tree changes on the control host are not mirrored to remote nodes; users wanting to edit dirty local state explicitly target `local`.

## 4. Detailed Design by Slice

### 4.1 Slice S1: Dynamic Compute Node Registry & `managed-local` Unlock

#### 4.1.1 Database Schema (`V1__managed_schema.sql` Pre-Release Baseline)

Add `ma_runtime_node` in place to `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql` (re-pinning `ManagedSchema.FROZEN_V1_SHA256` and adding `"ma_runtime_node"` to `ManagedSchemaContract.TABLES_V1` per `packages/managed-agent-server/AGENTS.md`'s pre-release baseline policy, using MySQL 8 DDL compatible with H2 `MODE=MySQL`):

```sql
CREATE TABLE ma_runtime_node (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity owning this compute node.',
    node_id VARCHAR(128) NOT NULL COMMENT 'Stable compute node identifier, unique across tenants for connection-manager routing.',
    display_name VARCHAR(128) NOT NULL COMMENT 'Operator-facing node label.',
    transport_kind VARCHAR(32) NOT NULL COMMENT 'Node transport backend: SSH (extensible to PULL_AGENT).',
    status VARCHAR(16) NOT NULL COMMENT 'Operational state: ONLINE, DRAINING, OFFLINE, or DISABLED.',
    max_sessions INT UNSIGNED NOT NULL DEFAULT 16 COMMENT 'Maximum concurrent active sessions admitted on this node.',
    max_concurrent_turns INT UNSIGNED NOT NULL DEFAULT 8 COMMENT 'Maximum concurrent running turns admitted on this node.',
    publication_port INT UNSIGNED NOT NULL COMMENT 'Reserved remote loopback publication tunnel port on this node.',
    connection_config_ciphertext LONGTEXT NOT NULL COMMENT 'SecretProtector-encrypted transport config (sshHost, paths, allowedRoots, qwenVersion).',
    connection_config_key_id VARBINARY(2048) NOT NULL COMMENT 'Key identifier used to encrypt connection_config_ciphertext.',
    access_policy_json LONGTEXT NOT NULL COMMENT 'Authorized actor list or tenant-owner policy for this node.',
    labels_json LONGTEXT COMMENT 'Optional scheduling labels (JSON object of string key-value pairs).',
    last_probe_at BIGINT UNSIGNED COMMENT 'Last successful or failed node probe timestamp in Unix epoch ms.',
    last_probe_json LONGTEXT COMMENT 'Sanitized probe snapshot (platform, nodeVersion, qwenVersion, cpuCount, mem/disk, activeWorkers, error).',
    record_version BIGINT UNSIGNED NOT NULL DEFAULT 1 COMMENT 'Optimistic concurrency version.',
    gmt_create BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Record creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Last update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_runtime_node_business_key UNIQUE (node_id),
    CONSTRAINT uk_ma_runtime_node_publication_port UNIQUE (publication_port),
    CONSTRAINT ck_ma_runtime_node_transport CHECK (transport_kind IN ('SSH')),
    CONSTRAINT ck_ma_runtime_node_status CHECK (status IN ('ONLINE', 'DRAINING', 'OFFLINE', 'DISABLED')),
    CONSTRAINT ck_ma_runtime_node_limits CHECK (max_sessions >= 1 AND max_concurrent_turns >= 1 AND publication_port >= 1 AND publication_port <= 65535),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_runtime_node_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Dynamically registered compute nodes for remote Runtime placement.';

CREATE INDEX idx_ma_runtime_node_tenant_status ON ma_runtime_node (tenant_id, status);
```

- **Encryption:** `connection_config_ciphertext` reuses `SecretProtector` (`AesGcmSecretProtector`), already wired in `RuntimeBrokerConfiguration`. Plaintext SSH host aliases, user names, `stateDirectory`, and `allowedRoots` are never returned by public read APIs except through authorized operator-only summary fields where explicitly permitted (never raw secrets/keys).
- **Port allocation:** When `publicationPort` is omitted during registration, the control plane deterministically assigns an unused loopback port in a reserved range (e.g., `41300–41999`) for that node and persists it in `ma_runtime_node.publication_port`, eliminating manual port bookkeeping.

#### 4.1.2 `ComputeNodeRegistry` & Static-to-Dynamic Wiring

- Introduce `ComputeNodeStore` (in `contracts` / `persistence`) and `ComputeNodeRegistry` (in `control-plane`) that provides a unified lookup over:
  1. Static YAML nodes (`qwen.managed-agent.runtime-broker.ssh.nodes[]`, immutable, marked `source = "static"`, preserved for backward compatibility), and
  2. Dynamic DB nodes (`ma_runtime_node`, marked `source = "dynamic"`, cached with short TTL or invalidated on write).
- Static and dynamic `nodeId` collisions fail closed with `409 runtime_node_conflict`.
- Update `SshWorkspaceService`:
  - Replace `private final Map<String, SshSettings.Node> nodes;` with `ComputeNodeRegistry`.
  - `node(String id)` resolves from `ComputeNodeRegistry`, which already feeds `SshRuntimeProvisioner`'s `Function<String, SshRuntimeNode>`.
  - When a dynamic node is updated, disabled, or deleted, invoke a new `SshConnections.evictNode(String nodeId)` hook so `SshConnectionManager` closes stale ControlMaster sockets (while refusing deletion/config-mutation that invalidates live bindings—fail closed with `409 runtime_node_in_use`).
- Update `RuntimeBackendSelection.from` and `EmbeddedRuntimeBroker`:
  - Include `RuntimeProviderKinds.SSH_PROCESS` alongside `LOCAL_PROCESS` whenever `broker.getSsh().isEnabled()` is true (even when static `broker.getSsh().getNodes()` is empty), so `RoutingRuntimeProvisioner(local + ssh)` is always wired and registering the first dynamic node requires zero restarts.
- Relax brittle exact-version pinning for dynamic nodes:
  - Static YAML nodes preserve their exact `qwen-version` match check.
  - Dynamic nodes validate `nodeVersion >= 22` and `qwenVersion >= minimumCompatibleVersion` (derived from the control-plane bootstrap protocol version) during probe and record the observed version in `last_probe_json`, avoiding breakage whenever a worker upgrades `qwen` patch versions.

#### 4.1.3 `ManagedLocalConfiguration` & CLI Launcher Changes

- `ManagedLocalConfiguration`:
  - Keep all loopback (`server.address`, `internal-server.address`, `session-store.service-base-url`), `auth.mode=signed`, and H2/MySQL datasource constraints unchanged.
  - Allow `qwen.managed-agent.runtime-broker.ssh.enabled=true` under `managed-local` while still rejecting non-`local-process` primary provisioners and static `ssh.nodes[]` conflicts.
- `packages/cli/src/serve/managed-local-serve.ts`:
  - Add an opt-in launcher option `--managed-remote-nodes` (and config setting `serve.managedRemoteNodes`, defaulting to `true` once S1 stabilizes or opt-in during rollout) that passes `QWEN_MANAGED_AGENT_RUNTIME_BROKER_SSH_ENABLED=true` into the spawned Java process environment.
  - Ensure `managed-local-web.ts` forwards the new `/api/agent/web-shell/v1/runtime-nodes*` routes through the existing HMAC-signed loopback proxy without exposing any new unauthenticated surface.

#### 4.1.4 Bootstrap Protocol Extension (`node-probe`)

Extend `executeSshBootstrap()` in `packages/cli/src/serve/managed-runtime-bootstrap.ts` (`protocolVersion: 1`) with `operation: "node-probe"`:

- **Request:** `{ protocolVersion: 1, operation: "node-probe", nodeId, stateDirectory, allowedRoots }`
- **Behavior:**
  1. Verifies Node.js `>= 22`, checks `stateDirectory` does not overlap any `allowedRoots`, validates each entry in `allowedRoots` resolves to an existing writable canonical directory.
  2. Collects lightweight host telemetry using Node built-ins (`os.cpus().length`, `os.loadavg()`, `os.totalmem()`, `os.freemem()`, `fs.statfs(root)` for free/total bytes per root) and counts live worker records under `stateDirectory`.
- **Response:**
  ```json
  {
    "platform": "linux",
    "nodeVersion": "v22.x.y",
    "qwenVersion": "0.30.6",
    "cpuCount": 32,
    "loadAvg1m": 2.4,
    "totalMemBytes": 68719476736,
    "freeMemBytes": 42949672960,
    "roots": [
      {
        "path": "/data/work",
        "freeBytes": 214748364800,
        "totalBytes": 1099511627776
      }
    ],
    "activeWorkers": 3
  }
  ```

#### 4.1.5 HTTP API & CLI Surface

Extend `SshWorkspaceController` (under `/api/agent/web-shell/v1`, authenticated by existing tenant/actor & HMAC middleware):

| Endpoint                       | Purpose                                                                                                                        | Fail-Closed Rules                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `POST /runtime-nodes/query`    | Existing read endpoint; enriched with `status`, `source`, `limits`, `telemetry` (no raw `sshHost`/paths)                       | Existing actor authorization preserved                                                                                           |
| `POST /runtime-nodes/register` | Register a dynamic SSH node (idempotency key + preflight `node-probe`)                                                         | Rejects unreachable host, Node `< 22`, overlapping `stateDirectory`/`allowedRoots`, duplicate `nodeId`                           |
| `POST /runtime-nodes/update`   | Update `displayName`, `status` (`ONLINE`/`DRAINING`/`DISABLED`), `maxSessions`, `maxConcurrentTurns`, `allowedRoots`, `labels` | Rejects shrinking `allowedRoots` if an active `SSH_LOCAL` storage sits outside the new roots                                     |
| `POST /runtime-nodes/probe`    | On-demand live health & capacity probe, persists `last_probe_at` / `last_probe_json`                                           | Marks `OFFLINE` on unreachable/auth failure without dropping existing bindings                                                   |
| `POST /runtime-nodes/remove`   | Remove a dynamic node                                                                                                          | Returns `409 runtime_node_in_use` if any active Workspace/storage, worktree, or non-terminal Runtime binding references the node |

CLI commands (mounted under `qwen daemon node` in `packages/cli`):

- `qwen daemon node add <nodeId> --ssh <hostOrAlias> --root <absPath>... [--state-dir <absPath>] [--max-sessions 16] [--max-turns 8] [--name <displayName>]`
  - Auto-probes remote `which node` and `which qwen` if `--node-bin` / `--qwen-entry` are omitted, then calls `POST /runtime-nodes/register`.
- `qwen daemon node list [--json]`
- `qwen daemon node probe <nodeId>`
- `qwen daemon node drain <nodeId>` / `qwen daemon node enable <nodeId>`
- `qwen daemon node remove <nodeId>`

---

### 4.2 Slice S2: Remote `session-worktrees` on `SSH_LOCAL`

#### 4.2.1 Storage-Aware Worktree Dispatch

- **`SessionWorktreeService.enabled()`:** Change from checking `"local-process".equals(broker.getProvisioner())` globally to checking per-workspace storage eligibility:
  - `LOCAL`: existing local preconditions (`durable-local-process`, `session` isolation, UTF-8, non-Windows).
  - `SSH_LOCAL`: `broker.getSsh().isEnabled()`, `session` isolation, and target node platform is `linux` or `darwin`.
- **Two `SessionWorktreeOperations` implementations:**
  - `SessionWorktreeGit` (existing): handles `LOCAL` workspaces directly on the control-plane host.
  - `SshSessionWorktreeOperations` (new, in `adapters` or `control-plane`): handles `SSH_LOCAL` workspaces by delegating to `SshConnections.bootstrap(node, ...)` and reusing the same `SessionWorktreeStore` (`ma_session_worktree`), `Plan`, lease renewal (`LeaseRenewalRunner`), and recovery state machine (`PREPARING -> READY -> REMOVING -> REMOVED`, `FAILED`, `BLOCKED`).
- **`SessionWorktreeStore.Plan` & `ma_session_worktree`:**
  - `Plan` already carries `storageId`, `root`, `rootIdentity`, `repositoryRelative`, `sourceOffset`, `commonDirectory`, `commonIdentity`, `baseRef`, `baseCommit`, `worktreeId`, `worktreeRoot`, `cwdRelative`, `branch`, `storageIdentity`—all strings/POSIX paths, requiring **zero schema migration** for `ma_session_worktree`.
  - `JdbcSessionWorktreeStore.source(...)` is updated to resolve `SSH_LOCAL` storage via `SshWorkspaceService.runtimeStorage(...)` in addition to `LOCAL` mounts.

#### 4.2.2 Bootstrap Protocol Extension (Worktree Operations)

Extend `executeSshBootstrap()` in `packages/cli/src/serve/managed-runtime-bootstrap.ts` with five bounded, non-interactive git operations (all verifying `identity` + `marker` + `allowedRoots` containment before running `git` with `GIT_TERMINAL_PROMPT=0` and bounded timeout):

1. `worktree-current-branch`: returns current branch for `(root, cwdRelative)`.
2. `worktree-source`: resolves git top-level, `repositoryRelative`, `offset`, `commonDirectory`, `commonIdentity` (`device:inode`), `baseCommit` for optional `baseRef`, and local branch list.
3. `worktree-prepare`: idempotently creates `<repoRoot>/.qwen-managed-worktrees/<worktreeId>` on branch `worktree-managed-<worktreeId>` at `baseCommit` (reconciling an already-created worktree matching `plan` on retry), and returns verified `identityJson` (`device`, `inode`, `canonicalPath`, `gitHead`).
4. `worktree-cleanup-blocker`: checks dirty files, unpushed/unmerged commits, or active lock files and returns the same machine-readable blocker codes as `SessionWorktreeGit`.
5. `worktree-cleanup`: verifies saved `identityJson` matches before running `git worktree remove` + branch cleanup; never removes paths outside `.qwen-managed-worktrees/<worktreeId>`.

#### 4.2.3 Lifting SSH `sessionFileScope` Guard

In `packages/cli/src/serve/managed-runtime-bootstrap.ts` (currently line 887: `if (request['sessionFileScope'] !== undefined && identity) refuse('Session file scopes require local storage.');`):

- Replace the blanket refusal with scoped containment verification: when `sessionFileScope` is present on an `SSH_LOCAL` request, verify the session's `cwdRelative` lies within the storage's verified `.qwen-managed-worktrees/<worktreeId>` subtree and `verifySshStorage(identity, marker)` passes before serving `readWorkspaceFiles` or `workspaceUpload`.
- This ensures remote worktree sessions have full parity for file browsing, `@` mentions, and file uploads.

---

### 4.3 Slice S3: Capacity Probing, Per-Node Git Mirror Pool & Auto-Placement Scheduler

#### 4.3.1 Database Schema (`V1__managed_schema.sql` Pre-Release Baseline)

Add `ma_workspace_pool_member` in place to `V1__managed_schema.sql` (re-pinning `ManagedSchema.FROZEN_V1_SHA256` and adding `"ma_workspace_pool_member"` to `ManagedSchemaContract.TABLES_V1`), mapping one logical Git workspace/pool to physical base checkouts across multiple nodes (local + remote SSH nodes):

```sql
CREATE TABLE ma_workspace_pool_member (
    tenant_id VARCHAR(36) NOT NULL COMMENT 'Tenant identity.',
    pool_workspace_id VARCHAR(128) NOT NULL COMMENT 'Logical Workspace identity acting as a multi-node pool.',
    member_id VARCHAR(128) NOT NULL COMMENT 'Stable pool member identifier.',
    node_id VARCHAR(128) NOT NULL COMMENT 'Target node identifier (local or ma_runtime_node.node_id).',
    member_workspace_id VARCHAR(128) NOT NULL COMMENT 'Backing physical Workspace registered on node_id (LOCAL or SSH_LOCAL).',
    repo_url VARCHAR(1024) COMMENT 'Canonical Git remote URL used for mirror initialization and fetch.',
    mirror_state VARCHAR(16) NOT NULL DEFAULT 'READY' COMMENT 'Mirror readiness: PREPARING, READY, SYNC_FAILED, or DRAINING.',
    priority_weight INT NOT NULL DEFAULT 100 COMMENT 'Scheduling preference weight (higher prefers this node when utilization ties).',
    last_fetch_at BIGINT UNSIGNED COMMENT 'Last successful git fetch timestamp in Unix epoch ms.',
    last_error_code VARCHAR(128) COMMENT 'Last mirror sync error code, if any.',
    gmt_create BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Creation time in Unix epoch milliseconds.',
    gmt_modified BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Last update time in Unix epoch milliseconds.',
    CONSTRAINT uk_ma_pool_member_node UNIQUE (tenant_id, pool_workspace_id, node_id),
    CONSTRAINT ck_ma_pool_member_state CHECK (mirror_state IN ('PREPARING', 'READY', 'SYNC_FAILED', 'DRAINING')),
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Database-generated identity of this row.',
    CONSTRAINT pk_ma_workspace_pool_member_id PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT='Maps a logical pool Workspace to per-node Git mirror Workspaces for auto-placement.';

CREATE INDEX idx_ma_pool_member_node ON ma_workspace_pool_member (tenant_id, node_id);
```

- **Why back each pool member with a normal `LOCAL` / `SSH_LOCAL` Workspace:**
  - Every downstream subsystem (authorization ACLs, `ma_storage` physical identity fencing, `ma_runtime_binding` recovery, `ma_session_worktree` cleanup, file browse/upload) continues working **unchanged** once the scheduler resolves `(poolWorkspaceId, placementMode=auto)` to a concrete `(nodeId, memberWorkspaceId)` at session creation time.
  - The created Session records its resolved `memberWorkspaceId` (plus optional `poolWorkspaceId` metadata), so a Session never migrates mid-flight across machines—preserving all existing single-binding durability invariants.

#### 4.3.2 Per-Node Git Mirror Operations

Extend `executeSshBootstrap()` (and an equivalent local helper) with:

- `mirror-ensure`: given `(allowedRoots, mirrorPath, repoUrl, defaultBranch)`, verifies `mirrorPath` is inside `allowedRoots` and non-overlapping with `stateDirectory`; runs `git clone --origin origin <repoUrl> <mirrorPath>` if absent, otherwise verifies `origin` URL matches and runs `git fetch --prune origin` (bounded timeout, `GIT_TERMINAL_PROMPT=0`).
- `mirror-fetch`: lightweight pre-worktree refresh when `now - last_fetch_at > fetchMinInterval` (e.g., 15s): `git fetch --prune origin +refs/heads/*:refs/remotes/origin/*` refreshes every remote-tracking branch even for single-branch clones, so the member-wide throttle and fetch scope match. It also best-effort refreshes `refs/remotes/origin/HEAD` from the upstream default-branch symref and verifies the written ref matches that branch; when the default branch cannot be determined, fetched, or written, it invalidates the stale `origin/HEAD` and still reports the member-level refresh as successful, so the mirror member stays `READY` (the scheduler sends only `repoUrl` on member refresh). Default-branch requirements are enforced per request by `worktree-source`: resolving an omitted `baseRef`, or an explicit symbolic default-branch alias (`HEAD`, `origin/HEAD`, `refs/remotes/origin/HEAD`), rejects with `worktree_remote_default_unresolved` when the default branch cannot be confirmed and never resolves a stale `origin/HEAD`, while non-symbolic explicit `baseRef` requests do not depend on it. A requested `baseRef` whose `origin/<ref>` is missing fails with `worktree_base_ref_not_found` instead of falling back to a stale local branch; branch lookup errors stay per-request and do not mark the mirror member `SYNC_FAILED`. Both `mirror-fetch` and `worktree-source` share the local implementation's ref-syntax validation: blank/overlong refs, leading `-`, `..`, control characters, and `~ ^ : @ { \` revision expressions are rejected with `worktree_invalid_ref`, and ordinary remote branches resolve only by exact full `refs/remotes/origin/<ref>` lookup. Only one recognized remote/ref prefix is stripped (so a branch literally named `origin/release` keeps its name), and the raw `baseRef` bytes are validated and passed to Git without trimming; whitespace-only values still mean an omitted ref. Default-branch discovery parses `ls-remote --symref` tab-separated fields and strips only line endings (preserving trailing non-breaking spaces in branch names), and local `origin/HEAD` is compared and resolved through the full `refs/remotes/origin/<branch>` symref target rather than Git's abbreviated `--short` form, avoiding ambiguity with same-named tags. Pool members without a configured `repoUrl` keep local-branch resolution semantics.

CLI helpers:

- `qwen daemon pool bind <poolWorkspaceId> --node <nodeId> --workspace <memberWorkspaceId> [--repo-url <url>] [--weight 100]`
  - Binds an existing `LOCAL` or `SSH_LOCAL` member Workspace hosted on `<nodeId>` into the pool; the member Workspace root must already be a Git repository on that node. `mirror-ensure` remains available over the bootstrap RPC for tooling that provisions a new mirror directory under `allowedRoots`.

#### 4.3.3 Live Capacity Probing & `PlacementScheduler`

- **Background Capacity Collector:**
  - Runs every `30s` (configurable) over already-multiplexed SSH ControlMaster sockets for `ONLINE` and `DRAINING` nodes, invoking `node-probe` with a bounded per-node timeout (`5s`).
  - Consecutive failures (`>= 3`) transition cached health to `UNHEALTHY` (and `OFFLINE` in DB after grace window) so the scheduler stops routing new sessions there; recovery to `ONLINE` is automatic once a probe succeeds (except when explicitly set `DRAINING` or `DISABLED` by the operator).
  - Control plane also tracks real-time DB counts of active sessions and active turns per `nodeId` (authoritative over stale probe snapshots during burst session creation).
- **Placement Algorithm (`PlacementScheduler.selectNode`):**
  When session creation (or `create_sub_session` fan-out) requests `worktree` with `placement: "auto"` (or targets a pool Workspace):
  1. **Candidate filter:**
     - Member `mirror_state == READY`.
     - Node `status == ONLINE` and probe health is fresh (`< 90s` old, or trigger an on-demand probe).
     - Hard capacity floors:
       - `activeSessions < node.maxSessions`
       - `activeTurns < node.maxConcurrentTurns`
       - `freeMemBytes >= minFreeMemBytes` (default `2 GiB`, configurable)
       - `rootFreeBytes >= minFreeDiskBytes` (default `5 GiB`, configurable)
  2. **Deterministic scoring (higher is better):**
     ```text
     sessionHeadroom = 1.0 - (activeSessions / maxSessions)
     turnHeadroom    = 1.0 - (activeTurns / maxConcurrentTurns)
     memHeadroom     = clamp(freeMemBytes / totalMemBytes, 0, 1)  # 0.5 neutral when unprobed/local
     score = 0.45 * turnHeadroom + 0.30 * sessionHeadroom + 0.15 * normalizedWeight + 0.10 * memHeadroom
     ```
     - Tie-breaker: higher `priority_weight` (lets operators give remote build boxes higher weight than `local` to keep the control host responsive), then lexicographical `nodeId`.
  3. **Atomic reservation:**
     - Reserve the chosen node's session slot under a short DB transaction / optimistic check before kicking off `mirror-fetch` + `worktree-prepare`, preventing thundering-herd over-admission when 10+ parallel sessions are created simultaneously.
  4. **Fail-closed refusal:**
     - If no candidate passes hard floors, fail explicitly with `503 compute_node_capacity_exhausted` (with per-node reason summary: `full` / `draining` / `offline` / `low_memory` / `low_disk`)—never silently fall back to an unauthorized or non-pool directory.

#### 4.3.4 Control-Plane Concurrency Tuning

- **`SshRuntimeProvisioner` executor:** Currently hardcoded to `new ThreadPoolExecutor(4, 4, ..., ArrayBlockingQueue<>(64))`. Scale pool bounds via configuration (`qwen.managed-agent.runtime-broker.ssh.control-concurrency`, default `16`, queue `256`) so multi-node cold starts and drains do not serialize behind 4 threads.
- **`SshWorkspaceService` executor:** Currently hardcoded to `2` threads / `32` queue; raise default to `8` threads / `128` queue so concurrent directory checks, registrations, and worktree operations across nodes do not starve each other.

## 5. Security, Failure Modes & Invariants

| Concern                              | Invariant / Mitigation                                                                                                                                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Control-plane exposure**           | `managed-local` keeps Java public & internal listeners on `127.0.0.1`. Remote workers only reach control-plane publication endpoints via SSH `-R` loopback forwarding.                                                                            |
| **SSH host / credential leakage**    | `connection_config_ciphertext` is encrypted with `SecretProtector`. Public query/error responses never expose `sshHost`, SSH config paths, private keys, or raw filesystem paths outside authorized fields.                                       |
| **Path traversal & state overlap**   | Every remote `probe`, `worktree-*`, and `mirror-*` call re-validates canonical `realpath` containment within `allowedRoots` and non-overlap with `stateDirectory` on the remote host itself.                                                      |
| **Mid-turn node outage**             | Existing `SshRuntimeProvisioner` recovery semantics stay unchanged: lost SSH connections mark the binding `RECOVERY_BLOCKED` / `LOST` without silently re-running unknown side effects on a different machine.                                    |
| **Deleting/mutating in-use node**    | Removing a node or removing an `allowedRoot` while active `SSH_LOCAL` workspaces, worktrees, or non-terminal bindings exist returns `409 runtime_node_in_use`. Operators drain first (`DRAINING`), let active sessions finish/close, then remove. |
| **Thundering-herd burst scheduling** | `PlacementScheduler` reads DB-authoritative active session/turn counts rather than relying solely on 30s probe snapshots, preventing all 16 burst sessions from landing on the same node.                                                         |
| **H2 vs MySQL concurrency ceiling**  | Under H2 (`managed-local` default, fixed pool 20), recommend `<= 3` remote nodes / `<= 25` concurrent sessions. Higher concurrency pairs with MySQL 8 (PR #21277) without requiring any schema or API changes in S1–S5.                           |

## 6. Validation Plan & Acceptance Criteria

### Slice S1 Acceptance Criteria

1. **Schema & migration tests:** The pre-release `V1__managed_schema.sql` baseline (with `ma_runtime_node` and `ma_workspace_pool_member` added in place and `FROZEN_V1_SHA256` re-pinned) initializes cleanly on H2 (`MODE=MySQL`) and MySQL 8 (`ManagedLocalH2MigrationTest` + MySQL IT).
2. **`managed-local` boot & security guard tests:** `ManagedLocalConfigurationTest` verifies:
   - `managed-local` boots with `ssh.enabled=true` and `ssh.nodes=[]`, wiring `RoutingRuntimeProvisioner(local + ssh)`.
   - Non-loopback `server.address` / `internal-server.address` and non-`local-process` primary provisioners are still rejected.
3. **Zero-restart dynamic lifecycle test:** Register a dynamic SSH node (real loopback `sshd` or local fake SSH harness), verify `POST /runtime-nodes/query` returns it without restart, register an `SSH_LOCAL` workspace on it, run a real session turn, drain it, and verify `remove` returns `409 runtime_node_in_use` while active and succeeds after session close + workspace retirement.
4. **Secret redaction check:** Assert `POST /runtime-nodes/query` and error responses never leak `sshHost` or encrypted config fields.

### Slice S2 Acceptance Criteria

1. **Remote worktree concurrency test:** On one `SSH_LOCAL` Git repository, spawn 3+ concurrent sessions with `worktree` enabled; verify each session gets a distinct `.qwen-managed-worktrees/<id>` directory and branch, edits files concurrently without collisions, and passes `inspect` + `cleanup`.
2. **File scope parity test:** Verify `readWorkspaceFiles` and `workspaceUpload` with `sessionFileScope` succeed within the remote worktree and fail closed (`403`/`409`) on `..` or sibling worktree paths.
3. **Cleanup blocker & failure recovery tests:** Verify dirty remote worktree blocks cleanup with the same blocker code as `LOCAL`, and a mid-prepare SSH drop reconciles cleanly via `SessionWorktreeStore` leases without leaking orphan directories.

### Slice S3 Acceptance Criteria

1. **Auto-placement distribution test:** Configure a pool Workspace backed by `local` + 2 remote SSH nodes (different `maxSessions` / weights); dispatch 6 parallel `node=auto` sessions in a single burst and verify sessions spread across nodes respecting `maxSessions` and weight tie-breakers without over-admitting any node.
2. **Drain & offline failover test:** Set Node A to `DRAINING` and simulate Node B probe failure (`OFFLINE`); verify new `auto` sessions route exclusively to remaining healthy capacity while Node A's existing sessions finish normally; when all nodes are full/offline, verify `503 compute_node_capacity_exhausted`.
3. **Mirror freshness test:** Push a new commit to the bare upstream remote, create a new `auto` worktree session on a remote node, and verify `mirror-fetch` + `worktree-prepare` checks out the new commit.

## 7. Rollout, Compatibility & Follow-Up Work

- **Backward compatibility:** Existing deployments with static `qwen.managed-agent.runtime-broker.ssh.nodes[]` continue working unchanged (`source = "static"`). Existing `managed-local` setups without remote nodes observe zero behavioral change.
- **Delivered slices beyond the core pool design:**
  - **S4 (WebShell UI):** Compute-node management card mounted in Daemon Status (list, register, probe, drain/enable, remove, and workspace-pool query/bind/unbind/select) plus workspace-registration refresh and availability states; unified Add Workspace dialog support for remote nodes and session node badges remain follow-up work.
  - **S5 (Control-Plane Scaling):** Multi-instance local Hosted Harness (`--managed-harness-workers N`) with independent restart windows.
- **Remaining follow-up work:**
  - MySQL 8 bootstrap (PR #21277) and optional `PULL_AGENT` `RuntimeProviderFactory` implementation for NAT/Windows/container workers.
