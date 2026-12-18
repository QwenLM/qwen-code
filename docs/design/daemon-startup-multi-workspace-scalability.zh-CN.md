# Daemon 多工作区启动扩展性与后台任务延后设计（P1-5）

[English](daemon-startup-multi-workspace-scalability.md) | [简体中文](daemon-startup-multi-workspace-scalability.zh-CN.md)

- **状态：** 已实现并完成 A/B 实测验证
- **日期：** 2026-12-10
- **分支：** `perf/daemon-startup-multi-workspace`

## 问题背景

当 `qwen serve` 启动并加载 `N` 个持久化注册工作区（例如生产 Daemon 中常见的 23 个工作区）时，启动延迟与启动后瞬间的 CPU/IO 尖峰随 `N` 线性甚至超线性放大：

1. **全局设置层在启动期最多被重复读盘并解析 `4N` 遍：**
   - 监听前 `resolveStartupChannelSelection` 循环 `N` 个工作区调用 `loadServeFastPathSettings(cwd)`，但每次都重复读取并解析 `systemDefaults`、`user`、`system`、operator sandbox 配置、home `.env` 回退变量与 `realpathSync(homedir)`。
   - 当存在 `serve.channels` 时，`resolveChannelWorkspaceGroupsAtListen` 在监听时刻对全部 `N` 个非 SSH 工作区循环（任意 `N > 1` 均会触发，含 N=6 与 N=23），并在工作区数超过 `MAX_CHANNEL_CONTROL_WORKSPACES`（`25`）时额外在监听前再执行一次容量校验循环，每次循环为每个工作区调用完整 `loadSettings()` 与 `buildRuntimeEnvironment()`。未配置 `serve.channels` 时只运行 fast-path 扫描与 `buildRuntime()` 两轮循环（`2N`）。
   - `buildRuntime()` 串行循环 `workspaceInputs.slice(1)`，为每个工作区重复调用 `readOperatorSandboxSettings()` 与完整 `loadSettings()`。
2. **副工作区全部急切初始化并产生 `N` 个常驻空闲定时器：**
   - `buildRuntime()` 为全部 `N` 个工作区立刻实例化 `AcpSessionBridge`、`DaemonWorkspaceService`、providers/skills/daemon status providers 以及工作区文件系统的 ignore 规则。
   - 每个 `AcpSessionBridge` 在构造期即无条件启动独立 `setInterval` session reaper 并打印 `qwen serve: session reaper started`，导致即使零活跃会话也会产生 `N` 个常驻定时器与 `N` 条刷屏日志。
3. **启动瞬间后台任务争抢与同步恢复阻塞就绪：**
   - `server.ts` 对全部 `N` 个工作区立即调用 `startWorktreeRetention()`，而 `worktree-retention-scheduler.ts` 在注册时立刻触发 sweep 周期，导致启动瞬间对全部 `N` 个仓库并发/集中扫描 git scopes 与 worktree。
   - `buildRuntime()` 在 `markRuntimeReady()` 之前同步 `await recoverBranchWorktreePreparations(...)`，将完整运行时就绪阻塞在 git 与文件系统恢复扫描上。

## 目标

- 通过显式传入的启动快照，将 `N` 个工作区在启动期的 `system`、`system-defaults` 与用户 settings 文件重复读盘从 `O(3N)` 降为 `O(1)`；未显式传入全局 snapshot 的普通调用，保持这两种 loader 默认的实时热读行为。
- 只允许协作能力计算按 stat 指纹校验并复用跨调用全局层快照；workspace settings 仍实时读取。普通 `loadSettings()` 的 home `.env` 在每次加载时热读；启动期 `loadServeFastPathSettings()` 的启动快照则刻意只捕获一次并供该次扫描复用，不属于 O(1) 实时热读目标；协作专用读取器刻意跳过 `loadEnvironment`。
- 彻底消除空载工作区的 session reaper 定时器与启动日志刷屏（空载时 0 个定时器、0 条 reaper 启动日志；任意数量工作区存在活跃会话时，整个 Daemon 最多维护 1 个共享定时器）。
- 实现副工作区零副作用轻量化构造，并将重组件（status/providers/skills providers 及 `.gitignore`/`.qwenignore` 规则加载）延迟至首次实际访问时按需初始化，同时完全保留 `WorkspaceRegistry` 的既有同步只读契约。
- 为 `worktree-retention-scheduler.ts` 增加可配置的首次 sweep 启动退避（生产 `runQwenServe` 默认 30s；直接调用 `startWorktreeRetention` 的测试、手动触发与运行期动态注册保持 0ms 立即触发），且不改动既有 sweep 清理逻辑。这是**退避，不是按工作区错峰**：启动期每个注册拿到的都是同一个延迟，但各自从注册时刻起算。共享定时器跟踪最近的截止时间，并不保证同一周期全部到期。per-registration 期限的作用是把**动态**新增（延迟 0）与启动窗口隔离开，而不是把启动工作区彼此错开。
- 将 `recoverBranchWorktreePreparations` 移出 `buildRuntime()` 同步阻塞路径，改为在 `markRuntimeReady()` 后后台异步执行，并由 per-workspace in-flight promise 守卫保证并发请求一致性及 generation/`close()` 干净取消收敛。
- 保证 `run-qwen-serve.ts`、`server.ts` 与 `session-control-plane.ts` 均满足 `ts-file-size-ratchet` 行数上限。

## 非目标与边界隔离

为避免与其他并行启动优化切片及开放中的 worktree retention PR（`#19834` / `#19873`）发生冲突，本方案明确**不涉及**：

- 修改 `deferredChannelWebhookAuth`、`fast-path` 多 `--workspace`、`completeRuntimeStartup` 的 channel 解耦、以及 `core-runtime`/`server` 的 core 根 barrel 拆解。
- 修改 `worktree-retention.ts` 中的淘汰优先级、快照、共享根协调等核心 sweep 逻辑。
- 为 `loadSettings()` 本身引入跨调用或基于 TTL 的全局缓存；`loadSettings()` 快照按单次调用显式传入。启动批量循环在循环结束后即丢弃快照，而 `agent-collaboration-settings.ts` 将基于 stat 指纹校验的全局层快照与其既有的 per-workspace stat 缓存配对使用（任一全局 settings 或 home `.env` 文件 stat 变化立即失效，异常时清空不锁死）。

## 设计方案

### 1. 启动期全局 settings 层快照复用

- **`packages/cli/src/serve/fast-path-settings.ts`：**
  - 导出 `ServeFastPathGlobalScopesSnapshot` 与 `readServeFastPathGlobalScopesSnapshot({ operator? })`，一次读取 `operator`、`system`、`systemDefaults`、`user`、预合并的 `initialTrustCheckSettings`、`realHomeDir` 与 `homeEnvFallback`。
  - 在 `ServeFastPathLoadOptions` 中新增可选字段 `globalScopesSnapshot?: ServeFastPathGlobalScopesSnapshot`，并消除单次调用内对 `isWorkspaceTrustedFastPath()` 的重复计算。
  - 在 `run-qwen-serve.ts` 中复用开头已读的 `bootOperatorSandboxSettings`，让 primary `bootSettings` 与 `resolveStartupChannelSelection` 的 `N - 1` 个副工作区共享同一份惰性构建的 `ServeFastPathGlobalScopesSnapshot`；启动后动态路径（`startupChannelsForWorkspace`）仍保持实时读盘。
- **`packages/cli/src/config/settings.ts`：**
  - 导出 `GlobalSettingsLayersSnapshot` 与 `readGlobalSettingsLayersSnapshot()`，一次完成 `operatorSandboxSettings`、`system`、`systemDefaults`、`user`、`qwenHomeRedirectWarning`、`realHomeDir`、`homeEnvFallback`、`initialTrustCheckSettings` 与全局 `errors` 的读取、迁移及环境变量解析。
  - 在 `LoadSettingsOptions` 中新增可选字段 `globalLayersSnapshot?: GlobalSettingsLayersSnapshot`。传入快照（且非 snapshot 模式）时，`readSettingsLayers` 每次加载都分别克隆两次全局 scope 的 `originalSettings`：一次使用实时的 home `.env` fallback 解析占位符，另一次用于保留返回 `LoadedSettings` 中隔离的原始值。它复制全局 `errors` 数组（保持 `FatalConfigError` 错误报告一致），跳过三个全局设置**文件**的重读。它仍会读取当前工作区的 `.qwen/settings.json`，并在每次调用时实时重读两个 home `.env`，因此省掉的是设置文件，而不是全部全局输入。
  - 在以下 4 处多工作区批量加载路径复用 `GlobalSettingsLayersSnapshot`：
    1. `resolveChannelWorkspaceGroupsAtListen()` 覆盖全部 `N` 个非 SSH 工作区（包含任意 `N > 1` 启用 channel 时的监听期无条件调用，以及 `N > 25` 时的预监听容量校验）；
    2. `buildRuntime()` 的 primary 与 `workspaceInputs.slice(1)` 循环（同时复用 `operatorSandboxSettings`，消除 `N - 1` 次 `readOperatorSandboxSettings()` 调用）；
    3. 运行期 `resolveChannelWorkspaceGroups` 的多工作区校验循环；
    4. `packages/cli/src/serve/server/agent-collaboration-settings.ts` 中通过基于全局文件 stat 指纹校验的全局层缓存复用（任一全局文件变更立即失效、出错不锁死缓存、启用 `skipLoadEnvironment: true`，并提供 `.forPass()` 使 `GET /capabilities` 与 `anyAgentCollaborationEnabled()` 每次遍历只计算一次工作区无关的全局 stat 指纹，同时保留逐工作区 stat 实时校验）。

