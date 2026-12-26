# Web Shell 会话总览：右侧可交互会话分栏

[English](2026-12-14-web-shell-overview-side-session.md) | [简体中文](2026-12-14-web-shell-overview-side-session.zh-CN.md)

- **状态：** 已实现（随 #20576 合入）
- **日期：** 2026-12-14
- **范围：** 仅 `packages/web-shell` 前端（零后端 / Daemon 协议改动）

## 问题陈述

在高强度并发的 Daemon 工作负载下（跨多个工作区同时运行数十个活跃会话、子会话及绑定 PR），用户把**会话总览（`SessionOverviewPanel`）**作为日常分诊与调度队列。

现状中，点击会话总览里的任意行或标题会调用 `App.tsx` 中的 `handleOpenSessionFromOverview`，立即执行 `closePanel()` 与 `showChat()`，直接卸载 `SessionOverviewPanel`。处理完该会话再回到总览时，搜索词、状态筛选、工作区过滤、父子会话展开状态、分页页码和滚动位置全部丢失。面对 15–30 条待审批、报错或运行中的会话，反复跳出再重建队列的上下文损耗极高。

现有的多会话界面定位不同，无法替代该场景：

- **分屏视图（`SplitView`）**：适合将 2–4 个需要长时间并行盯守的会话并排平铺（受 `MAX_SPLIT_PANES` 限制），不适合对 30+ 条会话队列进行快速巡检与逐条处理。
- **会话详情浮层（Session Details Tooltip）**：仅展示只读元信息，无法查看对话上下文、处理权限审批或发送跟进指令。

## 目标

1. **宽屏零跳转处理流水线**：桌面宽屏下，默认单击会话行或标题即在总览右侧打开**完整可交互会话面板**，左侧队列全程保持挂载，搜索词、筛选、父子展开态、分页与批量勾选全部保留。
2. **高速队列遍历**：提供上一条 / 下一条导航（`Alt+ArrowUp` / `Alt+ArrowDown` 或顶栏按钮）、当前队列位置（`N / M`）、一键**在主窗口打开（全屏）**、**在新标签页打开**与**关闭**（非输入/弹窗焦点下支持 `Escape`）。
3. **自适应布局且无横向杂乱滚动**：
   - **静息态（未打开右侧会话）**：像素级保留既有全宽表格（5 列，并在 `session_context` 可用时额外显示条件 `model` 列）、行高、底部 sticky/static 行为与窄屏横向滚动契约。
   - **桌面分栏态（容器宽 `>= 960px`）**：左侧自动切入紧凑队列模式（保留勾选框 + 标题单元格并内联状态/排队/后台/PR/相对时间徽章条，收起宽 `status`、`model`、`updatedAt`、`actions` 列），中间提供可拖拽且持久化比例的纵向分隔条（支持键盘无障碍调节）。
   - **窄屏 / 移动端（容器宽 `< 960px`）**：在总览面板内部以全宽覆盖层展示交互会话，底层总览列表保持挂载，点击返回后原样回到之前的筛选、展开和滚动状态。
4. **可记忆的关闭开关**：在总览工具栏提供可持久化的 **右侧打开（Side panel）** 开关（宿主提供 `sideSessionHost` 时默认开启），习惯直接整页跳转的用户可一键切回。
5. **单活连接与 SSE 去重**：右侧同一时刻最多仅挂载 1 个 `DaemonSessionProvider`（切换时卸载并 detach 旧会话）；当右侧连接的是与外层主窗口完全相同的会话与上下文且连接健康时，通过 `useSuspendDaemonSessionEventStream` 挂起外层重复 SSE。

## 范围边界

- **范围内**：
  - `packages/web-shell/client/components/overview/*` 下新增右侧会话分栏模块、纯模型逻辑、样式与五语言文案（同步维护空 transcript stub）。
  - `SessionOverviewPanel.tsx`、`SessionOverviewPanel.module.css`、`App.tsx` 与 `App.module.css` 的最小化接线。
  - 单元/组件测试与 Playwright E2E 覆盖。
