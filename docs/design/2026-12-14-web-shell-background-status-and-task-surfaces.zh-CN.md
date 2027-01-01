# Web Shell 状态显示与后台任务入口升级设计（Batch 2）

> 语言：[English](./2026-12-14-web-shell-background-status-and-task-surfaces.md) | **中文**

## 状态

提案 / 实现中（Batch 2 — 纯前端切片）

## 背景与动机

运维用户每天会在桌面端和手机端并行操控几十路 Web Shell 会话。一个极具代表性的高频场景是：会话主对话早已空闲数小时（例如 `hasActivePrompt: false`，上次对话距今 2h40m），但后台仍挂着长驻任务（例如一个运行 2h41m 的 `gh-pr-watch` 后台 Shell，`hasRunningBackgroundTasks: true`，`activeWorkState: "active"`）。

当前前端存在四处明显的可读性与交互断点，迫使用户悬停 tooltip 或频繁切换面板才能判断会话究竟在“产出回复”还是“仅后台驻留”：

1. **侧栏与会话详情混同后台驻留与主对话活跃度**：
   - 侧栏仅靠一个 6px 圆点 `sessionBackgroundRunning` 区分「仅后台运行」，文字藏在 hover `title` 中（触屏不可达）；主对话运行中时，左侧绿点还会掩盖并发后台任务的存在。
   - `SessionDetailsTooltip` 仅展示单一相对时间，未把「上次对话时间」与「后台任务运行中」拆开，极易把 2h40m 前结束的对话误判为近期正在交互。
2. **`ComposerTaskChips` 缺少后台标识与行内快捷停止**：
   - 缺少 `description` 时，Shell 胶囊直接取原始 `command`（透出 `export PATH=...` 等样板），且仅后台驻留时没有显式 `BG` 标记来区别于主对话并发任务。
   - 任务胶囊没有行内快捷停止按钮来停止运行中或已暂停的后台任务。
3. **聊天转录区缺少后台 Shell 的详情直达入口，且透出 CLI TUI 样板文案**：
   - `ToolGroup` 已支持点击打开子代理（`SubagentDetailsProvider`）与监视器（`MonitorDetailsProvider`），唯独缺失后台 Shell 的直达入口。
   - 后台 Shell 启动结果直接展示面向终端 TUI 的英文提示（`"To inspect: /tasks (text) or the interactive Background tasks dialog (focus the footer Background tasks pill, then Enter...)"`），也看不出该后台 Shell 当前仍在运行还是已经退出。
4. **`SubagentDetail` 缺少顶部概览指标条、`paused` 态闭环与返回发起处**：
   - `SubagentDetail` 顶栏目前只有一行描述、状态徽章与停止按钮。
   - 缺少耗时、工具调用数、Token 细分、嵌套层级、`[blocking]` 标记、当前活动提示、`paused` 态的 `resumeBlockedReason` 与放弃操作，以及一键定位回父对话调用行的入口。

## 目标

- 全部改动**严格限于 `packages/web-shell` 前端**（零后端 / daemon / CLI / core / SDK 改动）。
- 严格遵守并行切片的零冲突文件边界（不修改 `EnvironmentPanel.tsx`、`useBackgroundTasks.ts`、`TasksStatusMessage.tsx`、`SessionOverviewPanel.tsx`、`SessionPrHeaderStatus.tsx`、`ArtifactPanel.tsx`、`SplitView.tsx`、`SessionRowMeta.tsx`）。
- 严格控制高热点文件增幅：`App.tsx` 净增 `<= 18` 行、`ToolGroup.tsx` 净增 `<= 35` 行、`WebShellSidebar.tsx` 净增 `<= 40` 行。
- 通过独立 `*-messages.ts` + `.transcript-stub.ts` 与极简 `BackgroundShellCard.transcript-stub.tsx`，确保 `packages/web-templates` 导出 HTML 文档 JS 体积不超预算。
- 完整同步 Web Shell 全部 5 种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），保持 React 18/19 兼容、无障碍语义与键盘导航契约不回归。

## 非目标与下游承接点

