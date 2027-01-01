# 新 ACP 子进程下的 `qwen serve` 持久定时任务调度器

[English](2027-01-01-serve-durable-cron-scheduler.md) | [简体中文](2027-01-01-serve-durable-cron-scheduler.zh-CN.md)

## 状态

已实现（两个 PR 中的第一个：普通持久任务调度；`gate` 执行留到第二个 PR）。

## 背景与问题

在旧 ACP 子进程（`packages/cli`）下，每个会话在子进程内启动 `CronScheduler`（`packages/core/src/services/cronScheduler.ts`），`qwen serve` 通过心跳保活（`packages/serve/src/scheduled-task-keepalive.ts`）和启动期会话恢复维持子进程计时。

切换到新 ACP 子进程（基于 `packages/harness` 的 `packages/qwen`）后，Web Shell 创建的持久任务不会触发：

1. 在 ACP 路径中，harness 的 `CronManager.ensureStarted()` 只在调用 `CronCreate` 时触发，会话新建或恢复时不会启动。
2. 两边任务文件不同：harness 读写项目内 `.qwen/scheduled_tasks.json`，serve 和 Web Shell 通过 `cronTasksFile` 管理 `~/.qwen/tmp/<project-hash>/scheduled_tasks.json`。

## 目标

1. 新子进程下，Web Shell 或模型通过 `CronCreate(durable: true)` 创建的持久任务由 `qwen serve` 到点触发，不需要用户打开会话，且在 serve 重启后继续有效。
2. 旧子进程的行为保持完全不变，仍由子进程自身调度。
3. 同一任务的同一时间槽在重启、双 daemon、TUI 占锁、手动运行并发下只触发一次。
4. 不修改 `packages/harness`。

## 范围边界

本 PR 包含：

- `packages/serve` 中基于能力握手启用的每 workspace 调度器，复用 `packages/core/src/services/cronScheduler.ts`。
- `packages/qwen` 产品层替换 `CronCreate` / `CronList` / `CronDelete`，将持久任务经 ACP RPC 交给 `qwen serve` 读写。
- 对暂不支持的 `gate` 任务和渠道投递任务在接口和 Web Shell 卡片上明确提示。

本 PR 不包含：

- `gate` 命令的自动执行（下一个 PR）。
- `qwen/control/channel-delivery`、多目标投递与后台结果补发。
- `/loop`、`ScheduleWakeup`、非持久任务及 TUI / headless 调度。
- 旧子进程的重构。

## 设计方案

### 1. `initialize` 能力握手

- 在 `packages/acp-protocol/src/child/meta-keys.ts` 定义 `DAEMON_SCHEDULED_TASKS_META_KEY = 'qwen.daemon.scheduledTasks'`。
- `packages/acp-bridge` 在 `initialize._meta` 中声明 `[DAEMON_SCHEDULED_TASKS_META_KEY]: 1`。
- `packages/qwen` 的 `QwenAcpServer.initialize()` 校验受信任父进程并收到该能力时，在响应 `_meta` 回写 `[DAEMON_SCHEDULED_TASKS_META_KEY]: 1`。
- 旧子进程忽略该键，`bridge.supportsDaemonScheduledTasks()` 返回 `false`，serve 绝不启动自身调度器。
- 启动或重启时若磁盘存在可运行的持久任务且尚未完成握手，`server.ts` 通过 `bridge.preheat()` 完成一次握手探测，无需用户打开 Web Shell 即可启用调度。

### 2. 复用旧 core 的 `CronScheduler`

在 `packages/core/src/services/cronScheduler.ts` 增加两个默认关闭的可选构造参数，保持旧路径不变：

- `durableOwnerMode: 'session' | 'workspace'`（默认 `'session'`）：`'workspace'` 模式下，未绑定任务继续与旧版 TUI / headless 共用 `scheduled_tasks.lock`（`isOwner`），绑定了会话的任务改用守护进程专用锁 `scheduled_tasks.daemon.lock`（`isBoundOwner`），避免旧版 TUI 占锁导致 Web Shell 绑定任务无人触发，同时双 daemon 间仍互斥；运行记录中的 `sessionId` 记录任务绑定会话；错过的一次性任务通知按绑定会话分组发送。
- `confirmBeforeFire: boolean`（默认 `false`）：持久任务的到点触发、补跑、过期最后一次触发和错过通知，都先通过 `updateCronTasks` 在文件锁内校验并原子落盘（周期任务校验任务存在、未禁用、无旧 `condition`、未落在 `prLink.coveredUntil` 覆盖窗口内且 `(t.lastFiredAt ?? 0) < stamp`；一次性/过期任务校验本次确实移除），落盘成功后再调用 `onFire`。若在 prompt 被接收前派发失败或被取消，一次性任务会以暂停态（`enabled: false`、`sessionDispatchFailed: true`）恢复，周期任务会标记 `sessionDispatchFailed: true`；prompt 一旦被接收即清除恢复快照，严格保持“同一时间点最多触发一次”。

