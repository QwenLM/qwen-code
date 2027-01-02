# Web Shell 实时监控墙与父会话子任务集群面板设计

[English](web-shell-live-monitor-subsession-fleet.md) | [简体中文](web-shell-live-monitor-subsession-fleet.zh-CN.md)

状态：部分已被取代（2026-12-16）——侧栏实时监控一级入口与独立监控页已下线，监控墙现收纳在
会话总览顶部作为视图切换。见 [Web Shell 总览监控卡片视图设计](web-shell-overview-monitor-view.zh-CN.md)。
日期：2026-12-14

## 问题陈述

当单个 `qwen serve` Daemon 作为高强度批处理引擎运行时（跨多个工作区同时并行
15–20+ 路活跃会话，且父会话通过 `create_sub_session` 一次扇出 4–10 路子会话），
现有 Web Shell 界面存在两处明显盲区：

1. **多路实时巡检盲区**：`SplitView` 上限为 6 格（`MAX_SPLIT_PANES = 6`），且每格
   都会挂载完整的消息流与独立 SSE 订阅。同时盯 12–20 路并发任务时，操作者只能在
   `SessionOverviewPanel` 表格中翻页或在侧边栏跨工作区反复切换。
2. **父会话子任务集群可见性不足**：进入父会话后，`EnvironmentPanel` 的
   `subSessions` 区块仅展示扁平列表，缺少聚合进度、按状态筛选、分支/PR 信号以及
   原地中止入口。在窄屏或手机端右栏默认折叠时，操作者不切换面板就无从得知当前
   子任务集群是在跑、待干预还是已报错。

## 目标

- 提供轻量、响应式的 **实时监控墙**（`LiveMonitorGrid`），在一屏内以紧凑卡片网格
  同时盯 **12–20+ 路活跃会话**（桌面多列网格、手机端紧凑卡片），且**零新增逐会话
  SSE 连接**。
- 复用既有批量 `live-state` 通道（`useAppWorkspaceLiveState` 与共享
  `session-catalog-store`）以及既有会话取消接口（`POST /session/:id/cancel`）。
- 支持四种一键视角（`active`、`attention`、`workspace`、`lineage`）、快速检索与过滤、
  卡片快捷动作（一键进入会话、停止活跃回合、查看父子关系），以及通过现有
  `onOpenSplit` 回调将选中的 ≤ 6 个（`MAX_SPLIT_PANES`）异常/活跃卡片一键打开进
  `SplitView`。
- 将父会话的 `subSessions` 区块升级为 **子任务集群面板**（`SubSessionFleetPanel`），
  提供顶部分段进度条与聚合计数（`完成 / 运行中 / 待干预 / 报错`）、按状态快速过滤、
  从既有缓存目录零额外请求读取分支与 PR 关键信号、原地跳转以及对本地运行中子会话的
  原地中止能力。
- 当当前父会话拥有 ≥ 2 个子会话且含运行中、待干预或报错项时，将子任务集群进度与
  快捷操作统一收敛至输入框上方的 `ComposerTaskChips` 任务胶囊与弹层，不再在聊天区
  顶部额外挂载独立横幅，避免与底部会话胶囊重复占位及挤压移动端首屏转录空间。
- 严格限定为纯 Web Shell 前端改动（`packages/web-shell`），与在途 PR 及其他并行切片
  完全正交。

## 非目标与边界约束

- **不改后端与 SDK**：严禁修改 `packages/cli/**` 与 `packages/sdk-typescript/**`。
- **不碰正交界面文件（2026-12-14 原始切片）**：`SplitView.tsx`、
  `SessionOverviewPanel.tsx`、`SessionPrHeaderStatus.tsx`、`GitWorktreesDialog.tsx`
  与 `DaemonStatus*.tsx` 在原始切片中未改。2026-12-16 的后续切片刻意将监控墙收纳进
  会话总览并移除顶层入口，详见互链设计文档。
- **零新增 SSE 订阅**：`LiveMonitorGrid` 绝不调用 `subscribeEvents` 或为每张卡片
  挂载 `DaemonSessionProvider`。
- **远端关联 Daemon 子会话停止边界**：`POST /session/:id/cancel` 仅路由到当前所连
  Daemon 拥有的运行实例；带 `daemonLink` 的远端关联子会话省略原地停止按钮，保留跳转
  打开行为。
- **严格遵守文件行数棘轮预算**：
  - `packages/web-shell/client/App.tsx`：净增严格 ≤ 20 行。
  - `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`：净增严格
    ≤ 15 行。
  - `packages/web-shell/client/components/panels/EnvironmentPanel.tsx`：薄委托给
    `SubSessionFleetPanel`（整体净减行）。