- **范围外**：
  - Daemon HTTP/SSE 协议或能力项改动。
  - 多标签页后台常驻 SSE 缓存（明确不做，避免耗尽浏览器 HTTP/1.1 同域连接数及加重高负载 Daemon 压力）。
  - `SplitView.tsx` 与 `WebShellSidebar.tsx` 改动。

## 方案设计

### 1. 宿主接入契约（`overview-side-session-types.ts`）

`SessionOverviewPanel` 接收可选 prop `sideSessionHost?: OverviewSideSessionHost`，承载 `App.tsx` 既有提供给 `ChatPane` 的宿主能力（错误与 Toast 上报、斜杠命令处理、模型管理、右栏产物打开回调、上下文用量与 Monitor 钩子、主题定制、工作流/计划模式标记等）。

- 当传入 `sideSessionHost`（生产环境 `App.tsx`）时，工具栏展示持久化的**右侧打开**开关（默认开启），单击行/标题默认在右侧打开会话。
- 当未传入 `sideSessionHost`（独立挂载或未提供嵌套会话宿主的既有调用方）时，平滑退化为直接调用 `onOpenSession`，且不显示该开关。

### 2. `components/overview/` 模块化拆分

为确保 `App.tsx` 与 `SessionOverviewPanel.tsx` 严守仓库文件体积棘轮预算：

- `overview-side-session-types.ts`：`OverviewSideSessionHost` 与 `OverviewSideSessionTarget` 类型定义。
- `overview-side-session-model.ts`：纯逻辑辅助函数：
  - 读写**右侧打开**偏好（`qwen-web-shell-session-overview-side-panel`，默认 `true`）与分栏比例（`qwen-web-shell-session-overview-split-ratio`，默认 `0.42`，钳制在 `[0.30, 0.65]`）。
  - 判断 `SessionCard` 是否支持在右侧打开（排除 `isLiveVoiceCard` 实时语音会话与已移除 worktree 的不可直接挂载会话；支持跨工作区会话与 `standalone` 无工作区会话）。
  - 基于当前 `displayRows` 解析队列邻居（`resolveSideSessionNavigation`），确保上一条 / 下一条严格沿当前展示顺序遍历可打开会话。
- `OverviewSideSessionPane.tsx`：自包含的右侧交互会话容器：
  - 专属顶栏：返回/关闭按钮、会话标题、工作区/分支信息、绑定 `SessionPrBadge`、队列进度与上一条/下一条按钮、**在主窗口打开（全屏）**与**在新标签页打开**（非 standalone 且无同 ID 歧义时可用）。
  - 面板级 `ErrorBoundary`，单会话异常不会拖垮左侧总览。
  - 独立 `DaemonSessionProvider`：隔离 `clientId`（`overview-side:${instanceId}:${kind}:${sessionId}`）、按需传 `workspaceCwd` 或 `sessionContext`（`{ kind: 'standalone' }`）、`autoConnect`、`subagentTranscriptMode="summary"` 与 `suppressOwnUserEcho`。
  - `SidePaneLiveReporter` + `useSuspendDaemonSessionEventStream`：仅在右侧会话已建立健康连接、与外层会话 ID 和产品上下文一致、且外层连接已完成加载与追赶时才挂起外层重复 SSE。
  - `SidePaneArchivedReporter`：检测终态归档状态（409 `session_archived`）并在右侧面板内显示归档提示横幅。
  - `<ChatPane embedded ... />`：提供完整转录、工具权限审批、AskUserQuestion 回答、输入框发消息、回合取消与模型/审批模式控制。
- `OverviewSplitShell.tsx` 与 `OverviewSideSessionPane.module.css`：
  - 通过外层容器 `ResizeObserver` 判定桌面并排（`width >= 960px`）与窄屏覆盖（`width < 960px`）。
  - 桌面并排模式下渲染支持指针拖拽与键盘调节的纵向分隔条（`role="separator"`、方向键步进、双击恢复默认比例），并约束最小列宽（左栏 `>= 320px`、右栏 `>= 420px`）。
  - 仅在右侧会话打开时输出 `data-web-shell-overview-split="true"`；`App.module.css` 通过 `.panelBody:has([data-web-shell-overview-split="true"])` 将外层容器切换为零内边距的全高 flex 布局，使左右两栏各自独立滚动、零双滚动条，同时保证静息态与此前逐像素一致。

