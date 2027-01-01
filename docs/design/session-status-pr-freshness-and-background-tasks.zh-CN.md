# 会话状态 PR 快照新鲜度与后台任务可见性

[English](session-status-pr-freshness-and-background-tasks.md) | [简体中文](session-status-pr-freshness-and-background-tasks.zh-CN.md)

## 问题

长运行会话在 Web Shell 与 Daemon 状态接口中存在三处高影响可见性缺陷：

1. **`GET /session/:id/status` 返回过期 PR 快照**：状态路由通过调用
   `bridge.seedSessionPrs()` 从 `<sessionId>.pr.json` 水合 PR 绑定，但该函数在
   live bridge 内存条目已存在任意 PR 绑定时直接 no-op。当 Daemon 定时或按需 PR
   刷新将更新后的 `state`、`activity.observedAt`、`commentsObservedAt`、检查结果
   或未解决评审线程数写入磁盘后，`/workspaces/:workspace/sessions` 读取到最新
   sidecar，而 `GET /session/:id/status` 仍持续返回滞后数小时的旧内存快照，导致
   侧栏与会话头状态相互打架。
2. **大转录会话冷启动丢失后台任务**：`useBackgroundTasks` 仅在当前已加载转录
   消息中扫描出任务工具调用（`taskActivityKey`）或显式触发 `refreshTrigger` 时
   才启动 `/session/:id/tasks` 轮询。对于初始只加载尾部窗口的大转录会话，只要
   运行中的后台 Shell、Monitor 或 SubAgent 发起位置滑出尾窗，即使 Daemon 已上报
   `hasRunningBackgroundTasks: true`，冷启动后 `sessionTasks` 仍为空。
3. **`EnvironmentPanel` 任务标题不可读且运行中任务被淹没**：`EnvironmentPanel`
   对 Shell 任务直接渲染原始 `command`，导致带有 `export PATH=...` 前缀的多个后台
   Shell 即使带有清晰的 `description` 也显示得一模一样；同时按注册顺序平铺展示任务
   与子代理，缺少计数徽标、紧凑副指标与已完成折叠，唯一的运行中任务被埋在大量
   已完成/失败历史条目底部。

## 设计

### 1. 在 `GET /session/:id/status` 上按新鲜度合并 PR sidecar 快照

- 在 `packages/acp-bridge/src/session-pr-merge.ts` 抽取纯逻辑合并函数
  `mergeSessionPrsFromSidecar`，并在 `AcpSessionBridge` 暴露
  `reconcileSessionPrs(sessionId, prs)`；保留 `seedSessionPrs` 的水合与已有绑定
  no-op 语义，并使其共用未落盘解绑过滤。
- 在 live bridge 条目上跟踪内存 PR 写入状态（未落盘写入标记与按规范化 URL 限定
  身份的解绑集合）：当 `updateSessionMetadata` 在落盘前修改 `entry.prs` 时置位/记录，
  当 `setSessionPrs` 提交已落盘权威列表后统一清除。
- 在 `hydrateSessionPrsForStatus` 中优先调用 `bridge.reconcileSessionPrs`，若
  轻量测试桩仅实现旧接口则回退到 `seedSessionPrs`。