## 方案设计

### 1. 实时监控墙（`packages/web-shell/client/components/monitor/`）

#### 数据来源与零 SSE 协调

- **入口与数据归属更新（2026-12-16）**：独立 `activePanel === 'monitor'` 页面与
  侧栏 `liveMonitor` 一级入口已退役。`useAppWorkspaceLiveState` 的 `overviewOpen`
  仅保留 `sessions` 与 `event-inbox`；监控卡片嵌入 `SessionOverviewPanel`，复用其
  已加载的工作区/独立会话、搜索词、刷新与 live-state 覆盖。`LiveMonitorGrid` 现为
  受控展示组件，不再自行取数。
- 原始切片曾扩展 `useAppWorkspaceLiveState` 让 `overviewOpen` 同时覆盖
  `activePanel === 'sessions'` 与 `activePanel === 'monitor'`，并由
  `LiveMonitorGrid` 自行读取 `useScopedSessions`、`useOtherWorkspaceSessions` 与
  独立会话。现在会话总览自身的目录与独立会话轮询为嵌入卡片供数，应用级 live-state
  覆盖由 `sessions` 分支承担，不引入重复轮询。

#### 纯聚合与排序模型（`live-monitor-model.ts`）

- 实时状态优先级（由高到低）：
  1. `needsApproval`（`isWaitingForPermission === true`）
  2. `askUserQuestion`（`isWaitingForUserQuestion === true`）
  3. `error`（`hasTurnError === true || Boolean(turnError)`）
  4. `running`（`hasActivePrompt === true || activeWorkState === 'active' || (pendingPromptCount ?? 0) > 0`）
  5. `background`（`hasRunningBackgroundTasks === true || Boolean(backgroundTurn)`）
  6. `idle`（其余）
- 排队数计算：`queuedCount = hasActivePrompt ? Math.max(0, (pendingPromptCount ?? 0) - 1) : Math.max(0, pendingPromptCount ?? 0)`，
  避免将后端 `pendingPromptCount` 中正在执行的当前回合误算进排队数。
- PR 关键信号提炼（`derivePrQuickSignal`）：忽略 `source: 'review'` 绑定（仅在本
  会话被评审的 PR 不算本会话产出），优先取最新 open PR（无 open 时取最新 PR），紧凑
  提取 CI 失败、合并冲突、Changes Requested、检查待完成、已批准与未解决评审线程数
  （英文提供单数形式），不重复或修改 `SessionPrHeaderStatus`。
- 四种视角（`LiveMonitorViewMode`）：
  - `active`（全部活跃，默认）：展示全部非空闲会话（`needsApproval`、
    `askUserQuestion`、`error`、`running`、`background`），并提供一键显示/隐藏最近
    空闲会话开关。
  - `attention`（仅看异常与待干预）：筛选待审批、待回答、报错或关联 PR 处于红灯阻塞
    （CI 失败、合并冲突、Changes Requested）的会话。
  - `workspace`（按工作区分组）：按工作区（或独立会话）分组，组间按异常数降序、活跃数
    降序、名称升序排列。
  - `lineage`（按父子任务聚合）：基于 `parentSessionId` 将父会话与其子会话聚合成家族
    集群（即使父会话已空闲只要仍有活跃子会话也作为簇头展示，并汇总集群计数）；无父子
    关系的活跃会话归入下方独立分区。父链成环时规范化到最小 sessionId，保证每个成员
    只出现在一个簇；聚焦根节点离开目录时回退为未聚焦视图。
- 卡片快捷动作：
  - **进入会话**：工作区卡片调用 `onOpenSession(sessionId, workspaceCwd)` 由宿主按
    能力将 live 工作区归类为 `{ kind: 'live' }`；独立会话卡片传
    `{ kind: 'standalone' }`。
  - **停止回合**：状态为 `running`、`needsApproval` 或 `askUserQuestion` 时可用，
    仅在客户端提供 `cancel` 时调用 `workspace.client.cancel(sessionId)`，带在途防重入
    保护并刷新共享目录；按钮具备含会话名的无障碍名称。
  - **查看父子关系**：当 `parentSessionId` 存在或 `childCount > 0` 时展示，一键切到
    `lineage` 视角并聚焦到对应父子簇（支持一键清除聚焦）。
  - **一键打开进分屏**：可选多选框（上限 `MAX_SPLIT_PANES = 6`），并提供「在分屏中
    打开所选」及「一键分屏打开前 6 个异常/活跃会话」快捷动作，仅通过既有
    `onOpenSplit(ids)` 回调衔接，不碰 `SplitView.tsx`。独立会话卡片不显示多选框且
    不参与前 N 分屏选择，因为 `SplitView` 只接收工作区会话。
  - 1 秒相对时间时钟下沉到每张卡片内部，仅非空闲卡片订阅；卡片使用 `memo`，避免空闲
    卡片与工具栏每秒整体重渲染。

