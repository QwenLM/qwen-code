# 收件箱助手 Copilot UI 与 SDK 契约（Slice C4）

[English](inbox-agent-copilot-ui.md) | [简体中文](inbox-agent-copilot-ui.zh-CN.md)

- **状态：** 已实现（Slice C4：SDK 契约与 Web Shell 审批/审计 UI；端到端执行待服务端 Copilot 路由合流）
- **日期：** 2026-12-17
- **前置设计：** [Inbox Agent S4：Web Shell 只读分诊](inbox-agent-s4.zh-CN.md)

## 问题陈述与现状

在 S4 阶段，事件收件箱助手（`GET` / `POST /daemon/inbox/agent`）完全为只读模式：用户每次打开面板都要从空白下拉框手工选择模型，阅读文本与 `human`/`watch`/`info` 分组后，再逐个离开助手或切回会话手工处理。

随着事件收件箱演进为具备事件去噪和可执行操作建议能力的 AI Native Copilot（支持 `archive_session`、`dispatch_playbook` 等可执行动作，以及 `escalate_human` 人工升级和 `defer` 延后项），TypeScript SDK 与 Web Shell 需要：

1. 一套向后兼容的 REST 与类型契约，同时兼容旧版只读 daemon 与新版 Copilot daemon。
2. 明确的人工审批勾选清单，在执行前以纯文本展示服务端渲染的精确剧本提示词，并将可执行动作与只读人工升级项清晰隔离。
3. 紧凑的已执行操作审计列表，支持按条目独立的撤销（Undo）能力。

## 目标与范围边界

### 目标

- 当 `initial.defaultModelId` 匹配 `initial.models` 中的某一项时自动预选模型，并保持用户后续手动切换的选择不被覆盖。
- 以单行紧凑样式展示事件去噪统计条（`stats`），不增加额外垂直占屏。
- 将 `actions` 呈现为结构化审批清单：低风险可执行项默认勾选；中/高风险可执行项默认不勾选并展示纯文本 `promptPreview` 供核对；`escalate_human` 与 `defer` 严格只读、无勾选框。
- 仅在用户点击批准按钮后发送 `{ actionIds, confirmed: true }` 执行已选动作，具备同步防重提交保护与逐项执行结果徽章。
- 展示可折叠、定高滚动的已执行审计列表（合并 `initial.audit` 与新执行结果），支持按条目独立加锁的 `POST /daemon/inbox/agent/undo` 撤销。
- 面对缺少可选字段或缺少执行/撤销方法的旧版 daemon 及旧版 SDK mock 时平滑降级。

### 范围之外（非目标）

- Daemon 侧 HTTP 路由实现、服务端剧本提示词渲染、执行权限策略与审计持久化（`packages/cli/**` 归属其他并行切片）。
- 修改外层事件收件箱队列、筛选器、批量工具栏或右侧会话分栏（`EventInboxPanel.tsx`、`EventInboxSidePane.tsx`、`event-inbox-model.ts`）。
- 未经用户显式批准的自动执行，或任何后台轮询。

## 方案设计

### 1. 向后兼容的 SDK 契约（`packages/sdk-typescript`）

扩展 `packages/sdk-typescript/src/daemon/inbox-agent.ts` 并在 `packages/sdk-typescript/src/daemon/index.ts` 重导出全部新增类型：

- **新增类型：**
  - `DaemonInboxActionKind`：`'archive_session' | 'dispatch_playbook' | 'escalate_human' | 'defer'`
  - `DaemonInboxProposedAction`：`{ actionId, kind, risk, title, reason, workspaceId?, sessionId?, eventId, eventVersion, playbookId?, promptPreview?, executable }`
  - `DaemonInboxPlanStats`：`{ totalEvents, clusteredCount, autoCleanCandidates, suppressedActiveCount }`
  - `DaemonInboxAuditStatus`：`'succeeded' | 'skipped_stale' | 'skipped_busy' | 'skipped_watching' | 'failed' | 'undone'`
  - `DaemonInboxAuditEntry`：`{ executionId, actionId, kind: 'archive_session' | 'dispatch_playbook', workspaceId, sessionId, eventId, eventVersion, title, status, detail?, executedAt, undoneAt?, canUndo }`
  - `DaemonInboxExecuteResult`：`{ results: DaemonInboxAuditEntry[] }`
  - `DaemonInboxUndoResult`：`{ entry: DaemonInboxAuditEntry }`
- **向后兼容扩展：**
  - `DaemonInboxAgentState` 增加可选字段 `defaultModelId?: string` 与 `audit?: DaemonInboxAuditEntry[]`。
  - `DaemonInboxAnalysis` 增加可选字段 `actions?: DaemonInboxProposedAction[]` 与 `stats?: DaemonInboxPlanStats`。
- **严格运行时校验：**
  - `validateInboxState` 与 `validateInboxAnalysis` 继续放行不含可选字段的旧版响应；当可选字段存在时严格校验：非空 `defaultModelId`、`actions` 内 `actionId` 唯一、`audit` 内 `executionId` 唯一、合法枚举值、有限时间戳（`executedAt`、`undoneAt`）、非负整数 `stats` 计数，以及仅允许 `'archive_session'` 和 `'dispatch_playbook'` 携带 `executable: true` 的不变量。
  - `validateInboxExecuteResult` 校验 `{ results }` 且保证 `executionId` 唯一。
  - `validateInboxUndoResult` 校验 `{ entry }`。
