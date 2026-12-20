# Managed Agent 个人 NAT Worker 设计（自建与多租统一架构）

[English](2026-12-19-managed-personal-nat-worker.md) | [简体中文](2026-12-19-managed-personal-nat-worker.zh-CN.md)

- **状态：** 提案中（尚未实现）
- **日期：** 2026-12-19
- **涉及范围：** `packages/managed-agent-server`（`contracts`、`control-plane`、`runtime-broker`、`persistence`、`adapters`、`server` 及新增 `runtime-personal`）、`packages/cli`、`packages/web-shell`

---

## 1. 问题背景与产品动机

目前 Managed Agent Server 将执行层拆分为两个角色，但两者都无法支持「位于 NAT 后的个人电脑自助注册为个人专属 Runtime Worker」这一场景：

1. **Runtime Worker 要求服务端主动入站连接或管理员静态配置。**
   `EmbeddedRuntimeBroker` 与 `HttpRuntimeTransport` 始终由控制面主动向 Worker 发起 HTTP(S) 请求。现有的五种内置 provisioner（`local-process`、`ssh-process`、`external-scratch`、`external-workspace`、`static`）要么在控制面本机起子进程，要么由服务端主动 SSH 连向管理员静态写死的节点（`runtime-broker.ssh.nodes`），要么调用外部 HTTP provider 并主动直连返回的 worker origin。系统缺少面向普通用户的动态 Worker 注册 API 和出站反向传输通道。
2. **Hosted Harness 拉取模式是全库多租户共享池。**
   `qwen serve --profile hosted-harness` 通过主动出站长轮询 `/internal/managed-harness-work/v1/poll` 工作（天然穿透 NAT），但它要求服务端全局共享的内部 `QWEN_MANAGED_AGENT_HARNESS_TOKEN`，认领全库任意租户的待执行 Session（`findClaimCandidates`），且本身不直接执行本地文件系统或 Shell 工具。
3. **`Client Files Relay` 仅覆盖浏览器临时文件读写。**
   `/api/agent/web-shell/v1/client-files/*` 与 `/acp` 的 `local-files` 桥接虽然能穿透 NAT 且按 `(tenantId, actorId, sessionId)` 隔离，但它绑定浏览器标签页生命周期、关页即断，并且有意只提供文件工具（不支持 Shell、Git、本地构建工具链、后台任务或终端）。

### 为什么这是触达 C 端的关键杠杆

原生支持 **个人 NAT Worker（Personal NAT Worker）** 能把 Managed Agent 从云端 B 端托管平台拓展为「云端大脑 + 本地手脚」的个人 Agent 中枢：

- **NAT 后零运维接入：** 用户在家庭宽带或公司内网的 Mac / Linux / Windows 机器上执行一条配对命令（或未来通过桌面托盘应用一键连接）即可接入云端——不需要公网 IP、端口映射、配置 SSH 入站或 VPN。
- **云端 7×24 在线上下文 + 本地真实算力与私有环境：** 会话历史、个人记忆、Channel（飞书/钉钉/Slack 等）、定时自动化与模型编排全部托管在云端，手机随时通过 Web Shell 访问；一旦需要改本地代码、跑本机构建或访问内网私有资源，就无缝路由到用户自己的电脑执行。
- **重塑 C 端单位经济模型：** 纯云端 Managed Agent 给 C 端免费或低价用户长期维护容器沙箱和持久磁盘的成本极高；个人 NAT Worker 将最昂贵的计算与存储卸载回用户自有硬件（BYO Compute / BYO Workspace），云端仅承担轻控制面与编排成本。
- **一套架构同时支持自建与多租：** 同一套客户端协议、核心代码与数据库 schema，既支持零额外中间件的单机自建（嵌入式 H2 或单机 MySQL），也支持水平扩展的云端多租户部署（共享 MySQL、可选 RocketMQ LITE 唤醒、可选 OSS/S3 直传，并与 `external-workspace` 云沙箱并存）。

---

## 2. 目标、非目标与部署形态矩阵

### 目标

1. **纯出站穿透 NAT：** 个人 Worker 仅向 Managed Agent 公网监听面发起出站 HTTPS（S3 可选升级 WSS）连接，本机不暴露任何入站端口。
2. **严格的个人归属隔离：** 每一个已注册设备节点、目录探测、Workspace 登记、指令下发与结果上传均绑定 `(tenantId, actorId, nodeId)` 复合边界。首期模型下，其他租户或同租户的其他 actor 均不可发现、不可登记、也不可向该个人设备派发任务。
3. **自建与多租统一内核：** 两种部署共享同一套线上传输协议、同一套 Flyway 增量 SQL 迁移（基于冻结的 `V1` 叠加 `V2`）与同一套安全不变量。除既有数据库（H2 或 MySQL）外，**不强制任何第三方中间件**。
4. **与既有后端一等共存：** `personal-worker` 既可作为唯一后端单独运行（极轻自建云端，零服务端沙箱），也可通过 `RoutingRuntimeProvisioner` 与 `local-process`、`external-workspace` 或 `ssh-process` 并存，让同一用户在 Web Shell 侧栏里自由切换云端沙箱 Workspace 与本机 Workspace。
5. **复用既有 Runtime Broker 安全不变量：** 沿用 `managed-context/1` 协议、attestation、generation fencing、词法/规范路径防逃逸（`O_NOFOLLOW`）、进程组清理、Hosted 工具审批以及未知执行 fail-closed 原则。
6. **面向 C 端的休眠/断网/重启体验：** 无感容忍短暂 Wi-Fi 切换，并在笔记本重启后提供可审计、由用户显式确认的自助恢复出口，避免把普通用户永久困在 `operator_required` / `recovery_blocked`。

### 非目标

- 不以每用户本地 LLM 编排器替代云端 Hosted Harness（模型路由、Session journal、记忆、Channel 与 Automation 仍留在云端控制面）。
- 首期不做单台个人 Worker 的多用户/团队共享（留待后续显式 ACL 扩展；首期严格单 actor 私有）。
- 不原地修改已冻结的 `V1__managed_schema.sql` 基线。
- 不在 S1 交付桌面托盘客户端壳或通用本地 MCP 代理（规划在 S3–S4）。

### 自建 vs 多租部署形态矩阵