### 2. 副工作区轻量化构造与共享 Session Reaper

- **共享且按需启停的 Session Reaper（`packages/acp-bridge`）：**
  - 新增 `packages/acp-bridge/src/shared-session-reaper.ts`，导出 `SharedSessionReaper`、`SessionReaperParticipant` 与 `createSharedSessionReaper()`。
  - 在 `bridgeOptions.ts` 的 `BridgeOptions` 中新增可选 `sharedSessionReaper?: SharedSessionReaper`。
  - 调整 `session-control-plane.ts`：
    - 构造 `AcpSessionBridge` 时 `byId.size === 0`，**不启动**任何 reaper 定时器，也**不输出** `qwen serve: session reaper started`。
    - 传入 `sharedSessionReaper`（Daemon 生产路径）时，bridge 在 `byId.size` 从 `0` 增至 `> 0` 时调用 `notifyActive`，在 `byId.size` 回到 `0` 或 `shutdown()` 时调用 `notifyIdle`。共享调度器在所有含活跃会话的工作区间最多维护**唯一一个** `.unref()` `setInterval`，记录并隔离单个 bridge 的异常（`qwen serve: session reaper failed: ...`），仅在空闲转活跃时打印一次 `qwen serve: session reaper started`，并在全部 bridge 归零后自动停止定时器。
    - 未传 `sharedSessionReaper`（独立调用或单测）时，bridge 刻意保留上游原有的私有 reaper，包括构造时即启动定时器的行为；零空载定时器只适用于 Daemon 显式注入共享 reaper 的路径，不适用于这个兼容回退。私有调用方的 `sessionReaper.start()` 仍保持幂等。
- **副工作区懒 providers 与懒 filesystem ignore 规则：**
  - 新增 `packages/cli/src/serve/lazy-workspace-providers.ts`，为 `DaemonStatusProvider`、`WorkspaceProvidersStatusProvider` 与 `WorkspaceSkillsStatusProvider` 提供懒初始化包装（未实例化时 `invalidate` 与 `dispose` 均为零开销空操作）。`buildRuntime()` 构造副工作区时使用该包装，使未访问的副工作区不分配 status/skills 管理器映射表与监听器状态。
  - 更新 `packages/cli/src/serve/fs/workspace-file-system.ts`：`createWorkspaceFileSystemFactory` 仍在构造期同步完成 `canonicalizeWorkspaces` 与 `assertNoNestedWorkspaces` 安全校验，但将 `loadIgnoreRules()`（`.gitignore`/`.qwenignore` 读盘与规则编译）推迟到首次实际 WorkspaceTable 使用时执行并缓存，底层 `Ignore` 实例刻意不做冻结。

#### 设计权衡：轻量化 `AcpSessionBridge` / `DaemonWorkspaceService` vs 完整懒代理

我们评估了将副工作区的 `AcpSessionBridge` 与 `DaemonWorkspaceService` 整体包装为懒代理的方案，最终明确采用**「零副作用轻量化构造 + 重组件懒初始化 + 共享按需 reaper」**：

1. `WorkspaceRegistry`、`/daemon/status`、`/workspaces`、`sessionOwnerIndex`、trust 热重载协调与工作区移除路径均同步直接读取 `runtime.bridge`（如 `sessionCount`、`getStats()`、`listSessions()`、`shutdown()`），且现有集成测试会直接断言启动期副工作区 `createAcpSessionBridge` 与 `createDaemonWorkspaceService` 的装配参数。
2. 移除 `AcpSessionBridge` 构造期急切启动的 `sessionReaper` 定时器，并延迟 `.gitignore`/`.qwenignore` 读取及 status/skills/providers provider 初始化后，副工作区 `AcpSessionBridge` 与 `DaemonWorkspaceService` 的构造已做到零磁盘 I/O、零子进程、零定时器、零日志输出。
3. 若强行对 `AcpSessionBridge` 做完整懒代理，不仅需要复制一套关闭、generation 失效与生命周期状态机，还会显著增加 trust 热重载与工作区移除路径的复杂度，而节省的纯内存对象分配时间不足 0.1ms/工作区。

### 3. Worktree Retention 首次扫描启动退避

- **`packages/cli/src/serve/server/worktree-retention-scheduler.ts`：**
  - 在 `registerWorkspaceRetention()` 中新增可选 `initialDelayMs?: number`（默认 `0`）。
  - 采用 per-registration `notBefore` 截止时间（`Date.now() + initialDelayMs`）门控，而非单个调度器级全局开关：
    - 启动期带 `initialDelayMs > 0` 的注册在到达 `notBefore` 前同时被 `runSchedulerCycle()` 与 `reconcileSchedulerTimer()` 过滤，统一由单个 `.unref()` `setTimeout`（`initialDelayTimer`）到期唤醒。
    - 运行期动态新增带 `initialDelayMs = 0` 的工作区（例如 `POST /workspaces`）时，仅该新注册立即可扫并执行，不会缩短或取消既有启动工作区的 30s 退避窗口。
    - 启动退避定时器到期且至少一个延迟注册的截止时间已到时，`reconcileSchedulerTimer()` 会重启共享常规周期定时器，避免更早注册的动态 `initialDelayMs = 0` 工作区的 30s 周期 tick 随后清空启动扫描守卫，在启动工作区刚完成退避扫描后立刻重复扫描；周期筛选使用的时间基准同时复用于尾部退避定时器的重装，确保恰好在周期捕获与定时器重装之间到期的错峰注册不会被漏排。
    - 手动/归档触发 `triggerWorktreeRetentionSweep` / `triggerWorktreeRetentionSweepForCoordinator` 时，清除该 registry 下所有注册的 `notBefore`、取消 `initialDelayTimer`（防止原截止时刻多跑一次）、重新对齐常规周期并立即调度。
  - 最后一个处于退避期的工作区 `stop()` 时清理 `initialDelayTimer`，杜绝定时器泄漏。
- **`packages/cli/src/serve/server/worktree-retention.ts`、`server.ts`、`run-qwen-serve.ts`：**
  - 导出常量 `DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS = 30_000`。
  - `startWorktreeRetention()` 默认仍为 `initialDelayMs = 0`，保证现有 `worktree-retention*.test.ts` 不变慢且不改语义。
  - `runQwenServe` 向 `createServeApp` 传入 `worktreeRetentionInitialDelayMs`（生产默认 `30_000`，可通过 `RunQwenServeDeps` / `ServeAppDeps` / `startWorktreeRetention` 参数覆写，不新增用户向 CLI 参数）用于启动期工作区批量注册；运行期经 `startScheduledTaskKeepaliveForWorkspace` 动态加入的工作区使用 `initialDelayMs = 0`。

**discovery 仍是安全边界。** 动态新增注册本身才有资格参与那次提前扫描；为证明共享根、信任与 containment 归属，仍可能遍历整个 registry 做 scope discovery（包括非激活条目），这部分并不承诺 O(1)。避免启动扫描绝不能绕过这些归属检查。

### 4. `recoverBranchWorktreePreparations` 后台化与 In-Flight 守卫

- **新增 `packages/cli/src/serve/branch-worktree-recovery-tracker.ts`：**
  - 按工作区与 generation guard 统一追踪延迟和进行中的分支 worktree 恢复任务。
  - `schedule({ workspaceCwd, generationGuard, run })` 注册恢复任务但不立即启动，并返回屏障回调 `() => Promise<void>`。
  - `startPending()` 在 `markRuntimeReady()` 之后将全部待执行恢复任务提交到后台异步运行。
  - 若在 `startPending()` 执行前已有请求抵达并调用该屏障回调，追踪器会在 generation 未关闭时立即惰性启动该工作区的恢复任务并等待其结清，避免死锁与竞态。
  - generation 关闭（`WorkspaceGenerationClosedError`）会取消尚未启动的任务，并通过 `assertGenerationOpen` 静默中止进行中的扫描。
  - `drainWorkspace(workspaceCwd, generationGuard)` 与 `drainAll()` 保证工作区移除、trust 协调切换及 Daemon `close()` 等待进行中的恢复任务收敛；`generationGuard` 为必填，用于把取消与结清限定在该 generation，使同一工作区上的替换 generation 已排定的恢复不被误取消。
- **消费者接入：**
  - 在 `WorkspaceRuntime` 上增加可选 `waitForBranchWorktreeRecovery?: () => Promise<void>`。
  - `buildRuntime()` 改为调度恢复任务而不阻塞 `runtimeReady`，并在 `markRuntimeReady()` 之后立即调用 `branchWorktreeRecoveryTracker.startPending()`。
  - `POST /session/:id/branch`（带 `worktree`）、`POST /session/:id/worktree-reset`、`session-worktree-restore.ts` 及 `sweepWorktreeRetentionOnce` 在操作分支 worktree journal 或 checkout 前等待 `runtime.waitForBranchWorktreeRecovery?.()`，并随后再次校验 `runtime.generationGuard?.assertOpen()`。
  - 对 `POST /session/:id/worktree-restore`，排空位于路由处理器中**忙碌/live 判定之上**，而不只在 restore helper 内部。该路由不设置 reset-pending 围栏，因此恢复期间投递的 prompt 会被放行；若用屏障之前的 `busy=false` 做判定，就会把活跃回合的 checkout 归档移走。请求体校验仍排在最前，畸形请求立即失败而不必等待恢复。忙碌读取到归档移动之间残余的窗口早于本改动（清理预分类与归属锁本来就有 await），本改动不加宽它。

