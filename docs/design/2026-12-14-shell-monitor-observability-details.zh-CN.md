# 后台 Shell 运行态健康信号、Monitor 事件环形缓冲与详情视图深度升级

[English](2026-12-14-shell-monitor-observability-details.md) | [简体中文](2026-12-14-shell-monitor-observability-details.zh-CN.md)

**状态：** 已实现  
**日期：** 2026-12-14

## 问题陈述

Web Shell 中长时间运行的后台 Shell 任务与 Monitor 任务目前缺少关键运行态信号，操作者难以判断任务是正常运行、活跃工作、按预期静默还是已经卡死：

1. **静默或输出重定向的后台 Shell 容易被误判为假死。** 例如后台 Shell `bash -c "node .../gh-pr-watch.mjs 20309 > /tmp/s4-r13-ciwatch-20309.log 2>&1"` 连续正常运行数小时且占用约 95 MB RSS，但由于命令自身重定向了 stdout，`ShellTaskDetail` 只显示 `0 B · No output yet`。用户既看不到活跃子进程和 CPU 推进情况，也不知道输出已被重定向，也无法在日志内过滤搜索、暂停自动跟随或一键下载捕获日志。
2. **Monitor 详情缺少事件流、配额上下文和独立刷新。** `MonitorTaskDetail` 没有独立轮询，缺少与 `ShellTaskDetail` 对等的元信息（`startedAt`、`endedAt`、`cwd`、命令复制按钮），未展示后端已有的 `maxEvents` 配额进度与 `idleTimeoutMs` 空闲倒计时，也完全看不到 Monitor 实际推送过哪些事件。
3. **文件体积与导出包体积门禁约束。** `packages/cli/src/acp-integration/acpAgent.ts`、`packages/cli/src/acp-integration/session/Session.ts`、`packages/sdk-typescript/src/daemon/types.ts` 与 `packages/web-shell/client/daemon/session/actions.ts` 均已逼近或触及 TypeScript 文件行数上限，且 `packages/web-templates` 对 HTML 转录导出渲染器 JS 字节数有严格门禁。

## 目标

1. **非阻塞、向后兼容的 Shell 运行态健康探测**：扩展 `GET /session/:id/tasks/:taskId/runtime`（以及 ACP `qwen/status/session/task_runtime`），新增全部可选的进程状态、进程树累计 CPU 时间、有界子进程摘要、纯静态 stdout 重定向目标识别，以及上限 64 KiB 的有界 `?tailBytes=` 读取。
2. **有界内存 Monitor 事件环形缓冲与元数据透传**：在 `MonitorTask` 上保留最多 50 条已净化截断的最近事件，并通过既有任务快照接口向后兼容地透传 `recentEvents`、`maxEvents`、`idleTimeoutMs` 与 `cwd`。
3. **深度升级 `ShellTaskDetail` 与 `MonitorTaskDetail`**：将独立组件拆至 `packages/web-shell/client/components/tasks/`，补齐平滑 1 秒走秒计时、健康状态条、重定向说明、日志过滤/自动跟随/下载、Monitor 配额进度/空闲倒计时、实时事件流、明确停止过渡态以及连接旧 daemon 时的优雅降级。
4. **严格遵守零冲突文件边界与仓库门禁**：确保 `Session.ts` 净增 `<= 0` 行；通过抽出独立模块使 `acpAgent.ts` 和 `packages/sdk-typescript/src/daemon/types.ts` 低于行数棘轮上限；`packages/cli/src/serve/routes/session.ts` 净增 `<= 15` 行；通过外提使 `TasksStatusMessage.tsx` 净减；通过 transcript stub 保证导出文档 JS 体积不膨胀。

## 范围边界

### 范围内

