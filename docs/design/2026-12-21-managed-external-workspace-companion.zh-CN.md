# Managed 外部工作区伴生底座设计

[English](2026-12-21-managed-external-workspace-companion.md) | [简体中文](2026-12-21-managed-external-workspace-companion.zh-CN.md)

状态：已实现（进程外 Worker 网关架构 Step 1）
日期：2026-12-21

## 问题陈述

进程外运行时网关——例如个人 NAT Worker 网关或远端 SSH 节点网关——应严格通过既有的 `external-workspace`（`ExternalRuntimeClient`）SPI 接入 `packages/managed-agent-server`，而不是把公网设备配对、出站 WebSocket 多路复用、SQL 反向中继队列或公网鉴权豁免塞进 Java 核心。

在本次改动之前，`external-workspace` 存在 4 处窄缺口，导致其无法直接作为统一的零 DDL 通用底座：

1. **排他主后端假设**：`RuntimeBackendSelection`、`EmbeddedRuntimeBroker` 与 `ExternalRuntimeProviderFactory` 默认假定 `external-workspace` 是唯一主后端，无法作为伴生后端与 `local-process` 或 `ssh-process` 共存。
2. **缺少单 Actor 私有工作区隔离**：已注册的 `EXTERNAL` 存储记录在 `ma_storage.registration_json` 中没有可选的单归属者约束，无法防止同租户越权或带外授权读取。
3. **缺少交互式 WebSocket Web 终端准入**：`WorkspaceTerminalRelayService` 仅对本地 `TERMINAL_CAPABILITY_DIGEST` 放行交互终端，没有面向具备 Shell 能力的 `external-workspace` binding 的独立 opt-in 开关。
4. **缺少双重门禁的归属者确认丢失恢复**：既有 `ExternalWorkspaceRecoveryService` 为运维专属、仅支持 MySQL，且面向活体原外部 Worker 重挂；对于用户个人设备重启后原 Worker 进程丢失的场景，缺少归属者发起的受控恢复路径。

## 目标与范围边界

### 目标

- 守薄 `managed-agent-server` 核心：**零新表、零 Flyway DDL 迁移、零 `runtime-http` Provider 污染，且不修改 `server-local/pom.xml` 与 `ManagedLocalConfiguration`**。
- 支持 `external-workspace` 以 opt-in 伴生模式与 `local-process` 或 `ssh-process` 共存，并严格保持 fail-closed 路由（`EXTERNAL` 与 `EPHEMERAL` 存储绝不回退至 `local-process`）。
- 在 `ma_storage.registration_json` 中通过可选 `privateOwnerActorId` 强制单 Actor 私有外部工作区隔离，非归属者访问统一折叠为 `404`。
- 新增独立开关 `external-web-terminal`（默认 `false`），允许具备 Shell 能力的 `external-workspace` binding 通过标准 WebSocket 接入 Web 终端，并保持严格 origin 校验与禁止重定向。
- 新增独立于 `ExternalWorkspaceRecoveryService` 的双重门禁归属者确认恢复接口（`confirm-reattach`），先原子将 `READY` 围栏为 `RECOVERY_BLOCKED` 再检查活跃/未落定执行，持久化 `loss_evidence_json` + `stop_evidence_json` 及 `ma_operation` 审计记录，同时兼容 H2 与 MySQL 8.4。

### 非目标

- 进程外 NAT Worker 网关（`packages/worker-gateway`）、Device Flow 配对、设备令牌生命周期以及 CLI / Web Shell 接入（在 Step 2 独立交付）。
- 修改 `ExternalWorkspaceRecoveryService` 或普通企业 `external-workspace` 的既有恢复策略。

## 方案设计与关键决策

### 1. 单 Actor 私有外部工作区隔离（零 DDL）

- `ExternalStorageRegistration.StorageAlias` 与 `ExternalStorageRegistry.RegisteredExternalStorage` 在 `ma_storage.registration_json` 中新增两个可选字段：
  - `privateOwnerActorId`（可选字符串，经 `ManagedWorkspaceRegistry.actorKey` 校验）
  - `ownerSelfRecovery`（可选布尔值，默认 `false`；仅允许在 `privateOwnerActorId` 存在时设为 `true`）
