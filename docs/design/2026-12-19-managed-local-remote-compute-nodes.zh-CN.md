# Managed 本地模式动态注册远端算力节点设计（S1–S5）

[English](2026-12-19-managed-local-remote-compute-nodes.md) | [简体中文](2026-12-19-managed-local-remote-compute-nodes.zh-CN.md)

- **状态：** 提案（Proposed）
- **日期：** 2026-12-19
- **范围：** 切片 S1（动态算力节点注册表与 `managed-local` 解锁）、切片 S2（`SSH_LOCAL` 远端 `session-worktrees`）、切片 S3（容量探活、Git Mirror 仓库池与自动调度器）、切片 S4（WebShell 算力节点卡片）、切片 S5（本机多 Worker Hosted Harness 进程池）
- **关联设计：**
  - [Managed 本地服务模式](2026-10-20-managed-local-serve.zh-CN.md)
  - [Managed SSH Runtime](2026-10-15-managed-ssh-runtime.zh-CN.md)
  - [Managed Workspace 并发语义](2026-10-21-managed-workspace-concurrency.zh-CN.md)

## 1. 问题背景与现状

将 Managed Agent 本地模式（`qwen serve --managed`，以及正在推进的 `--managed-only` / `qwen daemon` 生命周期接管）作为高并发批处理引擎使用时，用户每天会并行运行几十个工程会话（编译、测试套件、Git 操作、PR 评审与验证）。在单机上，重型工具执行很快会顶满本机 CPU、内存、磁盘 I/O 与 `inotify` 上限，而同一内网里的其他 Linux/macOS 开发机或构建机却处于闲置状态。

当前仓库的 `packages/managed-agent-server` 已经具备相当成熟的分布式执行积木，但存在四处结构性缺口，导致 `managed-local` 无法接入其他机器：

1. **`managed-local` 硬性锁死了远端执行：** `ManagedLocalConfiguration`（`packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/config/ManagedLocalConfiguration.java`）强制要求 `runtime-broker.provisioner=local-process`，并明确拒绝 `runtime-broker.ssh.enabled=true` 或非空的 `runtime-broker.ssh.nodes`。同时 `packages/cli/src/serve/managed-local-serve.ts` 会剥离外部 `QWEN_MANAGED_AGENT_*` / `SPRING_*` 环境变量，硬编码 `local-process`。
2. **SSH 节点仅支持启动期静态配置：** 虽然 `SshRuntimeProvisioner` 本身已通过 `Function<String, SshRuntimeNode>` 动态查节点，且 `SSH_LOCAL` 在当前 `main` 已支持同目录多 Session 并发、public child agents、文件浏览/上传与 `ManagedExtensionExecutionProfile`（MCP/Hooks），但 `SshWorkspaceService` 在启动时把 `qwen.managed-agent.runtime-broker.ssh.nodes[]` 固化为不可变 `Map.copyOf(catalog)`。增删或排空机器必须改配置并重启服务；而且 `EmbeddedRuntimeBroker` 仅在启动时存在至少一个静态节点时才装配 `RoutingRuntimeProvisioner(local + ssh)`（见 `RuntimeBackendSelection.from`）。
3. **缺少远端 `session-worktrees` 隔离：** `SessionWorktreeService.enabled()` 写死 `"local-process".equals(broker.getProvisioner())`，`SessionWorktreeGit` 直接在 Java 控制面本机执行 `git`，且 `packages/cli/src/serve/managed-runtime-bootstrap.ts` 拒绝了 `SSH_LOCAL` 存储上的 `sessionFileScope`。没有按会话隔离的远端 worktree，同一远端仓库并发跑多个写入会话会互相污染工作目录。
4. **缺少跨机算力池自动调度：** 每个 Workspace 静态绑定到唯一一条 `ma_storage` 记录（`LOCAL` 或某个固定 `SSH_LOCAL` 的 `nodeId`），无法由控制面自动挑选最闲节点并派生隔离 worktree 执行。

## 2. 目标与非目标

### 目标

