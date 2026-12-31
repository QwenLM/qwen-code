# 将自动恢复渠道与 Daemon 启动就绪解耦并实现 Worker 多通道并发连接

[English](daemon-startup-channel-decouple.md) | [简体中文](daemon-startup-channel-decouple.zh-CN.md)

## 问题与目标

在 `qwen serve` 启动链路中，`completeRuntimeStartup()` 此前会同步等待 `manager.startInitial(opts.channelSelection)` 完成，直到所有 channel worker 子进程拉起、恢复休眠路由、逐个完成外部平台鉴权与 `channel.connect()` 并发回 IPC `ready` 之后，才调用 `markServeAppStartupReady()`、`publishLiveDiscovery()`、`clearRuntimeStartupTimer()` 与 `markRuntimeReady()`。在线上 TLS Daemon 重启日志中，端口监听至 `channel worker ready` 耗时达 14.7 秒，期间整个 Daemon 停留在 `daemon_runtime_starting`，导致 `qwen daemon start --wait` 长时间阻塞、普通 `qwen daemon start` 烧满 3 秒 settle 窗口，且早期 HTTP / Web Shell / ACP 请求全部受阻。

与此同时，在 channel daemon worker（`packages/cli/src/commands/channel/daemon-worker.ts`）内部，多通道连接采用串行 `for` 循环依次执行 `channel.connect()`，多平台远端网络 RTT 线性叠加。

本切片的目标为：

1. 将来自 `serve.channels` 的自动恢复渠道（`channelSelectionFromSettings === true`）与 Daemon `runtimeReady` 门控解耦，核心运行时挂载后立即对外提供 HTTP / Web Shell / ACP 服务，同时在 `/daemon/status` 中清晰暴露 `starting` → `running`（或失败降级）状态。
2. 保留显式 CLI `--channel`（`channelSelectionFromSettings === false`）的严格失败语义与启动超时约束，不静默降级。
3. 将 worker 内部多通道 `channel.connect()` 改造为并发连接，同时严格保留中止语义、`connected` 顺序确定性、失败时的 `disconnect()` 清理，以及单并发确认的 IPC 启动失败上报与 64 条截断协议。

## 设计决策

### 1. `serve.channels` 自动恢复后台化

- **按来源分流**：
  - 显式 CLI `--channel`（`channelSelectionFromSettings === false`）完整保留原有同步启动路径，继续设置 `closeServerAfterChannelWorkerStartupFailure = true` 并受 `runtimeStartupTimeout` 约束。
  - 来自配置的 `serve.channels`（`channelSelectionFromSettings === true`）既有契约本就是失败后降级记录 `channelRestoreFailures` 而不退出 Daemon。现改为在 `markServeAppStartupReady()` 之前同步触发后台渠道启动（消除 `publishLiveDiscovery()` 期间早期请求看到 `disabled` 或抢先创建控制器的窗口），随后不等待外部建连即依次完成 `markServeAppStartupReady()`、`publishLiveDiscovery()`、`runtimeStartupSettled = true`、`clearRuntimeStartupTimer()` 与 `markRuntimeReady()`。
- **启动超时隔离**：由于 `clearRuntimeStartupTimer()` 在后台渠道等待外部建连前即已清除，慢速外部网络不会触发 `runtimeStartupTimeout` 误杀已就绪的 HTTP 运行时；渠道子进程仍由 supervisor 自身的 `startupTimeoutMs` 护栏兜底。
- **`starting` 状态可见性**：在 `channelWorkerManager` 或初始 `ChannelWorkerGroup` 尚未产出实时 supervisor 快照前的短暂窗口内，`/daemon/status`（`runtime.channelWorker`、`runtime.channelWorkers`）与 `/workspace/channel` 基于活跃后台选择与监听时解析的工作区组投影 `state: 'starting'`（`transition: 'starting'`、`pendingSelection`）。待 supervisor 拉起并连接后无缝切换为实时快照（`starting` → `running`，失败时收敛为 `disabled` 并展示 `channel_restore_failed` 问题项）。
- **内聚辅助抽离**：将待就绪快照构造、恢复失败归因、worker TLS 信任检查及后台启动生命周期控制器抽离至 `packages/cli/src/serve/channel-startup.ts`，确保 `run-qwen-serve.ts` 行数回落至文件行数棘轮上限以下。