- 按 PR 标识（`number` + 规范化 URL）逐条合并规则：
  - **活动观测新鲜度**：保留 `activity.observedAt` 更新的一侧；当另一侧携带严格
    更新的 `commentsObservedAt` 时，原子性地合并 `commentsObservedAt`、
    `latestComment`、`unresolvedReviewThreads` 与
    `unresolvedReviewThreadsTruncated`。
  - **状态单调推进**：`merged` 不可逆；当 sidecar 将 open 绑定推进到终态
    （`merged` 或 `closed`）并清除了 open 阶段 `activity` 时，采纳终态并丢弃过旧
    的 open 阶段 `activity`。反之，较旧的 sidecar 绝不回退更新的内存 `observedAt`
    或尚未落盘的内存写入。
  - **同号跨仓库重绑**：同一 PR 号在 live 与 sidecar 中的规范化 URL 不同时，
    仅当 live 为未落盘写入，或两侧都携带 `activity.observedAt` 且 live 严格更新
    时才保留 live 绑定；不带 activity 的 sidecar 表项代表已落盘绑定并胜出，避免
    过期的 live 表项永久钉住跨仓库重绑结果。
  - **来源权威、按权威截断与持久化角色**：按来源权威
    （`worktree > create > default > review`）保留更高权威；sidecar 的显式来源
    仅在严格更强时才能升级 live 来源（无来源的 live 绑定绝不会被降级为 `review`），
    超出上限时按来源权威从弱到强、同权威由旧到新淘汰，确保未落盘的弱绑定无法挤掉
    已落盘的强绑定。元数据绑定的 live 新表项同步写入 `source: 'create'`（同一 PR
    已有更强来源如 `worktree` 时保留），使其在落盘前就与 `upsertSessionPr` 的
    持久化来源权威一致。已落盘的 `role` 以 sidecar 为准，因此 sidecar 缺省 `role` 会清掉
    过期的 live 角色（未落盘写入除外）；`issues`、`headRefName`、`baseRefName` 优先取
    更新一侧（缺失时补用另一侧）。
  - **显式 unbind 墓碑与未落盘写入的区分**：当 sidecar 为合法空列表
    `{ "prs": [] }` 时，仅在无未落盘 live 写入时清空 live 条目；存在未落盘写入时，
    保留尚未落盘的 live 绑定（覆盖写盘前并发窗口或写盘失败场景），同时仍将磁盘上
    匹配 PR 的更新快照合并进来。未落盘
    的元数据解绑（`unbindPr`）按 PR 号的规范化 URL 身份记录被移除项，使写盘前读到的
    过期 sidecar 无法在状态对齐或 `seedSessionPrs` 水合时将其复活；重新绑定同一 PR
    会清除该抑制，而同号跨仓库 PR 不受影响。损坏或不可读 sidecar 保持非破坏性，
    并在无 live 绑定时继续上报 `prsUnreadable: true`。
- 读时对齐保持静默：仅更新内存条目，不递增会话目录版本、不推送 SSE 元数据事件。

### 2. 将 `hasRunningBackgroundTasks` 接入 `useBackgroundTasks`

- 为 `useBackgroundTasks` 新增可选参数 `hasRunningBackgroundTasks = false`。
- 当 `connected && sessionId && hasRunningBackgroundTasks` 成立时，即使
  `taskActivityKey` 与 `scheduledTaskActivityKey` 均为空也立即触发 `/session/:id/tasks`
  首拉与轮询。
- 当 `hasRunningBackgroundTasks` 从 `false -> true` 跳变时立即打断等待重新拉取
  （从 `true -> false` 跳变且轮询活跃时执行一次收尾拉取以快速落定终态），同时保留
  `MAX_EMPTY_TASK_POLLS` 有界空轮询收敛及既有 owner guard 的切会话/断连清理。
- 在 `App.tsx` 中通过 `useLiveBackgroundTaskFlag` 读取并订阅当前会话的
  `hasRunningBackgroundTasks`：普通工作区读取当前工作区 cwd，Live 上下文则覆盖全部
  受信任 Live 工作区 cwd 并按 `sessionId` 匹配（避免多 Live 工作区下丢失 live 标记），
  缺省时回退到 `currentSessionSummary?.hasRunningBackgroundTasks`，再传入
  `useBackgroundTasks`。由于侧栏按项目轮询 live-state 时会排除 `kind: 'live'`
  工作区，启用侧栏时 App 级 live-state owner 仍会保留受信任 Live 连接工作区的
  覆盖，使 live 观察（包括带外启动的后台任务）仍能到达 `useLiveBackgroundTaskFlag`。
  daemon 的两个 live-state 路由均接受精确的受信任内部 live-conversation selector
  （GET 走既有 live 兼容 seam；批量走 managed 条目查找并保留 generation 货币校验），
  同时继续拒绝别名、不可信 runtime 与非活跃 generation，使该轮询端到端收到
  `hasRunningBackgroundTasks`。

### 3. 统一任务标题格式化与 `EnvironmentPanel` 优先级展示