- **`managed-local` 零重启动态管理算力节点：** 支持在运行时通过 HTTP API 与 CLI（`qwen daemon node ...`）动态注册、探活、调整并发上限、排空（Drain）、重新启用和移除远端 SSH 算力节点，无需重启控制面。
- **守住 `managed-local` 的回环安全边界：** Java 控制面、Session Store 与内嵌 Runtime Broker 继续严格绑定在回环地址（`127.0.0.1`），通过主控机主动出向的 SSH ControlMaster 隧道（`-L` / `-R`）通信，不向局域网暴露内部 Java 端口。
- **补齐远端 `session-worktrees` 隔离（S2）：** 让 `SSH_LOCAL` 节点支持并发 `session-worktrees`，具备与 `LOCAL` 对等的规范路径校验、租约续期、状态检查、文件作用域与清理阻塞检查语义。
- **实现跨机算力池自动并行（S3）：** 在各节点 `allowedRoots` 下独立维护 Git 镜像仓，经已复用的 SSH 通道低频采集节点剩余容量，在创建 `node=auto` 会话（及批量子会话派发）时自动调度到最闲健康节点。
- **预留传输无关的数据与调度抽象：** 在节点表与调度层显式保留 `transport_kind`（首期 `SSH`），未来如需支持反向注册的 Pull-mode Node Agent（`PULL_AGENT`），可直接通过 `RuntimeProviderFactory` SPI 扩展，不返工表结构、调度器与 API。

### 非目标（留待后续工作）

- **面向 NAT/Windows/容器节点的反向注册 Pull-mode Agent（`qwen node join`）：** 不在 S1–S5 范围内，留待后续工作。
- **MySQL 8 自举：** MySQL 8 支持由独立 PR（#21277）推进。
- **主控机未提交本地脏改动的跨机同步：** 在各节点独立 Git Mirror 模式下，跨机自动调度基于远端可达的 Git 引用/分支，不同步主控机未提交脏文件。
- **远端 Web Terminal（`SSH_LOCAL` 上的 `terminalCapable`）：** 不在 S1–S5 范围内，保持既有拒绝语义。

## 3. 总体架构与核心决策

```text
                      Browser / Mobile / CLI
                               │
                 Frontdoor (qwen daemon / --managed-only)
                               │  127.0.0.1 (loopback)
                ┌──────────────▼──────────────┐
                │   managed-agent-server      │  H2（轻量）/ MySQL 8（重负载）
                │  ┌───────────────────────┐  │
                │  │  ComputeNodeRegistry  │  │  ma_runtime_node（静态 YAML + 动态 DB）
                │  │  PlacementScheduler   │  │  ma_workspace_pool_member
                │  └──────────┬────────────┘  │
                │  ┌──────────▼────────────┐  │
                │  │ RoutingRuntimeBroker  │  │  始终装配 Local + SSH 双路由
                │  └────┬─────────────┬────┘  │
                └───────┼─────────────┼───────┘
        127.0.0.1       │             │  SSH ControlMaster (-L worker / -R pub)
   ┌────────────────────▼──┐   ┌──────▼──────────────┐   ┌────────────────────┐
   │ Local Harness         │   │ Remote Node A (SSH) │   │ Remote Node B (SSH)│
   │ + Local Workers       │   │ • Git Mirror 基准仓 │   │ • Git Mirror 基准仓│
   │ + Local Worktrees     │   │ • 独立 Session WT   │   │ • 独立 Session WT  │
   └───────────────────────┘   └─────────────────────┘   └────────────────────┘
```

### 决策 1：一期采用动态 SSH 算力节点（路线 A）

在既有 `runtime-ssh` + `Local+SSH` 路由上向前演进，而不是在一期从零造一套 Pull-mode 节点执行协议：

- **复用已验证的分布式持久性与恢复机制：** `SshRuntimeProvisioner` 已具备幂等 `ensureResource`、启动态观察、`reconcile`、带 `cleanProof` 的 `stopDrained`；`SshConnectionManager` 已具备 ControlMaster 复用、`-L` worker 转发与 `-R` 反向 publication 转发。
- **算力机零常驻守护进程：** 新增一台 Linux/macOS 算力机只需要 `sshd`、Node.js `>= 22`、`git` 以及已安装的 `qwen` CLI。
- **保留未来 SPI 扩展缝隙：** `ma_runtime_node` 记录 `transport_kind`，调度通过 `ComputeNodeRegistry` 解耦，后续接入 `PULL_AGENT` 属于纯增量扩展。

### 决策 2：`managed-local` 下 Java 控制面继续锁定回环地址

`SshConnectionManager` 由主控机主动发起出向 SSH 连接，并通过 `-R` 将远端 worker 的 publication 回调映射回主控机 `127.0.0.1`。因此，在 `managed-local` 下启用远端 SSH 算力节点**不需要**把 `server.address` 或 `internal-server.address` 绑定到非回环网卡，也不需要用户自建内部 TLS CA；`ManagedLocalConfiguration` 现有的回环与 `signed` HMAC 认证不变量全部保留。