### 3. 紧凑队列模式与生命周期边界

- **并排态自动切换紧凑列**：桌面分栏激活时，`SessionOverviewPanel` 通过 TanStack Table 的 `columnVisibility` 隐藏 `status`、`model`、`updatedAt`、`actions` 列，并开启 `.compactProgressStrip` 让 `OverviewMobileProgressStrip` 直接在标题下方渲染状态、排队数、后台任务、PR 信号、子会话聚合与相对时间，彻底消除左栏横向滚动条。
- **当前预览行高亮**：右侧打开的行渲染 `.activeRow` 主题强调边框与柔和底色（同步作用于粘性单元格），并在标题按钮上标记 `aria-current="true"`，与批量勾选复选框（`data-state="selected"`）清晰区分。
- **归档 / 删除同步**：单条或批量归档/删除成功后，若包含当前右侧打开的会话身份，自动干净地关闭右侧面板，避免残留失效连接报错。
- **实时语音会话**：始终回退调用 `onOpenSession`，在主窗口完整语音界面中打开。
- **已移除 Worktree 会话**：继续走现有 `restoreWorktree` 恢复流程。
- **Managed Agent 机群来源页签**：Managed 形态下总览按来源页签聚合本地 Daemon 会话与 Managed Agent 会话。本地行保留右侧打开行为，Managed 行沿用各自的直接打开路由。切到「仅 Managed」页签会隐藏本地队列，因此此时自动关闭已打开的右侧面板（否则其上一条/下一条会在用户看不见的行之间切换），并隐藏**右侧打开**开关；切回「全部/本地」后保持关闭，直到再次点击某一行。
- **键盘效率**：右侧会话打开期间支持 `Alt+ArrowUp` / `Alt+ArrowDown` 快速切换队列条目；按 `Escape` 仅关闭右侧会话，并阻止事件继续触发 App 全局 `activePanel` 的 Escape 关闭逻辑（避免一并关掉底层会话总览）。由于 `ChatPane` 挂载时输入框会自动聚焦，面板在打开与每次切换会话后会把初始焦点从输入框交接到面板区域，使两个快捷键立即可用；对延迟到达的程序化输入框聚焦（例如 React StrictMode 仅在开发构建中二次调用重挂载编辑器的挂载副作用）会再次交接到面板区域，直到用户与面板交互（例如点击建议、点选或 Tab 进入输入框）后再让渡并保持。两个快捷键都会让位于输入框、编辑器、终端、菜单/浮层以及打开的弹层表面（包含 shadow root portal 内的弹层），并通过键盘事件的 composed path 判定，确保 shadow DOM 内部控件保留自己的按键处理。

## 设计决策与权衡

| 决策项             | 选择                                               | 理由                                                                |
| ------------------ | -------------------------------------------------- | ------------------------------------------------------------------- |
| 桌面端默认单击行为 | 在右侧打开（配合持久化开关可切回）                 | 直接消除高频分诊的上下文丢失；需要整页跳转时一键切回。              |
| 右侧面板交互能力   | 完整可交互 `ChatPane`                              | 若仅做只读预览，审批或发跟进指令仍要二次跳转，效率折半。            |
| 连接生命周期       | 严格单活 `DaemonSessionProvider`，切换即卸载       | 避免占满 HTTP/1.1 同域连接并控制高负载 Daemon 的额外 SSE 开销。     |
| 宽窄屏自适应判据   | 容器 `ResizeObserver`（`>= 960px`）                | 同时适配独立浏览器全屏与窄容器嵌入式 Web Shell。                    |
| 全高分栏外壳       | CSS `:has([data-web-shell-overview-split="true"])` | 保持 `App.tsx` 改动极小，并确保静息态行高与 sticky 页脚契约零回归。 |