## 风险与缓解

- **全局快照过期风险：** `loadSettings()` 本身绝不做跨调用缓存；启动批量循环（`resolveStartupChannelSelection`、`resolveChannelWorkspaceGroupsAtListen`、`buildRuntime`、运行期 channel 分组）在单次同步循环结束后即丢弃快照；`agent-collaboration-settings.ts` 持有与其既有 per-workspace stat 缓存同构的 stat 指纹校验缓存 `cachedGlobal`（覆盖 `system`、`systemDefaults`、`user`、当前 `QWEN_HOME` 配置下实际读取的用户级 `.env` 路径，以及 `getOperatorSettingsPaths()` 的 operator 配置路径），任一 stat 变更立即失效、出错清空不锁死。所有热重载与持久化路径仍不传快照、实时读盘。
- **`LoadedSettings` 跨工作区可变对象串扰：** `readSettingsLayers` 为每个工作区通过 `structuredClone` 克隆预解析全局对象，彻底隔离修改。
- **后台恢复与并发请求竞态：** 消费 preparation 的创建、重置、恢复与 retention 入口在操作前均等待 `runtime.waitForBranchWorktreeRecovery?.()`；若请求早于 `startPending()` 到达，屏障会立即惰性触发恢复并等待结清。worktree handoff 则在现有 session 的 ownership operation 内生成新的 auto slug，不消费 prepared journal，不能笼统说这条独立路径也需要同一恢复屏障。
- **文件行数棘轮回归：** 新建内聚小模块（`shared-session-reaper.ts`、`lazy-workspace-providers.ts`、`branch-worktree-recovery-tracker.ts`、`retention-stop-tracker.ts`），确保 `run-qwen-serve.ts`、`server.ts` 与 `session-control-plane.ts` 均满足棘轮上限。

### 与上游生命周期机制的互操作

后续 main 引入了每工作区容量淘汰、OpenAI 日志/空目录/debug 日志
housekeeping，以及该控制器里的私有空闲 TTL reaper。两种职责必须分开：

- 容量淘汰保留上游的准入、预留、最短空闲与在途工作防护；其按需回调不是
  启动期的空载定时器。TTL 链路还使用 `hasLocalIdleEvictionBlocker` 与
  `entryIsAutoCloseCandidate`，所以 pending 权限请求、进行中的 prompt、
  运行中的后台任务、传输中附件、prompt 结清宽限期都不能仅因条目“看起来旧”
  而被绕过。
- `createSessionIdleControls` 把宿主已有的可选 `sharedSessionReaper` 传入
  `createIdleSessionReaper`。工厂让同一段 TTL 扫描既可由宿主共享 participant
  使用，也可走原有私有控制器，daemon 路径不再同时保留两套扫描实现。session map
  为空时不激活 participant；某工作区出现活跃 session 后，其控制器才进入共享
  timer。空桥退出 timer 不影响其他工作区继续淘汰，最后一个活跃 participant
  退出时停表，之后的新 session 可以重新激活。关闭时各 bridge 独立注销。
- 直接使用共享底层 API 时，非有限值及超出范围的正 interval 会被拒绝，
  `<= 0` 仍保留禁用语义。周期重算保留每个 participant 已等待的时长。
  私有回退的 `stop()` 也是该实例的终态，bridge teardown 后迟到的
  close/channel cleanup 不得重新创建 `.unref()` interval。
- 未注入/默认工厂仍保留原来的私有 `.start()` 生命周期，包括直接扫描语义和
  `unref()`，并加入幂等保护，不能让同步入口叠加多个私有 timer。只有宿主显
  式传入共享实例时，才切换为由活跃 session 驱动的共享注册表。
- 整个 daemon 只有一次 housekeeping 挂载。首次退避 marker 计算接收已捕获的
  `initialGlobalLayersSnapshot`，避免为每个初始工作区重复读取三份相同全局层
  来挑选 marker 路径；各工作区自己的文件与信任边界仍独立处理。
  `runDaemonHousekeepingPass` 不接收、也不透传此 snapshot，因此 retention
  清理中的全局和工作区设置读取仍是热读。任何破坏性 sweep 都不新增依赖快
  照的提前结束捷径。

永久用例同时验证计时与边界：默认启动幂等，注入实例在无 session 时不建表、
活跃后启用、停止后不能复活。移除共享输入会恢复按工作区常驻 timer 的失败
场景；移除启动 snapshot 会恢复全局设置的按工作区重复读盘。housekeeping
测试还断言首次退避调用接收 snapshot，而后续清理调用不携带它。

## 验证与 A/B 实测计划

1. **单元测试与集成测试：**
   - `fast-path-settings.test.ts`：快照复用结果一致性与读盘次数验证。
   - `settings.global-layers-snapshot.test.ts`：`readGlobalSettingsLayersSnapshot()` 一致性、变更隔离、错误透传、迁移/重定向承接及默认热读不变性。
   - `shared-session-reaper.test.ts`：空载 0 定时器 0 日志、多 bridge 共享 1 个定时器、全空闲后自动停表、单 bridge 异常隔离、注销保留幸存定时器以及独立 bridge 按需启停。
   - `worktree-retention-scheduler.test.ts`：启动退避同时推迟首次扫描与常规周期定时器、手动触发与 `initialDelayMs: 0` 注册立即打断退避、`stop()` 干净取消并重同步兄弟定时器、交错期限的尾部重武装。
   - `branch-worktree-recovery-tracker.test.ts`、`branch-worktree-recovery-consumers.test.ts` 与 `session-worktree-restore.test.ts`：后台延迟启动、并发屏障阻塞与惰性触发、generation 关闭取消、restore 先排空再判忙以及 `drainAll`/`drainWorkspace` 收敛。
   - `lazy-workspace-providers.test.ts`：未访问零实例化、未初始化时 `dispose()`/`invalidate()` 空操作、首次访问按需实例化并透传返回值。
   - `multi-workspace-startup-perf.test.ts` 与 `run-qwen-serve.test.ts`：验证多工作区启动全局读盘次数（含与不含 `serve.channels`）、零 reaper 刷屏、默认 30s retention 退避透传、`runtimeReady` 不被 `recoverBranchWorktreePreparations` 阻塞、并发屏障等待及关闭时按代排空。
2. **质量门禁：**
   - `npm run build && npm run bundle && npm run typecheck`
   - `npm run lint` 与 `prettier --check`
   - `scripts/tests/ts-file-size-ratchet.test.js`
3. **真实 A/B 性能对拍（隔离临时 `HOME`，1 vs 23 个持久化 git 工作区）：**
   - 交替顺序多轮对比 merge-base `origin/main` 与本分支构建产物（`bundle`），实测：
     - `processToListenMs`、`runQwenServeToListenMs`、`listenToReadyMs`
     - 启动阶段 `settings.json` 读盘次数
     - 启动的 session reaper 数量与 stderr 日志行数
     - 启动后前 5 秒 CPU/IO 活动（retention sweep 与 git 子进程次数）

## A/B 实测性能数据

在 Linux x86_64 环境下，于隔离临时 `HOME` 中以默认 `qwen serve` CLI 参数启动，历史对照基线为 `c1fe73cca83a`、历史执行代码为 `fa8d175fc3eb`（`npm run build && npm run bundle`），测试 1 个 vs 23 个持久化注册 git 工作区（均含 `.qwen/settings.json`、`.gitignore`、`worktree.maxRetained: 15` 且已信任）。耗时取 5 轮交替顺序（每臂先跑 1 轮丢弃预热）的中位数。

**复用到底省掉了什么。** 本段说的是 `loadSettings()` 的复用路径（`LoadSettingsOptions.globalLayersSnapshot`）。只有设置**文件**被提升为 O(1)：复用分支仍会实时调用 `getHomeEnvFallbackVars()`，因此两个 home `.env` 仍按工作区各重读并解析一次，捕获的全局 `errors` 数组也按调用拷贝。实时读 `.env` 是刻意为之——解析器先看 `customEnv` 再看 `process.env`，冻结它会让旧值在本次启动剩余阶段压过更新的环境值。因此 O(1) 声称的范围是三个全局**设置文件**，而不是全部全局输入。

serve 的 **fast-path** 扫描是另一条复用路径，生命周期也不同：`readServeFastPathGlobalScopesSnapshot()` 只捕获一次 home `.env` 兜底，`loadServeFastPathSettings()` 在该次启动扫描中对每个工作区复用它，且不做 stat 校验。这个冻结只限于启动期——快照是单次 `runQwenServe` 调用内的局部变量，只用于启动设置摘要与启动 channel 扫描。启动**之后**再激活工作区时刻意不传快照（`loadServeFastPathSettings(cwd)`），因此启动后被编辑过的文件会重新读盘。下表的 `.env` 计数是整进程合计，包含这两条路径。