### 决策 3：各节点独立 Git Mirror + 远端 Worktree

跨机自动调度（S3）采用每台算力机在各自 `allowedRoots` 下维护独立基准仓/镜像（如 `<allowedRoot>/.qwen-mirrors/<repoKey>`）。当会话被调度到某台节点时，控制面在目标节点执行有界超时的 `git fetch`，再在 `<mirrorParent>/.qwen-managed-worktrees/<worktreeId>` 下执行 `git worktree add`。

- **依据：** 零 NFS/JuiceFS 运维依赖，避免网络盘 I/O 抖动与跨机 `.git/index.lock` 争抢，完全契合基于分支/PR 的并行工程流。
- **明确取舍：** 主控机未提交的本地脏改动不会同步到远端节点；若需直接操作本地未提交改动，显式选择 `local` 即可。

## 4. 分切片详细设计

### 4.1 切片 S1：动态算力节点注册表与 `managed-local` 解锁

#### 4.1.1 数据库 Schema（`V1__managed_schema.sql` 预发布基线原地更新）

按照 `packages/managed-agent-server/AGENTS.md` 的预发布基线策略，在 `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql` 原地新增 `ma_runtime_node`（并同步重钉 `ManagedSchema.FROZEN_V1_SHA256`、在 `ManagedSchemaContract.TABLES_V1` 中登记 `"ma_runtime_node"`，采用兼容 H2 `MODE=MySQL` 的 MySQL 8 DDL）：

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

- **敏感配置加密：** `connection_config_ciphertext` 复用已在 `RuntimeBrokerConfiguration` 中装配的 `SecretProtector`（`AesGcmSecretProtector`）。公共读接口永不回传明文 `sshHost`、私钥路径或敏感连接细节，保持现有 OpenAPI 安全约束。
- **自动端口分配：** 注册时若省略 `publicationPort`，控制面在预留回环端口段（如 `41300–41999`）内为该节点自动分配未占用端口并持久化到 `ma_runtime_node.publication_port` 列中，免除人工编排端口冲突。

#### 4.1.2 `ComputeNodeRegistry` 与静态/动态融合装配

- 新增 `ComputeNodeStore`（`contracts` / `persistence`）与 `ComputeNodeRegistry`（`control-plane`），统一聚合两类节点来源：
  1. 静态 YAML 节点（`qwen.managed-agent.runtime-broker.ssh.nodes[]`，只读、标记 `source = "static"`，保持向后兼容）；
  2. 动态数据库节点（`ma_runtime_node`，标记 `source = "dynamic"`，支持运行时增删改查并在写操作时失效缓存）。
- 静态与动态 `nodeId` 冲突时 fail-closed 返回 `409 runtime_node_conflict`。
- 改造 `SshWorkspaceService`：
  - 将 `private final Map<String, SshSettings.Node> nodes;` 替换为 `ComputeNodeRegistry`。
  - `node(String id)` 经 `ComputeNodeRegistry` 解析，无缝喂给 `SshRuntimeProvisioner` 已有的 `Function<String, SshRuntimeNode>`。
  - 更新、禁用或删除动态节点时调用新增的 `SshConnections.evictNode(String nodeId)`，清理 `SshConnectionManager` 中的陈旧 ControlMaster 连接；若节点上仍有活跃绑定或工作区，删除/破坏性修改一律 fail-closed 返回 `409 runtime_node_in_use`。
- 改造 `RuntimeBackendSelection.from` 与 `EmbeddedRuntimeBroker`：
  - 只要 `broker.getSsh().isEnabled()` 为真（即便启动时静态 `broker.getSsh().getNodes()` 为空），就同时包含 `LOCAL_PROCESS` 与 `SSH_PROCESS` 并装配 `RoutingRuntimeProvisioner(local + ssh)`，使动态注册第 1 台机器无需重启。
- 放宽动态节点的精确版本钉死约束：
  - 静态 YAML 节点保持原有精确 `qwen-version` 校验。
  - 动态节点在探活时校验 `nodeVersion >= 22` 且 `qwenVersion >= minimumCompatibleVersion`（按控制面 bootstrap 协议版本下限校验），并将实测版本写入 `last_probe_json`，避免算力机升级小版本后即刻失联。

#### 4.1.3 `ManagedLocalConfiguration` 与 CLI 启动器调整