- `packages/core/src/services/shell-process-probe.ts`（新建）：跨平台进程树健康采样（`sampleShellProcessHealth`）与纯静态命令重定向启发式识别（`detectShellOutputRedirectionTarget`）。
- `packages/core/src/services/backgroundShellRegistry.ts`：为 `readBackgroundShellOutputTail` 增加可选有界 `maxBytes` 参数（默认 `8192`，硬上限 `MAX_RUNTIME_OUTPUT_TAIL_BYTES = 65536`），严格复用 `openSyncNoFollow` + `O_NONBLOCK` + 常规文件校验。
- `packages/core/src/services/monitorRegistry.ts` 与 `packages/core/src/tools/monitor.ts`：有界 `recentEvents` 环形缓冲（上限 50 条，每条净化并截断至 500 字符）与可选 `cwd`。
- `packages/acp-bridge/src/status.ts`、`bridgeTypes.ts`、`session-control-plane.ts`：新增可选运行时/Monitor 字段及可选 `tailBytes` RPC 透传。
- `packages/cli/src/acp-integration/session/shell-task-runtime.ts`（新建）、`acpAgent.ts`、`tasksSnapshot.ts`、`packages/cli/src/serve/routes/session.ts`、`packages/cli/src/serve/acp-http/dispatch.ts`：运行时组装外提、Monitor 元数据序列化与有界 `tailBytes` 查询参数校验。
- `packages/sdk-typescript/src/daemon/task-runtime-types.ts`（新建）、`types.ts`、`DaemonClient.ts`、`DaemonSessionClient.ts`、`daemon/index.ts`、`index.ts`：抽出任务运行态/Monitor 类型并透传可选 `tailBytes`。
- `packages/web-shell/client/daemon/session/types.ts`、`actions.ts`：为 `getTaskRuntime` 增加可选 `tailBytes` 参数。
- `packages/web-shell/client/components/tasks/*`（新建）：`ShellTaskDetail.tsx`、`MonitorTaskDetail.tsx`、`ShellRuntimeHealthStrip.tsx`、`ShellOutputViewer.tsx`、`MonitorEventsViewer.tsx`、`task-runtime-format.ts`、`task-observability-messages.ts`（及 `.transcript-stub.ts` 与详情组件 `.transcript-stub.tsx`）、`tasks-detail.module.css`。
- `packages/web-shell/client/components/messages/TasksStatusMessage.tsx`、`vite.lib.config.ts` 以及 Web Shell 全部 5 套 i18n 目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。

### 范围外（归属其他并行切片）

- 不修改 `EnvironmentPanel.tsx`、`ComposerTaskChips.tsx`、`useBackgroundTasks.ts`、`ToolGroup.tsx`、`SubagentDetail.tsx`、`WebShellSidebar.tsx`、`SessionDetailsTooltip.tsx`、`SessionOverviewPanel.tsx`、`SessionPrHeaderStatus.tsx` 或 `session-pr-bindings.ts`；`App.tsx` 仅增加还原任务面板对可选 `getTasks` 与 `getTaskRuntime` 选项的透传。
- 绝不擅自读取命令重定向指向的任何磁盘路径。

## 设计方案

### 1. 后台 Shell 运行态健康探针（`packages/core/src/services/shell-process-probe.ts`）

`sampleShellProcessHealth(rootPid: number)` 返回 `Promise<ShellProcessHealthSnapshot | undefined>`：

```ts
export interface ShellChildProcessSummary {
  pid: number;
  command: string;
  state?: string;
}

export interface ShellProcessHealthSnapshot {
  memoryBytes?: number;
  processState?: string;
  cpuTimeMs?: number;
  childProcesses?: ShellChildProcessSummary[];
  childProcessCount?: number;
}
```