**计数口径。** `qwen serve` 会带同样 argv 重新 exec 自身，因此 daemon 的工作分布在一棵进程树上。测量夹具是**本地 rig，不是仓库内提交的脚本**：它用 `--import` 钩子包装 `readFileSync` / `openSync` / `createReadStream` / `promises.readFile` / `promises.open`（并调用 `syncBuiltinESMExports()`，否则打包产物的 ESM 命名空间绑定看不到包装），每个 pid 各写一份计数，rig 按进程树求和；CPU 取同一进程树的 `utime+stime` 之和。仓库内的常驻守卫是 `multi-workspace-startup-perf.test.ts` 的进程内读盘预算，它统计单个 `runQwenServe` 进程内的 `readFileSync` 调用，而不是跨 re-exec 进程树。

夹具会**实体化全部三个全局作用域**——把 `QWEN_CODE_SYSTEM_SETTINGS_PATH` 与 `QWEN_CODE_SYSTEM_DEFAULTS_PATH` 指向真实文件——以及两个 home `.env` 路径，因此计数器按**精确路径**分类每次读盘，而不是按 `settings.json` 这个 basename 再以「是否在 `HOME/.qwen` 下」分桶。此前那个更窄的口径根本没有统计 `system-defaults.json`，还会把位于 `HOME/.qwen` 之外的 system 设置文件误算成工作区，因此只认证了三个全局作用域中的一个。下表所有确定性计数在 **5 轮中完全一致**。

| 指标                                     | 1 工作区（基线 → 本分支） | 23 工作区（基线 → 本分支） | 23 工作区变化                                                         |
| ---------------------------------------- | ------------------------- | -------------------------- | --------------------------------------------------------------------- |
| 全局 user `settings.json` 读盘           | 37 → 33                   | 257 → 34                   | **-86.8%**（-223）                                                    |
| 全局 system `settings.json` 读盘         | 37 → 33                   | 257 → 34                   | **-86.8%**（-223）                                                    |
| 全局 `system-defaults.json` 读盘         | 37 → 33                   | 257 → 34                   | **-86.8%**（-223）                                                    |
| 三个全局作用域合计                       | 111 → 99                  | 771 → 102                  | **-86.8%**（-669；O(1) 指启动阶段读盘有界，并非要求两个规模数值相同） |
| 工作区 `.qwen/settings.json` 读盘        | 14 → 10                   | 168 → 98                   | **-41.7%**（-70）                                                     |
| 全部设置文件合计                         | 125 → 109                 | 939 → 200                  | **-78.7%**（-739）                                                    |
| home `.env` 读盘（两个路径）             | 40 → 42                   | 260 → 176                  | -32.3%（-84）——**仍随 N 增长**，见下                                  |
| `.gitignore` 读盘                        | 2 → 0                     | 24 → 0                     | **-100%**                                                             |
| 启动期 `session reaper started` 日志行数 | 1 → 0                     | 23 → 0                     | **-100%**                                                             |
| 启动后 5s 内 worktree retention 全仓扫描 | 1 → 0                     | 1（扫全部 23 仓）→ 0       | **-100%**                                                             |
| 启动后 5s 内 `git` 子进程派生            | 2 → 1                     | 24 → 1                     | **-95.8%**（-23）                                                     |
| 稳定 3s 后，随后 5s 进程树 CPU 增量      | 100 ms → 90 ms            | 100 ms → 100 ms            | -10 ms / 0 ms（不作为收益声称）                                       |
| `processToListenMs`（5 轮中位数）        | 470 ms → 467 ms           | 486 ms → 447 ms            | -39 ms（宿主机噪声范围内）                                            |
| `runQwenServeToListenMs`（5 轮中位数）   | 76 ms → 97 ms             | 96 ms → 103 ms             | +7 ms（宿主机噪声范围内）                                             |
| `listenToReadyMs`（5 轮中位数）          | 1413 ms → 1524 ms         | 1686 ms → 1417 ms          | -269 ms（宿主机噪声范围内）                                           |
| 进程启动 → 就绪总耗时（5 轮中位数）      | 2019 ms → 1998 ms         | 2210 ms → 1871 ms          | -339 ms（宿主机噪声范围内）                                           |
| 就绪时刻进程树累计 CPU（5 轮中位数）     | 5130 ms → 5100 ms         | 5760 ms → 5050 ms          | -710 ms（宿主机噪声范围内）                                           |

**不属于启动期 O(1) 的部分。** 工作区设置以及请求或 MCP status 阶段的热读，不属于启动快照去重承诺；延迟恢复和 provider 初始化仍会在就绪后发生。这里的 O(1) 指特定启动快照的读盘有界，不是所有后续后台工作都没有额外读盘。

**口径说明：** 在共享宿主机暖页缓存且本地 JSON 文件较小的条件下，冷启动 Node/V8 的墙钟波动主导耗时行，故耗时行**不作为提速声称**，本分支也不声称启动更快。相邻两个 merge-base 之间耗时中位数的正负号发生翻转，而全部确定性计数逐字节不变——这本身就说明耗时行反映的是宿主机负载而非本改动。承重结论是确定性计数：**三个全局设置文件**的读盘都不再随工作区数增长（各 `257 → 34`，合计 `771 → 102`，且 N=23 的 102 与 N=1 的 99 是同一常量级）、全部设置文件合计 `939 → 200`、空载 session reaper `23 → 0`、首个 FS 请求前 `.gitignore` 读盘 `24 → 0`、**实测 5 秒窗口内** retention 扫描 `1 → 0`、`git` 派生 `24 → 1`。30 秒是配置的退避常量（`DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS`），由下方打包探针单独见证，而非由这两行 5 秒计数见证。从调度器注册日志到首次候选扫描日志，两个启动仓库分别耗时 30.063 秒和 33.169 秒，动态新增仓库为 65 毫秒。这些是本次夹具的观测值，不保证完成时间。

**不是 O(1) 的部分。** home `.env` 兜底在每次复用的 `loadSettings()` 加载时都会实时重读，因此其读盘仍随规模增长：N=1 为 42、N=23 为 176（基线分别为 40 与 260）。比例只描述那次旧对照在 N=23 的观测，不承诺每种规模或后续基线都单调下降。汇总的 per-PID 计数并不能把 N=1 时多出的两次 `.env` 读取归因于某个单独的额外缓存消费者，因此这里只陈述观察边界，而不声称已证明兜底是恒定时间、或所有全局输入都获得同等改善。该对照减少约三分之一而不是全部。把该兜底冻进快照确实能做到 O(1)，但刻意不这么做——原因见上文「复用到底省掉了什么」。

**撤回的声称。** 本文档早前版本写有启动后 5 秒 CPU 下降 75.0%（`320 ms → 80 ms`）。该数字在上述口径下**未能复现**，现予撤回。改用进程树计数并在就绪后加 3 秒稳定窗口后，本轮 N=1 的就绪后 CPU 低 10 ms（`100 ms → 90 ms`），N=23 持平（`100 ms → 100 ms`）；上一 merge-base 的运行曾显示两种规模均持平，负载更重的一次其中 N=1 更高（`80 ms → 360 ms`）。这些行的正负号已在相邻 merge-base 之间双向翻转过，而全部确定性计数逐项不变。这是设计的预期结果而非需要掩盖的回归：后台 branch-worktree 恢复与懒 provider 激活是把工作挪到就绪**之后**，而不是消除工作，因此就绪后窗口比「同样工作发生在就绪之前」的基线更忙是合理的。

### 真实打包产物端到端环境验证（零 mock）

在隔离临时 `HOME` / `QWEN_HOME` 中直接驱动编译打包后的 `dist/cli.js` 验证以下 3 项真实端到端场景：

1. **23 工作区启动 + 副工作区懒 providers 激活：** 23 个持久化 git 工作区启动后 0 条 session reaper 日志、0 次提前 retention 扫描，23 个注册全部 active；向 15 号副工作区请求 `/workspaces/<id>/runtime/skills` 与 `/workspaces/<id>/providers` 正常触发懒初始化并返回 HTTP 200。
2. **动态 `POST /workspaces` 的 per-registration 退避隔离：** 2 个启动工作区（各配 `maxRetained: 1` 且各有 2 个真实 git worktree）在 30s 启动退避期内保持不动。通过 `POST /workspaces` 动态注册第 3 个仓库（HTTP 201）后，retention 扫描立即触发且**只针对该新注册**——daemon 打出 `retention candidates workspace=<dynamic>`，两个启动仓库均无扫描日志行，其 worktree 全部完好。本探针刻意不断言淘汰数量：预埋的 checkout 被上游归属门禁（`session archive location is not unique`）保留，因此上限本身由 `worktree-retention-scheduler.test.ts` 见证，而非本探针。
3. **后台分支 worktree 崩溃恢复：** 在主工作区预埋真实陈旧未完成 branch-worktree journal 及孤立 git worktree，Daemon 就绪后后台恢复任务自动清理了 journal 与孤立 worktree。

### 变异验证