### 2. 父会话子任务集群面板（`packages/web-shell/client/components/panels/`）

#### 纯聚合模型（`sub-session-fleet-model.ts`）

- 按目标子会话 `(daemonLink, managedWorkspaceId, workspaceCwd, sessionId)` 折叠同一
  子会话的多次派发记录（存在 `running` 时取最新 `running` 并聚合任意在途
  `waitingForInput`，否则按
  `endTime ?? startTime` 取最新终态）；若选中记录仅带短 ID 占位名，则沿用同组更早
  的非占位任务标签，使子会话恢复运行或完成后自动覆盖早期失败记录。
- 将每条折叠后的 `DaemonSessionSubSessionTaskStatus` 归类为
  `waiting | running | failed | interrupted | unknown | completed | cancelled`，
  严格保留既有规则：已终态任务忽略陈旧的 `waitingForInput: true`。
- 通过只读读取已缓存的 `session-catalog-store` 分页与 live-session 状态（按
  `workspaceCwd + sessionId` 匹配，**零新增网络请求**）为本地子会话补充 `gitBranch`
  与 `prSignal`（不读取 catalog 私有 `displayName`），并在子会话于自身对话内手动恢复
  时校正陈旧的 `failed` / `interrupted` / `unknown` 态（待审批/待问答 → `waiting`，
  无 `hasTurnError` 的前台活跃提示或在途排队提示 → `running`，仅后台任务不被视为
  恢复，`hasTurnError === false` 且新的逻辑回合开始时间（`recencyAt`）严格晚于失败
  结束时间 → `completed`）。
- 计算汇总计数（`total`、`completed`、`running`、`waiting`、`failed`、
  `interrupted`、`unknown`、`cancelled`）与集群胶囊可见性条件
  `shouldShowFleetChip`。
- 同一状态优先级桶内保持传入顺序，完全兼容既有 `EnvironmentPanel` 单测契约。

#### 面板与底部任务胶囊集群入口（`SubSessionFleetPanel.tsx`、`ComposerTaskChips.tsx`）

- `EnvironmentPanel.tsx` 将 `subSessions` 区块内容薄委托给 `SubSessionFleetPanel`。
- 子会话数量 ≥ 2 时，面板顶部渲染分段进度条、聚合计数与状态筛选胶囊（`全部`、
  `运行中`、`待干预`、`报错`、`已完成`）。
- 每行继续保留 `button[data-testid="environment-sub-session"]` 与
  `[data-testid="environment-sub-session-location"]` 契约，在下方按需显示分支与 PR
  快速信号，并在主按钮外侧以兄弟按钮形式为本地运行/待干预子会话提供原地「停止」操作
  （杜绝按钮嵌套，且远端 `daemonLink` 子会话不显示停止按钮）。
- 不再在聊天区顶部额外渲染横幅，改为由底部的 `ComposerTaskChips` 在满足
  `shouldShowFleetChip` 时将 `session` 胶囊升级为紧凑子任务集群胶囊（展示待处理/运行中/
  失败数与 `(已完成/总数)` 进度）；点击后在输入框上方共享弹层内展示分段进度条、按
  状态优先级排序的列表（含位置标签、PR 快速信号、本地运行/待干预行的原地停止按钮）
  以及一键打开右侧集群面板按钮，兼顾桌面与移动端单手操作体验。
- 胶囊与弹层进度计数只统计子会话；处于待批准状态的托管主机运行会以独立的
  `N 个远程任务待处理` 注意后缀追加到胶囊文案、悬停提示、弹层标题计数与进度条
  `aria-label` 中，且不再掩盖子会话的失败计数或失败样式。

### 3. 独立 i18n 模块与只读 Transcript 产物体积保护

- 新增 `packages/web-shell/client/components/monitor/monitor-messages.ts`，完整覆盖全部
  5 种 Web Shell 语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），保证 `zh-TW` 不含简体
  专属字形，阿拉伯语使用合规复数形态。