### 2. 并发、串行化与关闭生命周期不变量

- **与并发控制 API 严格 FIFO 串行**：在 `ensureChannelWorkerManager()` 实例化 `channelWorkerManager` 后、向等待该 Promise 的任何并发调用方（`PUT /workspace/channel`、`DELETE /workspace/channel`、`POST /workspace/channel/reload` 或迟注册工作区 `POST /workspaces`）返回之前，同步将 `startInitial(selection, { releaseLeaseOnFailure: true })` 入队为控制 lane 的首个操作，确保后续变更严格排在初始恢复之后。
- **失败释放 lease 在控制 lane 内原子完成**：通过 `startInitial()` 的 `{ releaseLeaseOnFailure: true }` 选项，在组解析、组构造或 `candidate.start()` 失败时，于同一 lane 槽位内原子完成候选停止与 pidfile lease 释放，再放行队列中后续的运维操作。由此彻底消除失败回调在 lane 外调用 `stopSelection()` 误杀后续 `PUT /workspace/channel` 的竞态；因为初始恢复在控制 lane 中先于任何后续运维变更结算，恢复失败写入的 `channelRestoreFailures` 也会在随后排队的运维选择提交时由 `channelRestoreFailures.clearAll()` 清除。
- **后台启动期关闭无泄漏、不阻塞**：
  - `ensureChannelWorkerManager()` 在每次 `await` 之后及赋值 `channelWorkerManager` 之前检查 `shuttingDown || channelControlDraining || runtimeStartupError !== undefined`，以带 `{ code: 'daemon_draining' }` 的错误拒绝，确保并发控制路由返回 503 而非 500。
  - `ChannelWorkerManager.shutdown()` 会立即对正在启动的初始组（`initialStartingGroup`）调用 `stop()`，使 `handle.close()` 在毫秒级终止尚未就绪的子进程而无需等待 30s `startupTimeoutMs`；若 `draining` 在 `resolveGroups()` 或 `candidate.start()` 期间置位，`applySelection` 直接中止而不提交选择。
  - `handle.close()` 依次等待在途的 `channelWorkerManagerStarting`、执行 `channelWorkerManager.shutdown()`（或清理尚未移交的 pidfile），并等待后台启动收尾完成，保证 `close()` 返回后不再有残留回调写入 pidfile 或误报 `channelRestoreFailures`。
  - 非停机场景的工作区移除（`disposeRuntime`）同样会等待在途的 `channelWorkerManagerStarting`，避免竞态跳过工作区渠道清理。

### 3. Worker 内部多通道并发 `connect()`

- **并发建连与确定性输出**：`runChannelDaemonWorker()` 通过 `Promise.allSettled` 并发启动所有已实例化通道的 `channel.connect()`，全部落定后严格按原配置 `channels` Map 顺序组装 `connected`，不受各平台网络 RTT 抖动影响。
- **IPC 失败上报串行通道**：`reportStartupToSupervisor()` 依赖无消息编号的 `channel_startup_report_ack` 进行确认，且 `channel-worker-supervisor.ts` 严格校验 `channel_startup_failures_truncated` 必须紧随满 `MAX_CHANNEL_STARTUP_FAILURES`（64）条 `channel_startup_failure` 之后到达。因此改造在并发执行 `channel.connect()` 的同时，将所有 `opts.reportStartup(...)` 调用串行汇入专用 `reportLane`，既确保同一时刻至多一条待确认 IPC 上报、快速失败无需等待慢速兄弟通道即可即时落账，又严格维持 64 条上限与截断标记的顺序协议。
- **联动中止控制器**：内部 `AbortController` 镜像 `startupSignal`，并在 `opts.reportStartup` 发生致命拒绝时立即中止所有仍在进行的 `channel.connect()`，进入统一启动回滚（`disconnectWorkerChannels`、`bridge.stop()`、`router.dispose()`）。全部通道连接失败时继续抛出 `No channels connected.`。

## 验证与 A/B 实测性能

### 功能与边界验证

