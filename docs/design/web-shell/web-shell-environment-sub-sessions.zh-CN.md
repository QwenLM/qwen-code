# Web Shell 环境信息面板：本会话的子会话

[English](web-shell-environment-sub-sessions.md) | [简体中文](web-shell-environment-sub-sessions.zh-CN.md)

## 问题与现状

会话通过派生子会话来分派工作（`create_sub_session`、用户的 `/send`）。侧栏渲染
父子族谱，子会话的聊天顶栏也有返回父会话的面包屑。但父会话自己的页面没有一个
稳定的落点来查看它派出去了什么：

| 界面                                       | 展示内容                                       | 缺口                                                                                       |
| ------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 侧栏会话树                                 | 父会话下的一层子会话                           | 按工作区、按已加载分页；跨工作区的子会话不挂在父会话下，linked daemon 上的子会话完全不出现 |
| 输入框上方任务 chip（`ComposerTaskChips`） | `N 个其他会话`、`N 个会话等你回答`             | 只有运行态——`chipKindFor` 仅在 `status === 'running'` 时给出 `session` chip，结算即消失    |
| 对话流                                     | `create_sub_session` 工具卡片；完成通知卡片    | 零散，且会滚走                                                                             |
| 环境信息面板（`EnvironmentPanel`）         | 环境、来源、子智能体、后台任务、定时任务、产物 | 没有子会话分区                                                                             |

`utils/composerTasks.ts` 写明了既定契约：任务结束后 chip 消失，而它「仍可从转录、
环境面板和任务对话框访问」。子智能体、shell、监控、工作流、定时任务都遵守这条
配对关系，唯独子会话没有：一旦结算，父会话页面就没有它的列表。

## 目标

- 在环境信息面板列出本会话派出的子会话，含已结算的，并能在不离开父会话对话的
  前提下于右侧面板打开其中之一。
- 当子会话不在本会话旁边运行时，标明它跑在哪里。
- 让顶栏活动指示点对运行中的子会话保持诚实。

## 范围边界

范围内：`EnvironmentPanel` 新增 `subSessions` 分区、`WebShellEnvironmentPanelItem`
中的分区 key、喂数据与打开子会话的 App 接线，以及各已发布语言的分区标题。

范围外：

- **子会话内的父会话行。** `ChatContextHeader` 已按共用的工作区信任规则渲染父会话
  面包屑；在面板里再放一份等于把同一套规则复制两遍，却不带来新的可达性。
- **扛 daemon 重启。** 列表来自 daemon 内存中的 outgoing 登记表（见「约束与风险」）。
  与持久化的 `parentSessionId` 目录合并是另一次改动；侧栏树已覆盖同工作区的持久化
  子会话。
- **管理子会话。** 重命名、固定、归档、删除仍留在侧栏。面板只做索引与检视入口。
- daemon、SDK、协议、存储改动：无。现有路由已返回这些记录。

## 方案

`EnvironmentPanel` 在 `subagents` 与 `backgroundTasks` 之间新增 `subSessions`
分区，与子智能体、后台任务分区一样，仅在列表非空时渲染。每行展示：

- 会话图标与子会话标题（空白时回退为短会话 ID）；
- 位置徽标，仅当子会话不在本会话旁边时出现：linked daemon 的链接名，或另一个
  本地工作区的目录名（过长时省略号截断，避免把右侧状态挤出面板）；
- 状态，复用面板既有的状态图标与文案，其中在 `status === 'running'` 且
  `waitingForInput` 为真时使用中性文案 `sidebar.userInputNeeded`；存在明确实时
  等待标志时，在进展行细化原因（[任务活动](../fleet-progress.zh-CN.md)）。

点击一行即在右侧面板打开该会话。linked daemon 上的子会话走
`useOpenRemoteSession`，由它解析本浏览器到该 daemon 的连接；本地子会话走
`openSessionPanel`。当右侧面板原本关闭且当前会话仍展开环境信息面板时，本地行与
解析成功的远端行都会保留环境信息面板——异步远端路径通过 `useOpenRemoteSession`
的 `beforeOpen` 回调仅在真正打开会话前触发，从而确保链接不可达、什么都不打开时
不会残留过时的保留标记。

App 接线：

- `useEnvironmentSubSessions` 承载整个界面：读取子会话列表、只做一次锁定工作区
  过滤并同时喂给 composer chips 与面板，再返回面板 props，两个界面因此不会互相
  矛盾。
- 徽标的比对基准是 `activeWorkspaceCwd ?? connection.workspaceCwd`，与面板展示用的
  `workspaceCwd`（父会话处于 worktree 时指向该 worktree 路径）分开传入。因此同工作区
  子会话不会被误标；而没有工作区上下文的 `live` / `standalone` 会话仍会标出跑在
  其他工作区的子会话，不会让它们看起来与本地子会话无异。
- 分区启用时，`environmentRunning` 把运行中的子会话计入。
- 行点击本地走 `openSessionPanel`、远端走 `useOpenRemoteSession`；App 把自己的译器
  传入该 hook——因为 App 在它返回的 `I18nProvider` 之上构造该 hook，否则 context
  默认值会把不可达通告渲染成原始 key。
- `main.tsx` 把 `subSessions` 列入 standalone shell 的面板分区清单。

## 设计决策与理由

**独立分区，而不是塞进 `subagents` 或 `backgroundTasks` 的行类型。** 子智能体是
本会话内部的 agent，打开的是 `SubagentDetail`；子会话是拥有独立转录的顶层会话，
打开的是 `SessionPanel`。混在一起会让同一个列表承载两种点击目标与两种生命周期。