- `ExternalStorageRegistry.decodeRegistration` 保持严格键集与类型校验；不包含这两个字段的存量记录解码行为与幂等摘要保持完全一致。
- **写侧**：`ExternalWorkspaceMaterializationStore.materialize` 拒绝为非 `privateOwnerActorId` 的 `ownerActorId` 物化私有外部工作区（返回 `409 external_workspace_conflict`）。
- **读、解析、执行、终端与恢复侧**：`ExternalPrivateWorkspaceGuard` 在 `JdbcManagedWorkspaceRegistry`（`accessOf`、`listReadable`、`findReadable`、`resolve`）与 `WorkspaceAttachmentAuthorizer` 统一校验 `privateOwnerActorId`；会话列表、标题/内容搜索、定时任务列表与租户级模型健康统计等原生 SQL 查询通过 `ExternalPrivateWorkspaceGuard.notHiddenClause` 排除非本人的私有外部工作区，不匹配一律 fail-closed 为 `WorkspaceAccess.NONE` / 不可见 / `404`，不泄露存在性。

### 2. 伴生共存路由与 `server-local` 零侵入

- 新增 opt-in 开关 `qwen.managed-agent.runtime-broker.external-workspace-companion-enabled`（默认 `false`，环境变量 `QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED`）。
- 开启后 `RuntimeBackendSelection.from` 将 `external-workspace` 与 `local-process` 或 `ssh-process` 一并纳入选择集（拒绝与 `private-rootfs` 或其他不兼容主后端组合）。
- `CompanionRuntimeRouter` 将 `external-workspace` 挂载进 `RoutingRuntimeProvisioner`，把所有 `EXTERNAL` / `EPHEMERAL` 存储作用域严格路由至 `external-workspace`；未开启伴生模式时，`WorkspaceRuntimeResolver` 与 `WorkspaceStorageKindGuard` 均 fail-closed（`409 workspace_unavailable`），绝不回退 `local-process`。
- 当伴生模式同时注入自定义 `WorkspacePhysicalTransport` 时，`RoutingWorkspacePhysicalTransport` 按 lease 归属将外部租约转发至外部传输、本地/SSH 租约继续走主 HTTP 传输。
- `server-local/pom.xml` 保持零改动且不打包 `runtime-external`。

### 3. `external-workspace` 标准 WebSocket Web 终端准入

- 新增独立开关 `qwen.managed-agent.runtime-broker.external-web-terminal`（默认 `false`，环境变量 `QWEN_MANAGED_AGENT_EXTERNAL_WEB_TERMINAL`），与本地 `web-terminal` 及 `external-user-shell` 完全隔离。
- `WorkspaceRuntimeResolver.externalTerminalHints` 与 `WorkspaceTerminalRelayService.terminalBinding` 仅在 `external-web-terminal=true` 时放行静态 `capabilityDigest` 具备 Shell 能力的 `external-workspace` binding（`DEVELOPER_CAPABILITY_DIGEST` 或 `EXTERNAL_SHELL_CAPABILITY_DIGEST`）；`capabilityDigest` 仍由不可变会话 `toolProfile` 静态推导，绝不随远端在线/离线状态翻转。
- `TerminalRelayHandler` 显式配置 `HttpClient.Redirect.NEVER` 并在 `workerUri` 中执行 `BrokerValues.requireOrigin` 校验（保持 `lease.endpoint` 为无路径前缀的严格 origin；HTTP 与 WS 出向请求均已透传 `X-Qwen-Managed-Lease-Id`、`X-Qwen-Managed-Lease-Epoch` 与 `Authorization: Bearer <leaseToken>`，供网关单端口按头路由）。

### 4. 双重门禁的归属者确认恢复（`confirm-reattach`）

- **双重门禁**：必须同时满足部署开关 `qwen.managed-agent.runtime-broker.external-owner-recovery-enabled=true`（默认 `false`）以及目标存储 `ma_storage.registration_json` 中显式声明 `privateOwnerActorId == 调用方 && ownerSelfRecovery == true`。
- **接口**：
  - Public：`POST /v1/agents/sessions/{sessionId}/recovery/confirm-reattach`（`Idempotency-Key` 请求头，可选请求体 `{ "reason": "..." }`）
  - WebShell：`POST /api/agent/web-shell/v1/session-recovery/confirm-reattach`（请求体 `{ "sessionId", "idempotencyKey", "reason", "requestId" }`）
  - `SessionRecoveryActions` 仅在满足双重门禁且存在可恢复外部 binding 时输出可选字段 `confirmReattach: true`。