- **不修改 `SessionOverviewPanel.tsx`**：该文件由高并发切片 1 独占修改。本切片将「主对话空闲 + 仅后台驻留」分类逻辑与时间基准解析抽为纯工具模块 `client/utils/session-background-status.ts`，供总览页在后续切片中直接复用，避免逻辑分叉。
- **不修改 `SessionPrHeaderStatus.tsx`**：由并行 PR 状态头切片负责。
- **不修改后端协议**：所需状态与操作（`hasActivePrompt`、`hasRunningBackgroundTasks`、`recencyAt`、`lastUserPromptAt`、`DaemonSessionShellTaskStatus`、`DaemonSessionAgentTaskStatus`、`cancelTask`）均已由前端现有数据流提供。

## 详细设计

### 1. 侧栏与会话详情：仅后台驻留可读化与时间基准拆分

- **新建纯工具模块** `packages/web-shell/client/utils/session-background-status.ts`：
  - `classifySessionBackgroundState(session)` 暴露 `backgroundOnly`、`concurrentBackground` 与 `hasBackgroundTasks`。
  - `getSidebarBackgroundTagVariant(opts)` 统一判定侧栏行是否显示非 hover 的紧凑双通道状态标记（图标 + 短标签 + 语义色），`getSidebarBackgroundTagKeys(variant)` 将变体映射到本地化短标签与无障碍文案键。
  - `resolveLastChatTimestamp(session)` 按 `session.lastUserPromptAt ?? session.recencyAt` 解析主对话时间基准，绝不回退到维护型时间戳。
- **`WebShellSidebar.tsx`（净增 `<= 40` 行）与 `WebShellSidebar.module.css`**：
  - 保留原有左侧状态圆点（`data-web-shell-session-background-running`、`data-web-shell-session-running`、未读优先级与 hover CSS 规则）。
  - 在标题/元信息邻近位置增加紧凑的非 hover 双通道状态标记（`data-web-shell-session-background-tag="background-only" | "concurrent"`，`role="img"` 配无障碍名称）；详览行中它独占末尾网格列，使 meta 槽保持在首行而不会自动落到隐式第三行（触屏 action-sheet 的次级元信息与分隔线同步跨越 `1 / 4`），并在静止时预留 hover 操作宽度：
    - `background-only`（主对话空闲 + 后台运行）：渲染紧凑琥珀色徽标（终端图标 + 短文案 `后台` / `BG`），配完整 `aria-label` 与 `title`（`主对话空闲 · 后台任务运行中`），触屏、移动端、窄屏及详览行无需 hover 即可辨识。
    - `concurrent-background`（主对话运行中 + 同时存在后台任务）：在移动端/详览行增加紧凑次级 `+后台` / `+BG` 徽标，避免左侧圆点被主对话运行态占用后丢失后台任务信息。
- **`SessionDetailsTooltip.tsx`**：
  - 保持既有状态优先级与圆点类名契约不变（`Background tasks running`、`Running · Background tasks running`、`Needs approval · ...` 等）。
  - 当 `hasRunningBackgroundTasks` 为真时，清晰拆分主对话时间基准与后台运行状态：
    - 当存在主对话时间戳时，渲染独立的 `data-web-shell-session-last-chat-time` 行：优先使用解析出的语义时间戳 `lastUserPromptAt`/`recencyAt`，仅当二者均不存在时才回退到调用方传入的 `time`，标明 `上次对话 · <time>`（英语 `Last chat · <time>`），在 `background-only` 且未等待审批/输入时附带「主对话空闲」语境（英文中不包含大写 `Running`/`Finished` 以维持既有语义契约）。
    - 将后台运行状态行与之分离呈现，让用户一眼区分“对话结束于 2h40m 前”与“后台任务仍在运行”。

### 2. `ComposerTaskChips` 升级：单任务摘要、实时走秒与行内快捷停止