- 新增 `monitor-messages.transcript-stub.ts` 导出同名空对象并在
  `packages/web-shell/vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 注册，确保只读
  `@qwen-code/web-shell/transcript` 产物零体积增长。

## 设计决策与权衡

1. **侧栏入口落入 `primaryNav`（`liveMonitor`）——2026-12-16 已被取代**：该一级
   入口后续下线，监控墙改为会话总览顶部工具栏内的「列表 / 监控卡片」视图切换，见
   [Web Shell 总览监控卡片视图设计](web-shell-overview-monitor-view.zh-CN.md)。原始
   入口曾以最小侧栏改动同时覆盖桌面单栏、桌面 rail 与手机端导航抽屉。
2. **经由 `useAppWorkspaceLiveState` 复用批量 live-state**：原始切片扩展
   `overviewOpen` 覆盖 `activePanel === 'monitor'`。后续切片只在 `sessions` 分支
   维持应用级覆盖（监控卡片已嵌入会话总览），已退役的 `'monitor'` 面板 id 不再启用
   应用级 live-state。
3. **只读窥探共享 catalog 补齐子会话分支与 PR 信号**：不引入逐子会话 HTTP 扇出，在
   高并发下仍保持零额外网络开销。
4. **语义 Token、无障碍与触屏热区**：所有新增组件使用 shadcn 语义 Token、
   `tabular-nums` 数值对齐、完整 `aria-pressed` / `aria-expanded` /
   `role="progressbar"` 语义，移动端操作按钮满足 ≥ 44px 触屏热区。提示条与卡片的
   停止按钮具备含会话名的 `aria-label`；提示条折叠按钮的无障碍名称包含集群进度摘要；
   提示条隐藏时重置展开状态，下一批集群默认折叠出现。

## 风险与缓解

- **`App.tsx` / `WebShellSidebar.tsx` 棘轮回归风险**：所有状态、聚合与渲染逻辑外提至
  独立模块，落地后以 `scripts/tests/ts-file-size-ratchet.test.js` 和
  `git diff --numstat` 实测校验。
- **已终态会话重复停止竞态**：按 `sessionId` 维护在途取消集合防止重复提交，失败弹
  toast 提示，并在结束后刷新目录/任务列表。
- **测试文件体积门禁（> 1000 行告警 / > 2500 行阻断）**：按主题拆分测试文件
  （`live-monitor-model.test.ts`、`LiveMonitorGrid.test.tsx`、
  `sub-session-fleet-model.test.ts`、`SubSessionFleetPanel.test.tsx`、
  `ComposerTaskChips.fleet.test.tsx`、`monitor-messages.test.ts`），单文件均远低于
  1000 行。

## 验证计划与验收标准

1. **单元与组件 DOM 测试**（基于 Node 22 运行）：
   - 纯函数覆盖状态分类、异常优先排序、排队数计算、PR 信号提炼、工作区分组、父子
     聚类、分屏上限裁剪。
   - `LiveMonitorGrid`：覆盖 16–20 路并发卡片渲染且 `subscribeEvents` 调用次数严格为
     `0`、异常置顶、四视角切换、原地停止回合、查看父子关系、分屏多选（≤ 6）及非英语
     （`zh-CN`）渲染。
   - `SubSessionFleetPanel` 与 `ComposerTaskChips` 集群模式：覆盖进度条计数、状态
     筛选、分支与 PR 信号展示、原地跳转与中止、远端 `daemonLink` 不显示中止、底部
     胶囊进度/状态展示与弹层展开交互，以及原有 `EnvironmentPanel` 全量回归。
   - `monitor-messages`：覆盖全部 5 语言键集合逐一对齐、非英语翻译断言、英文单数
     计数、`zh-TW` 字形门禁、transcript stub 导出对齐以及 `TRANSCRIPT_STUBS` 注册锁定。
   - 接线伴随套件覆盖已退役侧栏 `liveMonitor` 入口不再渲染、
     `useAppWorkspaceLiveState` 的 sessions 分支，以及嵌入会话总览的监控卡片视图
     （原 App 独立监控面板已下线）；子会话集群面板的 `useEnvironmentSubSessions`
     目录订阅与取消流程保持不变。
2. **构建、静态检查与仓库门禁**：
   - `npm run build`、`npm run typecheck`
   - `packages/web-shell` lint、format、`i18n` 与 `build-artifact` 测试
   - diff 级 `scripts/ts-file-size-ratchet.mjs`（及
     `scripts/tests/ts-file-size-ratchet.test.js`）与
     `.github/scripts/check-test-file-size.mjs`
3. **真实浏览器视觉验证**：
   - 在真实浏览器（桌面多列 + 手机窄屏）截取实时监控墙（12+ 并发卡片与视角筛选）及
     父会话子任务集群面板与顶栏提示条的实景对比截图。
