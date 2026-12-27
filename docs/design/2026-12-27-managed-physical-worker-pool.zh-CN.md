# Managed Agent 本地物理 Worker 池

[English](2026-12-27-managed-physical-worker-pool.md) | [简体中文](2026-12-27-managed-physical-worker-pool.zh-CN.md)

## 状态

已在 `local-process` Runtime provisioner 中实现，通过配置项 `qwen.managed-agent.runtime-broker.physical-worker-pool-enabled` 控制（全局默认 `false`，`managed-local` profile 默认 `true`）。

## 问题

在 Managed Agent 中，`RuntimeRequestKeys` 按 `(tenantId, workspaceId, workspaceGeneration, canonicalCwd, capabilityDigest, isolationClass, isolationKey, provisionerKind, storageId)` 唯一标识每个 Runtime binding，以保证不同 Workspace 之间绝不共享 binding、租约或恢复归属。此前，`LocalProcessRuntimeProvisioner` 同时为每个 binding 单独拉起一个物理 Node.js `managed-runtime-worker` 进程，因此在 Local Managed Agent（`qwen serve --managed`）中开启 N 个 Workspace 会产生 N 个独立的 Node.js worker 进程。

## 目标

- 在 `LocalProcessRuntimeProvisioner` 下，让共享的物理 `managed-runtime-worker` Node.js 进程承载多个相互隔离的 Managed Context Workspace 绑定，并将每个物理池进程封顶在 `MAX_SLOTS_PER_WORKER = 16` 个槽位以限制共享故障半径。
- 完整保留既有的按 Workspace 独立的 Runtime binding 身份、按绑定签发的租约 token、挂载根目录边界、`ManagedToolExecutor` 实例、`WorkspaceActivations` 以及 Session/执行归属。
- 将池控制凭据（`poolToken`）严格保存在 Java Broker 内存中（绝不落盘到 `LocalRuntimeStore`，也绝不暴露给 Hosted Harness 或 HTTP 客户端）。
- 关闭或释放单个 Workspace 绑定时，立即隔离并清理该 Workspace 槽位，而不杀死同一物理 PID 上仍在运行的其他 Workspace。
- 在装配期拒绝（`LocalProcessRuntimeProvisioner.withPhysicalWorkerPool` 抛出 `IllegalArgumentException`）与 `provider-options.cgroup-root`、`private-rootfs` confinement 或 managed-extension 执行的组合，并在每次请求分发时排除 confined capability digest。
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
2. **Workspace 槽位（`ManagedContextBoot` v2）**：每个 Workspace 绑定向物理 Worker 注册完整的不可变 Boot v2 载荷（`managedContext: "managed-context/1"`、`token`、`runtimeInstanceId`、`runtimeIncarnation`、`leaseId`、`epoch`、`provisionRequestId`、`tenantId`、`workspaceId`、`workspaceGeneration`、`storageId`、`mountRoot`、`capabilityDigest`、`isolationClass`）。携带 `managedExtensions` 的槽位会被显式拒绝（`400 managed_runtime_pool_profile_unsupported`）。
3. **Runtime Session 与工具执行**：保持不变；每个槽位使用 `registerManagedContextRoutes` 初始化独立的 Express `subApp` 并包裹 `ownedManagedRuntimeRouteGate`，将文件、Shell、终端与会话状态全部隔离在各自槽位内。

### 池控制协议

- **启动（`stdin`）**：Java 写入单条 JSON `{ type: "pool-boot", version: 1, token, physicalWorkerId, physicalWorkerIncarnation }` 后关闭 `stdin`。
- **就绪（`stdout`）**：Node 输出单行 JSON `{ type: "pool-ready", version: 1, physicalWorkerId, physicalWorkerIncarnation, url }`。
  - 非持久模式通过持续排空的管道读取 `stdout`。
  - 持久模式将 `stdout` 重定向到 `stateDirectory` 下仅所有者可读写（`0600`）的临时文件并在读取后立即删除，避免 Broker 退出时触发 `EPIPE`。
- **池控制路由**（仅接受 `Authorization: Bearer <poolToken>` 且附带 `Cache-Control: no-store`，采用 SHA-256 常量时间比对；拒绝任何槽位 token）：
  - `POST /internal/managed-runtime-pool/v1/attest`：校验 `physicalWorkerId` 与 `physicalWorkerIncarnation`，返回当前 `contextCount`。
  - `POST /internal/managed-runtime-pool/v1/contexts/register`：通过 `parseManagedContextBoot` 校验 `{ protocolVersion: 1, boot }`，冲突时返回 409，强制单物理进程最多 `MAX_MANAGED_RUNTIME_POOL_SLOTS = 16` 个在线槽位（超限返回 `503 managed_runtime_pool_full`），仅对在线槽位支持幂等重放，并为该槽位挂载独立 `subApp`。
  - `POST /internal/managed-runtime-pool/v1/contexts/unregister`：在开始卸载前先同步从在线路由表（`slotsByTokenHash`）和身份重放表（`slotsByIdentity`）移除该槽位，并将卸载过程登记在 `closingSlots`（通过共享 Promise 去重），仅当 `slot.executor.close()` 成功后才从 `closingSlots` 删除。对于仍在 `closingSlots` 中的身份，`register` 重放返回 `503 managed_runtime_pool_identity_closing` 而绝不会返回虚假的 `200` 回执。