**复用页面已经在取的那份列表。** `useSubSessionTasks` 已经读取
`GET /session/:id/tasks?includeSubSessions=true&includeRemoteSubSessions=true`，
在 daemon 的 `session.sub_session_task.changed` 事件与 `/send` 之后刷新，并在有
子会话运行时每 10s 轮询。面板不新增任何请求。

**空列表时隐藏分区。** 多数会话从不派子会话。常驻的空分区会让所有会话为一个
少数派功能付出视觉成本，宿主也可以整块去掉该分区。

**只标注异地位置。** 每行都挂徽标等于重复读者已经身处的工作区。徽标只在 linked
daemon 或另一个工作区时出现，且只在面板知道自己的 `workspaceCwd` 时出现。

**渲染前先按锁定工作区过滤。** `openSessionPanel` 本就拒绝锁定之外的本地会话；
列出打不开的行等于承诺一个随后被视图拦下的导航。

## 约束与风险

- daemon 把这些记录保存在内存中（`MAX_OUTGOING_PER_CALLER = 20`，优先淘汰最旧的
  已结算项），重启即遗忘。因此面板呈现的是本 daemon 当前对该会话派出的子会话的
  视图，而非持久历史。侧栏树仍是持久的、同工作区的族谱视图。
- Managed Agent 会话没有 `session_sub_session_send` 能力，hook 保持禁用，该分区
  在那里永不渲染。
- 远端行依赖浏览器与 linked daemon 之间存在连接。没有连接时，
  `useOpenRemoteSession` 报告该 daemon 不可达，而不是打开一个同 id 的本地会话。
- 带有 `lostContact` 的结算显示为 Status unknown，不声称已结束，与 composer 行
  一致（[任务活动](../fleet-progress.zh-CN.md)）。

## 验证计划

单元测试：

- `EnvironmentPanel.test.tsx`：已结算的子会话仍在列表中且点击可打开；无子会话或
  未启用该分区时不渲染；远端与跨工作区子会话有位置徽标、本地的没有（含父会话
  运行在 worktree 中并通过 `subSessionWorkspaceCwd` 传工作区根的情形）；中性
  等待文案仅在运行态生效，明确实时等待标志在进展行补充原因；空白标题回退到短
  会话 ID；没有打开回调时行被禁用。
- `AppSubSessions.test.tsx`：面板保留了不产生 composer chip 的已结算子会话；点击
  打开会话 tab；锁定工作区时排除异地子会话；linked daemon 的子会话绝不打开本地
  tab；顶栏活动指示点仅在启用分区且有子会话运行时亮起；打开本地子会话保留
  环境面板，而点击不可达远端行不留保留标记。
- `AppSubSessions.test.tsx` 还钉住不可达远端行弹出的通告（已翻译且点名 daemon
  ——静默无操作与原始 key 都能满足「没开本地 tab」）、`live` 与 `standalone`
  上下文下的徽标，以及未锁定的 standalone 会话仍能打开被标徽标的异地子会话。
- `AppSubSessions.props.test.tsx`：面板拿到的比对基准是工作区上下文 cwd，并在
  `live` / `standalone` 上下文回退到会话自身 cwd。
- `EnvironmentPanel.test.tsx` 还钉住：面板自身没有工作区时不标注任何本地位置。
- `use-open-remote-session.test.ts`：`beforeOpen` 仅在远端链接解析成功且准备
  打开前触发，链接不可达时不触发。
- `i18n.test.ts`：分区标题在每个已发布语言目录中都存在且已翻译，漏掉一条不会
  静默回退英文。

每条新断言都对照变异构建校验过（面板喂空列表、去掉锁定工作区过滤、远端分支退化为
空操作、去掉译器注入、去掉徽标基准回退、去掉无工作区守卫、去掉本地打开、删掉一个
语言目录条目），均按预期失败。

浏览器用例：`client/e2e/web-shell.environment-sub-sessions.spec.ts` 用仓库自带的
mock daemon 在 Chromium 中一次覆盖五种子会话——本地运行中、本地已完成、本地等待
输入、跨 workspace 失败、linked daemon 运行中——并验证分区标题与不可达通告的翻译。
截图落在 `.qwen/e2e-tests/environment-sub-sessions/`。其中窄屏 `@smoke` 用例也会在
`webkit` 项目运行。

命令：`npm run build`，随后在 `packages/web-shell` 下跑 `npm run typecheck` 与
`npm run test:ci`，以及
`npx playwright test web-shell.environment-sub-sessions.spec.ts --project=chromium`
（`--project=webkit` 运行其 `@smoke` 用例）。

## 验收标准

- 只要 daemon 仍在报告，父会话的环境信息面板就列出它派出的子会话，包含已完成、
  失败与已停止的。
- 点击本地行在右侧面板打开该会话并保留环境信息面板；点击远端行解析 linked
  daemon，或报告其不可达。
- 位于另一个工作区或 linked daemon 的子会话带位置徽标；就在本会话旁边的不带。
- 等待输入的子会话保持中性文案「需要用户输入」；存在明确实时权限或提问标志时，在进度行与最近有据可查的时间旁追加原因（如「等待批准 · 最近一轮开始…」；[任务活动](../fleet-progress.zh-CN.md)）。
- 侧栏锁定到某工作区时，派往其他工作区的子会话不出现在面板中。
- 列表中有子会话运行时，顶栏活动指示点点亮。
- 从未派过子会话的会话，以及 Managed Agent 会话，不渲染子会话分区。

## 待决问题

无阻塞项。要做到扛重启的持久列表，需要把持久化的 `parentSessionId` 目录与这份
实时列表合并；这一点刻意留给后续改动。
