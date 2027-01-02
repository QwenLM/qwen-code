> **部分被后续设计取代：** 外部前台 Shell 的会话级分类器 `auto` 与完全访问（`yolo`）后续通过
> `external-shell-approval-selection/1` Harness 能力开放；部署默认值仍保持询问式。
> 见[外部 Shell 审批模式](2026-12-31-managed-external-shell-approval-modes.zh-CN.md)。

# Managed-Local 外部工作区 Shell 显式开启与有效能力展示

[English](./managed-local-external-workspace-shell.md) | [简体中文](./managed-local-external-workspace-shell.zh-CN.md)

## 问题背景

当 Personal Worker 节点携带 `files/1`、`fg-shell/1`、`terminal/1` 能力接入 `qwen serve --managed` 并绑定外部工作区（`pw_*`）时，存在两类叠加问题导致远程前台 Shell 不可用且界面信息误导用户：

1. **managed-local 缺少外部工作区 Shell 的显式开启链路**：
   - `packages/managed-agent-server` 已内置 `qwen.managed-agent.harness.external-workspace-shell-enabled`（默认 `false`），其安全前提是：已配置外部工作区文件能力、`qwen.managed-agent.tool-publication.enabled=true`、`bound-session-isolation-class=session`，且 `approvalMode` 只能为 `default` 或 `auto-edit`（**严禁 `yolo`**）。
   - `packages/serve` 目前未提供任何开关去配置 `external-workspace-shell-enabled` 及其回环 `tool-publication` 参数；`ManagedLocalConfiguration` 明确禁止 OSS `object-storage.enabled`，且未注册本地 `ToolPublicationObjectStore` Bean。
   - `managed-local-aot.ts` 未将工具发布与外部 Shell 属性纳入运行时动态条件键集合，而 `server-local` 的 Spring AOT 图在构建期固定以 `tool-publication.enabled=false` 编译。
   - Web Shell 在外部工作区上以内置 `qwen-code` 创建会话时不会传 `requestedToolProfile`（为 `null`），`ExternalWorkspaceSessionPolicies.creationPin` 会无条件落到 `hosted-workspace-external-files/1`，即便服务端已开启外部 Shell 且工作区满足条件。
2. **Web Shell 能力提示不透明**：
   - 远程计算节点卡片（`RemoteComputeNodesCard`）仅展示节点原始能力标签 `fg-shell/1`，未说明该服务端上绑定的外部工作区实际是以 **仅文件** 还是 **文件 + Shell（需审批）** 模式运行。
   - 绑定工作区弹窗（`WorkerWorkspaceBindDialog`）在绑定前没有任何有效执行模式提示。
   - `java-managed-agent-provider.ts` 在构造 `ManagedAgentSessionSummary` 时丢弃了 `session.capabilities.foregroundShell`，`ManagedSessionsPage` 也未向用户展示外部工作区会话实际处于仅文件、文件 + Shell 还是 Shell 不可用状态。

## 目标

- 在 `packages/serve` 中新增单一、显式、**默认关闭**的环境变量开关 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true`，与现有 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_*` 命名保持一致。
- 在 `serve` 与 Java 双端落实 fail-closed 校验，完整保留既有安全不变量（必须启用 worker gateway、`approvalMode` 严格限定为 `default` 或 `auto-edit`、严禁 `yolo`、`managed-local` 保持禁用 OSS、`tool-publication.service-base-url` 必须为回环地址）。
- 在 `managed-local` 启用 `tool-publication.enabled=true` 且 `object-storage.enabled=false` 时提供本地文件系统 `ToolPublicationObjectStore` Bean，并在运行时开启这些动态条件开关时自动关闭 Spring AOT。
- 当服务端允许外部工作区 Shell、目标外部工作区非临时存储且未显式指定 `requestedToolProfile` 时，内置 `qwen-code` 会话自动协商 `hosted-workspace-external-shell/1`；显式请求、`AgentDefinition` 固定定义、临时外部工作区与默认关闭部署保持原行为不变。
- 在 `/managed/local/ops/status`（及 `qwen daemon status`）中透出当前部署的外部工作区 Shell 有效状态，并在 Web Shell（`RemoteComputeNodesCard`、`WorkerWorkspaceBindDialog`、`ManagedSessionsPage`）清晰展示工作区与会话的有效能力。