- `ManagedLocalConfiguration`：
  - 保持 `server.address`、`internal-server.address`、`session-store.service-base-url` 的回环约束、`auth.mode=signed` 以及 H2/MySQL 数据源校验不变。
  - 放行 `managed-local` 下的 `qwen.managed-agent.runtime-broker.ssh.enabled=true`，继续拒绝非 `local-process` 主 provisioner。
- `packages/cli/src/serve/managed-local-serve.ts`：
  - 新增启动选项 `--managed-remote-nodes`（及配置项 `serve.managedRemoteNodes`），将 `QWEN_MANAGED_AGENT_RUNTIME_BROKER_SSH_ENABLED=true` 注入拉起的 Java 进程环境。
  - `managed-local-web.ts` 通过既有 HMAC 签名回环代理透传新增的 `/api/agent/web-shell/v1/runtime-nodes*` 路由，不引入额外未鉴权入口。

#### 4.1.4 Bootstrap 协议扩展（`node-probe`）

在 `packages/cli/src/serve/managed-runtime-bootstrap.ts` 的 `executeSshBootstrap()`（`protocolVersion: 1`）中新增 `operation: "node-probe"`：

- **请求：** `{ protocolVersion: 1, operation: "node-probe", nodeId, stateDirectory, allowedRoots }`
- **行为：**
  1. 校验 Node.js `>= 22`、校验 `stateDirectory` 不与任何 `allowedRoots` 重叠、校验每个 `allowedRoots` 均为已存在且可写的规范目录。
  2. 使用 Node 内置 API（`os.cpus().length`、`os.loadavg()`、`os.totalmem()`、`os.freemem()`、`fs.statfs(root)`）采集轻量主机容量指标，并统计 `stateDirectory` 下存活 worker 数量。
- **响应：**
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

#### 4.1.5 HTTP API 与 CLI 接口

扩展 `SshWorkspaceController`（位于 `/api/agent/web-shell/v1`，沿用既有 tenant/actor 与 HMAC 鉴权中间件）：

| 端点                           | 用途                                                                                                                          | Fail-Closed 规则                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `POST /runtime-nodes/query`    | 既有查询接口；补充返回 `status`、`source`、`limits`、`telemetry`（不暴露原始 `sshHost`/敏感路径）                             | 保持既有 actor 授权校验                                                                   |
| `POST /runtime-nodes/register` | 注册动态 SSH 节点（幂等键 + 预检 `node-probe`）                                                                               | 拒绝不可达主机、Node `< 22`、`stateDirectory`/`allowedRoots` 重叠、重复 `nodeId`          |
| `POST /runtime-nodes/update`   | 更新 `displayName`、`status`（`ONLINE`/`DRAINING`/`DISABLED`）、`maxSessions`、`maxConcurrentTurns`、`allowedRoots`、`labels` | 若收窄 `allowedRoots` 会使已有活跃 `SSH_LOCAL` 存储越界则拒绝                             |
| `POST /runtime-nodes/probe`    | 按需实时探活并刷新 `last_probe_at` / `last_probe_json`                                                                        | 探测失败记为 `OFFLINE`，不误杀存量绑定                                                    |
| `POST /runtime-nodes/remove`   | 移除动态节点                                                                                                                  | 若存在活跃 Workspace/存储、worktree 或非终态 Runtime 绑定，返回 `409 runtime_node_in_use` |

CLI 命令（挂载到 `packages/cli` 的 `qwen daemon node` 子命令下）：

- `qwen daemon node add <nodeId> --ssh <hostOrAlias> --root <absPath>... [--state-dir <absPath>] [--max-sessions 16] [--max-turns 8] [--name <displayName>]`
  - 省略 `--node-bin` / `--qwen-entry` 时自动通过 SSH 探测远端 `node` 与 `qwen` 路径，随后调用 `POST /runtime-nodes/register`。
- `qwen daemon node list [--json]`
- `qwen daemon node probe <nodeId>`
- `qwen daemon node drain <nodeId>` / `qwen daemon node enable <nodeId>`
- `qwen daemon node remove <nodeId>`

---

### 4.2 切片 S2：`SSH_LOCAL` 远端 `session-worktrees` 并行隔离

#### 4.2.1 按存储类型分派 Worktree 操作

- **`SessionWorktreeService.enabled()`：** 从全局检查 `"local-process".equals(broker.getProvisioner())` 改为按目标 Workspace 的 `storage_kind` 判定：
  - `LOCAL`：沿用既有本地前置条件（`durable-local-process`、`session` 隔离、UTF-8、非 Windows）。
  - `SSH_LOCAL`：`broker.getSsh().isEnabled()`、`session` 隔离，且目标节点平台为 `linux` 或 `darwin`。