- `packages/cli/src/serve/channel-startup.test.ts` 与 `packages/cli/src/serve/channel-worker-manager.boot-restore.test.ts` 覆盖待就绪快照投影（含 primary 与 registry 分支）、启动/迟注册失败归因（含 `all` 模式仅记日志）、lane 内原子释放 lease（含回滚释放 lease 抛错时仍丢弃已停止候选组以保证后续控制可恢复，以及 draining 早退/`resolveGroups` 路径上 `releaseLease` 抛错仍保留 `daemon_draining` 错误码），以及 `resolveGroups()` 与 `candidate.start()` 期间的立即关闭中断。
- `packages/cli/src/serve/run-qwen-serve.channel-decouple.test.ts` 与 `packages/cli/src/serve/run-qwen-serve.test.ts` 覆盖慢通道 `serve.channels` 下 `runtimeReady` 即时就绪与 `starting` → `running` 状态流转（含 `/workspace/channel` starting 投影与越过 `runtimeStartupTimeoutMs` 不误杀 HTTP 运行时）、失败记录 `channelRestoreFailures` 并释放 lease、启动中立即 `close()`（同时校验 stderr 与恢复失败记录为空，并含真实子进程 `ESRCH` 零孤儿验证）、构造期停机返回 503 且不构造 manager、启动中确定性 `PUT`/`DELETE`/`POST reload` 串行安全，以及显式 `--channel` 严格失败与超时语义不变。
- `packages/cli/src/commands/channel/daemon-worker.parallel-connect.test.ts` 与 `packages/cli/src/commands/channel/daemon-worker.test.ts` 覆盖 3 通道因果式并发重叠与配置序保序、65+ 并发失败下单在途串行上报与严格截断协议、部分失败 `disconnect()` 清理、`startupSignal` 在 catch 入口与 report lane 双边界的中止抑制，以及致命上报失败回滚。

### 交错 A/B 实测数据

采用 5 对交替顺序（AB/BA）对比 `origin/main`（`f52a79d5ab5`）与本分支构建产物（每轮独立 Node `v26.12.1` 子进程与隔离环境，保持相同 `packages/cli/` 解析深度）：

1. **Daemon `serve.channels` 自动恢复（真实拉起耗时 2,500 ms 后才发送 IPC `ready` 的子进程 worker）**：
   - `listen → runtimeReady` 中位数（均值）：**2,549.5 ms**（2,548.5 ms）→ **0.0 ms**（0.0 ms，监听返回前已完成就绪；**-2,549.5 ms**）。
   - `listen → 首个就绪 /daemon/status`（HTTP 200 且无 `daemon_runtime_starting`）中位数（均值）：**2,607.7 ms**（2,648.8 ms）→ **77.4 ms**（77.6 ms；**-2,530.3 ms / 降幅 97.0%**）。
   - 就绪瞬间 `runtime.channelWorker.state`：`running`（5/5）→ `starting`（5/5），后台于中位数 2,588.8 ms 正常收敛至 `running`（5/5）。
2. **Worker 多通道并发 `connect()`（3 个通道分别请求单次 RTT 300 ms 的本地 HTTP 模拟端）**：
   - 连接阶段（`首次 HTTP 请求 → sendReady`）中位数（均值）：**929.8 ms**（941.3 ms）→ **321.5 ms**（321.3 ms；**-608.3 ms / 降幅 65.4% / 提速 2.89×**）。
   - `runChannelDaemonWorker()` 总启动耗时中位数（均值）：**1,652.1 ms**（1,567.8 ms）→ **824.5 ms**（826.4 ms；**-827.6 ms / 降幅 50.1% / 提速 2.00×**）。
   - 服务端观测最大并发 `connect()` 数：**1**（5/5）→ **3**（5/5）；所有轮次 `connected` 顺序均稳定保持 `['bench-a', 'bench-b', 'bench-c']`。

_口径说明_：本地回环固定延迟用于确定性隔离调度与并发收益；生产环境中的绝对耗时降幅随实际外部平台握手延迟与配置通道数量线性变化。

## 状态

已完成实现，并通过单元测试、集成测试、真实子进程零孤儿验证、交错 A/B 性能实测、构建、打包、类型检查、Lint 与文件行数棘轮校验。
