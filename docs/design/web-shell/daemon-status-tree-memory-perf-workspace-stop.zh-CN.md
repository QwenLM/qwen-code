# Web Shell Daemon Status：进程树内存压力、瞬时性能汇总与工作区安全停止 Runtime

[English](daemon-status-tree-memory-perf-workspace-stop.md) | [简体中文](daemon-status-tree-memory-perf-workspace-stop.zh-CN.md)

- **状态：** 已实现（本地分支，待发布）
- **日期：** 2026-12-18
- **切片：** Web Shell Daemon Status 第三轮 — W3-S2

## 问题背景

Daemon 后端已经提供三项关键可观测信号与运维控制能力，但 Web Shell 的 Daemon Status 弹窗尚未接入：

1. **进程树内存压力（`runtime.memory.treePressure`）**：由 `#21008` 引入，将 Daemon 根进程 RSS 与已采样的 ACP 子进程 RSS 合并后，按当前生效的 cgroup 限额或宿主机内存分母计算压力。SDK 的 `DaemonStatusReport` 类型尚未声明 `treePressure`，导致前端只展示根进程压力，无法在子进程推高整体内存压力至 `hard`/`critical` 时提醒操作者，也无法在子进程未完整采样（`coverageComplete === false`）时明确提示下界口径。
2. **运行时瞬时性能读数（`runtime.perf`）**：`DaemonStatusReport['runtime']['perf']` 已包含 `eventLoop`、`promptQueueWait` 与 `pipe` 字段，但 Metrics 页签尚未展示，剪贴板诊断导出也未包含这部分精确数值。
3. **工作区 Runtime 安全停止（`GET /workspaces/runtime-stop-options` + `POST /workspaces/:workspace/runtime/stop`）**：后端与 `DaemonClient`（`runtimeStopOptions()` / `workspaceById(id).stopRuntime(...)`）均已就绪，但目前仅在触发容量上限错误后的 `CapacityRecoveryDialog` 中可用。操作者在 Daemon Status 的 `WorkspacesCard` 中无法主动安全停止空闲或高占用的非主工作区 Runtime。

## 目标

- 在 `@qwen-code/sdk`（主入口与 `/daemon` 入口）中补齐 `DaemonTreeMemoryPressure` 类型，并从 `@qwen-code/web-shell/daemon-react-sdk` 导出。
- 在 `MemoryPressureCard` 中与根进程压力并列展示进程树内存压力；当 `coverageComplete === false` 时清晰标注部分采样下界与覆盖率，当 `source === 'unknown'` 时使用不可用样式并省略占比。
- 在 Metrics 页签顶部（`MetricsCharts` 上方）新增紧凑的 `DaemonPerfSummaryCard`，展示事件循环延迟、Prompt 队列等待（`lastMs === null` 显示 `—` 而非 `0 ms`）以及 ACP 管道入站/出站吞吐。
- 在 `WorkspacesCard` 中为符合安全前提的非主已信任工作区接入严格两步确认的 `WorkspaceRuntimeStopAction`：必须先经 `runtimeStopOptions()` 预检，再携带完整确认令牌（`confirmInterruptions`、`expectedChannelId`、`expectedRuntimeEpoch`、`expectedStopToken`、`expectedSessionIds`）调用 `POST /workspaces/:workspace/runtime/stop`。
- 在 `formatDaemonDiagnosticsSummary` 剪贴板诊断导出中补齐 `runtime.memory.treePressure` 与 `runtime.perf`。
- 对不返回 `treePressure`、`runtime.perf`、`promptQueueWait` 或不支持停止路由的老版本 Daemon 保持 100% 向后兼容。

## 范围边界（明确不做）

- 不改动任何后端路由或协议（不修改 `routes/daemon-status.ts`、`daemon-status.ts`、`routes/workspace-runtime-stop.ts`）。
- 不新增 `/daemon/logs` 后端路由或改动 `LogsAndStartupCard`（由并行切片 W3-S1 负责）。
- 不涉及 `channel.quarantined` 或 `full.acpMounts`（由在途 PR `#20963` 负责）。
- 不修改 `ChannelsHubPage.module.css`。

## 方案设计

### 1. SDK 与 React SDK 类型面

- 新增 `packages/sdk-typescript/src/daemon/memory-pressure-types.ts`，定义与 `packages/cli/src/serve/daemon-memory-pressure.ts` 严格 1:1 对齐的 `DaemonMemoryPressureLevel`、`DaemonMemoryPressureSource`、`DaemonAvailableMemorySource` 与 `DaemonTreeMemoryPressure`。
- 在 `packages/sdk-typescript/src/daemon/types.ts` 的 `DaemonStatusReport['runtime']['memory']` 中挂载可选字段 `treePressure?: DaemonTreeMemoryPressure`。
- 从 `packages/sdk-typescript/src/daemon/index.ts`、`packages/sdk-typescript/src/index.ts`、`packages/web-shell/client/daemon/index.ts` 与 `packages/web-shell/client/daemon-react-sdk.ts` 导出上述类型。