- **Linux 快速路径（`/proc`）**：内核开启 `CONFIG_PROC_CHILDREN` 时优先从 `rootPid` 经 `/proc/<pid>/task/<tid>/children` 做 O(子树大小) 遍历，完全避免全主机 `/proc` 扫描；无 `children` 文件时回退到有界并发 `/proc` 扫描（上限 `PROC_FULL_SCAN_PID_LIMIT = 2000` 个 PID 且受 2 秒超时约束），进程更多的共享主机或 `/proc` 不可读时直接回退 POSIX `ps`。使用 `lastIndexOf(')')` 解析 `/proc/<pid>/stat` 以兼容包含空格或右括号的进程名，提取 `ppid`、规范单字母状态（`R`/`S`/`D`/`Z`/`T`）以及 `utime + stime` 时钟滴答（按 Linux `USER_HZ = 100` 换算为毫秒）；仅对属于该树的少量 PID 读取 `/proc/<pid>/status`（取 `VmRSS:` KiB 值，兼容 4 KiB / 16 KiB / 64 KiB 页大小）和 `/proc/<pid>/cmdline`（NUL 转空格，经 `stripDisplayControlChars` 清洗并截断至 160 字符）。
- **macOS / 其他 POSIX 回退路径**：单次执行有界 `ps -axo pid=,ppid=,rss=,state=,cputime=,args=`（2 秒超时、32 MiB 缓冲以兼容大主机 `args=` 输出），一次解析整棵树的 RSS、状态、累计 CPU 时间（`[[dd-]hh:]mm:ss[.ff]`）与子进程命令；仅采样 RSS 的 `sampleProcessTreeRssBytes` 保持紧凑 3 列 `pid=,ppid=,rss=` 查询与 4 MiB 缓冲。
- **Windows 回退路径**：复用现有仅采样 RSS 的 PowerShell `Win32_Process` 采样器（`sampleProcessTreeRssBytes`），只返回有界 RSS；`processState`、`cpuTimeMs`、`childProcesses` 等字段被安全省略且绝不抛错。共享的 POSIX `ps` 解析与采样位于 `packages/core/src/utils/process-resources.ts`。
- **活跃进程状态选取**：按活跃度优先级 `R > D > S > T > Z` 优先取子进程/叶进程状态，再回退到根壳进程，避免外层休眠的 `bash` 掩盖内部活跃工作的 `node` 子进程。
- **有界子进程摘要**：最多返回 `MAX_CHILD_PROCESS_SUMMARIES = 5` 个非根后代进程，按活跃度及深度/PID 排序，命令经控制字符清洗与长度截断；`childProcessCount` 提供后代进程总数以支持 `N of M` 展示。
- **纯静态 stdout 重定向提示（`detectShellOutputRedirectionTarget`）**：对 `command` 做纯静态词法扫描（支持剥离 `sh -c "..."` / `bash -c "..."` 包裹），绝不执行命令也不访问文件系统。识别顶层 stdout 重定向符（`>`、`>>`、`1>`、`1>>`、`&>`、`&>>`、`>|` 及文件目标形式的 `>&`）及子 shell 括号 `(cmd > file)`，忽略仅 stderr 重定向（`2>`）、fd 复制（`>&2`、`1>&2`）与不透明命令替换（`$(...)`、反引号），跳过测试/算术表达式（`[[ ... ]]`、`[ ... ]`、`(( ... ))`）与按界定符闭合的 heredoc 正文并保留闭合行之后的命令，清洗控制字符但保留目标路径内部空白不折叠，并截断至 200 字符。它严格仅作为信息提示：重定向提示条与独立的静默/停滞存活信号并行展示，绝不抑制静默徽标或告警。

### 2. 有界日志尾部读取（`packages/core/src/services/backgroundShellRegistry.ts` 与 `packages/cli/src/acp-integration/session/shell-task-runtime.ts`）

- `readBackgroundShellOutputTail(outputFile, options?: { maxBytes?: number })` 保留 `MAX_NOTIFICATION_OUTPUT_TAIL_BYTES = 8192` 作为模型通知与常规轮询默认值，并支持按需请求最高 `MAX_RUNTIME_OUTPUT_TAIL_BYTES = 65536`（64 KiB）。进程树健康采样按 task/pid 缓存一个较短的最小探测间隔（`2s`），配合并发单飞去重（single-flight）与采样完成时间戳（`processSampledAt`），既避免详情轮询与下载点击重复派生 OS 探针，又防止前端把缓存命中的相同 CPU 读数误判为进程空闲；运行时同时上报基于 daemon 时钟计算的 `outputAgeMs`。
- 底层始终走 `openSyncNoFollow(outputFile, { nonBlocking: true })` + `fs.fstatSync(fd)` + `stat.isFile()`，确保软链被拒、FIFO 永不阻塞事件循环。
- 路由归属：`GET /session/:id/tasks/:taskId/runtime` 维持 **live-session-owner** 归属（`withOwnerReadSession` → `runtime.bridge.getSessionTaskRuntime(sessionId, taskId, options)` → ACP `qwen/status/session/task_runtime` → `buildShellTaskRuntimeStatus`）。
- 可选 query `?tailBytes=<正整数>`：在 HTTP 路由、ACP-HTTP 分发和 ACP Agent 边界做参数校验（非法值返回 `400` / `INVALID_PARAMS`）；超过 `65536` 在读侧严格钳位到 `65536`；未传时保持原有线格式与两参数调用签名完全不变。

### 3. Monitor 事件环形缓冲与元数据透传

