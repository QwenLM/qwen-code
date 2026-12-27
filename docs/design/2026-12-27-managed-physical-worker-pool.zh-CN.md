# Managed Agent 本地物理 Worker 池

[English](2026-12-27-managed-physical-worker-pool.md) | [简体中文](2026-12-27-managed-physical-worker-pool.zh-CN.md)

## 状态

已在 `local-process` Runtime provisioner 中实现，通过配置项 `qwen.managed-agent.runtime-broker.physical-worker-pool-enabled` 控制（全局默认 `false`，`managed-local` profile 默认 `true`）。

## 问题

在 Managed Agent 中，`RuntimeRequestKeys` 按 `(tenantId, workspaceId, workspaceGeneration, canonicalCwd, capabilityDigest, isolationClass, isolationKey, provisionerKind, storageId)` 唯一标识每个 Runtime binding，以保证不同 Workspace 之间绝不共享 binding、租约或恢复归属。此前，`LocalProcessRuntimeProvisioner` 同时为每个 binding 单独拉起一个物理 Node.js `managed-runtime-worker` 进程，因此在 Local Managed Agent（`qwen serve --managed`）中开启 N 个 Workspace 会产生 N 个独立的 Node.js worker 进程。

## 目标

- 在 `LocalProcessRuntimeProvisioner` 下，让单个共享的物理 `managed-runtime-worker` Node.js 进程承载多个相互隔离的 Managed Context Workspace 绑定。
- 完整保留既有的按 Workspace 独立的 Runtime binding 身份、按绑定签发的租约 token、挂载根目录边界、`ManagedToolExecutor` 实例、`WorkspaceActivations` 以及 Session/执行归属。
- 将池控制凭据（`poolToken`）严格保存在 Java Broker 内存中（绝不落盘到 `LocalRuntimeStore`，也绝不暴露给 Hosted Harness 或 HTTP 客户端）。
- 关闭或释放单个 Workspace 绑定时，立即隔离并清理该 Workspace 槽位，而不杀死同一物理 PID 上仍在运行的其他 Workspace。
- 不修改数据库 schema baseline，并在 `physical-worker-pool-enabled=false` 时完全保持既有单进程行为。

## 非目标

- 不从 `RuntimeRequestKeys` 中移除 `workspaceId` 或其他 scope 维度。
- 不改动数据库 schema baseline（`V1__managed_schema.sql`）。
- 不对外部发布（`external-workspace`）、SSH 或 v1 非 managed-context worker 启用共享池。
- 不允许 HTTP 调用方或 Harness 客户端选择、创建或篡改 pool token、槽位挂载目录或跨 Workspace 绑定。
- 不在槽位之间共享可变 `Config`、`ManagedContextMount`、`ManagedContextInstallations`、`WorkspaceActivations`、`ManagedToolExecutor` 或 `ManagedRuntimeTerminals` 状态。

## 方案设计

### 归属与身份分层

1. **物理 Worker（`LocalPhysicalWorkerPool`）**：单个操作系统 `node <workerEntry> managed-runtime-worker` 进程、本地回环 HTTP 监听地址（`http://127.0.0.1:<port>`）、`physicalWorkerId`、`physicalWorkerIncarnation` 以及仅存内存的 `poolToken`。
2. **Workspace 槽位（`ManagedContextBoot` v2）**：每个 Workspace 绑定向物理 Worker 注册完整的不可变 Boot v2 载荷（`managedContext: "managed-context/1"`、`token`、`runtimeInstanceId`、`runtimeIncarnation`、`leaseId`、`epoch`、`provisionRequestId`、`tenantId`、`workspaceId`、`workspaceGeneration`、`storageId`、`mountRoot`、`capabilityDigest`、`isolationClass` 以及可选 `managedExtensions`）。
3. **Runtime Session 与工具执行**：保持不变；每个槽位使用 `registerManagedContextRoutes` 初始化独立的 Express `subApp` 并包裹 `ownedManagedRuntimeRouteGate`，将文件、Shell、终端与会话状态全部隔离在各自槽位内。

### 池控制协议

- **启动（`stdin`）**：Java 写入单条 JSON `{ type: "pool-boot", version: 1, token, physicalWorkerId, physicalWorkerIncarnation }` 后关闭 `stdin`。
- **就绪（`stdout`）**：Node 输出单行 JSON `{ type: "pool-ready", version: 1, physicalWorkerId, physicalWorkerIncarnation, url }`。
  - 非持久模式通过持续排空的管道读取 `stdout`。
  - 持久模式将 `stdout` 重定向到 `stateDirectory` 下仅所有者可读写（`0600`）的临时文件并在读取后立即删除，避免 Broker 退出时触发 `EPIPE`。
- **池控制路由**（仅接受 `Authorization: Bearer <poolToken>` 且附带 `Cache-Control: no-store`，采用 SHA-256 常量时间比对；拒绝任何槽位 token）：
  - `POST /internal/managed-runtime-pool/v1/attest`：校验 `physicalWorkerId` 与 `physicalWorkerIncarnation`，返回当前 `contextCount`。
  - `POST /internal/managed-runtime-pool/v1/contexts/register`：通过 `parseManagedContextBoot` 校验 `{ protocolVersion: 1, boot }`，冲突时返回 409，幂等重放返回 200，并为该槽位挂载独立 `subApp`。
  - `POST /internal/managed-runtime-pool/v1/contexts/unregister`：立即从在线 bearer token 路由表移除该槽位（后续槽位请求立即 401 阻断），等待 `slot.executor.close()` 与终端清理完成后才移除槽位身份记录（失败时 fail-closed 以便重试）。