- **双实现 `SessionWorktreeOperations`：**
  - `SessionWorktreeGit`（既有）：直接处理本机 `LOCAL` 工作区。
  - `SshSessionWorktreeOperations`（新增，位于 `adapters` 或 `control-plane`）：经 `SshConnections.bootstrap(node, ...)` 处理 `SSH_LOCAL` 工作区，完全复用既有 `SessionWorktreeStore`（`ma_session_worktree`）、`Plan`、`LeaseRenewalRunner` 租约续期与恢复状态机（`PREPARING -> READY -> REMOVING -> REMOVED`、`FAILED`、`BLOCKED`）。
- **`SessionWorktreeStore.Plan` 与 `ma_session_worktree`：**
  - `Plan` 所有字段（`storageId`、`root`、`rootIdentity`、`repositoryRelative`、`sourceOffset`、`commonDirectory`、`commonIdentity`、`baseRef`、`baseCommit`、`worktreeId`、`worktreeRoot`、`cwdRelative`、`branch`、`storageIdentity`）均已是字符串/POSIX 路径，**`ma_session_worktree` 无需表结构迁移**。
  - `JdbcSessionWorktreeStore.source(...)` 同步支持从 `SshWorkspaceService.runtimeStorage(...)` 解析 `SSH_LOCAL` 源位置。

#### 4.2.2 Bootstrap 协议扩展（Worktree 操作）

在 `packages/cli/src/serve/managed-runtime-bootstrap.ts` 的 `executeSshBootstrap()` 中新增 5 个有界、非交互 Git 子操作（每次执行前校验 `identity` + `marker` + `allowedRoots` 包含关系，并在 `GIT_TERMINAL_PROMPT=0` 与超时护栏下运行 `git`）：

1. `worktree-current-branch`：返回 `(root, cwdRelative)` 的当前分支。
2. `worktree-source`：解析 Git 仓库顶层、`repositoryRelative`、`offset`、`commonDirectory`、`commonIdentity`（`device:inode`）、可选 `baseRef` 对应的 `baseCommit` 及本地分支列表。
3. `worktree-prepare`：在 `<repoRoot>/.qwen-managed-worktrees/<worktreeId>` 幂等创建分支 `worktree-managed-<worktreeId>` 指向 `baseCommit`（重试时对已创建且与 `plan` 匹配的目录做幂等收敛），并返回经校验的 `identityJson`（`device`、`inode`、`canonicalPath`、`gitHead`）。
4. `worktree-cleanup-blocker`：检查未提交改动、未合并/未推送提交或活跃锁文件，返回与 `SessionWorktreeGit` 一致的机器可读阻塞码。
5. `worktree-cleanup`：校验保存的 `identityJson` 一致后再执行 `git worktree remove` 与分支清理，严禁删除 `.qwen-managed-worktrees/<worktreeId>` 之外的任何路径。

#### 4.2.3 解除 SSH 上的 `sessionFileScope` 限制

针对 `packages/cli/src/serve/managed-runtime-bootstrap.ts` 现有守卫（当前第 887 行：`if (request['sessionFileScope'] !== undefined && identity) refuse('Session file scopes require local storage.');`）：

- 将一刀切拒绝替换为作用域包含校验：当 `SSH_LOCAL` 请求携带 `sessionFileScope` 时，校验会话 `cwdRelative` 严格位于该存储已验证的 `.qwen-managed-worktrees/<worktreeId>` 子树内，并在 `verifySshStorage(identity, marker)` 通过后放行 `readWorkspaceFiles` 与 `workspaceUpload`。
- 由此保证远端 worktree 会话在文件浏览、`@` 提及和文件上传上与本机完全对等。

---

### 4.3 切片 S3：容量探活、Git Mirror 仓库池与自动调度器

#### 4.3.1 数据库 Schema（`V1__managed_schema.sql` 预发布基线原地更新）

按预发布基线规范在 `V1__managed_schema.sql` 原地新增逻辑仓库池映射表 `ma_workspace_pool_member`（并同步重钉 `ManagedSchema.FROZEN_V1_SHA256` 与 `ManagedSchemaContract.TABLES_V1`），将一个逻辑池 Workspace 关联到多台节点（本机 + 多台远端 SSH 节点）的基准仓 Workspace：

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