- **新建辅助模块** `packages/web-shell/client/components/composer/composerTaskHelpers.ts`：
  - `formatShellTaskSummary(command, description)`：优先使用与原始命令不同的 `description.trim()`；否则以支持引号、转义、`${...}` 参数展开与 `$(...)` 命令替换的片段扫描器剥离前导空行、注释行与 `export ...`、`set -...`、`shopt ...`、`umask ...`、`cd ... &&`、前导环境变量赋值等样板片段（绝不剥离包含未引号管道/或列表与后台 `&` 的片段，同时兼容 `2>&1` 等描述符重定向），完整保留 `echo $(date; uptime)`、`echo a\;b`、`export A=${B:-foo;bar} && node watch.mjs`、`cd /tmp || node fallback.mjs; echo done` 与 `export PATH=${HOME}/bin:$PATH && node script.js --case sensitive` 这类命令；未建模的分组、命令首词控制关键字/循环或反斜杠续行按 fail-closed 返回折叠空白后的完整命令；无参数的裸 `set -` / `shopt +` 行与其他单段样板一样跳过并继续分析后续命令行，仅当再无其他内容时才回退原始文本。
  - `getComposerTaskTitle(task)`：统一计算 shell、monitor、agent、workflow、跨会话与远端运行任务的可读摘要。
  - `canStopComposerTask(task)` 与 `requiresStopConfirmation(task)`：判定可停止任务（运行中的 shell/monitor、running/paused 的 agent、running/pausing/paused 的 workflow）与阻塞主回合的前台子代理/工作流（`(kind === 'agent' || kind === 'workflow') && isBackgrounded === false`）。
  - `isBackgroundChipTask(task)`：识别后台任务单胶囊（shell、monitor 或 `isBackgrounded === true` 的 agent/workflow），使其紧凑 `后台 / BG` 徽标在空闲与流式回合切换时保持等宽零水平位移，并在 `mainPromptIdle` 为真且任务实际运动中（`running`/`pausing`）时切换为醒目琥珀高亮。
  - `formatComposerTaskDuration(task, now)`：对 running/pausing 任务结合 `useSharedNow` 实时计算耗时，对暂停/静态快照保留记录耗时。
  - `cancelComposerTask(actions, task, onMutated)`：统一调用 `actions.cancelTask(task.id, task.kind)`，拒绝时抛出带 daemon code 的错误（`Error.message` + `code`），成功或遇到 `not_running`/`not_found` 良性竞态时触发刷新；已知拒绝显示本地化停止失败文案，未知错误消息经 `sanitizeControlChars` 净化后透传。
- **`ComposerTaskChips.tsx` 与 `ComposerTaskChips.module.css`**：
  - 新增可选 props：`onCancelTask?: (task: ComposerChipTask) => Promise<void> | void` 与 `mainPromptIdle?: boolean`。
  - 只要存在运行中的单任务胶囊，或展开列表内有运行中任务，即订阅 `useSharedNow` 平滑走秒。
  - 单任务胶囊（非 waiting 态）直接展示：类别图标 + 单行省略摘要（`overflow: hidden; text-overflow: ellipsis; white-space: nowrap`，任务类别与完整摘要通过 `aria-label` 与 `title` 暴露，不重复的时长/空闲语境通过 `aria-describedby` + `sr-only` 补充）+ 实时计时；后台任务单胶囊展示紧凑 `后台 / BG` 标识，当 `mainPromptIdle` 为真且任务在运动时以琥珀色高亮并附带 `data-background-idle="true"`，回合启停时不引发胶囊水平跳动，暂停态任务不会被播报为运行中。单任务胶囊与展开列表行的标签及其 `title`、`aria-label` 均经 `sanitizeControlChars` 净化，避免 ANSI/回车/bidi 控制字符造成错排或伪装。
  - 多任务合并胶囊（`count > 1`）保持 `2 shells` / `2 workflows` 计数格式，展开列表每行展示优化摘要、实时计时与行内停止按钮。
  - 行内快捷停止按钮：
    - 单任务胶囊旁作为同组兄弟按钮渲染（避免非法嵌套 `<button>`），展开列表每行尾部同步提供。
    - 粗指针下胶囊、列表行、停止与确认按钮均达到 44px 触控下限且不使用会产生重叠的负 margin，确认组间距 8px。
    - 对阻塞型任务（`requiresStopConfirmation(task)`）触发停止时进入二次确认态（显示确认停止与取消，按 `Escape` 或点击外部撤销），防止误杀阻塞回合的任务；进入确认态聚焦取消按钮，`Escape` 归还所属停止控件，点击确认或在途禁用时把焦点收归所属胶囊而非 body；已知拒绝通过 `role="alert"` 展示本地化错误并恢复按钮，`not_running`/`not_found` 良性竞态静默清除并刷新。
    - 完整保留现有方向键 / `Escape` / `Enter` 键盘导航与焦点恢复契约；在展开列表中按 `Escape` 只关闭列表，不会取消胶囊表面的确认态。