### 2. `MemoryPressureCard` 接入进程树内存压力

- 保留既有根进程压力行（`daemon.memory.pressure`），并补齐俄语文案区分度（`Давление корня`），确保 5 套 locale 都能清晰区分根进程压力与进程树压力（`daemon.memory.treePressure`）。
- 当 `runtimeMemory?.treePressure` 存在时：
  - 渲染压力等级徽章（`normal`/`soft`/`hard`/`critical`）；当 `source === 'unknown'` 时使用 `levelUnavailable` 样式并省略占比。
  - 展示占比（`formatPressureRatio`）、来源（`RSS` / `V8 堆`）、`treeRssBytes`、分母口径（`cgroup 限额` / `宿主机`），并通过 `title` 悬停与紧凑行内拆解同时呈现 `根进程 + 子进程` 构成（兼顾移动端触屏可读性）。
  - 当 `coverageComplete === false` 时，渲染醒目的部分采样警告行（`[data-daemon-tree-partial]`），明确提示这是基于 `childrenSampled / activeAcpChildren` 的下界估值。
- `MemoryPressureCard` 接收经新鲜度仲裁的 `resolvedOverloadReport.runtime.memory ?? runtime.memory`（及 `resolvedOverloadReport.runtime.hostMemory ?? runtime.hostMemory`），确保 `detail=full` 新于 summary 轮询时界面卡片与剪贴板导出保持严格一致。
- 老版本 Daemon 不返回 `treePressure` 时优雅省略。

### 3. 运行时瞬时性能汇总（`DaemonPerfSummaryCard`）

- 新增 `packages/web-shell/client/components/dialogs/DaemonPerfSummaryCard.tsx` 与 `DaemonPerfSummaryCard.module.css`，字号严格使用 `--web-shell-text-*` 缩放 token。
- 挂载在 Metrics 页签的 `SlowRoutesTable`（如有）与 `MetricsCharts` 之间，读取仲裁后的 `resolvedOverloadReport.runtime.perf ?? report.runtime.perf`，不干扰 12 图同步游标与分组过滤芯片交互。
- 响应式三栏（390px 移动端自动折叠为单列）：
  - **事件循环延迟**：`p50`、`p99`、`max`、`mean`。
  - **Prompt 队列等待**（兼容省略该字段的老 payload）：`count`、`mean`、`max`、`last`（`lastMs === null` 显示 `—` 并附本地化无障碍标签）。
  - **ACP 管道吞吐**：`入站` 与 `出站` 的消息条数、总字节数与单条最大字节数。
- 当 `perf` 缺失时返回 `null`。

### 4. 工作区 Runtime 主动安全停止（`WorkspaceRuntimeStopAction`）

- 新增 `packages/web-shell/client/components/dialogs/daemon-ops/WorkspaceRuntimeStopAction.tsx` 与 `WorkspaceRuntimeStopAction.module.css`（仅使用缩放字号 token）。
- 在 `WorkspacesCard` 工作区行中**仅当**满足以下前提时渲染触发按钮：
  - `!ws.primary` 且 `ws.trusted`；
  - 客户端具备 `runtimeStopOptions` 与 `workspaceById` 方法。
- 严格执行两步安全确认状态机：
  1. **预检**：点击「停止 Runtime」调用 `client.runtimeStopOptions()` 并按 `workspaceId` 查找目标工作区。
  2. **内联确认 / 阻塞原因展示**：
     - 若 `canStop` 为 false（或缺少 `channelId`/`stopToken`），展示本地化 `blockedReasons`（复用 `capacityChoice.blocked.*`）并禁用「确认停止」。
     - 若 `canStop` 为 true，明确列出受影响会话数及每个会话的运行中/排队/待审批/后台任务风险标记，等待操作者显式点击「确认停止」。
  3. **确认执行**：向 `client.workspaceById(workspaceId).stopRuntime(...)` 提交完整确认载荷（`confirmInterruptions: true`、`expectedChannelId`、`expectedRuntimeEpoch`、`expectedStopToken`、`expectedSessionIds`）。
  4. **结果处置**：
     - `state === 'stopped'` 时展示成功反馈并触发 `onStopped()`（在 `DaemonStatusDialog` 中调用 `refreshAll()`）。
     - 遇到经 SDK 抛出 `DaemonHttpError` 的终态非 2xx 结果（`409 workspace_runtime_stop_incomplete`、`503 workspace_runtime_stop_in_progress`、`503 workspace_runtime_stop_failed`）时，在通用 `409` 过期冲突分支之前先行识别，展示本地化「未完整停止」提示并提供「重新检查」/「取消」，且对 `incomplete`/`in_progress` 调用 `onStopped()` 刷新部分进展后的最新状态。
     - 遇到 HTTP `409` 或冲突错误码（`workspace_runtime_stop_stale`、`workspace_runtime_stop_blocked`、`invalid_runtime_stop_confirmation`）时清除过期候选，禁止重复提交旧令牌，并展示冲突告警与「重新检查」入口。
     - 遇到 HTTP `501`（`workspace_runtime_stop_not_supported`）或非 `workspace_not_found` 的 HTTP `404`（早于该路由的老版本 daemon）时展示清晰的不支持提示。