### 请求分发与隔离

- 池控制路由仅接受 `poolToken`；所有常规 runtime 路由（`/internal/managed-runtime/...`）及终端 WebSocket 升级均拒绝 `poolToken`（401），严格按槽位各自 Bearer token 的常量时间查找分发到对应 `subApp`。
- `managed-context-worker.ts` 内部无 `process.chdir()` 或进程级 cwd 修改；工具执行始终相对于各自槽位的 `ManagedContextMount` 解析，并通过 `runtimeSessionKey(boot.runtimeInstanceId, sessionId)` 隔离会话项目目录。
- 每个新注册槽位在 `LocalProcessRuntimeProvisioner` 返回 `RuntimeLease` 或将持久记录置为 `READY` 前，仍须通过标准 `HttpRuntimeTransport.attest(lease, request, seed)`（`/internal/managed-runtime/v3/attest`）双向校验。

### 持久生命周期、Drain 与故障恢复

- `LocalRuntimeStore` 磁盘记录只保存 `(handle, state, pid, started, endpoint, pooled)`，绝不写入 `poolToken` 或槽位 token。非池记录保持原有 6 键 JSON 格式不变（省略 `pooled`）；池记录额外持久化 `"pooled": true`，确保即使在 Broker 重启后也能永久识别该绑定属于池槽位。
- 池 worker 默认使用 `--max-old-space-size=2048`（尊重显式运维覆盖）替代单 Workspace worker 的 512 MiB 默认堆上限，避免最多 16 个并发槽位被人为限制在单 Workspace 的堆上限内。
- **Drain（`stopDrained`）**：当绑定槽位托管于当前 `LocalPhysicalWorkerPool` 追踪的池 worker 上时，`stopDrained` 仅调用 `/contexts/unregister` 卸载该槽位、校验 `stopped: true`、从 `owned` 移除租约并仅将该绑定置为 `RETIRED`，不杀死共享物理进程。
- **优雅停机与崩溃重启后的 Drain**：在优雅 durable `close()` 时，`LocalProcessRuntimeProvisioner` 调用 `closeSharedWorkersGracefully()` 让所有共享池 worker 收到 SIGTERM 干净退出（10 秒宽限后强杀兜底），正常重启绝不遗留孤儿池进程或无法释放的槽位。Broker 重启后，这些绑定的持久记录通过与非池 durable worker 停机期间死亡完全相同的 `processAbsent()` → `RETIRED` / `LOST` 标准对账路径恢复，`stopDrained` 在 `processAbsent()` 成立后干净完成。在 JVM 崩溃等非优雅退出（`close()` 未执行）场景下，存活的池 worker 继续通过各自绑定的槽位 token（`v3/attest`）被接管；`LocalRuntimeStore` 中的 `pooled` 标记保证 `stopDrained` 绝不落入单 worker 的 `worker.destroy()` 分支，对 `poolToken` 已不在内存的存活共享 worker 以可重试 `503 workspace_close_stop_unconfirmed` fail-closed 而不是误杀兄弟 Workspace。`attestOperatorStop` 对池记录支持凭 `processAbsent()` 或槽位 token 已被围栏的证明（`/v3/attest` 返回 HTTP 401 `managed_runtime_unauthorized`）完成运维恢复。
- **非持久释放（`stop`）**：仅在 `/contexts/unregister` 成功（或确认 worker 进程已死亡）后才从 `owned` 移除租约；若卸载遇到瞬时失败则以失败的 `CompletionStage`（可重试错误）向上返回并保留 `owned` 归属，使后续重试能够继续完成槽位清理。同 `seed` 的 `startPooled` 重试收敛到已拥有的在线 lease，不会冲突报错或在 `finally` 中误注销已发放槽位。
- **崩溃恢复**：若共享物理进程异常退出，既有绑定在 reconcile 时按 `NOT_FOUND`（`JOURNAL_LOST`）安全收敛，后续新的 provision 会自动拉起替代物理 Worker。

### 槽位上限与多池扩容