每条承重谓词都通过「删除或中和它并重跑其所属套件」来见证，每次运行后按 sha256 校验逐字节还原源文件。最初基线矩阵为 **11/14 击杀**；随后补齐了下述三项见证，形成
**14/14** 的覆盖矩阵：忽略快照复用、冻结 home `.env` 兜底、不重算 trust seed、分别丢弃三处 channel/boot 快照展开、忽略共享 reaper、tick 不淘汰空载 participant、忽略 retention 退避、手动触发仍保留退避、移除 restore 屏障、移除分支路由的 generation 复检、急切加载 `.gitignore`、急切构造 daemon-status provider。

其中 3 条变异最初**存活**，且每条都是真实覆盖缺口而非等价变异；三条都先补上见证再重跑矩阵：

- trust-check seed 的重算此前没有见证——既有 trust 用例只用字面量，捕获值与重算值恒等。现在用「捕获之后再改 home `.env`」让两者分叉。
- 启动读盘断言取的是 1 工作区与 6 工作区两臂的**差值**。在单个 boot 期调用点丢弃快照会给两臂各加一次读盘、差值不变，变异因此溜过。现改用绝对启动预算钉住。
- 共享 reaper 的 tick 侧淘汰被 `notifyIdle` 掩盖——用例走过的每条路径都已由它移除 participant。现在用「不调用任何 notify 就转为空载」的 participant 钉住 tick 本身。

**跟进轮（restore 决策顺序与收敛修复）。** 本轮首跑与定向复跑合计检出 **22/22 条变异**，其中 7 条来自上一轮。新增用例覆盖：先等待恢复结清、再读取 restore 忙碌状态、懒 wrapper 返回内层结果、reaper tick 越过抛异常的 participant 继续、注销后为幸存 participant 保留共享定时器、`stop()` 重新同步退避定时器、退避回调尾部的重新武装、占用判定查询 runtime 自己的工作区、复用时实时重读 home `.env` 兜底、复用时克隆 `originalSettings`、collaboration reader 复用其缓存的全局捕获、副工作区 daemon-status 调用点保持懒构造、hosted profile 跳过本地恢复、primary 屏障赋值、以及复用时重新施加主题别名归一化。

删除运行时处置时按代排空的用例原可能延后验证。原关闭测试中，末尾的全局排空掩盖了这处遗漏。现在测试保持恢复任务运行，检查处置逻辑在全局关闭清理之前，使用调度时的同一个 generation guard 排空对应工作区。

另有一条新增变异最初存活，原因是量具而非覆盖：屏障接线臂断言「50ms 后仍未结清」，而在高负载主机上**未挂屏障**的请求同样会超过该窗口，断言因此空转通过。该臂现在通过包装 tracker 统计屏障进入次数，并等待请求真正到达屏障；删掉赋值会让计数停在 0 并使等待超时。

### 上游合流的一处历史验证点

实际执行代码为 `fa8d175fc3eb`（merge-base `c1fe73cca83a`）：

- 全仓 build、bundle、typecheck 与 pre-commit 均通过。
- CLI 回归分组分别通过 13 个文件的 2294/2294、3 个文件的 37/37，以及 15 个 settings/文件系统兼容文件的 905/905。兼容组与定向组故意有文件重叠，这些是分组数字，不是去重后的测试总数。共享 reaper 通过 8/8。
- 五条 collaboration 同步评估变异均被检出，随后逐字还原源码并确认 git diff 为空。
- 四个计数格子各完成 5 轮，20 次启动的工作区注册全部完整，FS/git 钩子非空，各格子的确定性计数在重复轮中一致。零 mock 的真实打包 daemon 探针 14/14 全部通过。
- 用真实 `packages/cli/dist` 和 23 个工作区验证 capabilities：全局 settings stat 与 home realpath 由 46 降为 2，逐工作区 stat 仍为 46。修改全局配置后，紧接着的一次请求立即显示 23 个工作区启用且 ETag 改变。

### 后续 CI 与生命周期验证

实际执行代码为 `e42f3a8e39bf2fd631abbf2d662dc8ca9b3d2f2c`（A/B 仍使用同一精确基线 `c1fe73cca83a`）：

- 线上进程环境守卫发现 pass 工厂让协作开关被读取两次，而契约要求每个 server 实例读取一次。现构造时读取一次该进程级开关，在直接谓词和 pass 工厂间复用；工作区配置仍保持热读。环境/capabilities 定向测试及最终 31 文件 CLI 回归共 **3231/3231** 通过；共享 reaper **10/10**，tracker **11/11**（tracker 文件已包含在这 31 个文件内，不重复累计）。
- 新增见证覆盖共享定时器间隔重排、local 间隔在 reap 前后两条停止路径、tick 淘汰后重新激活、实际调用注入的 generation 断言，以及把解析出的 worktree-root 分别传给 service 构造与恢复入口。设计文档已改为真实屏障回调，不再写不存在的 `waitForSettled()` 方法。
- 修正会跳过所有用例的过滤器后，**7/7 生产变异均由目标断言检出**。只有实际到达目标用例并发生预期断言失败才算击杀，所有源文件均按原始 SHA-256 逐字还原。
- 五轮 A/B 计数保持确定：N=23 时三份全局设置合计 **771→102**，全部设置文件 **939→200**，home `.env` **260→176**（并非 O(1)）。真实零 mock、配置驱动的 23 工作区 capabilities 对拍，全局设置 stat 与 home realpath **46→2**，工作区 stat 保持 **46**；修改全局配置后紧接着的一次请求将全部 23 个工作区启用且 ETag 改变。另一个不传任何工作区开启配置、仅显式环境覆盖的真实场景也启用了全部 23 个受信任工作区。完整零 mock daemon 场景 **14/14** 通过（启动退避 **30.029 秒 / 33.109 秒**，动态注册 **44.7 毫秒**）。
- CI 中一次 bun+ink 对话框布局失败，在本机用锁定的 Bun 1.4.4 未复现：精确 base **3/3**、head **4/4** 通过。没有修改无关 UI 或放宽断言；这是已记录的复现边界，不声称 CI 已经转绿。
- preflight 元测试失败是独立于本 PR 的继承问题。精确 main 基线 run `49011588846` / job `150759876608` 的 annotations 与本 PR 分片及重试中的字面调用断言完全相同，不隐藏、不弱化这条继承红。旧 broker 评审阻塞项已由上游 #20056 修复，本 head 对应门禁最新 **10/10** 通过。

### 恢复归属与 drain 不变量

- live bridge 中的任何会话都能保护其所在的 worktree，不限于 journal 指向的目标会话。对会话当前 `effectiveCwd` 和存在候选的 journal `worktreePath` 分别做路径解析与真实路径规范化后，再应用 `isWithinRoot`；词法比较不能覆盖符号链接别名。候选返回 `ENOENT` 说明 worktree 已不存在，必须进入既有下游 Git 注册态检查与 journal/branch 终止收尾，不能因无关 live 会话永久留滞。session 路径失败及其他规范化失败仍保守视为 occupied。
- 恢复 pass 在动态导入前后、以及 session service 构造完成之后分别重新断言 generation；restore 另在入口及变更事务内重新断言 generation，即使未提供可选恢复屏障，这些断言也不能省略。带 worktree 的 `POST /session` 在等待恢复前校验原始 slug，同时保持既有 trust 与 Git 前置条件。主 workspace 的 `POST /session/:id/cd` 也要先等待既有恢复屏障并重新断言 generation，再迁移 live bridge 会话，避免迁移落入已通过占用检查、正在删除的 worktree。
- drain 必须等待已经开始执行的 recovery promise，包括运行中已观察到 aborted 状态的条目。生命周期取消与 drain 是各自独立的义务：测试须观察到真实 worktree、branch 和 journal 在恢复闸口释放前均保留，而不能只观察 promise 计数。
- daemon 启动已结清后才构造的主 runtime 仍接入共享 recovery tracker，并在 runtime ready 后启动其待执行恢复；不得给它分配孤立 tracker 或让延迟恢复永久不启动。

### 精确 head `2f471f9eebe52b939da282213b83df616eec2585` 的验证

这是合入基线 `5352cf29c1a93bff44a16b9ff7b4467cec478a18` 上 main（含 #20846 settings loader 移包）之后的精确生产 head。本 PR 的 `environment`/`settings` 改动已迁到 `packages/settings/src/config/`，CLI 旧路径仅保留纯 re-export；恢复屏障保留在 `session.ts` 并移植到抽出的 `session/worktree-ownership-routes.ts` handler（reset 与 restore）。此 head 上全仓 build、全 workspace typecheck、bundle 均 exit 0（`dist/cli.js` SHA-256 `8e00cfad1f1f66d37ba2a0aab0d59b6879f12c028489b59962d177783af19484`）；ACP 4 文件 **99/99**，CLI 18 文件 **2603/2603**，`process-env-guard.test.ts` **3/3**；变更文件 Prettier 与 ESLint 0 error；`check-serve-boundary.mjs` 通过；体积门生产 23 green/1 advisory/0 red、测试 19 green/3 advisory/0 red。真实隔离 bundle 验证 settings **8/8**、daemon **14/14**（动态工作区 candidate 345ms、启动 candidate 29.638s、陈旧 journal/孤立 worktree 清理、HEAD 不变）。两轮连续审计（合并解决、settings 迁移、barrier 移植、旧路径 import）未发现剩余本 PR 缺陷。之后唯一提交仅为文档更新；推送 head 的 CI 结果记录在 PR 描述中。