### 请求分发与隔离

- 池控制路由仅接受 `poolToken`；所有常规 runtime 路由（`/internal/managed-runtime/...`）及终端 WebSocket 升级均拒绝 `poolToken`（401），严格按槽位各自 Bearer token 的常量时间查找分发到对应 `subApp`。
- `managed-context-worker.ts` 内部无 `process.chdir()` 或进程级 cwd 修改；工具执行始终相对于各自槽位的 `ManagedContextMount` 解析，并通过 `runtimeSessionKey(boot.runtimeInstanceId, sessionId)` 隔离会话项目目录。
- 每个新注册槽位在 `LocalProcessRuntimeProvisioner` 返回 `RuntimeLease` 或将持久记录置为 `READY` 前，仍须通过标准 `HttpRuntimeTransport.attest(lease, request, seed)`（`/internal/managed-runtime/v3/attest`）双向校验。

### 持久生命周期、Drain 与故障恢复

- `LocalRuntimeStore` 磁盘记录仍只保存 `(handle, state, pid, started, endpoint)`，绝不写入 `poolToken` 或槽位 token。多个 Workspace 绑定共享同一 `(pid, started, endpoint)`，但保有独立的 `resourceId` 与 `ownershipKey`。
- **Drain（`stopDrained`）**：当绑定的 `(pid, started, endpoint)` 命中当前活跃的 `LocalPhysicalWorkerPool` worker 时，`stopDrained` 仅调用 `/contexts/unregister` 卸载该槽位、校验 `stopped: true`、从 `owned` 移除租约并仅将该绑定置为 `RETIRED`，不杀死共享物理进程。
- **非持久释放（`stop`）**：仅通过 `/contexts/unregister` 卸载单个槽位而不终止共享物理进程；`close()` 与 JVM 关闭钩子（`terminateAll`）统一干净终止共享物理进程。
- **崩溃恢复**：若共享物理进程异常退出，既有绑定在 reconcile 时按 `NOT_FOUND`（`JOURNAL_LOST`）安全收敛，后续新的 provision 会自动拉起替代物理 Worker。

### 配置

- 配置项：`qwen.managed-agent.runtime-broker.physical-worker-pool-enabled`
- 环境变量：`QWEN_MANAGED_AGENT_RUNTIME_PHYSICAL_WORKER_POOL_ENABLED`
- 默认值：`application.yml` 中为 `false`；`application-managed-local.yml` 中为 `true`。

## 风险与权衡

- **故障半径**：共享 Node.js 进程若发生未捕获崩溃或 OOM，会影响承载于该物理进程上的所有 Workspace（各自通过标准 Broker reconcile 路径独立恢复）。
- **持久模式 Broker 重启**：因 `poolToken` 仅驻留内存，重启前物理 Worker 上存活的槽位仍可通过数据库加密保存的槽位 token 经 `v3/attest` 接管，而重启后新创建的 Workspace 会启动新的池 Worker 进程。

## 验证结果

- **Node 单测与隔离测试**（`packages/cli/src/serve/managed-runtime-pool-worker.test.ts` 及 `managed-context-worker.test.ts`、`managed-runtime-worker-routes.test.ts`、`managed-tool-result-admission.test.ts`、`managed-local-serve.test.ts`）：5 个套件共 852 个用例全部通过，覆盖严格 boot 校验、双 Workspace 同 `sessionId`/`callId` 并发 `read_file` 与 `run_shell_command`、跨 Workspace 路径逃逸拦截、跨 Workspace attest 409、pool/slot token 隔离以及单槽卸载不影响兄弟槽位。
- **Java 单测与真实 Worker 互通测试**（`LocalPhysicalWorkerPoolTest`、`ManagedLocalConfigurationTest`、`LocalProcessRuntimeProvisionerTest`、`DurableLocalProcessRuntimeProvisionerTest`、`LocalRuntimeProviderFactoryTest`、`RuntimeBrokerServiceTest`）：307 个用例通过（macOS 下 1 个 Linux 专属用例跳过），Checkstyle 与 SpotBugs 均 0 违规，包含真实 `node packages/cli/dist/index.js managed-runtime-worker` 多 Workspace 共享单进程、隔离、释放、持久 `stopDrained` 与崩溃替换验证。
- **真实 Local Managed Agent E2E（`qwen serve --managed`）**：通过 WebShell 创建 3 个独立 Workspace，实测共享 **1** 个物理 `managed-runtime-worker` OS PID（经 `LocalRuntimeStore` 与 `ps` 双重核验），双 Workspace 并发 `read_file` 与 `run_shell_command` 严格隔离，跨 Workspace 复用 `runtimeSessionId` 被 409 拒绝，通过 WebShell `/sessions/close` 关闭 Workspace C 后仅 C 转为 `RETIRED`（`1 RETIRED, 2 READY`，Session C 状态 `closed`），共享 PID 存活且 Workspace A/B 继续正常执行。