### 3. 聊天转录区后台 Shell 卡片与 `ShellTaskDetail` 直达入口

- **新建上下文** `packages/web-shell/client/shellDetailsContext.tsx`：
  - 镜像 `monitorDetailsContext.tsx`，导出 `ShellDetailsProvider`、`useShellDetails`、`ShellDetailsOpenerProvider`、`useShellDetailsOpener`、`useShellDetailsValue`。
  - `ShellDetailsContextValue` 提供 `onOpen({ taskId }) => Promise<boolean>`、`getTask(taskId) => DaemonSessionShellTaskStatus | undefined` 与可选的 `canOpen?: boolean`（`useShellDetailsValue` 按 `Boolean(onOpenShell)` 设置 `canOpen`，确保无 opener 的只读宿主仅展示实时状态而不渲染必败按钮）。
  - `useShellDetailsValue` 优先读实时任务快照，缺失时回退调用 `sessionActions.getTasks()`，并在会话切换时做 owner 守卫校验。
  - `ShellDetailsOpenerProvider` 使 `App.tsx` 可将 `openShellPanel` 向下提供给 `SplitView` 内的 `ChatPane`，无需修改 `SplitView.tsx`。
- **新建组件** `packages/web-shell/client/components/messages/BackgroundShellCard.tsx`（含 `.module.css` 与 `.transcript-stub.tsx`）及共享解析模块 `backgroundShellMeta.ts`：
  - `parseBackgroundShellMeta(tool)`（位于 `backgroundShellMeta.ts`，供交互式卡片使用）基于 `backgroundShellTaskId(tool)` 提取 `taskId`、`pid`（来自当前 `Background shell <id> started (pid …).` 横幅或旧版头部元信息）与 `outputFile`（旧版 `output file:` / `Output snapshot ...:` 头部，使用换行安全的 snapshot 匹配）。
  - `filterBackgroundShellOutput(rawOutput, taskId)`（位于 `BackgroundShellCard.tsx`）仅对 `trim` 后的副本做整行锚定的精确生产者模式匹配（`To inspect:` 仅匹配完整生产者句子、`To check whether this process is still running, ...`、`To stop the now-background process: ...`、完整 `Status: running|completed|failed|settled. PID: <数字|(unknown)>.`、裸 `Process has already exited` 或其完整 `task_stop` 后缀、裸 `Background tasks dialog|pill`、裸 `↓ +`）与裸生产者横幅（`Background shell <id> started (pid …).`、`Promoted to background: <id>`），仅在整段载荷确为已知元信息信封时移除旧版与 `status file:` 元数据（输出文件模式使用贪婪匹配，避免长空白串引起二次方回溯）；对真实输出保留原始缩进、空行、`pid: 4242`、`output file: ...`、`status file: ...`、`Status: 200 OK` 等形似元信息行及行内的 CLI 样式短语。渲染的剩余输出、摘要/title 与输出文件路径均经过 `sanitizeControlChars`，转义 ANSI/回车与 bidi 控制字符。
  - 交互模式展示：
    - 来自 `useShellDetails()?.getTask(taskId)` 的实时状态徽章：`running`（运行中 + `useSharedNow` 实时耗时）、`completed`（已完成 + `exitCode`）、`failed`（失败 + 退出码/错误）、`cancelled`（已停止）；无实时快照时优雅降级显示 `后台 Shell · <taskId>`（绝不误报仍在运行）。
    - 结构化元信息（`id`、优先取实时快照的 `pid` 及回退 `pid`、带完整 title 的输出文件路径）及仅在存在剩余有效输出时展示去噪输出。
    - 点击直达 `ShellTaskDetail` 面板的按钮（调用 `shellDetails.onOpen({ taskId })`，带防重入保护，详情不可用时优雅降级提示）。
  - 轻量徽标 `BackgroundShellSummaryBadge` 对每个后台 Shell 仅渲染一次（行头隐藏时在 `SingleToolSummary` 内，否则在行头）并展示实时状态，不嵌套交互按钮。
  - 文档导出模式通过 `import.meta.env.MODE !== 'transcript'` 编译期移除交互式徽标/卡片分支，由 `ShellToolOutput` 在 document 模式为后台 Shell 工具渲染轻量纯文本任务 ID 摘要（`Shell · <id>`），零交互依赖且不包含 CLI 样板输出；`BackgroundShellCard.transcript-stub.tsx` 作为零依赖 transcript 回退保留，在不修改 `packages/web-templates` 的前提下保持文档导出渲染器在体积预算内。