- `MonitorTask` 新增可选字段 `cwd?: string` 与 `recentEvents?: MonitorRecentEvent[]`（`{ at: number; line: string }`）。
- `MonitorRegistry.register()` 初始化 `entry.recentEvents ??= []`。
- `MonitorRegistry.emitEvent()` 记录 `const now = Date.now()`，对 `line` 应用 `stripDisplayControlChars` 并截断至 `MAX_RECENT_MONITOR_EVENT_LINE_CHARS = 500`，推入环形缓冲并在超过 `MAX_RECENT_MONITOR_EVENTS = 50` 或聚合 UTF-8 字节上限 `MAX_RECENT_MONITOR_EVENTS_BYTES = 8192` 时从头部淘汰最旧条目（始终保留最新一条）。
- `MonitorToolInvocation.execute()` 在注册 `MonitorTaskRegistration` 时写入 `cwd`。
- `packages/cli/src/acp-integration/session/tasksSnapshot.ts` 的 `serializeMonitorTask` 透传可选的 `maxEvents`、`idleTimeoutMs`、`cwd` 与 `recentEvents`（为空或缺失时省略）。运行中 Monitor 在环形缓冲非空时默认携带 `recentEvents`；已落定 Monitor 默认省略，只有显式 `includeMonitorEvents=true` 才返回（贯通 CLI 路由、ACP-HTTP 分发、ACP Agent、Bridge、SDK 与 Web Shell action）。全程不修改 `Session.ts`。

### 4. Web Shell 详情视图升级（`packages/web-shell/client/components/tasks/`）

- **基于锚点的平滑计时（`useLiveRuntimeMs`）**：使用 `useSharedNow(status === 'running')` 结合快照同步锚点 `(baseRuntimeMs, syncedAt)` 按秒递增，运行中 1 秒走秒、终态即刻锁定，不受客户端/服务端时钟偏差或测试合成时间戳影响。
- **`ShellTaskDetail`（`ShellTaskDetail.tsx`、`ShellRuntimeHealthStrip.tsx`、`ShellOutputViewer.tsx`）**：
  - 顶部平滑 1 秒计时 + 健康状态条：进程状态徽标、CPU 累计耗时与采样增量（`+X ms`，凭 `processSampledAt` 跳过缓存复用读数）、子进程树摘要（超过上限时显示 `N of M`）、基于 daemon `outputAgeMs` 的独立静默时长与 60 秒告警（绝不被重定向提示抑制）。
  - 存在 `outputRedirectedTarget` 时展示提示条，说明命令包含指向该提示目标路径的 stdout 重定向。
  - 输出区工具条：自动滚底/暂停跟随切换（用户上滚自动暂停，支持一键恢复跟随）、在展示清洗前归一化 CRLF 换行、日志关键字实时过滤与高亮计数、截断时按需拉取更大尾部（`64 KiB`）、一键下载 `.log` / `.partial.log` 日志（截断时优先尝试拉取 `64 KiB` 尾部，失败则优雅回退下载当前已加载日志，仍截断时文件标记为 partial）。
  - Stop 按钮在等待终态期间展示明确「正在停止…」过渡态，失败时清晰回退并报错。
  - 尊重 `useDaemonAvailability()` / `useDaemonAvailabilityController()`。
- **`MonitorTaskDetail`（`MonitorTaskDetail.tsx`、`MonitorEventsViewer.tsx`）**：
  - 独立 3 秒轮询（`actions.getTasks({ silent: true, includeMonitorEvents: true })`），尊重 `daemonAvailability`，防重叠请求，随会话/任务切换取消，父级列表轮询下发缺省事件快照时保留已加载的 `recentEvents`，已结束事件按需拉取瞬时失败时提供重试按钮，进入终态自动停止轮询。
  - 补齐与 `ShellTaskDetail` 对等的元信息：`startedAt`、`endedAt`、平滑耗时、带复制按钮的 `command`、可选 `cwd`（带复制按钮）、`pid`、`exitCode`、`droppedLines`。
  - 展示 `eventCount / maxEvents` 配额进度条（`>= 80%` 警告高亮）、距上次事件静默时长与 1 秒刷新的 `idleTimeoutMs` 空闲超时倒计时。
  - 实时事件流面板：展示带时间戳的 `recentEvents`，支持自动跟随切换、关键字过滤高亮与一键复制；连接旧 daemon 无 `recentEvents` 时优雅降级提示。
  - Stop 请求在途时展示明确「正在停止…」状态，失败时清晰回退。