- **`DaemonClient` 方法（`packages/sdk-typescript/src/daemon/DaemonClient.ts`）：**
  - `executeInboxActions(request: { actionIds: string[]; confirmed: true }, signal?: AbortSignal): Promise<DaemonInboxExecuteResult>`（`POST /daemon/inbox/agent/execute`，`mode: 'rest'`，`timeoutMs: 60_000`，`validate: validateInboxExecuteResult`）。
  - `undoInboxAction(request: { executionId: string }, signal?: AbortSignal): Promise<DaemonInboxUndoResult>`（`POST /daemon/inbox/agent/undo`，`mode: 'rest'`，`timeoutMs: 30_000`，`validate: validateInboxUndoResult`）。

### 2. Web Shell Copilot 审批与审计界面（`packages/web-shell`）

更新 `packages/web-shell/client/components/event-inbox/InboxAgent.tsx` 与 `event-inbox-messages.ts`（完整覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 五种语种）：

- **默认模型预选：** 组件挂载时在 `initial.models` 中匹配 `initial.defaultModelId`（若挂载后首次收到匹配值且用户尚未手动选择，也会自动预选）。用户手动切换模型后不再覆盖；若无匹配项则保持空白且禁用分析按钮（与 S4 一致）。
- **紧凑去噪统计条：** 仅在 `result?.stats` 存在时渲染一行弱化摘要，展示总事件数、已归类数、可清理候选数与被抑制的活跃会话数。
- **Copilot 操作计划清单：** 仅在 `result?.actions?.length` 大于 0 时渲染，清晰划分为：
  - **可执行建议操作**（`action.executable && (kind === 'archive_session' || kind === 'dispatch_playbook')`）：每项配 shadcn `Checkbox`（单页默认展示 20 条，点击“显示更多 N 项”按每步最多 20 条递增展开且按钮计数反映本次展开条数，同时“全选可执行项 / 批准并执行 (N)”始终覆盖全部可执行项），头部右侧提供“全选可执行项 / 清空选择”，展示动作类型与风险徽章；`dispatch_playbook` 以紧凑纯文本块渲染 `promptPreview`；授权工作区事件提供只读会话预览入口；主按钮明确标出精确待执行数量（如 `Approve & run (N)` / `批准并执行 (N)`）。
  - **需人工决策（只读升级项）**（`kind === 'escalate_human'`）：可折叠分区（超过 10 条默认折叠，每页展示 20 条并按步进 20 条展开），无勾选框、不可执行，事件位于可信工作区时支持只读 `SourcePreview`。
  - **延后或不可执行项**（`defer` 或 `executable: false`）：可折叠分区（超过 10 条默认折叠，每页展示 20 条并按步进 20 条展开），紧凑只读展示，无勾选框。
  - 原有 `human`/`watch`/`info` 分组继续渲染在下方：无论是否存在 `actions`，每个分组均默认展示前 10 条事件，点击按钮一次性展开该组其余全部事件；当存在操作计划时，外层渲染可折叠的“分组（N）”分区（按所有分组事件总数超过 10 条默认折叠）；当无 `actions` 时不渲染该外层包裹与开关，旧版 daemon 完整保留按 disposition 拆分的 S4 `<section>` DOM 结构与 `human`/`watch`/`info` 标题序列。
- **执行与结果反馈：** 点击批准执行时先获取同步 ref 锁（`AbortController`），调用 `client.executeInboxActions({ actionIds, confirmed: true })`（超过 100 项时按每批 100 个 `actionIds` 自动顺序分块提交以遵守服务端单批上限）；每批返回后按 `executionId` 去重合并进审计列表，将已执行 ID 从勾选集中移除，禁用已落定（`succeeded` / `undone`）项的勾选框，并展示逐项状态徽章。若某块 RPC 报错，展示 `role="alert"` 提示且保留剩余未执行项的勾选状态便于重试。
- **已执行审计记录与独立撤销：** 当存在 `audit` 记录时渲染可折叠、限高滚动（`max-h-48 overflow-y-auto`）的审计区。通过 `useInboxAgent` 的 `mergeAudit` 回写合并结果，关闭再打开助手浮层时无需额外请求即可保留最新审计与撤销状态。仅当 `entry.canUndo === true && entry.status === 'succeeded'` 且 `client.undoInboxAction` 存在时展示撤销按钮；使用按 `executionId` 索引的 `AbortController` Map 加锁，单条撤销进行中不会阻塞其他条目的撤销操作。

## 设计决策与理由