| 维度                   | 统一内核契约                                                                                    | 自建部署（单机 / Docker / 轻量 ECS）                             | 云端多租部署（多副本 + 网关）                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------- |
| **Worker CLI 与协议**  | 同一 `qwen worker` CLI 与 `/v1/worker/v1/**` HTTPS/WSS 协议                                     | `qwen worker connect --server https://my.host`                   | `qwen worker connect --server https://cloud.host`                   |
| **管理面鉴权**         | Public / WebShell 路由绑定 `TenantContext(tenantId, actorId)`                                   | `signed` 或经反代保护的 `open` 模式（单用户即单 tenant/actor）   | 平台网关 HMAC 签名注入 `(tenantId, actorId)`                        |
| **Worker 数据面鉴权**  | `/v1/worker/v1/**` 独立 `WorkerTokenAuthFilter`（豁免 `SignatureAuthFilter`，同 `/acp` ticket） | 设备级最小权限 Bearer 令牌（绝不暴露内部 Harness/Broker 密钥）   | 同一设备级 Bearer 令牌；天然跨租户硬隔离与审计                      |
| **持久化与多副本状态** | 标准 JDBC 表，通过 Flyway `V2__managed_personal_worker.sql` 交付（兼容 H2 + MySQL）             | 嵌入式 H2 或单机 MySQL，**零 Redis / MQ 依赖**                   | 共享 MySQL，支持无状态多副本水平扩展                                |
| **指令唤醒**           | SQL 有界 TTL 队列表（`ma_personal_worker_request`）                                             | 同 JVM 进程内事件即时唤醒（亚毫秒，零 MQ）                       | SQL 轮询兜底 + 可选 `EventTransport`（RocketMQ LITE）跨副本即时唤醒 |
| **大工具输出回传**     | Worker 凭单次 scoped `publicationToken` 主动出站 HTTPS 上传                                     | 公网受限上传端点，直接落服务端 SQL/本地存储                      | 同一端点，或在启用对象存储时签发 OSS/S3 预签名直传 URL              |
| **后端共存能力**       | `RoutingRuntimeProvisioner` 按 `ma_storage.storage_kind` 分发                                   | 单独启用 `personal-worker`，或 `local-process + personal-worker` | `external-workspace + personal-worker`（云沙箱与本机目录并存）      |
| **配额与限流**         | 统一通过 `qwen.managed-agent.personal-worker.*` 配置                                            | 默认宽松（如每用户 16 台设备、较高队列余量）                     | 按平台策略收紧每租户/每用户配额、配对限流与 payload 上限            |

---

## 3. 总体架构与模块边界

```text
  Web Shell / 移动端 / Public API 客户端
                 │  (TenantContext + SignatureAuth / 平台网关)
                 ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ Managed Agent Server（1..N 个无状态副本）                            │
  │                                                                     │
  │  管理面 API (/v1/agents/personal-workers/**,                        │
  │              /api/agent/web-shell/v1/personal-workers/**)           │
  │        │                                                            │
  │  Control Plane (NodeService, WorkspaceService, RecoveryService)     │
  │        │                                                            │
  │  Embedded Runtime Broker                                            │
  │    ├─ RoutingRuntimeProvisioner                                     │
  │    │    ├─ local-process / external-workspace / ssh-process         │
  │    │    └─ personal-worker（runtime-personal 模块，SPI 插件）        │
  │    └─ OutboundRelayRuntimeTransport（实现 RuntimeTransport）         │
  │        │                                                            │
  │  SQL Relay 存储 (H2/MySQL) ◄──► 可选 EventTransport 跨副本唤醒       │
  │        ▲                                                            │
  │  Worker 出站接入面 (/v1/worker/v1/**, WorkerTokenAuthFilter)        │
  └────────┼────────────────────────────────────────────────────────────┘
           │  出站 HTTPS 长轮询 (S1) / WSS 多路复用 (S3)
           │  + 出站受限 Tool Publication 上传
  ═════════╪══════════════════ NAT / 企业防火墙 ═════════════════════════
           │
  ┌────────▼────────────────────────────────────────────────────────────┐
  │ 用户本机 (macOS / Linux / Windows)                                   │
  │  qwen worker start（个人 Worker 守护进程）                           │
  │    ├─ 本地硬策略守卫 (~/.qwen/personal-worker.json, 0600)            │
  │    │    • allowedRoots 目录白名单强制校验                            │
  │    │    • Shell 开关本地裁决                                        │
  │    ├─ 出站中继循环（poll、心跳、reply、断网重连）                     │
  │    └─ 本地受管 managed-context/1 Worker 子进程                       │
  │         （按 Workspace/Session 隔离 incarnation、lease、路径边界）   │
  └─────────────────────────────────────────────────────────────────────┘
```

### Maven 模块边界（对齐 `ModuleArchitectureTest` 与 `ClassSizeRatchetTest`）

严格遵循 `packages/managed-agent-server/README.md` 中的模块依赖矩阵，且 `persistence` 与 `runtime-broker` 中每个生产类保持 `< 800` 行：