## 非目标

- 修改 Personal Worker CLI/Agent 协议（`packages/cli/src/worker/**`）或削弱本地 `--no-shell` 策略。
- 默认开启外部工作区 Shell。（会话级 `auto` 与 `yolo` 后续经 `external-shell-approval-selection/1` 能力开启；见[外部 Shell 审批模式](2026-12-31-managed-external-shell-approval-modes.zh-CN.md)。）
- 在 `managed-local` 中开放 OSS 对象存储，或为 `hosted-workspace-external-shell/1` 开启后台 Shell / Monitor。

## 架构与核心决策

### 1. Java 服务端（`packages/managed-agent-server`）

- **本地 `ToolPublicationObjectStore`（`ManagedLocalConfiguration` + `ManagedLocalToolPublicationObjectStore`）**：
  - 仅在 `managed-local` profile 下通过 `@ConditionalOnProperty(prefix = "qwen.managed-agent.tool-publication", name = "enabled", havingValue = "true")` 与 `@ConditionalOnMissingBean(ToolPublicationObjectStore.class)` 注册。
  - 发布对象位于 `<QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY>/tool-publications`（POSIX 权限 `0700`）。先写入私有暂存文件并执行 `FileChannel.force(true)`，再创建以键的 SHA-256 摘要命名的硬链接。目标已存在时保留原始内容。不支持硬链接时返回存储错误，不向最终路径直接写入。启动时仅清理超过配置删除宽限期的普通 `.tmp-<UUID>` 暂存文件。读取保留权限检查并拒绝符号链接，删除操作保持幂等。
  - `ManagedLocalConfiguration` 仍拒绝 `objectStorage.isEnabled()`（OSS）、`eventTransport.isEnabled()` 与 `sessionResourceGc.isEnabled()`，并在 `toolPublication.isEnabled()` 为 true 时追加 `requireLoopbackUrl(properties.getToolPublication().getServiceBaseUrl())` 校验。