- **`ToolGroup.tsx`（净增 `<= 35` 行）、`ChatPane.tsx`、`App.tsx`（净增 `<= 18` 行）**：
  - `ToolGroup.tsx` 对带 `backgroundShellTaskId` 的 Shell 工具在 `SingleToolSummary` / 行头接入一次 `BackgroundShellSummaryBadge`，并在 `ToolLine` 中接入 `BackgroundShellCard`。
  - `ChatPane.tsx` 基于自身 `sessionTasks` + `actions` + 继承自 `useShellDetailsOpener()` 的 opener 挂载 `OptionalShellDetailsProvider`。
  - `App.tsx` 在根部挂载 `BackgroundStatusHost`（包裹 `ShellDetailsOpenerProvider` 与 `SubagentDetailHostProvider`），并在主对话区挂载 `SessionDetailsHost`（包裹 `SessionShellDetailsProvider` 与 `MonitorDetailsProvider`）。

### 4. `SubagentDetail` 顶部概览指标条、`paused` 态闭环与返回发起处

- **新建组件** `packages/web-shell/client/components/artifacts/SubagentOverviewBar.tsx`（含 `.module.css`）：
  - 同时导出 `SubagentDetailHostProvider` 与 `useSubagentDetailHost()`，让 `App.tsx` 无需改动 `ArtifactPanel.tsx` 即可向 `SubagentDetail` 透传 `sessionId`、`agentTasks`、`onLocateToolCall` 与 `onCancelAgentTask`。
  - 顶部紧凑指标条展示：
    - 实时 / 总耗时（`running`/`pending` 时用 `useSharedNow` 平滑走秒，`paused`/终态显示固定耗时）；
    - 工具调用数（优先 `agentTask.stats.toolUses`，回退至 `executionSummary.totalToolCalls`、`subTools` 或转录工具数）；
    - Token 消耗（从 `executionSummary` 的 `totalTokens` 或输入 + 输出 + 思考 token 推导，绝不把已含在输入中的 `cachedTokens` 重复累加），缺省时回退为总 Token 数；
    - 父子嵌套层级（`depth` / `parentName`）与 `[blocking]` 标记（`role="img"` 配无障碍名称，`isBackgrounded === false`（来自 `agentTask` 或 `rootTool`））；
    - 运行中的当前活动提示（`agentTask.recentActivities` 末条或 `getAgentCurrentToolHint(rootTool, t)`，经 `sanitizeControlChars` 净化）；渲染的父级名称、`resumeBlockedReason` 与放弃错误消息同样经过 `sanitizeControlChars`。
  - `paused` 态闭环：
    - 展示 `agentTask.resumeBlockedReason` 提示条（缺省时显示通用暂停说明）；
    - 提供「放弃」操作按钮，经由宿主 `onCancelAgentTask`（复用既有 `cancelTask` 路径）或兜底的 `cancelSubagentSession` 执行，带防重入与失败提示，并在成功后清理/重新观测 resolution 以关闭暂停态并反映外部恢复；`not_running`/`not_found` 良性竞态静默处理（刷新已触发），已知拒绝显示本地化放弃失败文案，未知错误文本经过净化。
  - 「在主对话中定位」按钮：仅在存在定位回调且宿主会话与子代理父会话一致时显示，点击滚动并高亮父对话中对应的 SubAgent 工具调用行。