| 模块                          | 改动内容                                                                                                                                                                                                                                                           | 保持的架构约束                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts`                   | 新增 `RuntimeProviderKinds.PERSONAL_WORKER = "personal-worker"`；定义 `PersonalWorkerAccess`、`PersonalWorkerRelayPort`、`PersonalWorkerNodeRecord`、`PersonalWorkerStorage` SPI 类型；在 `RuntimeProviderDependencies` 增加 `personalWorker()` 默认方法。         | 零 Spring、零 SQL。                                                                                                                   |
| `runtime-personal` _（新增）_ | 实现 `PersonalWorkerProviderFactory`（通过 `META-INF/services/com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory` 注册）、`PersonalWorkerRuntimeProvisioner` 与 `OutboundRelayRuntimeTransport`。                                                      | 仅依赖 `contracts`（及复用线编解码时的 `runtime-http`）；零 Spring、零 SQL；新模块 `target/` 同步加入 Git/ESLint/Prettier 忽略清单。  |
| `runtime-broker`              | 泛化 `RuntimeBackendSelection` 与 `RoutingRuntimeProvisioner`，使 `personal-worker` 既可作主 provisioner，也可作伴生后端与 `local-process`、`external-workspace` 或 `ssh-process` 并存路由。                                                                       | 零 Spring、零 SQL；拆分辅助类保证单类 `< 800` 行。                                                                                    |
| `control-plane`               | 新增 `PersonalWorkerNodeService`、`PersonalWorkerWorkspaceService`、`PersonalWorkerRelayService` 与 `PersonalWorkerRecoveryService`；扩展 `WorkspaceRuntimeResolver` 增加 `PERSONAL` 存储分支。                                                                    | 零 SQL；全部持久化经由 `contracts` 端口。                                                                                             |
| `persistence`                 | 新增 Flyway 增量迁移 `V2__managed_personal_worker.sql`（**不修改**冻结的 `V1__managed_schema.sql`）；新增拆分的 JDBC 仓库（`JdbcPersonalWorkerNodeStore`、`JdbcPersonalWorkerPairingStore`、`JdbcPersonalWorkerRelayStore`、`JdbcPersonalWorkerWorkspaceStore`）。 | 每类 `< 800` 行；同时兼容 H2 与 MySQL strict `sql_mode`。                                                                             |
| `adapters`                    | 可选的 RocketMQ LITE 唤醒发布/订阅适配，以及可选的 OSS 预签名上传 grant 生成器。                                                                                                                                                                                   | 仅 `adapters` 直接依赖 RocketMQ / OSS SDK。                                                                                           |
| `server`                      | 新增 `PersonalWorkerSettings`（在 `ManagedAgentProperties` 上标 `@NestedConfigurationProperty`）、`WorkerTokenAuthFilter`、Public/WebShell/Worker Controller、`EmbeddedRuntimeBroker` 装配，以及 `PublicSurface` / `TenantContextFilter` 豁免。                    | `server` 编译期不依赖 `runtime-personal` 实现类（作为可选运行期构件，默认打入独立 `server` 可执行包）。                               |
| `packages/cli`                | 新增 `qwen worker` 子命令族（`connect`、`start`、`status`、`logout`）、本地硬策略守卫、出站 poll/reply 循环及本地 `managed-context/1` 子进程监管器。                                                                                                               | 复用现有 `managed-context-worker` 路由面与 `managed-workspace-binding` 契约。                                                         |
| `packages/web-shell`          | 新增个人设备管理与配对确认 UI；扩展 Workspace 注册弹窗以并列展示在线个人设备与 SSH 节点；新增设备重启后的用户确认恢复交互。                                                                                                                                        | 通过 `npm run generate:managed-agent-api --workspace=packages/web-shell` 重新生成类型；守住 `managed-host` 产物零 daemon 依赖不变量。 |

---

## 4. 身份、配对与安全边界

### 4.1 两种接入入口，同一套设备凭证

两种入口最终产出完全一致的设备记录与设备令牌，使客户端在自建与多租场景下零差异：

1. **入口 A — 交互式 Device Flow（C 端与桌面默认）：**
   1. 本机执行 `qwen worker connect --server <url> [--name "MacBook Pro"]`。
   2. CLI 发起匿名 `POST /v1/worker/v1/pairing/start`，上报 `displayName`、`platform`、`clientVersion`、`protocolVersion`。
   3. 服务端创建短生命周期 `ma_personal_worker_pairing` 记录（`kind = 'DEVICE_CODE'`，默认 TTL `10m`），返回 `deviceCode`、8 位人工可读配对码 `userCode`（如 `ABCD-EFGH`）、`verificationPath`、`pollIntervalSeconds` 与 `expiresAt`。数据库仅保存 `deviceCode` 和 `userCode` 的 SHA-256 哈希。
   4. 已登录 `(tenantId, actorId)` 的用户在 Web Shell 中核对设备名与平台信息，点击确认调用 `POST /api/agent/web-shell/v1/personal-workers/pairings/approve`（或 Public API 等价端点），将记录从 `PENDING` 推进到 `APPROVED` 并写入 `tenant_id` 与 `actor_id`。
   5. CLI 携带 `deviceCode` 轮询 `POST /v1/worker/v1/pairing/poll`。一旦 `APPROVED`，服务端原子推进 `APPROVED -> CONSUMED`，现场生成设备 Bearer 令牌，将 `token_hash = sha256(token)` 写入 `ma_personal_worker_node`，并通过 TLS **一次性**返回明文令牌。配对表全程不保存任何设备令牌（既不存明文也不存密文）。
2. **入口 B — 预签发一次性 Enrollment Token（自建 / 无头 Linux / NAS）：**
   1. 已鉴权用户在 Web Shell 或 Public API 申请一次性注册令牌（`POST /v1/agents/personal-workers/enrollment-tokens`，默认 TTL `15m`，严格绑定当前 `(tenantId, actorId)`）。
   2. 服务端写入 `ma_personal_worker_pairing`（`kind = 'ENROLLMENT_TOKEN'`、`state = 'APPROVED'`、`device_code_hash` 存令牌 SHA-256）。
   3. 无头机器执行 `qwen worker connect --server <url> --token <tok>`（`POST /v1/worker/v1/enroll`），原子消费该令牌、创建 `ma_personal_worker_node` 并一次性换取正式设备凭证。

### 4.2 设备凭证模型与 Filter 隔离边界

- **格式：** `qw_wrk_<nodeId>.<32-byte-base64url-secret>`。
- **存储：** 服务端仅保存 `token_hash`（64 位 SHA-256 十六进制）和单调递增的 `token_generation`。明文令牌绝不写日志，也不出现在 `toString()` 中。
- **HTTP 过滤器边界：**
  - `PublicSurface.covers(path)` **不包含** `/v1/worker/v1/**`，且 `SignatureAuthFilter` 与 `TenantContextFilter` 显式豁免 `/v1/worker/v1/**`（沿用 `terminalUpgrade` 与 `acpTicketUpgrade` 的既有豁免模式）。
  - `/v1/worker/v1/**` **不在** `/internal/**` 下（挂载在公网监听面以便 NAT 内机器经标准 HTTPS 443 连接），并且绝不接受 `QWEN_MANAGED_AGENT_HARNESS_TOKEN` 或 `QWEN_MANAGED_RUNTIME_BROKER_TOKEN`。
  - 专属 `WorkerTokenAuthFilter` 对 `Authorization: Bearer` 令牌求哈希、加载 `ACTIVE` 节点行、做常量时间比对，并注入不可变的 `AuthenticatedWorkerNode(tenantId, actorId, nodeId, tokenGeneration)` 主体。Worker 无法伪造或覆盖 `X-Qwen-Tenant-Id` / `X-Qwen-Actor-Id`。
- **吊销与轮换：** 吊销设备会将 `state` 置为 `REVOKED` 并递增 `token_generation`。在途长轮询与后续请求立即 fail-closed 返回 `401 worker_token_revoked`；该节点上的活跃 Broker binding 在下一次调用时立即被拒，无需等心跳超时。令牌轮换通过显式轮换接口推进 `token_generation`。

### 4.3 本地硬安全底线（防御云端账号或服务端失陷）

即便云端账号被盗或云端配置被篡改，本地 Worker 仍以 `~/.qwen/personal-worker.json`（文件权限 `0600`，仅本地 CLI/用户可写）作为最高本地策略权威：

- `allowedRoots`：显式授权给云端访问的规范目录白名单。除非用户主动传入 `--allow-unsafe-root`，CLI 默认拒绝授权系统根目录（`/`、`C:\`、盘符根）或整个用户主目录。
- `allowShell`：布尔值（默认 `true`）；设为 `false` 时，Worker 仅声明文件能力并在本地硬拒绝任何 Shell 执行请求。
- `maxConcurrentExecutions` 与 `maxCommandTimeoutSeconds`：本地资源上限，约束云端下发任务的资源占用。
- 任何访问 `allowedRoots` 之外路径、符号链接逃逸或触发本地禁用能力的请求，均在本机 fail-closed 拒绝并返回确定性错误码 `local_policy_denied`。

### 4.4 归属隔离与防存在性泄露

- S1–S2 期间，挂载在个人 Worker 上的 Workspace（`storage_kind = 'PERSONAL'`）严格私有于注册它的 `(tenantId, actorId)`：
  - `WorkspaceRuntimeResolver` 同时校验 `node.tenantId == session.tenantId` 与 `node.actorId == session.ownerActorId`（并拒绝将个人 Worker 的 Workspace 授权共享给同租户其他 actor）。
  - 节点/Workspace 不存在、已吊销或归属不匹配统一折叠为单点 `404` 响应（`personal_worker_not_found` / `workspace_not_found`），不泄露跨租户或跨用户存在性。

---

## 5. 数据模型与 Flyway 迁移（`V2__managed_personal_worker.sql`）

**冻结 V1 铁律：** 不得修改 `V1__managed_schema.sql` 与 `ManagedSchema.FROZEN_V1_SHA256`。所有新增表全部落在增量迁移 `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V2__managed_personal_worker.sql`，遵守仓库 DDL 规范（无外键、`is_*` 布尔列用 `TINYINT UNSIGNED`、非负计数/版本与毫秒时间戳用 `BIGINT UNSIGNED`、`pk_`/`uk_`/`idx_` 约束命名、`InnoDB` + `utf8mb4_bin`、兼容 H2 与 MySQL strict `sql_mode`）。

### 5.1 复用 `ma_storage` 的注意事项

冻结 `V1` 中 `ma_storage.storage_kind` 为 `VARCHAR(16)`。个人 Worker Workspace 登记使用 `storage_kind = 'PERSONAL'`（8 字符，安全落在 16 字符限制内）。`registration_json` 记录已验证的存储身份：`{ "version": 1, "nodeId": "...", "actorId": "...", "canonicalRoot": "...", "platform": "...", "markerId": "..." }`，`physical_id` 对 `(tenantId, "PERSONAL", nodeId, canonicalRoot)` 取哈希，使同一台机器同一目录的重复登记继续受 `ma_storage_owner` 围栏保护。

### 5.2 `V2__managed_personal_worker.sql` 新增三张表

仅需三张核心表（用户自助恢复记录直接复用 `ma_operation` 与 `ma_runtime_binding.loss_evidence_json`，避免引入冗余第四张表）：

1. **`ma_personal_worker_node`** —— 已注册个人设备与在线状态
   - 业务键：`uk_ma_pw_node_business_key (tenant_id, node_id)`
   - 索引：`idx_ma_pw_node_owner (tenant_id, actor_id, state)`、`uk_ma_pw_node_token_hash (token_hash)`
   - 关键字段：
     - `tenant_id VARCHAR(36) NOT NULL`
     - `actor_id VARCHAR(36) NOT NULL`
     - `node_id VARCHAR(64) NOT NULL`
     - `display_name VARCHAR(256) NOT NULL`
     - `token_hash CHAR(64) NOT NULL`
     - `token_generation BIGINT UNSIGNED NOT NULL DEFAULT 1`
     - `state VARCHAR(16) NOT NULL`（`ACTIVE`、`REVOKED`）
     - `online_state VARCHAR(16) NOT NULL`（`ONLINE`、`OFFLINE`）
     - `connection_id VARCHAR(64)`（当前活跃 poll/stream 连接标识）
     - `agent_boot_id VARCHAR(64)`（本地 Worker 守护进程每次重启都会变化）
     - `host_boot_id VARCHAR(128)`（可用时上报的 OS 启动标识，用作重启证据）
     - `protocol_version INT UNSIGNED NOT NULL DEFAULT 1`
     - `client_version VARCHAR(64) NOT NULL`
     - `platform VARCHAR(32) NOT NULL`（`darwin`、`linux`、`win32`）
     - `capabilities_json LONGTEXT NOT NULL`
     - `allowed_roots_json LONGTEXT NOT NULL`（仅供 UI 展示与预检；本地配置文件仍为最终权威）
     - `connected_at BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `last_heartbeat_at BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `revoked_at BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `gmt_create BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `gmt_modified BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT`（`pk_ma_pw_node_id`）

2. **`ma_personal_worker_pairing`** —— 短生命周期配对会话与一次性注册令牌
   - 业务键：`uk_ma_pw_pairing_business_key (pairing_id)`
   - 索引：`uk_ma_pw_pairing_device_code (device_code_hash)`、`idx_ma_pw_pairing_user_code (state, user_code_hash)`、`idx_ma_pw_pairing_expiry (state, expires_at)`
   - 关键字段：
     - `pairing_id VARCHAR(64) NOT NULL`
     - `kind VARCHAR(24) NOT NULL`（`DEVICE_CODE`、`ENROLLMENT_TOKEN`）
     - `device_code_hash CHAR(64) NOT NULL`
     - `user_code_hash CHAR(64)`（`ENROLLMENT_TOKEN` 为 `NULL`）
     - `tenant_id VARCHAR(36)`（`DEVICE_CODE` 审批前为 `NULL`）
     - `actor_id VARCHAR(36)`（`DEVICE_CODE` 审批前为 `NULL`）
     - `display_name VARCHAR(256) NOT NULL`
     - `platform VARCHAR(32) NOT NULL`
     - `client_version VARCHAR(64) NOT NULL`
     - `protocol_version INT UNSIGNED NOT NULL DEFAULT 1`
     - `state VARCHAR(16) NOT NULL`（`PENDING`、`APPROVED`、`CONSUMED`、`DENIED`、`EXPIRED`）
     - `node_id VARCHAR(64)`（消费后回填）
     - `attempt_count INT UNSIGNED NOT NULL DEFAULT 0`
     - `expires_at BIGINT UNSIGNED NOT NULL`
     - `gmt_create BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `gmt_modified BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT`（`pk_ma_pw_pairing_id`）

3. **`ma_personal_worker_request`** —— 有界 TTL 反向指令中继队列表
   - 业务键：`uk_ma_pw_req_business_key (tenant_id, node_id, request_id)`
   - 索引：`idx_ma_pw_req_drain (tenant_id, node_id, state, id)`、`idx_ma_pw_req_expiry (state, expires_at)`
   - 关键字段：
     - `tenant_id VARCHAR(36) NOT NULL`
     - `node_id VARCHAR(64) NOT NULL`
     - `request_id VARCHAR(64) NOT NULL`
     - `binding_id VARCHAR(128)`（节点级控制调用如目录探测、存储登记时为 `NULL`）
     - `runtime_generation BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `kind VARCHAR(32) NOT NULL`（`RUNTIME_HTTP`、`PROVISION`、`OBSERVE`、`PROBE_DIR`、`REGISTER_STORAGE`）
     - `method VARCHAR(8) NOT NULL`
     - `path VARCHAR(2048) NOT NULL`
     - `headers_json LONGTEXT NOT NULL`（承载非敏感请求头；敏感 lease 凭据不落明文，见 §6.1）
     - `body_ciphertext LONGTEXT`（使用既有 Runtime Broker 凭据加密密钥加密，确保 `PROVISION` / `RUNTIME_HTTP` 中的 boot token 与 lease token 不落 SQL 明文）
     - `credential_key_id VARBINARY(2048)`
     - `state VARCHAR(16) NOT NULL`（`QUEUED`、`CLAIMED`、`ANSWERED`、`FAILED`、`EXPIRED`）
     - `claimed_connection_id VARCHAR(64)`
     - `response_status INT UNSIGNED`
     - `response_headers_json LONGTEXT`
     - `response_body LONGTEXT`
     - `error_code VARCHAR(128)`
     - `expires_at BIGINT UNSIGNED NOT NULL`
     - `gmt_create BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `gmt_modified BIGINT UNSIGNED NOT NULL DEFAULT 0`
     - `id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT`（`pk_ma_pw_req_id`）

### 5.3 必须同步的 Schema 门禁登记点

落地 `V2__managed_personal_worker.sql` 时，必须同批同步以下门禁登记：

- `ManagedSchemaContract`（登记 `V2` 表清单与目标版本）
- `ManagedSchemaTest.BUSINESS_KEYS`
- `ManagedSchemaTimeContractTest.TIMESTAMPS`
- `ManagedLocalH2MigrationTest`（验证 H2 从冻结 `V1` 到 `V2` 的升级连续性）
- `RuntimeBrokerFlywaySchemaTest` 与 `ManagedSchemaIncrementalDdlTest`

---

## 6. 反向传输、多副本路由与大输出回传

### 6.1 统一反向中继（`OutboundRelayRuntimeTransport`）

所有 Broker 到 Worker 的操作——目录探测、存储登记、拉起/收养本地 `managed-context/1` worker 子进程、attestation、`acquire`、`installContext`、`executeV4`、`statusV4`、`cancelV4`、`acknowledgeV4` 与 `release`——全部走同一套请求/应答中继契约：

1. **入队（任意服务端副本）：**
   - Broker 校验节点状态（`ACTIVE`、`ONLINE`、心跳未过期），在节点队列深度上限（`max-queue-depth`，默认 `64`）内原子写入 `ma_personal_worker_request`。
   - 含敏感令牌的请求载荷（携带 lease token 的 boot 文档、Runtime lease 鉴权头）使用现有 Runtime Broker 加密密钥落入 `body_ciphertext` + `credential_key_id`，仅在向已认证归属设备投递时解密。
   - 唤醒机制：
     - **同进程快路径：** 立即唤醒本 JVM 内等待 `(tenantId, nodeId)` 的长轮询连接；
     - **可选多副本唤醒：** 当 `qwen.managed-agent.event-transport.enabled=true` 时，向分片 RocketMQ LITE topic 发送一条轻量 `{tenantId, nodeId}` 唤醒通知，持有该设备长轮询的副本立即唤醒；未开启 `event-transport`（自建或纯 MySQL 多副本）时，轮询协程按有界间隔（默认 `100ms`）扫描 SQL 兜底。
2. **HTTPS 长轮询（S1 基线——穿透各类企业 HTTP 代理与常规反代）：**
   - 本地 Worker 发起 `POST /v1/worker/v1/poll`，携带 `{ connectionId, agentBootId, hostBootId, maxItems, waitMillis, capabilities, allowedRoots, liveRuntimeIds }`。
   - 服务端刷新 `last_heartbeat_at`、标记 `online_state = 'ONLINE'`、绑定 `connection_id`（围栏淘汰旧连接），并最多挂起 `25s` 直到原子将 `1..maxItems` 条请求从 `QUEUED` 推进为 `CLAIMED`（绑定 `claimed_connection_id`）。
   - 若 Worker 领到请求后在回复前断连，已认领请求在截止时间过期或由 Broker 归类为 `UNKNOWN`（对有副作用工具绝不静默重发第二次执行；幂等的 `OBSERVE`/`ATTEST`/`STATUS` 仍按 Broker 现有语义重试）。
3. **应答回传：**
   - 本地 Worker 将指令投递给本机受管的 `managed-context/1` 子进程（或本地节点处理器处理 `PROBE_DIR` / `REGISTER_STORAGE` / `PROVISION` / `OBSERVE`），完成后调用 `POST /v1/worker/v1/requests/{requestId}:reply` 回传 `{ connectionId, status, headers, body }`。
   - 服务端校验 `tenantId + nodeId + claimed_connection_id` 后标记 `ANSWERED`，唤醒等待中的 Broker 协程（同进程快路径或共享短周期 waiter-poller，沿用 `ClientFilesRelayService` 模式）。
   - Broker 照常执行响应校验、`X-Qwen-Managed-Runtime-Incarnation` 核验、attestation 摘要验证及响应大小上限检查（控制帧默认 `60 KiB`，常规工具响应可配至 `1 MiB`，更大输出走 Tool Publication）。
4. **WSS 多路复用升级（S3 增强）：**
   - `GET /v1/worker/v1/stream`（WebSocket 升级，携带 `Sec-WebSocket-Protocol: qwen-ws` 与标准 `Authorization: Bearer` 头，CLI 原生支持无需浏览器 ticket 绕行）承载相同的请求/应答信封以降低延迟，并复用同一条长连接承载 `TerminalRelayHandler` 的双向 PTY 字节流。
   - 若用户所处网络代理拦截 WebSocket，CLI 自动回退到 HTTPS 长轮询，并在能力集中隐藏 `terminal/1`。

### 6.2 协议与能力协商

不同于 `ssh-process` 要求精确匹配 `qwenVersion`，C 端客户端必然存在异步升级：

- Worker 上线与心跳上报：`protocolVersion`（整数，起始为 `1`）、`clientVersion`（semver）、`platform` 与 `capabilities`（如 `files/1`、`fg-shell/1`、`bg-shell/1`、`terminal/1`）。
- 服务端强制检查可配置的 `min-protocol-version`（默认 `1`）与可选的 `min-client-version` 安全底线；低于底线时 `/v1/worker/v1/poll` 返回 `426 upgrade_required` 并附带最低要求版本。
- 在兼容区间内，服务端求客户端能力、服务端开关与本地策略（`allowShell`）的交集，推导对应 `capabilityDigest`；当 `clientVersion < recommendedClientVersion` 时，在 Web Shell 呈现非阻断升级提示。

### 6.3 公网受限 Tool Publication（兼容自建与多租）

现有 `ToolPublicationController` 挂载在内部监听面的 `/internal/managed-tool-publications/v1/**`。个人 NAT Worker 无法访问 `/internal/**`，也没有 SSH `-R` 反向隧道：

- 在 Worker 出站接入面新增 `/v1/worker/v1/publications/{publicationId}/segments/{streamId}/{ordinal}`、`/v1/worker/v1/publications/{publicationId}/resources/{kind}/{slot}` 与 `/v1/worker/v1/publications/{publicationId}:finish`。
- 准入同时要求合法的 `AuthenticatedWorkerNode` 主体，以及与该 `(tenantId, sessionId, bindingId, nodeId)` grant 严格匹配的单次执行 `X-Qwen-Tool-Publication-Token` + `X-Qwen-Tool-Publication-Operation`。
- **自建（无 OSS）：** 分段与资源直接经 `ToolPublicationDataStore` 落入 SQL/本地存储。
- **多租（启用 OSS/S3）：** 签发 grant 时可附带对象存储预签名直传 URL，让大输出/大工件绕过控制面带宽，`:finish` 仍做摘要一致性校验后再提交。

---

## 7. Runtime Broker 集成与后端共存

### 7.1 扩展 `RuntimeBackendSelection`

当前 `RuntimeBackendSelection.from(settings)` 仅允许单个主 provisioner 或 `local-process + ssh-process` 组合。本设计将其扩展为：

- 允许直接配置 `qwen.managed-agent.runtime-broker.provisioner=personal-worker` 独立运行（适合极轻自建部署，云端零沙箱）。
- 同时允许通过 `qwen.managed-agent.personal-worker.enabled=true` 将 `RuntimeProviderKinds.PERSONAL_WORKER` 作为伴生后端，与**任意**兼容主 provisioner（`local-process`、`external-workspace` 或 `ssh-process`）共存。
- `RoutingRuntimeProvisioner` 按存储类型路由：
  - `ma_storage.storage_kind == 'PERSONAL'` → `personal-worker`
  - `ma_storage.storage_kind == 'SSH'` → `ssh-process`
  - 其他 → 主 provisioner（`local-process` / `external-workspace`）
- `EmbeddedRuntimeBroker` 装配组合 `RuntimeTransport` 分发器：仅 `personal-worker` 的 binding 走 `OutboundRelayRuntimeTransport`，其余既有后端继续原样走 `HttpRuntimeTransport`，互不干扰。

### 7.2 本地 Worker 守护架构（`packages/cli`）

用户本机通过 `qwen worker start` 运行轻量的 **Personal Worker Agent** 监管进程：

- 加载 `~/.qwen/personal-worker.json`（设备凭证 + `allowedRoots` + `allowShell`），保留稳定 `nodeId`，并在每次守护进程启动时生成全新 `agentBootId`。
- 维护出站 poll/stream 循环，带指数退避与抖动（检测到 OS 网络变化或系统唤醒时立即重连）。
- 针对每个已分配的 `(workspaceId, bindingId, runtimeGeneration)`，在本机回环地址孵化并监管本地 `managed-context/1` worker 子进程（完整复用与 `local-process` / `ssh-process` 一致的 `managed-context-worker` 路由面、boot-v2 attestation、目录防逃逸和进程组回收）。
- 短暂断网期间保持本地子进程存活：笔记本切换 Wi-Fi 时本地子进程并未退出，其 `runtimeInstanceId` 与 `runtimeIncarnation` 保持不变，重连后可被 Broker 直接重新验证接管。

---

## 8. C 端生命周期：休眠、断网与用户自助恢复状态机

个人笔记本会频繁合盖休眠、切 Wi-Fi 与重启。状态机在守住 Managed Agent 核心安全底线（**绝不静默重放未知结果的有副作用命令**）的前提下，消除运维级死胡同：

| 场景                                                               | 控制面状态                                                                                                                                                                                                                            | 行为与用户体验                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **正常在线**                                                       | `node.online_state = ONLINE`，`binding = READY`                                                                                                                                                                                       | 工具经反向通道执行；Hosted 审批体验与云端 Workspace 一致。                                                                                                                                                                                                                                                                                                                                                                                     |
| **短断网 / 切 Wi-Fi（未超过 `offline-grace-period`，默认 `45s`）** | 宽限期内节点保持 `ONLINE`；在途工具调用可能超时进入 `UNKNOWN`                                                                                                                                                                         | 本地子进程保持原 `incarnation` 存活。长轮询恢复后 Broker 重新 `attest` 原 `incarnation` 并拉取终态回执（`statusV4`），**无感续跑，无需人工介入**。                                                                                                                                                                                                                                                                                             |
| **笔记本休眠 / 离线（超过 `offline-grace-period`）**               | 定时扫描将 `node.online_state` 置为 `OFFLINE`                                                                                                                                                                                         | 会话历史、纯文本问答、记忆均不受影响。触发本地工具调用时快速失败返回 `503 personal_worker_offline`（携带 `nodeId`、`displayName`、`lastSeenAt`）；Web Shell 展示设备离线提示与重连状态。                                                                                                                                                                                                                                                       |
| **设备重启或守护进程退出（原 `incarnation` 消失，且无未决执行）**  | `agent_boot_id` 变化；`OBSERVE` 结合 `liveRuntimeIds` 证明原进程不存在                                                                                                                                                                | 若上一 binding 上没有任何 `UNKNOWN` 执行，Broker 自动记录确定性 `loss_evidence_json`（`agent_boot_changed_idle`），下一次回合自动分配新 generation，用户无感恢复。                                                                                                                                                                                                                                                                             |
| **设备在有副作用工具执行期间重启（留存 `UNKNOWN` 执行）**          | binding 进入 `RECOVERY_BLOCKED`；`SessionRecovery` 投影出 `state = "user_action_required"`、`reasonCode = "personal_worker_restarted_during_execution"`，携带 `actions.confirmPersonalWorkerReattach = true` 与中断前最后一条工具摘要 | Broker **不会**自动重放。Web Shell 向设备拥有者展示明确提示：「你的设备 "MacBook Pro" 在执行 `run_shell_command (npm test)` 时重启。请确认放弃旧进程并重新连接到本机继续。」用户点击确认调用 `confirm-personal-worker-reattach`，服务端写入可审计的 `ma_operation` 与 `loss_evidence_json`（`user_confirmed_device_restart`、`actorId`、`newAgentBootId`、`hostBootId`），将旧 binding 标记为 `LOST`，下一回合即可拉起新 generation 继续工作。 |

---

## 9. API 契约、`SurfaceRegistry` 与配置项设计

### 9.1 拟新增路由

所有路由在对应实施切片落地时，必须同步登记至 `SurfaceRegistry`、`managed-surface.txt`、`SurfaceAdmissionAcceptanceTest`、`managed-agent-public-api.openapi.json` 及 `capability-parity` 夹具。

#### 管理面 —— Public（`/v1/agents/personal-workers/**`）与 WebShell（`/api/agent/web-shell/v1/personal-workers/**`）

| 操作                     | Public 路由                                                                      | WebShell 路由                                                                     | Rule Class                       |
| ------------------------ | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------- |
| 查询本人设备列表         | `GET /v1/agents/personal-workers`                                                | `POST /api/agent/web-shell/v1/personal-workers/list`                              | `PERSONAL_WORKER_OWNER`          |
| 查询 / 重命名 / 吊销设备 | `GET/PATCH/DELETE /v1/agents/personal-workers/{nodeId}`                          | `POST /api/agent/web-shell/v1/personal-workers/{get,update,revoke}`               | `PERSONAL_WORKER_OWNER`          |
| 批准 / 拒绝设备配对      | `POST /v1/agents/personal-workers/pairings/{approve,deny}`                       | `POST /api/agent/web-shell/v1/personal-workers/pairings/{approve,deny}`           | `PERSONAL_WORKER_OWNER`          |
| 生成一次性注册令牌       | `POST /v1/agents/personal-workers/enrollment-tokens`                             | `POST /api/agent/web-shell/v1/personal-workers/enrollment-tokens/create`          | `PERSONAL_WORKER_OWNER`          |
| 探测个人设备目录         | `POST /v1/agents/personal-workers/{nodeId}/check-directory`                      | `POST /api/agent/web-shell/v1/personal-workers/check-directory`                   | `PERSONAL_WORKER_OWNER`          |
| 登记本地目录为 Workspace | `POST /v1/agents/personal-workers/{nodeId}/workspaces`                           | `POST /api/agent/web-shell/v1/personal-workers/workspaces/register`               | `PERSONAL_WORKER_OWNER`          |
| 查询目录登记操作状态     | `GET /v1/agents/personal-workers/workspace-operations/{opId}`                    | `POST /api/agent/web-shell/v1/personal-workers/workspace-operations/get`          | `PERSONAL_WORKER_OWNER`          |
| 确认设备重启后重新附着   | `POST /v1/agents/sessions/{sessionId}/recovery:confirm-personal-worker-reattach` | `POST /api/agent/web-shell/v1/sessions/recovery/confirm-personal-worker-reattach` | `PERSONAL_WORKER_RECOVERY_OWNER` |

#### Worker 出站接入面（`/v1/worker/v1/**`，`Surface.WORKER`）

| 路由                                                  | 鉴权 / Rule Class                                | 用途                                         |
| ----------------------------------------------------- | ------------------------------------------------ | -------------------------------------------- |
| `POST /v1/worker/v1/pairing/start`                    | `WORKER_PAIRING_ANONYMOUS`（按 IP 限流）         | 发起 Device Flow 配对                        |
| `POST /v1/worker/v1/pairing/poll`                     | `WORKER_PAIRING_DEVICE_CODE`（限流）             | 轮询审批状态并一次性换取设备凭证             |
| `POST /v1/worker/v1/enroll`                           | `WORKER_ENROLLMENT_TOKEN`                        | 凭预签发一次性注册令牌换取设备凭证           |
| `POST /v1/worker/v1/poll`                             | `WORKER_DEVICE`                                  | 上报心跳并长轮询认领待执行控制/工具请求      |
| `POST /v1/worker/v1/requests/{requestId}:reply`       | `WORKER_DEVICE`                                  | 按 `connectionId` 围栏回传执行响应           |
| `POST /v1/worker/v1/token:rotate`                     | `WORKER_DEVICE`                                  | 显式轮换设备凭证并推进 `token_generation`    |
| `POST /v1/worker/v1/publications/{publicationId}/...` | `WORKER_DEVICE` + 单次 scoped `publicationToken` | 公网受限大工具输出上传（S2）                 |
| `GET /v1/worker/v1/stream`                            | `WORKER_DEVICE`（WS 升级）                       | 低延迟多路复用 RPC + Web 终端 PTY 中继（S3） |

### 9.2 配置项（`qwen.managed-agent.personal-worker.*`）

默认全部安全关闭（`enabled=false`），对现有部署零行为影响。所有新增配置项须同步更新 `packages/managed-agent-server/configuration-descriptions.json` 并运行 `node scripts/generate-managed-agent-configuration-reference.mjs` 刷新中英文配置参考文档。

| 配置键                           | 默认值（自建友好）    | 多租推荐值                  | 含义                                                      |
| -------------------------------- | --------------------- | --------------------------- | --------------------------------------------------------- |
| `enabled`                        | `false`               | `true`                      | 开启个人 NAT Worker 路由、超时清理及伴生 provisioner 路由 |
| `max-nodes-per-actor`            | `16`                  | `5`                         | 单个 `(tenantId, actorId)` 可持有的 `ACTIVE` 设备上限     |
| `max-nodes-per-tenant`           | `0` _（不限）_        | 按套餐配额                  | 租户级设备总数硬上限                                      |
| `pairing-ttl`                    | `10m`                 | `5m`                        | Device Flow 配对码有效期                                  |
| `enrollment-token-ttl`           | `15m`                 | `10m`                       | 预签发一次性注册令牌有效期                                |
| `poll-hold-timeout`              | `25s`                 | `25s`                       | 单次长轮询最大挂起时长                                    |
| `offline-grace-period`           | `45s`                 | `45s`                       | 心跳静默多久后标记节点 `OFFLINE`                          |
| `max-queue-depth-per-node`       | `64`                  | `32`                        | 单设备在途指令队列上限                                    |
| `request-ttl`                    | `120s`                | `120s`                      | 排队中继指令过期上限                                      |
| `max-payload-bytes`              | `1048576` _（1 MiB）_ | `262144` _（256 KiB）_      | 内联请求/响应体字节上限（超出走 Tool Publication）        |
| `min-protocol-version`           | `1`                   | `1`                         | 服务端接受的最低 Worker 协议版本                          |
| `min-client-version`             | `""`                  | 指定 semver 下限            | 可选的最低 CLI 版本安全底线                               |
| `allow-anonymous-device-pairing` | `true`                | `true` _（配网关 IP 限流）_ | 是否开放匿名 `pairing/start`；运维可关闭以仅允许入口 B    |

---

## 10. 分阶段实施切片（S1–S4）

### S1 —— 核心配对、反向中继与文件 + 前台 Shell MVP

- **服务端（`contracts`、`runtime-personal`、`runtime-broker`、`control-plane`、`persistence`、`server`）：**
  - Flyway `V2__managed_personal_worker.sql` 与拆分 JDBC 仓库；
  - Device Flow 与 Enrollment Token 双入口配对 + `WorkerTokenAuthFilter` + 设备查询/重命名/吊销；
  - `OutboundRelayRuntimeTransport`（HTTPS 长轮询 + SQL 队列 + 同进程快路径唤醒）；
  - `RuntimeBackendSelection` 伴生共存（支持独立 `personal-worker`，以及与 `local-process`、`external-workspace` 并存）；
  - 个人设备目录探测与幂等 Workspace 登记（`storage_kind = 'PERSONAL'`）；
  - 打通 `managed-context/1` 文件工具 + 前台 Shell + Hosted 审批全链路。
- **CLI（`packages/cli`）：**
  - `qwen worker connect`、`qwen worker start`、`qwen worker status`、`qwen worker logout`；
  - 本地硬策略守卫（`~/.qwen/personal-worker.json` 强制校验 `allowedRoots` 与 `allowShell`）；
  - 本地 `managed-context/1` 子进程监管与回收。
- **Web Shell（`packages/web-shell`）：**
  - 设备配对确认弹窗与个人设备管理列表（在线/离线状态、一键吊销）；
  - 扩展 Workspace 注册弹窗，与 SSH 节点并列支持个人设备目录登记。

### S2 —— C 端韧性、协议协商与公网/OSS 大输出回传

- 短暂切网/断连自动重连并无感 `attest` 存活的本地 `incarnation`。
- 区分空闲重启（自动重建）与执行中重启（`user_action_required` + 显式 `confirm-personal-worker-reattach` 审计恢复）。
- 协议与能力协商（`min-protocol-version`、`min-client-version`、非阻断升级提示条）。
- 公网受限 Tool Publication（`/v1/worker/v1/publications/**`）及多租可选 OSS/S3 预签名直传。
- 在 `adapters` 接入可选 RocketMQ LITE 跨副本唤醒。

### S3 —— 完整开发工作台能力（WSS 多路复用、后台 Shell、Web 终端）

- `GET /v1/worker/v1/stream` WSS 多路复用传输，遇代理拦截自动回退 HTTPS 长轮询。
- 基于反向通道支持后台 Shell 与 Monitor。
- 打通 Web 终端 PTY 中继（`TerminalRelayHandler` 桥接至 Worker WSS 流；单副本进程内直转，多副本支持粘性/可选中继网关路由）。
- Web Shell 多设备切换与设备能力状态展示。

### S4 —— C 端产品壳与本地生态

- 轻量菜单栏/系统托盘常驻伴侣应用（登录配对、可视化目录白名单勾选、实时查看云端正在执行的动作、一键急停断网）。
- 经同一安全边界按需暴露本机 MCP Server。
- Windows 原生进程组隔离（Job Objects）及无需预装 Node.js 22 的独立单文件客户端分发。

---

## 11. 验证计划与验收标准

### 自动化验证矩阵

1. **架构与静态门禁（`packages/managed-agent-server`）：**
   - `ModuleArchitectureTest`（验证 `runtime-personal` 零 Spring/SQL 依赖，且 `server` 编译期不耦合后端实现）；
   - `ClassSizeRatchetTest`（`persistence` 与 `runtime-broker` 新增生产类全部 `< 800` 行）；
   - `mvn checkstyle:check checkstyle:check@runtime-broker-checkstyle` 与 `mvn compile spotbugs:check`。
2. **Schema 与迁移连续性：**
   - `ManagedSchemaTest`、`ManagedSchemaTimeContractTest`、`RuntimeBrokerFlywaySchemaTest`、`ManagedSchemaIncrementalDdlTest`、`ManagedLocalH2MigrationTest`（证明在不改动冻结 `V1` 的前提下，H2 与 MySQL 均可从 `V1` 平滑升级至 `V2`）。
3. **API 与 Surface 准入契约：**
   - `SurfaceRegistryGateTest`、`SurfaceAdmissionAcceptanceTest`、`ManagedAgentApiContractTest`；
   - 跨租户与跨 actor 负向准入测试，验证节点、目录探测、Workspace 登记与恢复操作一律返回 404 不泄露存在性；
   - `node scripts/generate-managed-agent-configuration-reference.mjs --check` 与 `npm run test:scripts:unit`。
4. **真实 MySQL 8.4 集成测试（`-Pmysql-integration`）：**
   - 共享同一 MySQL 的双副本并发入队/认领/应答竞态；
   - 令牌吊销对在途长轮询与迟到回复的即时围栏；
   - 队列深度上限拒绝与 TTL 过期清理；
   - `external-workspace + personal-worker` 并存路由验证。
5. **真实进程 NAT 与故障门禁（Real-Process Fault Gates）：**
   - 使用打包产物 `dist/cli.js`（`qwen worker start`）以纯出站方式（断言无任何服务端可达的入站监听端口）接入真实 Spring Boot `managed-agent-server` + Hosted Harness；
   - 测试夹具注入越界路径与符号链接逃逸请求，验证本机硬策略返回 `local_policy_denied`；
   - 注入网络中断并重连，验证本地子进程原 `incarnation` 无感重新验证续跑；
   - 注入工具执行中模拟电脑重启：验证 fail-closed 投影出 `user_action_required`、零自动重放，且经 `confirm-personal-worker-reattach` 显式确认后成功恢复。
6. **CLI 与 Web Shell 验证：**
   - `packages/cli` 单元测试覆盖 `qwen worker` 本地策略守卫、凭据文件 `0600` 权限与重连退避；
   - 重新生成 `packages/web-shell` OpenAPI 客户端类型、补齐单测，并验证 `managed-host` 产物零 daemon 依赖。

### S1 验收出口标准

- 自建单机服务（H2 或 MySQL，零 MQ/OSS/Redis）与双副本 MySQL 多租部署，均使用同一份 `qwen worker` 产物在 NAT 后端到端跑通。
- 用户完成本机配对、登记本地目录为 Workspace，并在 Web Shell 中成功执行文件读写编辑与经过 Hosted 审批的前台 Shell 命令；同租户其他用户对这些节点和 Workspace 完全不可见且无法调用。
- `personal-worker` 与 `external-workspace` 或 `local-process` 并存启用时不回归任何既有后端用例；`enabled=false` 时全部既有路由与行为零变化。

---

## 12. 风险与待拍板问题

### 关键风险与缓解

- **设备令牌泄露风险：** 通过本地 `0600` 文件权限（S4 接入系统钥匙串）、服务端仅存哈希、单设备最小作用域、Web Shell 一键吊销以及本机 `allowedRoots` / `allowShell` 硬底线纵深防御。
- **大规模多租场景下 SQL 队列表写放大：** 通过单节点队列深度上限（`max-queue-depth-per-node`）、已结算记录积极 TTL 清理、可选 RocketMQ LITE 唤醒（消除空闲 SQL 轮询）缓解；同时依托 `PersonalWorkerRelayPort` 边界，S3+ 可在不改动 Worker 线上语义的前提下无缝挂载独立无状态 Relay Gateway。
- **企业 HTTP 代理切断长连接：** 将 `poll-hold-timeout` 设为 `25s`（远低于常见 60s 代理空闲超时），超时返回空批次 HTTP 200；S3 的 WSS 通道在受阻时自动回退 HTTPS 长轮询。
- **Windows 执行语义差异：** POSIX 进程组（`-pgid`）与 `O_NOFOLLOW` 在 Windows 上表现不同；S1 优先覆盖 macOS 与 Linux，Windows Job Object 隔离默认安排在 S4（视优先级可前移）。

### 待拍板问题

1. **Windows 优先级：** 是否需要将 Windows 支持（文件 + Job Object Shell 隔离）前移至 S2，还是在 macOS/Linux 稳定后于 S4 补齐？
2. **多副本 Web 终端路由（S3）：** S3 的 PTY WSS 字节流中继是优先走独立轻量 Relay Gateway（同时承接浏览器与 Worker 两条 WS），还是先做服务端副本间内网转发？
3. **C 端客户端分发形态：** S4 是否提供不依赖预装 Node.js 22 的独立打包二进制 `qwen-worker`，还是直接随桌面伴侣应用一起分发？
4. **自建小团队共享需求：** S1–S3 严格限定单 actor 私有是否足够，还是自建小团队希望更早支持显式多 actor 节点授权白名单？