- **可选字段优于分叉端点：** 在原有 `GET`/`POST /daemon/inbox/agent` 上平滑扩展可选字段，使 Web Shell 无需额外能力探测往返即可兼容新旧 daemon。
- **按风险分层默认勾选：** 低风险清理（`risk === 'low'`）默认勾选以实现一键清理，而中/高风险派发（`dispatch_playbook`）默认不勾选，促使用户在批准前审阅 `promptPreview`。
- **告警色克制原则：** 红色/destructive 样式仅用于需要关注的可操作错误（`status === 'failed'` 与 RPC 失败提示）；跳过状态（`skipped_stale`、`skipped_busy`、`skipped_watching`）、`undone` 以及只读高风险升级项均使用中性/弱化样式（`outline`/`secondary`）。
- **双层审计状态同步（`useInboxAgent.mergeAudit` + 组件内 `localAudit`）：** 既能在 `EventInboxPanel` 关闭/重开助手浮层后持久保留状态，又能保证独立组件单测传入静态 `initial` 时立即响应更新。
- **旧载荷零多余标题节点：** 操作计划与审计区严格按数据条件挂载，确保对接旧版 daemon 时 DOM 结构与 `h3` 标题顺序（`human`、`watch`、`info`）与 S4 完全一致。

## 约束、安全与信任边界

- **不可信文本纯文本渲染：** 所有模型与服务端文本（`answer`、`messages`、`groups`、`actions`、`promptPreview`、审计 `title`/`detail`）均作为纯 React 文本节点渲染，不解析 HTML/Markdown，也不写入活跃会话输入框。
- **不可执行项双重拦截：** SDK 校验器（`isProposedAction`）与 UI（`isExecutableAction` 及 `selectedExecutableIds` 派生）双重保证 `escalate_human`、`defer` 和 `executable: false` 永远不可勾选或提交到 `/daemon/inbox/agent/execute`。
- **保持工作区信任边界：** 会话预览继续要求可信工作区 ID 与合法 `sessionId`，仅通过 `workspaceById().getSessionTranscriptPage()` 只读拉取，不回退到主工作区。
- **零轮询与干净取消：** 能力发现仅在 `(client, scope)` 变化时触发一次；组件卸载时自动中止在途的分析、执行与撤销请求。
- **React 18 / 19 兼容：** 复用 `packages/web-shell/client/components/ui` 中的 `Button`、`Checkbox`、`Badge` 与 `Input` 基础组件。

## 风险与缓解措施

- **快速连点或 StrictMode 下的重复提交：** 通过同步 `useRef` 锁（`executingRef` 与按 `executionId` 分隔的 `undoingRefs` Map）在发起异步请求前即时拦截。
- **切换方案后旧执行响应晚到：** 通过 `planGenRef` 代际计数隔离，旧方案的逐项结果不会写回新方案，而审计轨迹仍会准确合入。
- **旧版 SDK mock 缺少新方法：** 通过运行时检测 `typeof client.executeInboxActions === 'function'` 与 `typeof client.undoInboxAction === 'function'` 实现安全降级。

## 验证计划与验收标准

- **SDK 单元测试（`packages/sdk-typescript/test/unit/DaemonClient.inbox-agent.test.ts`）：**
  - 不含可选字段的旧版 `{ models, messages }` 与 `{ answer, groups, events, reset }` 响应继续通过。
  - 包含 `defaultModelId`、`audit`、`actions`、`stats` 的 Copilot 响应完整校验并通过。
  - `executeInboxActions` 与 `undoInboxAction` 正确携带鉴权头、请求体与 `AbortSignal` 调用 `/daemon/inbox/agent/execute` 和 `/daemon/inbox/agent/undo`。
  - 严格拒绝非法可选字段、重复 `actionId`/`executionId`、非有限时间戳/计数，以及 `escalate_human`/`defer` 带有 `executable: true` 的载荷。
- **Web Shell 组件与国际化测试（`InboxAgent.test.tsx`、`event-inbox-i18n.test.ts`、`EventInboxPanel.test.tsx`）：**
  - 默认模型预选、未匹配回退空白及用户手动切换保留。
  - 紧凑去噪统计条展示，以及旧载荷下不渲染。
  - 低风险默认勾选、中风险 `promptPreview` 纯文本防注入、“全选可执行项 / 清空选择”、只读人工升级项与延后项、双点防重提交、状态徽章配色（仅 `failed` 为 destructive）以及执行 RPC 失败恢复。
  - 按条目独立的撤销锁、`undone` 状态转换、撤销失败提示、审计区折叠及经由 `useInboxAgent` 在关闭重开后保持审计记录。
  - 缺少 `executeInboxActions`/`undoInboxAction` 时的平滑降级，以及窄屏 `SourcePreview` 与 Escape 焦点恢复。
  - 五语种（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）键集合一致、占位符完整且 `zh-TW` 零简体字。

## 后续与集成说明

- 服务端 Copilot 切片需保证单次分析内 `actionId` 唯一、审计记录内 `executionId` 唯一，在 `POST /daemon/inbox/agent/execute` 上强制服务端授权与 `confirmed: true` 校验，并确保 `promptPreview` 与 `dispatch_playbook` 实际下发的提示词完全一致。
- 待服务端 Copilot 路由合流后，补充一条覆盖“分析 → 批准执行 → 审计展示 → 撤销”的 Playwright 端到端测试。