- 本地托管启动器随外部工作区伴生模式启用部署开关，存储仍须显式开启自助恢复。确认弹窗说明恢复也会清理同一私有存储上其他会话的空闲绑定。
- 首次请求固定同一租户、工作区和存储下的绑定 ID 与代次。每次尝试先取得所有剩余目标的操作租约，再改变状态。若其中某个绑定正被其他操作持有（例如仍在进行的排空），代理会在设置任何围栏前返回 `503 runtime_broker_busy`。若提供方说原来的 Worker 仍在运行，代理同样在设置围栏前返回 `409 external_owner_recovery_worker_running`（[设计](2027-01-01-managed-external-close-after-worker-restart.zh-CN.md)）。否则，代理逐个将就绪绑定从 `READY` 原子切换到 `RECOVERY_BLOCKED`，在写入证据或释放存储前检查整组目标的未落定工具调用。执行冲突会返回 `409 external_owner_recovery_active_execution` 并保留围栏。
- 处于 `CLOSING` 或 `DELETING` 的会话同样可以确认；没有操作持有的 `DRAINING` 绑定按就绪绑定的方式恢复。关闭流程会先将绑定标记为 `DRAINING` 再停止 Worker，因此 Worker 已丢失时，若不允许确认，关闭操作和该存储上后续的所有会话都会被阻塞。服务端不会自行推断丢失：仅凭找不到 Worker 并不能证明其写入方已停止。恢复查询只在这类会话自己的绑定已经停滞后才提供该操作，因此正常关闭时不会显示。确认后关闭操作可以完成；若关闭操作已失败，则可以重试。
- 代理为每个绑定记录 `JOURNAL_LOST` 和 `WRITERS_STOPPED`。新证据 ID 的摘要包含操作 ID、绑定 ID 和代次。代理逐个释放持有者并退槽。重试只处理已固定的目标，能识别已退役的绑定，包括使用旧版证据 ID 的绑定。
- **零 DDL 持久化审计与幂等**：`JdbcExternalOwnerRecoveryRepository` 将已完成操作写入既有 `ma_operation` 表（`operation_kind = 'WORKSPACE_RECOVERY'`、`scope_kind = 'SESSION'`、`target_kind = 'EXTERNAL_OWNER_REATTACH'`、`state = 'COMPLETED'`），原生兼容 H2 与 MySQL 8.4。

## 约束、风险与权衡

- `ExternalStorageRegistry.registeredPath` 仍将 `aliasPath` 与 `mountRoot` 限制在 `/[A-Za-z0-9._-]+` 分段内。进程外网关在承载含空格、非 ASCII 或 Windows 盘符的个人机器目录时，应向控制面注册规范逻辑路径（如 `/personal/<workspaceId>`），并在网关与个人 Worker 边界还原为真实本机路径。
- `lease.endpoint` 保持严格 HTTP(S) origin（不含路径前缀）；网关通过 `HttpRuntimeTransport` 与 `TerminalRelayHandler` 已透传的 lease 身份头在单端口上复用 HTTP 与 WS 流量。

## 验证计划与验收标准

- **单元测试与 Spring Boot 集成测试（H2）**：
  - 伴生共存（`local-process` + `external-workspace`）独立路由本地与外部工作区，且伴生关闭时 fail-closed（`409`）。
  - 私有外部工作区隔离：`privateOwnerActorId` 注册校验、物化归属不匹配拒绝（`409`）、跨 Actor 在列表/详情/解析/会话/终端/恢复各入口一律折叠为 `404`（即使存在带外 `ma_workspace_access` 行）。
  - `web-terminal` 与 `external-web-terminal` 双向隔离、`TerminalRelayHandler` 严格 origin 与禁重定向校验、静态 digest 不翻转。
  - 双重门禁 `confirm-reattach`：任一门禁关闭即拒绝、原子 `READY -> RECOVERY_BLOCKED` 围栏、存在活跃/`UNKNOWN` 执行时拒绝且保持围栏、持久化 `loss_evidence_json` 与 `ma_operation` 记录、幂等回放与冲突检测。
  - 验证最后一个绑定有未落定工具调用、排空仍在进行，以及成功恢复两个首代绑定的场景。验证绑定处于 `DRAINING` 或 `LOST` 的 `CLOSING` 或 `DELETING` 会话可以确认、完成关闭，并释放存储供新会话使用。拒绝时检查存储所有权，重试时检查不同绑定的证据 ID 互异且稳定。
- **真实 MySQL 8.4 集成测试（`*MySqlIT`）**：
  - 在真实 MySQL 8.4 严格模式（`READ-COMMITTED`）下验证并发 `confirm-reattach`、私有注册与物化，确认零 500、仅单赢家、幂等回放以及审计与丢失证据落库。
- **仓库门禁**：
  - `ClassSizeRatchetTest`、`ModuleArchitectureTest`、`SurfaceRegistryGateTest`、`SurfaceAdmissionAcceptanceTest`、`ManagedSurfaceCaptureTest`、`ManagedAgentApiContractTest`、全模块 Checkstyle、OpenAPI 版本检查（`1.164.0`）、Web Shell 生成 API 类型同步、配置文档生成校验以及 `server-local` 零改动。
