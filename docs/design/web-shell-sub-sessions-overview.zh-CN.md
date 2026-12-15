# Web Shell 跨父会话 SubSessions 总览

[English](web-shell-sub-sessions-overview.md) | [简体中文](web-shell-sub-sessions-overview.zh-CN.md)

状态：已在本地实现并验证（未推送、未建 PR）
日期：2026-12-15

## 问题陈述

2026-12-15 Daemon SubSession 评审的 S7 切片要求在现有 Web Shell 会话总览中
提供一个跨**全部父会话与工作区**的子会话视图，而不只是当前打开父会话的
`EnvironmentPanel` 子会话区。高频使用 daemon 的用户需要在一个队列中分诊执行中、
待交互、异常与 PR 相关子会话，在队列右侧就地打开并处理子会话，并按既有能力批量
追派或停止，同时给出明确确认和逐项结果。

该视图不能把会话活跃当作任务成功；当任务交付数据不可用（例如旧 daemon 或重启后）
时必须明确显示“未知”；打开视图期间也不得逐子会话轮询或读取完整转录。

## 当前状态与约束

- `SessionOverviewPanel` 已经拥有跨工作区会话目录（`useScopedSessions` +
  `useOtherWorkspaceSessions`）、搜索、工作区筛选、状态分诊筛选、批量控制执行
  （`executeSessionControlBatch`）以及右侧面板打开会话
  （`openSessionPanel` / `openRemoteSession`）。
- 主线子会话任务接口为
  `GET /session/:id/tasks?includeSubSessions=true&includeRemoteSubSessions=true`，
  通过 `DaemonClient.sessionTasks` 调用（条件 GET、支持 ETag）。daemon 没有提供
  跨全部父会话列出出站子会话任务的接口。
- 目录摘要带有 `parentSessionId` 和子会话 `sourceType`
  （`sub_session`、`workspace_send`）。任务记录只存在 daemon 内存中（S2 持久化
  不在本切片范围），已落定状态不能从会话活跃情况推导。
- 既有批量停止是会话取消 `POST /session/:id/cancel`；没有任务级取消接口，也没有
  关联 daemon 行的取消路径。
- S1–S4 后端切片正在并行开发，本切片不得修改它们。未选择的 S6（批量接口 /
  worktree 基线）和 S8（资源面板 / 执行与交付双状态观测）也不得依赖。

## 目标

- 在现有会话总览内增加 `SubSessions` 视图切换，复用目录、共享搜索/工作区工具栏、
  分诊筛选样式、Fleet 任务分类模型、PR 快捷信号徽标、批量控制执行器以及右侧会话
  面板页签。
- 按工作区、再按父会话分组，覆盖不同工作区中的父会话与关联 daemon 远端行，同时
  保持工作区与父会话身份隔离。
- 支持执行中（`running`）、待交互（`waiting`）、异常（`error`）与 PR 需处理/已合并
  筛选（`prAttention`、`prMerged`），并复用共享搜索与工作区筛选。
- 在右侧面板就地打开行而不离开总览；移动端保持可触控使用。
- 批量追派和停止沿用既有能力、权限检查、确认对话框、逐项结果列表与选中项清理。
- 将会话活跃与任务交付保持为两个独立徽标；数据缺失时明确显示未知并给出原因。
- 视图打开期间只查询有界的父会话任务列表，不逐子会话轮询，也不读取子会话转录。

## 非目标与范围边界

- 不修改后端、daemon 路由、SDK 或 S1–S4 后端；仅改 `packages/web-shell/client`
  前端。
- 不依赖 S6 批量接口或 S8 资源/交付摘要接口。
- 不新增全局子会话任务接口；父会话任务读取保持按父会话且有界。
- 不提供任务级停止；停止仍然是按既有权限规则取消本地可取消子会话的活跃回合。
- 不改变现有 `Sessions` 视图、Managed Fleet 行为、共享 4170 daemon；不推送、
  不建 PR、不重启共享 daemon。

## 方案

### 入口与复用

当 Managed 提供方筛选未激活时，`SessionOverviewPanel` 渲染两页签视图切换
（`Sessions` / `SubSessions`）。切换到 `SubSessions` 时保留现有工具栏（搜索、
工作区弹层、刷新），并用 `SubSessionsOverview` 替换状态筛选行与会话表格。手工
刷新同时递增刷新版本，让父会话任务快照重新获取。搜索、工作区排除或子会话筛选
变化时重置选中项。

视图复用：

- `SessionOverviewPanel` 已派生的目录卡片（不新增会话列表请求）；
- 既有工作区标签与排除工作区语义；
- 子会话 Fleet 模型中的 `classifySubSessionBucket` 做任务桶分类；
- `PrQuickSignalBadge` / `derivePrQuickSignal` 展示 PR 上下文；
- `executeSessionControlBatch` 做批量停止权限与刷新路由；
- `openSessionPanel` / `openRemoteSession` 打开右侧面板。

### 数据源与请求纪律