- Java `LocalPhysicalWorkerPool` 根据注册/卸载回执（`contextCount` / `remainingContexts`）记录每个在线池 worker 的权威 `activeSlots` 计数，并将新绑定分配给槽位数小于 `MAX_SLOTS_PER_WORKER = 16` 的池 worker。当已有池 worker 达到 16 槽时，Java 会拉起新的物理池 worker，并在既有池 worker 释放容量后优先复用空闲容量。
- Node 侧独立强制 `MAX_MANAGED_RUNTIME_POOL_SLOTS = 16` 硬上限作为纵深防御，超出上限时返回 `503 managed_runtime_pool_full`。
- 在 `provider-options.cgroup-root` 或 `private-rootfs` 配置下绝不创建池槽位（`withPhysicalWorkerPool(true)` 在装配期抛出 `IllegalArgumentException`），在开启 Managed Extension 执行（设置了 `managedExtensionCacheDirectory`）时也绝不创建池槽位，同样排除 Linux cgroup 受限持久 unit 及 confined capability digest。

### 实测收益（macOS arm64、Node.js 24.18.1，各槽位预热一次 `read_file`）

| 工作区数 | 改前：N 个进程（总 RSS / 单进程中位冷启动） | 改后：池化（进程数 / 总 RSS / 全部槽位就绪耗时） | 节省 RSS            |
| -------: | ------------------------------------------- | ------------------------------------------------ | ------------------- |
|        1 | 1 进程 / 136.7 MiB / 233 ms                 | 1 进程 / 136.8 MiB / 295 ms                      | 0%                  |
|        4 | 4 进程 / 546.5 MiB / 228 ms                 | 1 进程 / 137.2 MiB / 319 ms                      | 409.2 MiB (74.9%)   |
|        8 | 8 进程 / 1,093.2 MiB / 219 ms               | 1 进程 / 137.0 MiB / 357 ms                      | 956.2 MiB (87.5%)   |
|       16 | 16 进程 / 2,185.5 MiB / 215 ms              | 1 进程 / 137.1 MiB / 444 ms                      | 2,048.4 MiB (93.7%) |

在已就绪监听的池 worker 上单槽 HTTP 注册中位数约为 ~2 ms。单进程 16 槽上限足以覆盖本地开发者常见的多 Workspace 并发场景，将常驻内存控制在约 137 MiB。

### 配置

- 配置项：`qwen.managed-agent.runtime-broker.physical-worker-pool-enabled`
- 环境变量：`QWEN_MANAGED_AGENT_RUNTIME_PHYSICAL_WORKER_POOL_ENABLED`
- 默认值：`application.yml` 中为 `false`；`application-managed-local.yml` 中为 `true`。

## 风险与权衡

- **故障半径**：共享物理池进程若发生未捕获崩溃或 OOM，最多影响该进程上的 `MAX_SLOTS_PER_WORKER`（16）个 Workspace（各自通过标准 Broker reconcile 路径独立恢复）。
- **持久模式 Broker 重启**：因 `poolToken` 仅驻留内存，重启前物理 Worker 上存活的槽位仍可通过数据库加密保存的槽位 token 经 `v3/attest` 接管，而重启后新创建的 Workspace 会启动新的池 Worker 进程。

## 验证结果

- **Node 单测与隔离测试**（`packages/serve/src/managed-runtime-pool-worker.test.ts` 及 `managed-context-worker.test.ts`、`managed-runtime-worker-routes.test.ts`、`managed-runtime-attestation-worker.test.ts`、`process-env-guard.test.ts`）：全部通过，覆盖严格 boot 校验、双 Workspace 同 `sessionId`/`callId` 并发 `read_file` 与 `run_shell_command`、跨 Workspace 路径逃逸拦截、跨 Workspace attest 409、pool/slot token 隔离以及单槽卸载不影响兄弟槽位。
- **Java 单测与真实 Worker 互通测试**（`LocalPhysicalWorkerPoolTest`、`ManagedLocalConfigurationTest`、`LocalProcessRuntimeProvisionerTest`、`DurableLocalProcessRuntimeProvisionerTest`、`LocalRuntimeProviderFactoryTest`、`RuntimeBrokerServiceTest`）：307 个用例通过（macOS 下 1 个 Linux 专属用例跳过），Checkstyle 与 SpotBugs 均 0 违规，包含真实 `node packages/cli/dist/index.js managed-runtime-worker` 多 Workspace 共享单进程、隔离、释放、持久 `stopDrained` 与崩溃替换验证。
- **真实 Local Managed Agent E2E（`qwen serve --managed`）**：通过 WebShell 创建 3 个独立 Workspace，实测共享 **1** 个物理 `managed-runtime-worker` OS PID（经 `LocalRuntimeStore` 与 `ps` 双重核验），双 Workspace 并发 `read_file` 与 `run_shell_command` 严格隔离，跨 Workspace 复用 `runtimeSessionId` 被 409 拒绝，通过 WebShell `/sessions/close` 关闭 Workspace C 后仅 C 转为 `RETIRED`（`1 RETIRED, 2 READY`，Session C 状态 `closed`），共享 PID 存活且 Workspace A/B 继续正常执行。