- **为何每个池成员都对应一个标准 `LOCAL` / `SSH_LOCAL` 物理 Workspace：**
  - 一旦调度器在建会话阶段把 `(poolWorkspaceId, placementMode=auto)` 解析为具体的 `(nodeId, memberWorkspaceId)`，后续全部下游子系统（ACL 鉴权、`ma_storage` 物理身份围栏、`ma_runtime_binding` 恢复、`ma_session_worktree` 清理、文件浏览/上传）**零改动直接复用**。
  - 会话持久化其解析后的 `memberWorkspaceId`（及可选的 `poolWorkspaceId` 元数据），生命周期内永不跨机迁移，完整保留既有单绑定恢复不变量。

#### 4.3.2 各节点 Git Mirror 操作

扩展 `executeSshBootstrap()`（及本机等价实现）：

- `mirror-ensure`：接收 `(allowedRoots, mirrorPath, repoUrl, defaultBranch)`，校验 `mirrorPath` 位于 `allowedRoots` 内且不与 `stateDirectory` 重叠；目录不存在时执行 `git clone --origin origin <repoUrl> <mirrorPath>`，已存在时校验 `origin` URL 一致并执行 `git fetch --prune origin`（有界超时、`GIT_TERMINAL_PROMPT=0`）。
- `mirror-fetch`：创建 worktree 前的轻量刷新（当 `now - last_fetch_at > fetchMinInterval`，例如 15s）：执行 `git fetch --prune origin +refs/heads/*:refs/remotes/origin/*`，即使单分支克隆也会刷新所有远端跟踪分支，使成员级限频范围与抓取范围一致；同时依据上游默认分支 symref 尽力刷新 `refs/remotes/origin/HEAD` 并写后校验其确实指向该分支，若默认分支无法确定、未抓到或未能写入，则使旧 `origin/HEAD` 失效，但仍以抓取所有分支成功为准报告成员级刷新成功，使镜像成员保持 `READY`（调度器刷新成员时只发送 `repoUrl`）。默认分支是否必需由 `worktree-source` 按请求判定：省略 `baseRef` 或显式使用默认分支符号别名（`HEAD`、`origin/HEAD`、`refs/remotes/origin/HEAD`）且无法确认默认分支时返回 `worktree_remote_default_unresolved`，绝不会解析旧的 `origin/HEAD`；非符号的显式 `baseRef` 请求不依赖远端默认分支可解析；指定 `baseRef` 若 `origin/<ref>` 不存在则返回 `worktree_base_ref_not_found`，不再回退到本地残留分支；分支解析错误仅作用于当次请求，不会把镜像成员标为 `SYNC_FAILED`。`mirror-fetch` 与 `worktree-source` 共用与本地实现一致的引用语法校验：空白/超长引用、`-` 前缀、`..`、控制字符以及 `~ ^ : @ { \` 修订表达式统一以 `worktree_invalid_ref` 拒绝，普通远端分支仅按完整 `refs/remotes/origin/<ref>` 引用名精确查找。只剥离一次可识别的远端/引用前缀（因此字面名为 `origin/release` 的分支保留原名），并且 `baseRef` 的原始字节不经 trim 直接用于校验和传给 Git；仅全空白值仍视为省略引用。默认分支探测按制表符分隔字段解析 `ls-remote --symref` 输出并只移除行结束符（保留分支名末尾的不换行空格）；本地 `origin/HEAD` 以完整 `refs/remotes/origin/<branch>` 符号引用目标进行比较和提交解析，而不使用 Git 缩写 `--short` 形式，避免与同名标签产生歧义。未配置 `repoUrl` 的池成员保留本地分支解析语义。

CLI 辅助命令：

- `qwen daemon pool bind <poolWorkspaceId> --node <nodeId> --workspace <memberWorkspaceId> [--repo-url <url>] [--weight 100]`
  - 将 `<nodeId>` 上已存在的 `LOCAL` 或 `SSH_LOCAL` 成员 Workspace 绑定进池；成员 Workspace 根目录在该节点上必须已是 Git 仓库。`mirror-ensure` 仍保留在 bootstrap RPC 上，供在 `allowedRoots` 下初始化新镜像目录的工具使用。

#### 4.3.3 实时容量探活与 `PlacementScheduler`

- **后台容量采集器：**
  - 每 `30s`（可配置）经已复用的 SSH ControlMaster 通道对 `ONLINE` 和 `DRAINING` 节点发起 `node-probe`（单次超时 `5s`）。
  - 连续失败 `>= 3` 次将缓存健康状态置为 `UNHEALTHY`（超过宽限期后在库中标为 `OFFLINE`），停止向其派发新会话；探测恢复后自动切回 `ONLINE`（运维手动置 `DRAINING` 或 `DISABLED` 的节点不会自动恢复）。
  - 并发计数以控制面数据库里各 `nodeId` 的实时活跃会话数/活跃 Turn 数为准，避免突发并发建会话时被 30s 探活延迟误导。
- **调度算法（`PlacementScheduler.selectNode`）：**
  当新建会话（或批量 `create_sub_session`）启用 `worktree` 且指定 `placement: "auto"`（或目标为池 Workspace）时：
  1. **硬过滤条件：**
     - 池成员 `mirror_state == READY`。
     - 节点 `status == ONLINE` 且探活新鲜（`< 90s`，否则触发按需探活）。
     - 硬容量底线：
       - `activeSessions < node.maxSessions`
       - `activeTurns < node.maxConcurrentTurns`
       - `freeMemBytes >= minFreeMemBytes`（默认 `2 GiB`，可配）
       - `rootFreeBytes >= minFreeDiskBytes`（默认 `5 GiB`，可配）
  2. **确定性打分（越高越优先）：**
     ```text
     sessionHeadroom = 1.0 - (activeSessions / maxSessions)
     turnHeadroom    = 1.0 - (activeTurns / maxConcurrentTurns)
     memHeadroom     = clamp(freeMemBytes / totalMemBytes, 0, 1)  # 未探活或 local 取中性 0.5
     score = 0.45 * turnHeadroom + 0.30 * sessionHeadroom + 0.15 * normalizedWeight + 0.10 * memHeadroom
     ```
     - 同分决胜：优先 `priority_weight` 更高者（便于运维把远端算力机权重设得高于 `local`，保护主控机交互流畅度），其次按 `nodeId` 字典序。
  3. **原子预占：**
     - 在发起 `mirror-fetch` + `worktree-prepare` 之前，在短事务/乐观并发校验下预占目标节点槽位，防止瞬间并发建 10+ 个会话时全部涌向同一节点导致超卖。
  4. **Fail-Closed 拒绝：**
     - 若无任何候选节点满足硬底线，明确返回 `503 compute_node_capacity_exhausted`（附带逐节点原因摘要：`full` / `draining` / `offline` / `low_memory` / `low_disk`），绝不静默回退到未授权或非池内目录。

#### 4.3.4 控制面并发调优

- **`SshRuntimeProvisioner` 控制线程池：** 当前硬编码为 `new ThreadPoolExecutor(4, 4, ..., ArrayBlockingQueue<>(64))`，改为可配置（`qwen.managed-agent.runtime-broker.ssh.control-concurrency`，默认 `16` 线程 / `256` 队列），避免多机并发冷启与回收在 4 线程上排队。
- **`SshWorkspaceService` 线程池：** 当前硬编码为 `2` 线程 / `32` 队列，默认提升为 `8` 线程 / `128` 队列，避免多节点并发目录检查、登记与 worktree 操作互相饥饿。

## 5. 安全性、故障模式与核心不变量

| 关注点                     | 不变量 / 防护措施                                                                                                                                                                |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **控制面暴露面**           | `managed-local` 下 Java 公共与内部监听器继续留在 `127.0.0.1`；远端 worker 仅通过 SSH `-R` 回环转发访问控制面 publication 端点。                                                  |
| **SSH 主机与凭据防泄漏**   | `connection_config_ciphertext` 经 `SecretProtector` 加密落库；公共查询与错误响应永不暴露 `sshHost`、SSH 配置路径、私钥或未授权原始路径。                                         |
| **路径穿越与状态目录重叠** | 每次远端 `probe`、`worktree-*` 与 `mirror-*` 调用都在远端节点本地复核 `realpath` 包含于 `allowedRoots` 且与 `stateDirectory` 无重叠。                                            |
| **执行中途节点断联**       | 保持既有 `SshRuntimeProvisioner` 恢复语义：SSH 断联后将绑定标记为 `RECOVERY_BLOCKED` / `LOST`，绝不把结果未知的副作用静默重放到另一台机器。                                      |
| **移除/修改在用节点**      | 当节点上仍存在活跃 `SSH_LOCAL` Workspace、worktree 或非终态绑定时，删除节点或收窄 `allowedRoots` 一律返回 `409 runtime_node_in_use`；需先置 `DRAINING`、待存量会话结束后再移除。 |
| **突发派发惊群超卖**       | `PlacementScheduler` 读取数据库权威活跃会话/Turn 计数而非仅依赖 30s 探活快照，杜绝 16 路并发瞬间全落同一节点。                                                                   |
| **H2 与 MySQL 并发上限**   | 默认 H2（连接池固定 20）建议用于 `<= 3` 台远端机 / `<= 25` 路并发；更高并发直接叠加 MySQL 8（PR #21277），S1–S5 表结构与 API 无需任何二次改造。                                  |

## 6. 验证计划与验收标准

### 切片 S1 验收标准

1. **Schema 与迁移测试：** 预发布 `V1__managed_schema.sql` 基线（原地加入 `ma_runtime_node` 与 `ma_workspace_pool_member` 并重钉 `FROZEN_V1_SHA256`）在 H2（`MODE=MySQL`）与 MySQL 8 上均通过初始化验证（`ManagedLocalH2MigrationTest` + MySQL IT）。
2. **`managed-local` 启动与安全门禁测试：** `ManagedLocalConfigurationTest` 验证：
   - `managed-local` 在 `ssh.enabled=true` 且 `ssh.nodes=[]` 时正常启动并装配 `RoutingRuntimeProvisioner(local + ssh)`。
   - 非回环 `server.address` / `internal-server.address` 与非 `local-process` 主 provisioner 仍被拒绝。
3. **零重启端到端生命周期测试：** 注册动态 SSH 节点（真实回环 `sshd` 或本地 SSH 夹具），验证不重启即可在 `POST /runtime-nodes/query` 看到该节点、在其上登记 `SSH_LOCAL` Workspace 并跑通真实 Turn；置为 `DRAINING` 后验证活跃期间 `remove` 返回 `409 runtime_node_in_use`，关闭会话并退役工作区后 `remove` 成功。
4. **敏感字段脱敏检查：** 断言 `POST /runtime-nodes/query` 与错误响应绝不泄漏 `sshHost` 或密文配置字段。

### 切片 S2 验收标准

1. **远端 Worktree 并发隔离测试：** 对同一 `SSH_LOCAL` Git 仓库同时拉起 3 个以上启用 `worktree` 的会话，验证各自获得独立 `.qwen-managed-worktrees/<id>` 目录与分支、并发改文件互不污染，并完整通过 `inspect` 与 `cleanup`。
2. **文件作用域对等测试：** 验证携带 `sessionFileScope` 的 `readWorkspaceFiles` 与 `workspaceUpload` 在远端 worktree 内成功，对 `..` 或兄弟 worktree 路径 fail-closed（`403`/`409`）。
3. **清理阻塞与故障恢复测试：** 验证远端脏 worktree 产生与 `LOCAL` 一致的阻塞码；模拟 `prepare` 中途 SSH 断联，验证经 `SessionWorktreeStore` 租约恢复后无孤儿目录泄漏。

### 切片 S3 验收标准

1. **突发并发自动分流测试：** 为同一逻辑池 Workspace 绑定 `local` + 2 台远端 SSH 节点（配置不同 `maxSessions` 与权重）；瞬间并发派发 6 个 `node=auto` 会话，验证会话按容量与权重均匀分布且任何节点均未超卖。
2. **排空与下线摘除测试：** 将节点 A 置为 `DRAINING`、模拟节点 B 探活失败（`OFFLINE`）；验证新 `auto` 会话只落入剩余健康节点且节点 A 存量会话正常跑完；所有节点均满载或离线时，验证明确返回 `503 compute_node_capacity_exhausted`。
3. **Mirror 新鲜度测试：** 向模拟上游裸仓推送新提交后在远端新建 `auto` worktree 会话，验证 `mirror-fetch` + `worktree-prepare` 检出最新提交。

## 7. 发布兼容与后续工作

- **向后兼容：** 既有使用静态 `qwen.managed-agent.runtime-broker.ssh.nodes[]` 的部署无需修改配置（自动标记为 `source = "static"`）；未启用远端节点的 `managed-local` 部署行为零变化。
- **核心算力池设计之外已交付的切片：**
  - **S4（WebShell UI）：** Daemon Status 中挂载算力节点管理卡片（列表、注册、探活、Drain/启用、移除，以及工作区池查询/绑定/解绑/选择），并补齐工作区注册刷新与可用状态展示；统一添加工作区弹窗对远端节点的支持与会话节点徽章留待后续工作。
  - **S5（控制面扩展）：** 本机多实例 Hosted Harness（`--managed-harness-workers N`），具备独立重启窗口。
- **剩余后续工作：**
  - MySQL 8 自举（PR #21277），以及按需经 `RuntimeProviderFactory` 扩展 `PULL_AGENT` 以覆盖 NAT/Windows/容器算力节点。