- 新增共享工具模块 `packages/web-shell/client/utils/taskDisplay.ts`：
  - `formatTaskDisplayLabel(task)`：对 `shell` 优先使用非空且不同于 `command.trim()`
    的 `description.trim()`；否则原样返回命令的首个物理命令行（按 bash/PowerShell
    风格的启发式跳过前置空行与 `#` 注释行；纯注释命令回退到 `command.trim()`；
    cmd.exe 会把 `#` 视为命令文本，但完整原始命令仍在 tooltip 中）。**不做 shell
    词法解析、不改写空白、也不拼接续行**，在 bash/PowerShell/cmd 下均不冒险：空格、
    制表符、Unicode 空白、引号、
    反斜杠、行尾续行反斜杠、`$(...)` 替换、子壳以及 `;`/`&&` 链一律原样保留，
    确保标题绝不会显示被改写或解析失败产生的命令片段；完整原始命令仍保留在行
    tooltip 中。对 `monitor`、`workflow`、`agent` 保留既有语义。
  - `partitionAndSortPanelTasks(tasks)`：按 `running/pausing -> failed -> paused ->
completed/cancelled` 排序（同组内按 `startTime` 降序并按输入索引保持稳定），将
    `completed`/`cancelled` 划入 `settled` 分组，计算 `runningCount` 与 `totalCount`，
    并在存在活跃/失败项（`primary.length > 0`）或已完成项超过 3 条时默认折叠
    `settled`。
  - `formatTaskSecondaryMeta(task, t)`：生成紧凑多语言副指标——Shell 显示耗时与退出码，
    Monitor 显示耗时、事件数与丢弃行数，SubAgent 显示耗时与最新 `recentActivities`
    （或工具调用次数），Workflow 显示耗时与阶段/派发进度。
- 新增交互式专用多语言目录 `environment-task-messages.ts`，同步覆盖全部 5 套语言
  （`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），并入既有 transcript-stubbed 的
  `task-observability-messages` 目录，使 HTML 导出包不含这些键并守住
  `packages/web-templates` 体积预算。
- 更新 `EnvironmentPanel.tsx`、`EnvironmentPanel.module.css` 以及任务面板专用的
  `EnvironmentPanel.tasks.module.css`，同时作用于 `Background tasks` 与 `Subagents`
  两个区块；任务专用规则放在独立 CSS module，因为共享的
  `EnvironmentPanel.module.css` 也被 transcript 可达的 source 组件引用，拆开可避免
  任务样式泄漏进文档导出包。
  - 标题旁显示计数徽标（存在运行中任务时高亮展示 `running/total`，否则展示 `total`），
    可见数字标记 `aria-hidden`，由 `sr-only` 多语言文案向读屏器提供完整标签。
  - 使用共享标题格式化（被精简或用描述替代时在 `title` 保留完整命令），标题下方显示
    紧凑副指标。
  - 提供具备完整键盘与无障碍语义的折叠按钮（原生 `<button type="button">`、
    `aria-expanded`；仅当展开后的列表已挂载时才输出指向它的 `aria-controls`）用于
    展开/收起已完成条目。未命名的 SubAgent 在排序与折叠后仍保持原始输入顺序编号。

## 不变量

- `seedSessionPrs` 在 live 条目已存在绑定时维持原有 no-op 语义不变。
- `GET /session/:id/status` 绝不回退更新的内存 PR 快照、绝不覆盖未落盘的
  `PATCH /session/:id/metadata` PR 写入（绑定或解绑），且读路径绝不递增目录版本。
- `useBackgroundTasks` 在未连接、无 `sessionId`、或所有活跃信号
  （`taskActivityKey`、`scheduledTaskActivityKey`、`hasRunningBackgroundTasks`、
  `refreshTrigger`）均不成立时发出零请求。
- 行数棘轮（`session.ts` ≤ +10 行、`session-control-plane.ts` ≤ +15 行、`App.tsx`
  ≤ +10 行）与 `packages/web-templates` 导出包体积门禁保持全绿。

## 验收标准

1. `<sid>.pr.json` 写入更新后的 `activity.observedAt`、`commentsObservedAt`、检查
   状态、未解决评审线程数或终态（`merged`/`closed`）后，`GET /session/:id/status`
   返回合并后的最新快照，不再返回过期内存快照。
2. live bridge 持有更新快照或未落盘的元数据绑定时，`GET /session/:id/status` 完整
   保留；当 live 条目已落盘且磁盘变为显式 `{ "prs": [] }` 墓碑时，`GET /session/:id/status`
   清除已解绑的旧条目。
3. 打开尾窗中无任何任务工具调用（`taskActivityKey === ''`）但
   `hasRunningBackgroundTasks === true` 的会话时，立即拉取 `/session/:id/tasks` 并
   渲染运行中任务；`hasRunningBackgroundTasks` 从 `false` 跳变为 `true` 时立即唤醒
   拉取。
4. `EnvironmentPanel` 在全部 5 套语言下均展示清晰的 Shell 标题（优先 `description`，
   否则原样展示首个物理命令行），将运行中/失败任务置顶于已完成历史之前，展示区块
   计数徽标与紧凑副指标，并为已完成条目提供可键盘操作的折叠/展开开关。