- 子会话行来自目录卡片中带 `parentSessionId` 或 `sourceType` 为
  `sub_session` / `workspace_send` 的会话。
- 父会话任务快照对每个合格父会话调用
  `client.sessionTasks(parent.sessionId, undefined, { includeSubSessions: true,
includeRemoteSubSessions: true })`，绝不使用子会话 id。
- 父会话候选优先选择被可见目录子会话引用的父会话，再选择活跃顶层父会话做发现；
  检查预算为 24 个父会话、并发 4；超出预算的父会话以未知与预算提示展示，被跳过的
  发现父会话有单独提示。
- 刷新触发：首次挂载与父会话集合变化、daemon `session.sub_session_task.changed`
  工作区事件版本（匹配父会话 id）、手工刷新、页面重新可见，以及仅对“有活跃/待交互/
  异常卡片子会话或快照中任务仍在运行”的父会话做 10 秒兜底轮询。打开视图期间不读取
  子会话转录或其他子会话接口。
- 任务状态映射：运行中且 `waitingForInput` 的任务为待交互；`lostContact` 落定为未知
  （`contact-lost`）而不是失败；`interrupted`（daemon 重启中断的持久化派发）映射到
  失败桶；其余按 Fleet 桶分类映射 running/completed/failed/cancelled。带降级
  `trackingStatus`（`no-progress` 或 `lost-contact`）的运行中任务仍保留运行/待交互
  桶，并在任务徽标中显示跟踪状态注记。
- 结果与交付摘要字段（`result`、`resultTruncated`、`resultUnavailable`、
  `unavailableReason`、`delivery`）仅属于 wait 路径（daemon wait 快照与 core wait
  工具），不在 Web `/tasks` 列表响应中；本视图绝不伪造或渲染这些字段。
- 缺失任务数据明确显示未知并带原因：`unsupported`（daemon 响应缺少 `subSessions`）、
  `loading`、`budget`、`unavailable`（任务查询失败）、`not-recorded`（已加载父会话
  快照没有该子会话记录）、`ambiguous-parent` 或 `contact-lost`。遇到不支持字段的
  daemon 后，当前视图会话内停止继续请求父会话任务。
- 会话状态与任务状态保持独立：活跃子会话卡片没有任务记录时渲染
  `Session: Running` 与 `Task: Unknown (no task record)`；任务完成但卡片空闲时两者
  分别展示；仅任务行或远端行的会话状态为 `Session: Unknown`，任务徽标来自任务记录。

### 分组与多工作区隔离

- 行先按工作区分组：本地组键 `local:<workspaceCwd>`；关联 daemon 远端组键
  `remote:<daemonLink>:<workspaceCwd>` 并显示 daemon 链接徽标。本地组排在远端组前。
- 工作区组内按父会话身份分组；已知父会话键包含父工作区与会话 id
  （`known:<parentWorkspace>\0<id>`），因此不同工作区中相同会话 id 不会合并。
  未知、缺失与歧义父会话组保留父会话 id 并显示明确原因徽标。
- 任务记录按子会话身份 `(workspaceCwd, sessionId)` 匹配目录卡片；远端记录按
  daemon 链接 + 工作区 + 会话 id 建键。来自另一个工作区的任务记录绝不会挂到同 id
  的另一个工作区卡片上。
- 即使跨工作区，唯一解析到的父会话 id 会建立关联；当父会话工作区与子会话不同时
  显示父工作区备注。跨工作区重复父会话 id 标记为歧义而不猜测。
- 仅任务行的父归属优先取任务记录；没有任务记录的子会话卡片退回目录
  `parentSessionId`。由于全局 `sessionTasks` 路由按会话 id 解析，发现阶段会跳过
  跨工作区重复的会话 id。

### 分诊筛选与搜索

子会话筛选为 `all`、`running`、`waiting`、`error`、`prAttention`、`prMerged`，
计数在共享搜索过滤后计算：

- `running`：会话状态运行中或任务运行中；
- `waiting`：会话待审批/待用户回答或任务等待输入；
- `error`：会话报错、任务失败或失联任务；
- `prAttention` / `prMerged`：卡片 PR 摘要标志。

行排序优先级为待交互、异常、执行中、未知、已完成、已取消；同优先级按活动时间、
标签决胜。PR 通过 `PrQuickSignalBadge` 展示。

### 右侧就地打开与移动端

行标题与面板图标调用 `App` 传入的 `onOpenSessionInPanel`（`openSubSessionInPanel`），
本地行调用既有 `openSessionPanel`，关联 daemon 行使用记录的 daemon 链接、工作区 id
与 generation 调用 `openRemoteSession`。总览面板留在右侧面板后方；移动端沿用既有
右侧面板浮层。移动端布局将行切换为两列堆叠、消除横向溢出，并在粗指针设备上让筛选、
批量、结果、行操作、全选与标题控件高度至少 44px（图标操作 44x44）。

### 批量追派