- **按工作区 Shell 能力动态同步与内置 `qwen-code` Profile 协商（`ExternalStorageRegistration`、`ExternalStorageRegistry`、`ExternalStorageRegistrationStore`、`ExternalStorageRegistrationController`、`ExternalWorkspaceEligibility`、`ExternalWorkspaceSessionPolicies`、`ManagedAgentService`）**：
  - 初次注册时省略可选布尔字段 `foregroundShellSupported`，保持重试的请求摘要不变。Java 按 Personal Worker 的物理键和工作区 ID 格式（`pwk_` 后接 48 位小写十六进制数，`pw_` 后接 16 位）识别这类绑定，收到明确的 `true` 前仅允许文件工具。其他提供方保留缺省行为。
  - 直连 Java 的网关按节点串行同步。同步期间新增绑定或节点能力变化会触发下一轮。404 允许 Serve 补建工作区，网关在下次心跳或重绑时重试。
  - 没有 Java 客户端的网关在绑定结果和工作区列表中返回实时能力。Serve 在校验绑定后写入 Java。外置模式开启同源管理和 Shell 后，Serve 在启动时及每轮结束 10 秒后检查当前租户和用户可见的工作区，只同步变化或失败的记录，随服务退出停止。运维令牌仅用于回环地址。
  - 新增内部运维接口 `POST /internal/managed-workspaces/v1/storage:update-capabilities`（路由归属：**persisted-workspace**，严格限定于匹配 `(tenantId, providerId, storageId)` 的 `REGISTERED` `EXTERNAL` 行），仅更新 `registration_json` 中的 `alias.foregroundShellSupported`，绝不修改不可变标识列（`physical_id`、`alias_path_hash`、`mount_root`、`registration_revision`）。每次更新先执行与注册查询一致的行/列一致性校验（`physical_id`、`registration_revision`、`mount_root`、`storage_kind`）；与 `find()` 内连接未命中（返回网关视为可补建的 `404`）有意不同，缺少 `ma_storage_owner` 属主行（`LEFT JOIN` 的 `mount_root` 为 null）与漂移行均返回 `409 external_storage_registration_mismatch`（不可补建、不可重试），避免脏数据行触发补建循环或矛盾回执；临时行也直接拒绝。写入采用对原始 `registration_json` 的单语句乐观 CAS（不取租户 placement 锁、不开显式事务；CAS 冲突有界重读后返回可重试的 `409 external_storage_conflict`），因此 `updated=false` 空操作回执与并发写严格线性化。直连 Java 的网关在节点重连/心跳（按节点串行化，同时对变更 `--no-shell` ↔ 开启 Shell 的既有与升级前工作区做收敛）及重复绑定时调用该接口；作为纵深防御，`provider-service.ts` 在 `/provision` 阶段若遇到面向缺少 `fg-shell/1` 节点的 `EXTERNAL_SHELL` 启动请求，也会直接 fail-closed 返回 `409 personal_worker_shell_disabled`。
  - `ExternalWorkspaceEligibility` 在 `foregroundShellSupported == false`、临时外部工作区或 `isolationClass == "workspace"` 时均拒绝 `EXTERNAL_SHELL`。
  - 当 `external == true`、`resolvedPin.digest() == null`（内置 `qwen-code`）且 `requested == null` 时，`ExternalWorkspaceSessionPolicies.creationPin` 仅在 `externalProfileAllowedOrRefuse(workspaces, binding, WorkspaceToolProfiles.EXTERNAL_SHELL)` 为 true 时选择 `WorkspaceToolProfiles.EXTERNAL_SHELL`，否则选择 `WorkspaceToolProfiles.EXTERNAL_FILES`。
  - 显式传入 `requestedToolProfile` 或已保存的 `AgentDefinition`（`resolvedPin.digest() != null`）均不被改写。
  - `ManagedAgentService.foregroundShell(...)` 已对满足条件的 `EXTERNAL_SHELL` 会话返回 `true`，对准入被禁用/失效的 `EXTERNAL_SHELL` 会话返回 `false`，对 `EXTERNAL_FILES` 会话省略该字段（`null`）。

### 2. Managed-Local Serve 与 SDK（`packages/serve`、`packages/sdk-typescript`）