### 3. serve 每 workspace 调度器与生命周期

`packages/serve/src/scheduled-task-scheduler.ts` 在 `supportsDaemonScheduledTasks() === true` 时为每个受信任 workspace 运行一个 `CronScheduler`：

- 安装 `setSkipDurableFire((job) => Boolean(job.gate))`，确保带 `gate` 的任务不触发、不推进 `lastFiredAt`、不删除。
- 在 workspace 的 `Storage.runWithResolvedRuntimeBaseDir` 上下文中执行读写与分发：
  - 未绑定任务复用从 `scheduled-task-keepalive.ts` 抽出的共享 `bindUnboundScheduledTask` 逻辑并去重。
  - `sessionMode: 'per_run'`（非 missed）复用 `dispatchTaskToFreshSession` 并传 `trigger: 'scheduled'`，成功记录子会话 ID，失败遵循原有路由校验与回退/一次性任务恢复语义。
  - 普通持久任务与 missed 一次性任务在会话未加载时先按需恢复会话，再发送普通 `session/prompt`；会话忙时经 `acp-bridge` FIFO 排队，不打断当前回合。
  - 启用 serve 调度后，keepalive 不再为计时心跳保活或自动复活空闲会话，仅保留文件监听、webhook 对账与未绑定任务绑定。
- 在 workspace 移除、runtime 换代（generation 关闭）、取消信任、任务或会话删除/归档、daemon 关闭时正确停止调度器、取消排队并释放锁。

### 4. 新子进程 Cron 工具与 ACP RPC

- `packages/acp-protocol` 在现有 `qwen/control/scheduled-task/create-current` 旁新增 `create`、`list`、`delete` 三个 RPC。
- `packages/acp-bridge` 校验 `callerSessionId` 归属当前连接、`promptId` 为活跃回合，并拒绝 standalone 会话。
- `packages/qwen/src/acp/daemon-cron.ts` 以 `AppPlugin` 方式在 `qwen serve` 启动时替换 `CronCreate` / `CronList` / `CronDelete`，不依赖旧 core 和 `acp-bridge`：
  - `durable: true` 经 serve RPC 读写且不调用 `cronManager.ensureStarted()`；对 `maxTurns`、`maxCredits`、`permanent`、`expiresDays` 明确报错，绝不静默忽略。
  - `durable: false` 继续走会话自身的 `CronManager`，并透传 `getCustomContextFromContext()` 的 `customContext`。
  - `CronList` 合并持久与会话内任务；`CronDelete` 按归属删除并在同名冲突时报错。
  - `CronCreate` 仅在 `durable: true` 时触发 `ask` 权限确认，非持久任务保持 harness 原有的默认放行（`cron_create_default.allow`），不影响 `/loop` 等会话内定时任务。

### 5. 暂不支持情况的提示

- 带 `gate` 的任务：开启 serve 调度时，REST 视图返回 `nextRunAt: null` 和 `gateSchedulingUnsupported`，Web Shell 卡片明确展示暂停原因；“立即运行”保持现有行为。
- 配了渠道投递目标的任务：照常运行，结果留在会话里，派发提示与日志记录渠道暂不支持、结果未发送，REST 视图返回 `channelDeliveryUnsupported` 并在 Web Shell 卡片展示。

## 风险与约束

- 未合并的 PR `#23431` 正在修改任务文件位置与锁；本实现完全通过 `cronTasksFile` / `cronTasksLock` 读写，不写死路径。
- 新子进程下带 `gate` 的任务在第二个 PR 落地前不会自动触发。
- 新子进程下渠道投递在 channel 接入前不会自动外发。
- 不支持在 `qwen serve` 运行同一 workspace 的同时，用旧版 TUI `--resume <sessionId>` 恢复已绑定持久任务的 daemon 会话：旧版 `'session'` 模式对 `boundSessionId === sessionId` 的任务不走会话级锁（与此前旧子进程 keepalive 共存时的行为一致），两边会在同一时间槽各自触发。

## 验证计划

- 单元测试覆盖：`CronScheduler` 的 workspace 模式与 `confirmBeforeFire`；serve 调度器全场景（到点、补跑、一次性、会话忙排队、未加载先恢复、`per_run`、停用、gate 跳过、渠道提示、各类重复触发、生命周期停止与旧子进程不启用）；`acp-bridge` 能力握手与 RPC 校验；`DaemonCronPlugin` 读写/权限/参数报错；Web Shell 卡片展示。
- 真实端到端测试（独立临时目录，结束后清理进程）：改前复现、改后新子进程建每分钟任务并关页确认触发、重启 serve 继续触发、模型调用 `CronCreate` 在 Web Shell 可见可删，以及旧子进程单次触发回归。