- 资格：能力 `session_sub_session_send` 且调用方会话已连接并带工作区；本地跨工作区
  行允许追派，除非被锁定工作区阻止；关联行还需要
  `session_sub_session_send_daemon` 与 `client.supportsLinkedSubSessionSend`；
  自目标、standalone 与不可达行被阻止。禁用按钮以 title/aria-label 携带原因，所选
  行全不可用时显示可见阻止说明。
- 确认：对话框展示目标数量、所选不可用跳过数量以及必填追派消息；消息非空前发送
  按钮保持禁用。确认后逐目标调用 `client.sendToSubSession`，请求沿用既有形状
  （`targetSessionId`、本地跨工作区才带 `workspace`、关联目标带 `daemon` +
  `workspace`），并用 `Promise.allSettled` 执行。
- 结果：批量结果面板逐项列出每个目标为“已发送”或具体失败消息；成功目标取消选中；
  刷新目录与父会话任务快照。服务端拒绝（例如 worktree 目标追派被拒）仍作为逐项失败，
  因为 S4 不在范围内。

### 批量停止

- 资格复用总览既有 `canCancelCard`/`isCurrentCard` 规则；远端与仅任务行不可停止。
- 确认对话框展示可停止数量；确认后沿用既有当前会话取消/会话取消接线以及工作区/
  standalone 刷新钩子，调用 `executeSessionControlBatch(targets, 'cancel', deps)`。
- 逐项结果显示“已停止”或失败消息；成功行取消选中并刷新父会话任务快照。

### 宿主兼容与缺失能力如实报告

- 若 `sessionTasks` 不存在或响应缺少 `subSessions`，视图显示不支持提示，将任务结果
  标记为未知，并停止当前挂载视图内后续父会话任务请求；手工刷新也不会重试。
- 任务查询失败显示不可用提示与失败父会话数量，并在行上标记未知原因；任何失败都不
  伪装成成功或失败。
- 视图不声称主线没有的能力：没有全局子会话列表接口、任务级停止、远端取消、重启后
  持久任务结果、批量接口，也没有 worktree 追派修复。

## 风险与限制

- 父会话任务读取按受检父会话逐一请求（条件 GET）；首次刷新多个父会话仍会产生有界
  请求。超出 24 父会话预算的父会话以及非活跃顶层发现父会话不会被检查，并以预算/
  跳过提示明确展示。
- 跨工作区重复的父会话会话 id 按歧义处理，其子会话任务状态保持未知，避免错误归属。
- worktree 目标会话的追派拒绝仍逐项展示，直至 S4 落地；重启丢失的任务记录保持未知，
  直至 S2 持久化。
- 移动端验证运行在 Chromium Pixel 7 模拟上，本机未运行移动 WebKit。

## 验证计划

- `sub-sessions-overview-model` 单元测试：查找计划优先级/预算、多父多工作区分组与
  身份隔离、跨工作区父会话解析与歧义、会话/任务分离、未知原因、筛选/PR 计数/搜索/
  排序、追派策略与请求构造。
- `SubSessionsOverview` 组件测试：分组、双状态/未知、筛选/搜索/PR 徽标、右侧打开
  目标、旧 daemon/错误不支持路径、批量追派/停止确认与逐项结果、能力与锁定工作区
  阻止、中文文案、只轮询父会话与事件刷新。
- 经 `SessionOverviewPanel` 的集成测试：视图切换、共享搜索、多工作区分组、仅父会话
  任务请求、右侧打开回调不跳转、切回 Sessions 表格。
- 五个总览翻译目录的 i18n 对齐测试与非英语组件文案测试。
- 生产预览包上的 Playwright E2E：桌面多工作区分组/筛选/搜索/右侧面板/批量追派逐项
  结果、缺少 `subSessions` 的旧 daemon、移动 Chromium 触控目标/溢出/右侧面板流程；
  截图保存在 `.qwen/e2e-tests/ss-s7-f224f4-subsessions/`。
- Web Shell TypeScript 检查（`tsc -p tsconfig.json --noEmit` 与 e2e tsconfig）与
  格式化检查。

## 验收标准

- SubSessions 视图可在会话总览内到达，展示跨多个父会话与工作区的子会话，按工作区
  及父会话分组。
- 执行中/待交互/异常/PR 筛选与共享搜索/工作区筛选可用，没有任务记录的活跃会话明确
  显示未知。
- 打开行时总览保持可见，并在右侧面板打开既有打开器支持的本地与关联行。
- 批量追派与停止需要确认、遵守既有能力与权限检查，并逐项报告每个目标结果。
- 视图只发起父会话任务请求，不读取子会话转录，并以明确未知提示处理旧 daemon/错误。
- 生产包上桌面与移动 Chromium E2E 通过，并生成脱敏前后截图。

## 待决问题

- 未来若 S2 持久注册表或 daemon 级子会话任务列表接口落地，是否替代当前有界的按父
  会话条件读取。
- S8 是否在这些行内提供显式资源/交付面板，以及 S4 是否为被拒的 worktree 追派提供
  就地恢复动作。