### 精确 head `68ffda1f398229df45dd9d67ef1e8ce5ce3dcbc5` 的验证

这是依次合入 main `ad44566a9327c00d67dfcabe38f85a98baaa6344` 与 `8c7e1097e5f74e03475af651bb05c1ddb87a3bcf` 后的生产 head。上游与本次改动文件重叠的部分已合入，未改变本 PR 的恢复屏障或共享 reaper 接线。此 head 上全仓 build、全 workspace typecheck、bundle 均 exit 0（`dist/cli.js` SHA-256 `069663be2c9da9576970ad4762e41cfea1fdac4dae2d3fadc96900287bf37a51`）；ACP 4 文件 **99/99**，CLI 18 文件 **2603/2603**，`process-env-guard.test.ts` 在 CI 的 60 秒测试上限下 **3/3**（本机默认 15 秒超时仅触发仓库扫描用例超时，无断言失败）；变更文件 Prettier 与 ESLint 0 error；`check-serve-boundary.mjs` 与 `git diff --check` 通过；体积门生产 23 green/1 advisory/0 red、测试 19 green/3 advisory/0 red。真实隔离 bundle 验证 settings **8/8**、daemon **14/14**（动态工作区 candidate 358 ms、启动 candidate 29.490 s 与 29.691 s、陈旧 journal/孤立 worktree 清理、HEAD 不变）。两轮审计（无方向生产 diff/合并审阅与对抗性边界审阅）只发现一处关于 generation 重断言位置的过时文档表述，已随文档跟进修正，未发现剩余本 PR 缺陷。仓库级净测试增长门仍是唯一已知失败项：净增 6,206 行测试超过 4,000 行，需要维护者在评论 7774067789 中请求的 `large-test-approved` 标签；受该门控制的检查据此跳过。之后唯一提交仅为文档更新；推送 head 的 CI 结果记录在 PR 描述中。

### 精确 head `5341d05a0d0d37acf95ce40c78932b6824d9815a` 的验证

这是合入 main `775bbd39b7e79eb2fd2211e9989c376f03565f6d`（#20815 recap 缓存）后的生产 head。上游对 `session-control-plane.ts`、`session.ts`、`server.test.ts` 的改动已合入，未改变本 PR 的恢复屏障、共享 reaper 接线或 settings 快照行为。此 head 上全仓 build、全 workspace typecheck、bundle 均 exit 0（`dist/cli.js` SHA-256 `6e2c11e887f1364c221b4261713c01fbcb5704c96fecebe3fd93fa4f7fdff9fb`）；ACP 4 文件 **99/99**；CLI 18 文件 **2603/2603**（首次并发矩阵运行在负载敏感的 1,027 请求 `server.test.ts` 用例上遇到一次宿主机负载超时，隔离重跑 **1/1** 通过，完整矩阵随后全绿）；`process-env-guard.test.ts` 在 CI 的 60 秒上限下 **3/3**；变更文件 Prettier 与 ESLint 0 error；`check-serve-boundary.mjs` 与 `git diff --check` 通过；体积门生产 23 green/1 advisory/0 red、测试 19 green/3 advisory/0 red。真实隔离 bundle 验证 settings **8/8**、daemon **14/14**（动态工作区 candidate 465 ms、两个启动 candidate 均为 29.004 s、陈旧 journal/孤立 worktree 清理、HEAD 不变）。两轮审计（合并重叠/静态扫描与自动化评审遗留项的对抗性边界审阅）未发现剩余本 PR 缺陷；自动化评审的 4 条 deferred 项仅属测试增强建议，在收敛姿态下仍为非阻断。仓库级净测试增长门仍是唯一已知失败项：净增 6,206 行测试超过 4,000 行，需要维护者在评论 7774067789 中请求的 `large-test-approved` 标签；受该门控制的检查据此跳过。之后唯一提交仅为文档更新；推送 head 的 CI 结果记录在 PR 描述中。

### 精确 head `87b6b27baa538de19c5931bfad6a37f80b7cceba` 的验证

这是合入 main `93a7bbdb77328336d7dd02772a80bf5cc5574a6b`（#20463 transcript compaction、#20938、#20953、#20818）后的生产 head。`daemon-housekeeping.ts` 的 import 冲突保留双方语义：既保留本 PR 的 `GlobalSettingsLayersSnapshot` 类型，也保留上游的 transcript-compact marker/sweep；上游 `compact.test.ts` 的 mock 路径改为 `@qwen-code/serve/support/utils/stdioHelpers.js` 以通过 serve 边界门禁。此 head 上全仓 build、全 workspace typecheck、bundle 均 exit 0（`dist/cli.js` SHA-256 `8c1afe0a0fdd7bb804698daab5588d6c045b2027bffb02c2eac1492d233da6a0`）；ACP 4 文件 **99/99**；CLI 18 文件 **2604/2604**；`compact.test.ts` **10/10**；`process-env-guard.test.ts` 在 CI 的 60 秒上限下 **3/3**；变更文件 Prettier 与 ESLint 0 error；`check-serve-boundary.mjs` 与 `git diff --check` 通过；体积门生产 23 green/1 advisory/0 red、测试 19 green/3 advisory/0 red。真实隔离 bundle 验证 settings **8/8**、daemon **14/14**（动态工作区 candidate 938 ms、两个启动 candidate 均为 29.463 s、陈旧 journal/孤立 worktree 清理、HEAD 不变）。两轮审计（合并冲突/边界 mock 修复与对抗性边界审阅）发现该上游边界 mock 问题并修复，未发现剩余本 PR 缺陷。仓库级净测试增长门仍是唯一已知失败项：净增 6,206 行测试超过 4,000 行，需要维护者在评论 7774067789 中请求的 `large-test-approved` 标签；受该门控制的检查据此跳过。之后唯一提交仅为文档更新；推送 head 的 CI 结果记录在 PR 描述中。

### 精确 head `5629e3f49b30f5bbf2b6a80feca034786ed64822` 的验证

这是合入 main `cfefb38835317442794e95662f4d0d17f7a02770`（#20949 sub-session 模型继承守卫）后的生产 head。该合并无文件重叠或冲突，后续 main 提交 `780cfdc51740` 相对本 head 也合并干净且无重叠。此 head 上全仓 build、全 workspace typecheck、bundle 均 exit 0（`dist/cli.js` SHA-256 `cd9f8b1e0153e149f3439b77f90c94ea713b26eea6065aa7a737e033a0c0ea4f`）；ACP 4 文件 **99/99**；CLI 18 文件 **2604/2604**；`compact.test.ts` **10/10**；`process-env-guard.test.ts` 在 CI 的 60 秒上限下 **3/3**；变更文件 ESLint 与 Prettier 0 error；边界与 diff 检查通过。真实隔离 bundle 验证 settings **8/8**、daemon **14/14**（动态工作区 candidate 242 ms、两个启动 candidate 均为 29.929 s、陈旧 journal/孤立 worktree 清理、HEAD 不变）。两轮审计（合并/边界验证与对抗性边界审阅）未发现剩余本 PR 缺陷。仓库级净测试增长门仍是唯一已知失败项：净增 6,206 行测试超过 4,000 行，需要维护者在评论 7774067789 中请求的 `large-test-approved` 标签；受该门控制的检查据此跳过。之后唯一提交仅为文档更新；推送 head 的 CI 结果记录在 PR 描述中。

### 精确 head `6881c540ee2e354d0ccafad6e9c8046d5b0ff25d` 的验证

这是合入 main `7ee86c378e309f78e7def7150e7fa5ecc25bdab5`（含 #20805、#20970，其中 relocated stdio helpers 的 mock 修正与本分支一致，使该测试改动从 PR diff 中消失）并修复沙箱验证报告 P3 启动 retention 发现后的生产 head。调度器新增一次性 `startupSweptRegs` 守卫，使某工作区在自己的启动截止时间被扫描后，不会在后续截止时间触发的合并 cycle 中被重复纳入；周期 interval tick 与手动触发会清除该守卫；新增的错峰截止回归用例覆盖在途 cycle 加 1ms 后另一截止时间的场景，原有两组双延迟用例改为断言周期 interval 之前每个工作区只扫一次。此 head 上全仓 build、全 workspace typecheck、bundle 均 exit 0（`dist/cli.js` SHA-256 `86f47529b1eaf95ca8a7075c5ca3011dab14d2294681d78260c72e9ab1315ace`）；ACP 4 文件 **99/99**；CLI 18 文件 **2605/2605**；`process-env-guard.test.ts` 在 CI 的 60 秒上限下 **3/3**；变更文件 ESLint/Prettier 0 error；边界与 diff 检查通过；体积门生产 24 项（23 green/1 advisory/0 red）、测试 22 项（19 green/3 advisory/0 red）。真实隔离 bundle 验证 settings **8/8**、23 工作区 daemon **15/15**，新增 B5：启动期候选扫描总计恰为 **23** 次、`duplicates=[]`（动态 candidate 483 ms、两个启动 candidate 均 29.595 s、陈旧 journal/孤立 worktree 清理、HEAD 不变）。两轮审计（合并/修复审阅与针对合并 cycle、手动触发、周期 interval 恢复的对抗性边界审阅）未发现剩余本 PR 缺陷；验证报告的 4 条变异覆盖缺口仅属测试增强建议，在收敛姿态下保留，其延续的非阻断发现继续披露。仓库级净测试增长门仍是唯一已知失败项：净增 6,282 行测试超过 4,000 行，需要维护者在评论 7774067789 中请求的 `large-test-approved` 标签；受该门控制的检查据此跳过。之后唯一提交仅为文档更新；推送 head 的 CI 结果记录在 PR 描述中。

