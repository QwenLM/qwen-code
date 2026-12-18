# 共享外部 Workspace 的无 Session 预供给

[English](2026-11-30-managed-external-workspace-sessionless-warm.md) | [简体中文](2026-11-30-managed-external-workspace-sessionless-warm.zh-CN.md)

## 问题

嵌入式宿主可以在尚无任何 Session 时，先注册 `isolationClass = "workspace"` 的持久化外部存储并物化外部 Workspace。但当前 Runtime Broker 的预热入口只接受 `harnessSessionId`，且 `WorkspaceRuntimeProvisioner.createRequest` 总是去查询持久化的 Session 记录。

当宿主希望在创建 Workspace 时就同步拉起物理沙箱，此时还拿不到 Broker 铸造的 `boot` 文档，只能退回到两阶段待命启动，等第一条 Session 到达后再经私有侧通道向容器补发 `boot` 并动态拉起 Worker，额外引入了私有控制面、密钥和首次绑定提交前的就绪竞态。

## 设计方案

为已注册、非临时的共享外部 Workspace 提供不依赖 Session 的嵌入式 Broker 预供给能力：

- `RuntimeBrokerOperations.warmExternalWorkspace(tenantId, workspaceId, workspaceGeneration, actorId)` 经 `HarnessSessionResolver.resolveExternalWorkspaceAdmission(...)` 委托至 `WorkspaceRuntimeResolver.resolveExternalWorkspace(...)`。
- 授权校验完全保留在 Managed Agent 内部并遵循失败关闭（fail-closed）：
  - `WorkspaceExecutionStore.authorizeExternalWorkspace(...)` 校验 actor 标识合法性，要求根 Workspace 满足外部 Files 准入（`externalFilesAllowed`），并在 SQL 中校验 `ma_workspace` 为 `ACTIVE` 且 `ROOT`，`workspace_generation`、`CONFIG_REF`、`POLICY_REF`、`storage_id = workspace_id` 一致，`ma_storage` 为 `EXTERNAL` 且 `REGISTERED`，且 `ma_workspace_access` 为该 actor 授予至少 `OPERATOR` 权限（`OPERATOR` 或 `OWNER`）。
  - `WorkspaceRuntimeResolver.resolveExternalWorkspace(...)` 拒绝开启托管扩展、缺少注册、临时存储以及有效隔离级别非 `"workspace"` 的存储，随后按 `WorkspaceExecutionProfile.CAPABILITY_DIGEST` 与 `"workspace"` 隔离级别构造完全一致的 `RuntimeScope`，并复核 `requireExternalWorkspaceCurrent(...)`。
- `WorkspaceRuntimeProvisioner.createRequest(scope, null, null)` 仅对无生命周期权威、采用 `workspace` 隔离和 `CAPABILITY_DIGEST` 的 scope 放行无 Session 路径，复核 `requireExternalWorkspaceCurrent(...)` 后委托底层 provisioner，并断言返回匹配的 `external-workspace` 请求（`storageId = workspaceId`、`isolationKey = null`）。
- `RuntimeBrokerService.warmExternalWorkspace(...)` 复核返回的 scope 与放置谓词后，直接复用现有 `bindingProvisioning.ensureBinding(request)` 流程。

由于 `isolationClass = "workspace"` 的 `RuntimeProvisionRequest` 本身已固定 `isolationKey = null`，预供给产出的 `RuntimeBindingRecord`、`RuntimeProvisionSeed`、handle 与已认证的 `RuntimeLease` 与后续在该 Workspace 创建的 Session 具有完全相同的请求键。

## 约束与边界

- 仅适用于已注册的非临时外部存储，且有效 `isolationClass = "workspace"` 并使用外部 Files 能力集（`WorkspaceExecutionProfile.CAPABILITY_DIGEST`）。`session` 隔离、临时存储、本地进程、SSH 和静态放置一律拒绝。
- 不新增公开或内部 HTTP 路由，不变更 OpenAPI 或 WebShell 契约；作为嵌入式 Java 控制面入口与 `retireStorageBinding` 并列。
- 存储围栏仍在 `RuntimeBindingRepository.findOrCreate` 事务内生效：对已加围栏的存储调用预供给会返回 `409 workspace_migrating`。
- 零会话的 `READY` 绑定继续沿用现有带围栏的 `retireStorageBinding` 路径退役；尚未完成首次供给时的排空仍遵循既有恢复与退役规则。

## 验证计划

- 单元测试与嵌入式 H2 测试验证：
  - 在零会话状态下对已注册的 `workspace` 隔离外部 Workspace 执行预供给，首次 `provision` 即下发原生 `boot` 并落盘 `READY` 绑定。
  - 随后在同一 Workspace 创建的首条 Session 执行 `warm` 和 `acquire` 时，复用完全相同的 `bindingId`、`generation` 和 `lease`，不再次触发 `provision`；第二条 Session 共享同一绑定。
  - 并发 `warmExternalWorkspace` 调用合并为单次 `provision`。
  - 负例覆盖未授权 actor、`READER` 权限、`workspaceGeneration` 不匹配、非 `ACTIVE` Workspace、临时存储、`session` 隔离存储、关闭外部 Files 准入、非外部 provisioner 以及已加围栏存储（`workspace_migrating`）。
  - 零会话 `READY` 绑定通过 `requestStorageFence` + `retireStorageBinding` 干净退役并停止原 Worker。
- 真实 MySQL 8.4 集成测试在规范 Managed schema 上验证 SQL 授权联查、绑定持久化、Session 复用、并发预供给、围栏拒绝以及零会话退役。