- **环境变量开关（`QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL`）**：
  - 纳入 `MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS`，通过 `parseBooleanFlag` 严格解析（默认 `false`），并在 `daemon-managed.ts` 的 `buildManagedLocalWorkerGatewayChildEnv` 中透传。
  - **Fail-closed 校验**：
    - Worker gateway 关闭（`mode === 'disabled'`，包含显式 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=false`）时拒绝启动并报错。
    - `external` 模式下若缺少 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_URL` 或 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN` 时拒绝启动并报错。
    - managed-local `approvalMode` 不在 `{"default", "auto-edit"}` 内（严禁 `yolo`）时拒绝启动并报错。
  - 在 `buildManagedLocalWorkerGatewayChildEnv`、`runManagedLocalServe`（早于子进程启动）以及 `buildManagedLocalWorkerGatewayJavaEnv` / `managedLocalJavaEnvironment` 中均做校验。
- **Java 启动属性（当 `externalShell === true` 时）**（`managed-local-external-shell.ts`）：
  - 注入 `qwen.managed-agent.harness.external-workspace-shell-enabled=true`、`qwen.managed-agent.tool-publication.enabled=true`、`qwen.managed-agent.tool-publication.gc-enabled=true`（自动回收已退役捕获与 `.bin` 对象，避免 256 MiB 租户配额永久锁死）、`qwen.managed-agent.object-storage.enabled=false`、`qwen.managed-agent.runtime-broker.bound-session-isolation-class=session`、指向 Java 内部/主端口回环地址的 `qwen.managed-agent.tool-publication.service-base-url`，以及受限默认配额与超时（单次执行 `16 MiB`、单会话 `64 MiB`、单租户 `256 MiB`、并发捕获 `8`、入口并发 `2`、操作超时 `60s`、认领超时 `30s`、校验速率 `1 MiB/s`、最大校验超时 `120s`）。
- **Spring AOT 保护（`managed-local-aot.ts`）**：
  - 将 `QWENMANAGEDAGENTTOOLPUBLICATIONENABLED`、`QWENMANAGEDAGENTHARNESSEXTERNALWORKSPACESHELLENABLED` 与 `QWENMANAGEDAGENTEXTERNALWORKSPACESHELLENABLED` 加入 `DYNAMIC_CONDITIONAL_KEYS`，在运行时开启工具发布 / 外部 Shell 时自动退回完整动态 Bean 图。
- **运维状态与存储统计透出（`GET /managed/local/ops/status`）**：
  - 路由归属：现有 **process-global**（进程全局）managed-local 运维只读诊断路由，范围不变。
  - 在 `ManagedLocalWorkerGatewayStatus`（`packages/sdk-typescript/src/daemon/managed-local-ops-types.ts` 与 `packages/serve/src/managed-local-worker-gateway.ts`）增加可选字段 `externalShellEnabled?: boolean`，由当前 worker gateway 句柄填充；并将 `tool-publications` 加入 `managed-local-diagnostics.ts` 的 `MEASURED_TOP_LEVEL_DIRS`，纳入 `dataDirectoryBytes` 统计。

### 3. Web Shell 有效能力展示（`packages/web-shell`）

- **远程计算节点与绑定工作区弹窗（`worker-gateway-client.ts`、`RemoteComputeNodesCard.tsx`、`WorkerWorkspaceBindDialog.tsx`、`compute-nodes-messages.ts`）**：
  - 从 `/managed/local/ops/status` 读取 `workerGateway.externalShellEnabled`（旧版服务端缺省或 404 时按未知处理，不影响节点列表）。工作区列表加载不等待诊断请求完成。
  - 清晰区分节点原始能力（`fg-shell/1`）与**绑定工作区的有效执行模式**（综合服务端开关、节点 `fg-shell/1` 能力与工作区隔离级别 `isolationClass`）：
    - `isolationClass === 'workspace'` → **仅文件**（附会话隔离提示，与 Java 准入规则一致）。
    - `externalShellEnabled === true` 且节点支持 `fg-shell/1`（会话隔离） → **文件 + Shell（需审批）**。
    - `externalShellEnabled === false` → **仅文件**（在 `RemoteComputeNodesCard` 节点行中同时提供悬浮提示与内联非悬浮说明，明确提示需开启 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true`）。
    - 节点未上报 `fg-shell/1` → **仅文件**（节点以 `--no-shell` 策略运行）。
  - 在 `RemoteComputeNodesCard`（节点行及已绑定外部工作区列表，同时也嵌入在 Managed Local 运维卡片中）以及 `WorkerWorkspaceBindDialog` 中同步呈现。重绑成功后按网关返回的隔离级别显示。节点未上报 Shell 能力和工作区隔离限制均提供可直接阅读的说明。
- **会话能力展示（`managed-agent-provider.ts`、`java-managed-agent-provider.ts`、`ExternalWorkspaceExecutionBadge.tsx`、`ManagedSessionsPage.tsx`）**：
  - 在 `toSessionSummary` 中保留 `capabilities.foregroundShell`。
  - 在外部工作区会话（`workspace.filesSupported === false`）的嵌入态页头（`ChatContextHeader`）与独立态页头中显示清晰的双语能力标签：
    - `foregroundShell === true` → **文件 + Shell**（提示：外部工作区，执行远程 Shell 需审批）。
    - `foregroundShell === false` → **Shell 不可用**（无法提交新回合，请检查节点能力和服务端策略）。无需悬停即可看到原因提示。
    - `foregroundShell === undefined` → **仅文件**（提示：外部工作区当前处于仅文件模式）。