- 两个异步阶段均受同步同 tick `inFlightRef` 锁、单调递增 `generationRef` 过期守卫、工作区/客户端切换重置 effect 及 `StrictMode` 安全的 `mountedRef` 保护。

### 5. 剪贴板诊断导出（`daemon-status-export.ts`）

- 在 `Memory:` 段内，当 `runtimeMemory.treePressure` 存在时输出 `Tree pressure:` 行，包含 `level`、`source`、`ratio`（`source === 'unknown'` 时为 `ratio=n/a`）、`treeRss`、`rootRss`、`childrenRss`、`available`、`availableSource`、`sampled=X/Y` 与 `coverage=complete|partial`。
- 在 `Slow routes (recent 60s):` 之前，当 `runtime.perf` 存在时输出 `Performance:` 段，包含 `Event loop lag`、`Prompt queue wait`（`lastMs === null` 输出 `last=none`）以及 `ACP pipe inbound` / `ACP pipe outbound`。
- 遵循 `fresherReport` 新鲜度仲裁，确保导出文本与界面读数一致。

### 6. 国际化与转录产物体积控制

- 将内存压力/性能新文案合入 `daemon-status-messages.ts`，将工作区停止运维文案合入 `daemon-ops-messages.ts`，全 5 套 locale（`en`/`zh-CN`/`zh-TW`/`ru`/`ar`）齐备，保留阿拉伯语/俄语 CLDR 复数规则并确保 `zh-TW` 无简体专用字。
- 两个文案包均已在 `packages/web-shell/vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 中映射空桩，对 `/export html` 转录包体积零增加。

## 约束与风险

- **文件体积棘轮**：新增类型、组件、样式和测试均落入独立小文件，对 `packages/sdk-typescript/src/daemon/types.ts` 和 `DaemonStatusDialog.tsx` 仅做最小接线改动。
- **字号棘轮**：所有新增 CSS 模块均严格使用 `var(--web-shell-text-*, calc(<px> * var(--web-shell-font-scale, 1)))`，零裸 px `font-size`。
- **令牌完整性**：`WorkspaceRuntimeStopAction` 绝不伪造或跨冲突复用停止令牌；每次确认提交均严格回显最近一次 `runtimeStopOptions()` 的快照。

## 验证计划

- SDK 类型测试：`packages/sdk-typescript/test/unit/daemon-tree-memory-pressure.test.ts`。
- Web Shell 独立主题单测：
  - `MemoryPressureTree.test.tsx`
  - `DaemonPerfSummaryCard.test.tsx`
  - `daemon-ops/WorkspaceRuntimeStopAction.test.tsx`
  - `daemon-status-export.tree-perf.test.ts`
- 既有契约与国际化测试：`daemon-status-contracts.test.ts`、`daemon-ops-messages.test.ts`、`i18n.test.ts`、`DaemonStatusOverviewSections.memory.test.tsx`、`daemon-status-export.test.ts`、`raw-px-font-size-ratchet.test.ts`。
- 仓库门禁：`npm run build`、`npm run typecheck`、Prettier、Oxlint/ESLint、生产文件与测试文件体积门禁。
- 隔离 Chromium 桌面端与移动端（390px）渲染与交互核验。

## 验收标准

- `DaemonTreeMemoryPressure` 从 `@qwen-code/sdk`、`@qwen-code/sdk/daemon` 与 `@qwen-code/web-shell/daemon-react-sdk` 导出，并作为 `DaemonStatusReport['runtime']['memory']['treePressure']` 可选成员存在。
- `MemoryPressureCard` 在 5 套 locale 下准确呈现完整采样、部分采样下界（`coverageComplete === false`）、`source === 'unknown'` 以及老版本缺失状态。
- `DaemonPerfSummaryCard` 在 Metrics 页签完整展示事件循环延迟、Prompt 队列等待（`lastMs === null` 显示 `—`）与 ACP 管道吞吐，不破坏图表同步与分组筛选，缺失时静默不渲染。
- `WorkspacesCard` 仅为支持该能力的非主已信任工作区渲染停止入口，严格执行两步预检与令牌确认、同 tick 防重入、清晰展示阻塞原因与 409 冲突，并在停止成功后刷新状态。
- `formatDaemonDiagnosticsSummary` 完整导出 `treePressure` 与 `runtime.perf`，老版本缺失时优雅省略。