## 约束与风险

- **文件体积棘轮**：`App.tsx`（> 5,000 行，净增硬上限 +30 行）与 `SessionOverviewPanel.tsx`（> 2,000 行，+80 行触发黄色告警）。通过将新增 UI/状态/类型拆分到 `components/overview/` 独立模块并将 `App.tsx` 改动控制在 25 行以内来规避。
- **重复 SSE / 重复审批覆盖**：右侧打开与外层主窗口相同的会话时可能产生双 SSE。通过 `SidePaneLiveReporter` + `useSuspendDaemonSessionEventStream` 同时匹配 `sessionId` 与工作区/standalone 上下文解决。
- **既有 E2E 契约变更**：`web-shell.session-overview.spec.ts` 原先断言点击行后关闭总览并跳转 `/session/...`。需更新该用例覆盖新的默认右侧打开流程（含点击「在主窗口打开」跳转）以及关闭「右侧打开」开关后直接跳转的路径。
- **五语言 i18n 一致性**：所有新增文案键统一维护在 `overview-messages.ts` 的 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 五个目录中，并保持 `overview-messages.transcript-stub.ts` 为空对象。

## 验证计划

1. **单元与组件测试（`vitest`）**：
   - 纯模型测试（`overview-side-session-model.test.ts`）：偏好读写与钳制、可打开资格判定（普通工作区、standalone、实时语音、已移除 worktree）、队列上下条导航。
   - 组件测试（`overview-side-session.test.tsx`）：默认单击右侧打开、切换会话（单活卸载旧 provider）、并排态紧凑列隐藏与关闭恢复、当前预览行高亮与复选框勾选区分、上下条按钮与 `Alt+↑/↓` 快捷键、全屏打开/新标签页/关闭、关闭「右侧打开」开关恢复直接跳转、实时语音回退、预览中会话被归档/删除后自动关闭、同会话同上下文 SSE 挂起守卫、窄容器覆盖层保留筛选与状态。
   - `overview-i18n.test.ts`：五语言键集对齐、占位符校验、`zh-TW` 无简体字检查、transcript stub 校验。
2. **静态与构建门禁**：`npm run build`、`npm run typecheck`、`scripts/ts-file-size-ratchet.mjs`、Prettier、ESLint。
3. **真实浏览器验证（Playwright / Chromium）**：
   - 更新并扩充 `web-shell.session-overview.spec.ts`，在构建后的真实 Web Shell 中验证。
   - `web-shell.managed-fleet-overview.spec.ts` 覆盖 Managed 形态的交互：本地行在右侧打开，切到「仅 Managed」页签关闭右侧面板并隐藏开关。
   - 使用真实 Chromium 采集前后对比截图（宽表静息态、桌面右侧交互分栏态与窄屏覆盖态）用于 PR 说明。

## 验收标准

- 在提供 `sideSessionHost` 且开启「右侧打开」开关时，宽容器（`>= 960px`）下点击总览行或标题直接在本页右侧打开完整可交互 `ChatPane`，总览不卸载，搜索、筛选、父子展开、勾选与分页全部保持。
- 点击另一行时右侧平滑切换并卸载前一个会话的 provider；上一条 / 下一条按钮与 `Alt+ArrowUp` / `Alt+ArrowDown` 按当前展示顺序遍历可打开会话，且在刚打开或切换后即可使用，无需先点击面板标题。
- 桌面并排态下左侧自动切入紧凑队列模式（任何分栏比例下，包括最窄 320px 左栏，都无需横向滚动即可阅读标题、状态、排队/后台/PR 徽章与相对时间），关闭右侧后自动恢复完整全宽表格（5 列，并在可用时带上条件 `model` 列）。
- 窄容器（`< 960px`）下以覆盖层展示会话，返回或关闭后完整保留总览状态。
- 关闭「右侧打开」开关并持久化后，重新挂载总览点击行恢复直接整页跳转。
- 五种语言文案完整对齐，单元、E2E、类型检查、Lint 与文件体积棘轮全部通过。