## 安全与失败语义

- 默认保持**关闭**（`externalShell = false`），既有部署不会隐式获得远程 Shell。
- 升级前请备份数据库，并同时升级所有读取该库的服务。即使未开启 Shell，能力同步也会在 `registration_json` 中写入旧版无法识别的字段。仅回退服务版本可能导致这些工作区不可用。
- 能力同步与绑定的硬失败**不以 Shell 开关为前提**。managed-local spawn 网关始终持有回环 Java operator 凭据，因此即使未开启 Shell，每次绑定都会校准 `foregroundShellSupported`。当能力写入返回非 404 错误时，绑定返回 `502 capability_sync_failed` 而非静默成功：持久化标志是准入的权威依据，若静默留下过期标志，日后开启开关时可能错误放行 Shell。该失败可通过重新绑定或下一次心跳重试，404 则被容忍以便 Serve 补建注册。仅文件部署按设计共享这条 fail-closed 绑定路径。
- `serve`、`daemon-managed` 与 Java `ManagedAgentProperties` 三处共同拒绝把 `yolo` 作为**部署默认值**。会话级 `auto` 与 `yolo` 后续在 Harness 声明 `external-shell-approval-selection/1` 后开放；见[外部 Shell 审批模式](2026-12-31-managed-external-shell-approval-modes.zh-CN.md)（[English](2026-12-31-managed-external-shell-approval-modes.md)）。
- 本地工具发布对象存储限定在 `<dataDirectory>/tool-publications`，执行严格键路径防穿越、原子创建不覆盖及回环发布 URL 校验；`managed-local` 仍禁止开启 OSS 对象存储。
- 无法确认 `workerGateway.externalShellEnabled` 的旧版或外部网关按未知（`null`）处理，不误报已启用 Shell。

## 验收标准

1. 默认 `serve --managed` 搭配 worker gateway 时，`external-workspace-shell-enabled` 与 `tool-publication.enabled` 均保持关闭，`/managed/local/ops/status` 返回 `workerGateway.externalShellEnabled: false`。
2. 在未启用 worker gateway、外置模式缺少 provider URL/token 或审批模式为 `yolo` 时设置 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true`，启动阶段 fail-closed 并输出明确可操作的报错。
3. 在启用 worker gateway 且审批模式为 `default` 或 `auto-edit` 时设置 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true`，向 Java 注入 `external-workspace-shell-enabled=true`、`tool-publication.enabled=true`、`object-storage.enabled=false` 与回环 `service-base-url`，并自动禁用 Spring AOT。
4. `ManagedLocalConfiguration` 在 `tool-publication.enabled=true` 且 `object-storage.enabled=false` 时注册本地 `ToolPublicationObjectStore` Bean、校验回环 `service-base-url`，并继续拒绝 OSS `object-storage.enabled=true`。
5. 在持久化外部工作区上以内置 `qwen-code` 创建会话且 `requestedToolProfile == null` 时，开启外部 Shell 后自动选用 `hosted-workspace-external-shell/1`；关闭、临时工作区、显式请求文件模式或固定定义均保持 `hosted-workspace-external-files/1`。
6. Web Shell 在 `RemoteComputeNodesCard`、`WorkerWorkspaceBindDialog` 与 `ManagedSessionsPage` 中清晰区分并展示 **仅文件** 与 **文件 + Shell（需审批）**（及 Shell 不可用）状态。
7. 直连和代注册路径均能在节点切换 `--no-shell` 后更新能力。首次 404 后补建的绑定在相同心跳下恢复同步。
8. 写入中断或文件系统不支持硬链接时，最终对象路径保持不存在。重复发布保留原始字节，启动清理不删除已发布对象或宽限期内的暂存文件。