### 精确 head `b0f06e290cb042f853acab7a657fa05604966b5c` 的验证

这是合入 main `1cd97e9955dc22ad4a08669775e7155373f256ca`（#20973）后的生产 head。在 `0cd79952` 上的新一轮沙箱验证已 **merge-ready**（531/531 断言、0 失败；真实 daemon hold33 对 23 工作区实测恰 23 次候选扫描，base 为 46），仅报告非阻断覆盖/清理观察。新增的手动触发后覆盖缺口（N4）现由调度器套件中的 `lets a manual trigger sweep again after a completed startup backoff` 固定；N5/N6 保留为防御性清理，延续的 M4/M16 测试增强建议在收敛姿态下保留。此 head 上全仓 build、全 workspace typecheck、bundle 均 exit 0（`dist/cli.js` SHA-256 `b1f78dd86ac37d0d6f73b6feb432262f1ab48714872112cbc9a549793c2d79a4`）；ACP 4 文件 **99/99**；CLI 18 文件 **2606/2606**；`process-env-guard.test.ts` 在 CI 的 60 秒上限下 **3/3**；变更文件 ESLint/Prettier 0 error；边界与 diff 检查通过；体积门生产 24 项（23 green/1 advisory/0 red）、测试 22 项（19 green/3 advisory/0 red）。真实隔离 bundle 验证 settings **8/8**、23 工作区 daemon **15/15**，B5 启动期候选扫描恰为 **23** 次且 `duplicates=[]`（动态 candidate 385 ms、两个启动 candidate 均 29.515 s、陈旧 journal/孤立 worktree 清理、HEAD 不变）。两轮审计（合并/静态扫描与针对手动触发、错峰截止、周期 interval 的对抗性边界审阅）未发现剩余本 PR 缺陷。仓库级净测试增长门仍是唯一已知失败项：净增 6,324 行测试超过 4,000 行，需要维护者在评论 7774067789 中请求的 `large-test-approved` 标签；受该门控制的检查据此跳过。之后唯一提交仅为文档更新；推送 head 的 CI 结果记录在 PR 描述中。

### 精确 head `e9c591967b998d7696575943d00ce341db710c9b` 的验证

这是合入 main `01d1c421ebfafca8389712adb581993db595e5f4`（#20958、#20773、#20951、#20715、#20968、#20959）后的生产 head。合并干净整合四个文本重叠文件（`session-control-plane.ts`、`session.ts`、`run-qwen-serve.ts`、`server.ts`）；所有恢复屏障与共享 reaper 接线保持不变。后续 main 至 `a74776e471e9` 与本 head 无文件重叠且合并预检干净。此 head 上全仓 build、全 workspace typecheck、bundle 均 exit 0（`dist/cli.js` SHA-256 `83736e940980e42a16af7f29c6e0269ed9c1cdc882002bf9c3557b02212dd134`）；ACP 4 文件 **99/99**；CLI 18 文件 **2606/2606**；`process-env-guard.test.ts` 在 CI 的 60 秒上限下 **3/3**；变更文件 ESLint/Prettier 0 error；边界与 diff 检查通过；体积门生产 24 项（23 green/1 advisory/0 red）、测试 22 项（19 green/3 advisory/0 red）。真实隔离 bundle 验证 settings **8/8**、23 工作区 daemon **15/15**，B5 启动期候选扫描恰为 **23** 次且 `duplicates=[]`（动态 candidate 347 ms、两个启动 candidate 均 29.635 s、陈旧 journal/孤立 worktree 清理、HEAD 不变）。两轮审计（合并/重叠审阅与针对恢复屏障/reaper/retention 的对抗性边界审阅）未发现剩余本 PR 缺陷。仓库级净测试增长门仍是唯一已知失败项：净增 6,324 行测试超过 4,000 行，需要维护者在评论 7774067789 中请求的 `large-test-approved` 标签；受该门控制的检查据此跳过。之后唯一提交仅为文档更新；推送 head 的 CI 结果记录在 PR 描述中。

### 精确 head `c74e9345744249b486584d2895bda08617b4450f` 的验证

这是合入 main `a970e3191a13e49202e184fc84657ed1f9b7bcb5`（含 `server.test.ts` 拆分为领域套件、live voice/daemon-cleanup 启动时 settings 读取、serve 模块迁移）并追加测试提交 `1567eee1ab35` 后的生产 head。`routes/session.ts` 冲突保留了恢复屏障与 generation 断言，并位于新的 `Promise.all([getCurrentBranch, getHeadCommit])` 之前；`server.test.ts` 采用 upstream 拆分后的文件，并把本 PR 的 interval-restore-hook 测试修复移植到 `server.sse-admission.test.ts`。所有恢复屏障与共享 reaper 接线保持不变。此 head 上全仓 build、全 workspace typecheck、bundle 均 exit 0（`dist/cli.js` SHA-256 `27355bf65645f643271b51c525ede8bd1e6491d81b590abbe87a506571d79885`）；ACP 4 文件 **99/99**；CLI 18 文件 **1008/1008**；相关拆分 server 套件 **577/577**（`server.session-create-cleanup.test.ts` 的一次宿主负载时序抖动隔离重跑通过，整文件 **31/31**）；`process-env-guard.test.ts` **3/3**；变更文件 Prettier/ESLint 0 error；`check-serve-boundary.mjs` 与 `git diff --check` 通过；体积门生产 23 green/1 advisory/0 red、测试 19 green/3 advisory/0 red。上游 daemon cleanup 新增一次固定的启动期 `loadSettings`（2 次用户 settings 读取），因此启动绝对预算对 1 与 6 工作区均放宽到 12 次读取，而 O(N) 差分门仍保持 <=2；启动性能套件 **6/6** 通过。真实隔离打包验证 settings **5/5**、3 工作区 daemon **9/9**（启动 candidate 于 33.761 s 各恰扫一次且 `duplicates=[]`、动态 delay-0 扫描 335 ms、capabilities ETag 稳定、零 session reaper）。旧 head `decb37be` 上的 verify 报告 `7794065194` 已完成且 merge-ready（89/89）；评审超时评论 `7809147933` 属程序性通知。推送 head 的 CI 结果记录在 PR 描述中；仓库级净测试增长门仍是预期失败项，需要维护者 `large-test-approved`（评论 7774067789）。

### 精确 head `2f627a923291f2b933eb1325516964907557a362` 的验证

这是 R39 打包 daemon 实测发现两处调度器缺陷后的生产 head：`707e8fea2e3a` 在启动退避截止到期时重启共享常规周期定时器，避免动态 `initialDelayMs = 0` 工作区更早的 30s interval tick 在退避扫描后立即清空启动守卫再次扫描；`2f627a923291` 让尾部退避定时器重装复用周期筛选的同一时间基准，确保恰好在周期捕获与重装之间到期的错峰注册仍被排定，而不会拖到下一次常规周期。两条回归用例分别钉住两条路径（调度器套件 **27/27**）。此 head 上全仓 build、全 workspace typecheck、bundle 均 exit 0（`dist/cli.js` SHA-256 `4e27d6ec4984122453f26cd73c46658274def86c986bea3d5c764e9656c6d158`）；ACP 4 文件 **99/99**；CLI 18 文件 **2608/2608**；`process-env-guard.test.ts` 在 CI 上限下无覆盖率 **3/3**；变更文件 Prettier 与 ESLint 0 error；`check-serve-boundary.mjs` 与 `git diff --check` 通过；体积门生产 23 green/1 advisory/0 red、测试 19 green/3 advisory/0 red。真实隔离 bundle 验证 settings 快照探针 **5/5**、3 工作区打包 daemon 探针连续三轮 **9/9**（`duplicates=[]`、启动 candidate 恰 3 次且约 32s、动态 delay-0 立即扫描、零 session reaper）。首轮实测发现重复/漏扫启动工作区，两处修复后重复运行均干净。两轮审计（静态 diff/边界扫查与对抗性启动截止/interval tick 审阅）未发现剩余本 PR 缺陷。仓库级净测试增长门仍是唯一已知失败项：净增 6,460 行测试超过 4,000 行，需要维护者在评论 7774067789 中请求的 `large-test-approved` 标签；受该门控制的检查据此跳过。推送 head 的 CI 结果记录在 PR 描述中。

### 精确 head `f7af636b86a8a16b76176eec4bf9db54000598de` 的验证

此处是晚于下文旧 head 快照、且在精确 base `2b4c3bed86b65f1c7af82bef6d38ca1a7e94992d` 上执行的结果，不重标旧数据。全仓 build、全 workspace typecheck、bundle 通过；CLI **20 文件 2477 用例**，ACP **10 文件 152 用例**。五个新生产变异都真正进入目标并由断言检出，均有正对照与工作 diff 逐字节还原。真实 daemon **14/14** 通过；保持 journal 期间单个 HTTP 请求未结清，释放后创建真实 worktree 和 ACP 子进程，35 个旧 journal/checkout 全清且 daemon 以 0 退出。五轮精确 A/B 计数以及 home `.env` 和 workspace settings 明确非 O(1) 的边界见公开 R20 评论。trusted-folder 序列化指纹作为值使用而不再被当文件 stat，真实文件系统 drain 用例也证明 generation guard 尚未关闭时 worktree、branch、journal 均保留。上述数字不构成启动提速或原生 macOS/Windows 实测声明。