- **i18n 与导出文档体积隔离**：
  - 所有新文案收敛在 `packages/web-shell/client/components/tasks/task-observability-messages.ts`（完整覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 5 种语言）并配 `.transcript-stub.ts`。
  - 在 `packages/web-shell/vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 中对 `ShellTaskDetail.tsx`、`MonitorTaskDetail.tsx` 与 `task-observability-messages.ts` 配置 stub，保证 `packages/web-templates` 导出文档 JS 体积不增长。

## 安全与信任边界约束

- `outputRedirectedTarget` 仅基于 `entry.command` 做纯静态字符串分析；Core 与 Daemon 绝不打开、stat 或读取重定向目标磁盘路径。
- 所有进程命令、Monitor 事件行与重定向目标在送达前端前均经过 `stripDisplayControlChars` 净化与严格长度截断。
- `readBackgroundShellOutputTail` 始终采用 `openSyncNoFollow(..., { nonBlocking: true })` + `fstatSync(fd).isFile()`，即使传入 `?tailBytes=` 也绝不引入软链穿越或 FIFO 阻塞漏洞。
- `GET /session/:id/tasks/:taskId/runtime` 严格归属 `live-session-owner`（`withOwnerReadSession`），绝不回退到主工作区运行时。

## 风险与缓解

- **Linux `/proc` 瞬时竞态（短命子进程扫描中途退出）**：单个 `/proc/<pid>/*` 读失败静默跳过；若 `rootPid` 本身已退出则返回 `undefined`。
- **JSDOM 单元测试定时器残留（`vi.getTimerCount() === 0`）**：`useSharedNow(enabled)` 在 `enabled` 变为 `false` 或组件卸载时立即退订并清除共享定时器。
- **旧 daemon 与既有测试兼容性**：全部新增字段均可选；运行中 Monitor 默认快照携带 `recentEvents`，已落定 Monitor 仅对详情面板通过 `includeMonitorEvents=true` 提供；`actions.getTaskRuntime(taskId)` 与还原的跨会话 Shell 面板在未传 `options` 时保持原调用形态。

## 验证计划与验收标准

1. `npm run build && npm run typecheck` 全仓通过。
2. `node scripts/ts-file-size-ratchet.mjs` 与 `scripts/tests/ts-file-size-ratchet.test.js` 零违规通过；`Session.ts` 净增 `<= 0` 行，`session.ts` 净增 `<= 15` 行，`TasksStatusMessage.tsx` 净减。
3. 单元与真实进程测试全绿：
   - `packages/core`：`shell-process-probe.test.ts`（真实 spawn `bash -c "node -e ..."` 校验 `childProcesses`/`childProcessCount`/`processState`/`cpuTimeMs`/`memoryBytes`，以及重定向识别单测）、`shell-process-probe.posix.test.ts`（以 `execFile` mock 钉住共享 `ps` 调用）、`shell-process-probe.proc.test.ts`（有界 `/proc` 读取并发）、`backgroundShellRegistry.runtime-tail.test.ts`（`maxBytes` 钳位、软链/目录/带写者 FIFO 负对照）、`monitorRegistry.test.ts`（50 条环形缓冲上限、净化截断与向后兼容）。
   - `packages/cli`：`shell-task-runtime.test.ts`、`shell-task-runtime.health-cache.test.ts`、`tasksSnapshot.test.ts`、`tasksSnapshot.monitor-events.test.ts`、`acpAgent.test.ts`、`shell-task-runtime-route.test.ts`、`transport.test.ts`（`tailBytes` 参数校验与透传及 `includeMonitorEvents`），另有 `packages/acp-bridge/src/bridge.test.ts` 验证 RPC 透传。
   - `packages/sdk-typescript`：`DaemonClient.task-runtime.test.ts`（带与不带 `tailBytes` 的 `sessionTaskRuntime`，以及 `includeMonitorEvents` 任务查询后缀）。
   - `packages/web-shell`：`components/messages/ShellTaskDetail.test.tsx`、`components/tasks/ShellTaskDetailObservability.test.tsx`、`components/tasks/MonitorTaskDetail.test.tsx`、`components/tasks/task-runtime-format.test.ts`、`components/tasks/tasks-detail-css.test.ts`、`components/tasks/task-observability-messages.test.ts`、`components/rtl-code-direction.css.test.ts`、`components/messages/TasksStatusMessage.test.tsx`、`components/artifacts/ArtifactPanel.test.tsx`、`i18n.test.ts`（5 种语言逐 key 门禁）、`build-artifact.test.ts`。
   - `packages/web-templates`：导出 HTML 构建及渲染器 JS 体积门禁通过。
4. 核心逻辑变异验证（探针/重定向/环形缓冲/UI 守卫），确认新测试真正承重。
5. 使用真实 Chromium Playwright 截取 `ShellTaskDetail` 与 `MonitorTaskDetail` 的改前/改后对比图，上传图床并嵌入 PR 正文。