- **`SubagentDetail.tsx` 与 `SubagentDetail.module.css`**：
  - 薄接入：仅在宿主会话与本详情父会话一致时通过 `findAgentTaskForSubagent(host.agentTasks, rootToolCallId, resolution.taskId)` 解析宿主 `agentTask`（按 `toolUseId`、直接 `task.id` 或服务端返回的 `taskId` 匹配，不再接受显式 `agentTask`/定位/放弃 props），解析含 `paused` 的有效状态，在宿主任务 id/状态变化时重新观测 resolution，并在顶栏渲染 `<SubagentOverviewBar />`；`onCancelAgentTask` 遇 `not_running`/`not_found` 竞态同步刷新并透传 daemon 拒绝原因供暂停态提示展示；resolution 指标复用概览条的 `readExecutionSummary`/`readPositiveNumber` 取值链。

## 多语言与文档导出体积控制策略

- 新增交互文案全部放在 `packages/web-shell/client/components/background-status-messages.ts`（同步覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar`），接入 5 份 `i18n*.ts`。
- 新建 `packages/web-shell/client/components/background-status-messages.transcript-stub.ts` 并在 `packages/web-shell/vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 注册，与 `BackgroundShellCard.transcript-stub.tsx` 一同保障 `--mode transcript` 导出包体不膨胀。
- 文档导出态在 `ShellToolOutput` 中仅复用既有 transcript-safe `tasks.kind.shell` 词条与 `backgroundShellTaskId` 辅助函数（`--mode transcript` 下交互式 `ToolGroup` 徽标/卡片分支被编译期移除），确保 `@qwen-code/web-templates` 导出文档 JS 字节体积低于硬上限且不改动 `packages/web-templates`。

## 验证计划与验收标准

1. **构建与静态门禁**：`npm run build`、`npm run typecheck`、`npx eslint <变更文件>`、`scripts/tests/ts-file-size-ratchet.test.js`、`.github/scripts/check-test-file-size.mjs`、`packages/web-templates` 构建与 `scripts/tests/document-export-budget.test.ts`。
2. **单元与组件测试**：
   - `session-background-status.test.ts`、`SessionDetailsTooltip.background-status.test.tsx`、`SessionDetailsTooltip.test.tsx`、`WebShellSidebar.background-status.test.tsx`、`WebShellSidebar.mobile-readability.test.tsx`；
   - `composerTaskHelpers.test.ts`、`ComposerTaskChips.test.tsx`、`ComposerTaskChips.upgrade.test.tsx`、`AppBackgroundStatusWiring.test.tsx`（单任务摘要、样板剥离、假时钟走秒、`mainPromptIdle` 接线、行内停止、胶囊与列表行双表面的阻塞任务二次确认、焦点管理与恢复、确认态回收、取消失败/拒绝提示与告警清理、键盘导航）；
   - `shellDetailsContext.test.tsx`、`BackgroundShellCard.test.tsx`、`ToolGroup.test.tsx`（运行/完成/失败/取消/快照缺失降级、CLI 指导与横幅过滤且保留真实输出、实时 pid/outputFile 优先、含 thoughts 与文档模式下仅一枚徽标、点击直达 `ShellTaskDetail`、`openShellDetailsOnce` 去重、transcript stub 降级）；
   - `SubagentOverviewBar.test.tsx`、`SubagentDetail.integration.test.tsx`、`SubagentDetail.overview.test.tsx`（指标条、实时走秒、`executionSummary` Token 总和不重复计算缓存、嵌套层级与 `[blocking]`、暂停态覆盖、`resumeBlockedReason` + 放弃后重观测、异会话隐藏定位按钮）；
   - `i18n.test.ts`、`i18n.stack.test.ts` 与 `background-status-messages.test.ts`（5 语言全量键覆盖与 transcript stub 置空校验）。
3. **核心守卫变异测试**：至少完成 1 轮变异测试，证实核心行为断言真正承重。
4. **真实浏览器前后对比截图**：在独立端口 Vite + Playwright headless Chromium 下挂载真实组件，采集改前 vs 改后截图（桌面+移动端单后台 Shell 胶囊与快捷停止、转录后台 Shell 实时卡片、SubagentDetail 顶部指标条、侧栏仅后台状态与详情卡），上传至 `wenshao/qwen-code` `assets` 分支并嵌入 PR 正文。