### 同步合流验证（`f8aa4f0a9a1e` 历史快照）

这是绑定该 head 的历史结果，不是当前 head 的 CI 结论。下文各组实测数据均
归属各自注明的 base/head 提交。

合入上游 idle eviction、容量准入、housekeeping 和最新启动模块图瘦身后，
本段使用实际执行 head `f8aa4f0a9a1e` 与真正的 merge-base `68d0b1e9109a`
对拍。干净 before 臂保持原样，两臂都重新 build 并 bundle。1 个与 23 个
工作区各 5 轮交替采样，要求每次注册完整，确定性计数在同格内一致。

实测计数除了早期启动范围外，也覆盖新生命周期互操作：

| 计数                                         | N=1：before → after | N=23：before → after |
| -------------------------------------------- | ------------------: | -------------------: |
| 用户/system/system-defaults 每份设置各自读盘 |             39 → 33 |             303 → 34 |
| 三份全局层合计                               |            117 → 99 |            909 → 102 |
| 工作区设置读盘计数（明确非 O(1)）            |             15 → 11 |            191 → 121 |
| 三份全局层与工作区设置计数之和               |           132 → 110 |           1100 → 223 |
| `session reaper started` 日志                |               1 → 0 |               23 → 0 |
| 启动期 `.gitignore` 读取                     |               2 → 0 |               24 → 0 |
| 前 5 秒 git 派生                             |               2 → 1 |               24 → 1 |
| home `.env` fallback 读取（明确非 O(1)）     |             42 → 44 |            306 → 222 |

启动退避 marker 使用 `initialGlobalLayersSnapshot`，它不是常驻设置缓存。
全局配置修改后，下一次 capabilities 请求立即显示全部 23 个工作区启用，
ETag 同时改变，两臂的 `wsStatCount` 均保持 46。真实打包 base/head 独立测量
还显示，用户全局配置的 stat 为 **46→2**，home realpath 为 **46→2**，而逐
工作区 stat 为 **46→46**。

ACP/CLI 生命周期仍保留容量准入和进行中工作保护。真实 bridge 里有两条本地
prompt 等待子进程响应时，跨过 2 秒 TTL tick 仍保留 2 个 pending prompt 和原
session；放行后正常排空。陈旧 journal 不会在启动时重新恢复：孤立 worktree
及其 owner journal 在后台清除。`f8aa4f0a9a1e` 的真实进程 **14/14** 场景
覆盖 23 个工作区懒激活、动态注册的 retention 隔离，以及崩溃恢复中断路径。
从注册到首次候选扫描的实际时间按注册日志计（启动仓库 30.039 秒 /
30.040 秒），后动态注册的仓库在 54.1 毫秒后扫描，不会把启动仓库的截止时间
提前。所有工作区都不配置开启项时，显式注入的进程级协作开关仍启用全部
23 个受信任工作区。base/head 的 capability 对拍也分别对相同的两个精确
revision 执行过。

共享 reaper 的参与者是否活跃取决于实际是否还有 entry，而不是该 bridge 是否
正在停止。实际回收谓词仍检查 `isStopped()`，因此不会删除已停止 bridge 的
工作。真实的 runtime-stop 预算耗尽用例保留一个 `incomplete` session，并证明
runtime stop 完成后参与者会恢复激活，遗留 session 随后由 TTL 清除，共享定时器
再停止。恢复加载失败也会保留最深层原始错误原因。上述生命周期修复不破坏上游
模块图瘦身，也不把同步恢复重新放回 Daemon 启动路径。

本地根脚本元测试使用 CI 模式，不使用 watch 模式。唯一的 Node 26
`MODULE_TYPELESS_PACKAGE_JSON` preflight stderr 不匹配，是环境相关诊断 fixture，
不因此改动本 PR 生产源码；同文件、同 merge-base、同断言在 Node 22 下 **24/24**
通过。此证据与产品验证分开保留，不借机隐藏失败。

### 审计跟进：协作配置缓存的故障隔离

协作配置读取器只在全局层 capture 自身失败时使共享的全局快照失效。某个
workspace settings 文件损坏或暂时不可读时，只清理该工作区的 fallback
缓存，不清空兄弟工作区已经取得的有效全局快照。它返回 last-known 答案
（或 false），但不把 fallback 当成有效答案缓存。后续每一轮仍重新检查
全局文件的 stat；workspace 文件修复后会立即重读，真正的全局 capture
失败会重试，而不会冻结进缓存。回归覆盖包括连续坏工作区、修复后的工作区，
以及全局 capture 失败后的恢复。`readGlobalSettingsLayersSnapshot()` 也可能正常
返回一个带 `errors` 的快照，让默认 `loadSettings()` 抛出原配置错误，而不是
capture 自身直接抛出。这类快照仍交给默认 loader 处理本次读取，却不发布到共享
缓存，因此下一次调用即使 stat 指纹不变也会重新 capture；恢复成功后再次命中的
只有新捕获的无错快照。新任回归让 operator reusable preflight 的首次读取成功，
第二次实际全局层读取只注入一次 EIO，先核实错误确实进入快照，再核实下一次调用
恢复而不缓存旧错误，最后核实后续有效缓存命中。

对于导出接口允许的异构 interval，共享 reaper 同时记录最小名义周期与当前 timer
实际 delay。若因保留较慢参与者已经等待的时间而提前预约一次短周期，首次触发后
会把实际周期恢复为最小名义周期，而不是把短 delay 永久留给幸存 participant；仍然
只有一个 timer。回归保留较慢 participant 在首次回收后继续注册，覆盖下一次完整
周期：旧实现复现了 60 次（应为 1 次），新实现按预期再次回收。默认 daemon 仍给各
bridge 同一个 session reaper interval，因此这不是对默认 daemon 已发生该异构周期
问题的声称，也不是原生异步时序或墙钟受益承诺。

trusted-folder 的 stat 指纹已经是包含真实路径与签名的完整值，而不是
另一个需要 stat 的文件名。它作为值拼入 workspace 指纹，后续仅对实际的
workspace settings 路径执行 stat。每一轮仍然对 trusted-folder 文件本身保持
一次惰性 stat，每个 workspace 自己的 settings 校验也不省略；下一轮同样
重新校验。专项回归为该路径给出一个 sentinel 签名，检查后续 stat 不会收到
由路径与该 sentinel 拼出的伪文件名，而不是把包含 `=` 的合法真实路径一律
当成错误。

运行中 drain 的 abort 同样有独立安全职责，不能只看 generation guard 是否
已关闭。新增 `drainWorkspace` / `drainAll` 两臂使用生产 Git 抽象真正创建
worktree、branch 和 journal：让恢复的 session 查询保持等待，开始 drain 后
再释放查询，再核实破坏性 callback 没有删除这些物件。generation guard 始终
保持开放，且不把 wait/drain 最终结清单独当作可以删除的证据。这里对
filesystem 的探测同样有明确边界，不据此声称原生停止时序或其它平台的行为。

专项前后对照取 PR 的前一个 head（`2ff0afa81690`）与本修复。先用 23 个
有效且 trusted 的工作区预热 daemon，再把其中三个 workspace settings 文件
替换为目录，使 stat 指纹保持有效，同时让真实的 EISDIR 错误到达默认 loader。
模块加载计数钩子见证实际的全局 capture 调用，但不替换生产 loader 或文件
操作。两个臂的三个测量阶段均保持 23 个 trusted workspace。

| 实测请求窗口           | 全局 capture（前 → 后） | 全局用户配置读取（前 → 后） |
| ---------------------- | ----------------------: | --------------------------: |
| 三个故障工作区的请求   |                   5 → 0 |                      10 → 0 |
| 修复其中一个工作区后   |                   4 → 0 |                       8 → 0 |
| 修改一份全局用户配置后 |                   5 → 1 |                      10 → 2 |

故障工作区保留其局部降级语义；修复一个并修改全局配置后，预期启用数为
21，而非正常夹具的 23。这是针对该修复的编译 daemon 实测，不是 PR 对 main
的启动 A/B，也不表示墙钟提速。

## 验收标准

- 23 工作区启动期间各阶段全局配置读盘从 `O(3N)` 降至 `O(1)`，且解析结果语义完全等价。
- 23 工作区空载启动时 session reaper 数量为 `0`，`session reaper started` 日志行数为 `0`。
- 生产默认配置下启动后前 30 秒不触发 worktree retention 扫描（除非手动触发或动态新增工作区）。
- `runtimeReady` 不再阻塞等待 `recoverBranchWorktreePreparations`，同时到来的分支/worktree 操作正确等待其结清。
- 在明确提交上执行所有必需项目检查，并将真实结果同步写入双语设计文档与 PR 正文。上游或基线继承失败需通过独立基线复验归因；不得把未执行车道或历史提交的测量称为当前 head 的通过结果。
