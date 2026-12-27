# 实验性目标阶段（Experimental Goal Stages）

[English](2026-12-23-experimental-goal-stages.md) | [简体中文](2026-12-23-experimental-goal-stages.zh-CN.md)

## 概述

- **功能开关**：`experimental.goalStages`（`boolean`，默认 `false`，`requiresRestart: true`，`category: 'Experimental'`，`showInDialog: true`）
- **状态**：已提出并在默认关闭的实验开关后实现（Phase 1）
- **范围**：独立守护进程（`qwen serve`）、Core 任务/目标运行时、TypeScript SDK（`@qwen-code/sdk/daemon`）与 Web Shell

本设计引入 **Experimental Goal Stages（实验性目标阶段）**，为跨天、多阶段的自主长任务提供持久化的会话级阶段跟踪与可视化能力。该方案复用现有的持久化文件系统任务存储与 Web Shell 工作流界面，不依赖已废弃或默认关闭的 `todo_write`，同时与 `experimental.sessionWorkflow` 及 `experimental.agentTeam` 无损共存。

## 问题背景

`qwen serve` 与 Web Shell 中的自主长任务（Goal）经常跨越多次上下文压缩、浏览器断开以及守护进程或容器重启。当前存在两类核心痛点：

1. **进度跟踪易失**：`todo_write` 已废弃/默认关闭，且仅存在于会话转录文本中，缺少结构化的持久化会话级存储。经历多次上下文压缩或进程重启后，各阶段结论、产出物引用以及待人工确认事项容易丢失或需要重读全部历史。
2. **长任务交互割裂**：用户在 Web Shell 中跟踪多阶段 Goal 时，需要在一个视图内查看粗粒度阶段、审阅单阶段结论与可点击交付物、识别待人工确认动作，并执行暂停、继续或确认继续，同时不能破坏现有的 `experimental.sessionWorkflow` 体验。

## 目标与启用边界

### 目标

- 在独立 `qwen serve` + Web Shell 中为多阶段自主 Goal 提供持久化、会话级的阶段跟踪能力，不依赖 `todo_write`。
- 跨上下文压缩与守护进程重启保留阶段状态、阶段结论（`summary`）、产出物引用（`artifactIds`）以及待人工确认项（`pendingAction`）。
- 复用现有持久化任务工具（`task_create`、`task_update`、`task_list`）及 Web Shell 工作流界面（`SessionWorkflowInspector`、`SessionWorkflowCockpit`），避免引入多余抽象。
- 与 `experimental.sessionWorkflow` 和 `experimental.agentTeam` 无损共存。

### 启用边界（Opt-In Boundary）

当 `experimental.goalStages` 为 `false`（默认值）时：

- **Core**：`isGoalStagesEnabled()` 返回 `false`。非团队会话不会注册任务工具，`resolveTaskScope()` 仅按团队上下文解析，`getCoreSystemPrompt()` 不注入 Goal Stages 指引，且 `getCoreSystemPrompt()` 与 `renderGoalContinuationPrompt()` 输出均与既有行为逐字节一致。
- **ACP 与 CLI**：所有 Goal 续跑调用方（`Session.ts`、`nonInteractiveCli.ts`、`use-llm-stream.ts`）均不读取阶段文件，也不传递 `goalStages` 提示。
- **Serve 与 SDK**：不会创建任何阶段目录或文件。只读路由 `GET /session/:id/goal-stages` 对无阶段文件的运行态归属会话返回 `{ stages: [] }`，对未知会话返回 `404`。
- **Web Shell**：`goalStagesEnabled` 为 `false`；不触发阶段轮询，`GoalStatusStrip` 渲染保持不变，`experimental.sessionWorkflow` 行为完全不受影响。

## 架构设计

```mermaid
flowchart LR
  subgraph Core["Core (packages/core)"]
    TS["resolveTaskScope()"]
    Tools["task_create / task_update / task_list"]
    Disk["~/.qwen/tasks/goal-<sanitizedSessionId>/<id>.json"]
    Prompt["renderGoalContinuationPrompt()"]
    Tools --> TS --> Disk
    Disk -->|"readGoalStages()"| Prompt
  end

  subgraph Serve["Daemon & SDK (packages/serve, packages/sdk-typescript)"]
    Route["GET /session/:id/goal-stages\nPOST /session/:id/goal-stages/ack\n(live-session-owner)"]
    SDK["DaemonClient.sessionGoalStages() / acknowledgeSessionGoalStage()\nDaemonSessionClient.goalStages() / acknowledgeGoalStage()"]
    Disk <-->|"readGoalStages() /\nacknowledgeGoalStagePendingAction()"| Route <--> SDK
  end

  subgraph WebShell["Web Shell (packages/web-shell)"]
    Adapter["goal-stages-adapter.ts\ngoal-stages-timeline.ts"]
    InlineCard["GoalStagesInlineCard\n(GoalStageFlowGraph)"]
    Inspector["SessionWorkflowInspector\n(Overview / Log / Graph / Members)"]
    Cockpit["SessionWorkflowCockpit"]
    Strip["GoalStatusStrip"]
    SDK --> Adapter --> InlineCard
    Adapter --> Inspector
    Adapter --> Cockpit
    InlineCard -->|"选中阶段 / 确认继续"| Inspector
    Strip -->|"打开阶段进度"| Inspector
  end
```

### 1. 配置项与特性开关

- **`packages/settings/src/config/settings-schema-experimental.ts`**（经由 `packages/cli/src/config/settingsSchema.ts` 重导出）：紧邻 `experimental.sessionWorkflow` 新增 `experimental.goalStages`：
  - `type`：`'boolean'`
  - `label`：`'Goal Stages Workflow'`
  - `category`：`'Experimental'`
  - `requiresRestart`：`true`
  - `default`：`false`
  - `showInDialog`：`true`
- **配置透传**：
  - `packages/serve/src/support/config/config.ts`（经由 `packages/cli/src/config/config.ts` 重导出）将 `goalStagesEnabled: settings.experimental?.goalStages === true` 传入 `ConfigParameters`，并在受限模式（`agentHostReadOnly` 和 `sshWorkspace`）中强制设为 `false`。
  - `packages/core/src/config/config.ts` 保存 `goalStagesEnabled` 并暴露 `isGoalStagesEnabled(): boolean`（在 `shellExecutionSandbox` 模式下同样返回 `false`）。
  - `packages/web-shell/client/settings.ts` 将 `'setting:goal-stages'` 映射到 `'experimental.goalStages'`，并在 Web Shell 各语言词典中补充对应的标签与说明文案。

### 2. 持久化会话级阶段存储与任务工具

Goal Stages 不另建任务存储，也不重新启用 `todo_write`，而是通过 `packages/core/src/agents/team/goal-stages.ts` 复用 `~/.qwen/tasks/` 下的持久化文件系统任务存储：

- **存储路径**：`~/.qwen/tasks/goal-<sanitizedSessionId>/<id>.json`（`GOAL_STAGES_LIST_PREFIX = 'goal-'`）。`getGoalStagesListName(sessionId)` 通过 `sanitizeName(sessionId)` 规范化会话 ID；若规范化后为空则抛错，否则返回 `goal-<sanitized>`。
- **工具注册**：`Config` 在 `this.isAgentTeamEnabled() || (this.isGoalStagesEnabled() && !options?.forSubAgent)` 条件下注册 `task_create`、`task_update` 和 `task_list`，并在两个开关同时启用时避免重复注册。非团队模式下的子代理不会继承顶层 Goal Stages 工具注册。
- **作用域解析（`resolveTaskScope(config)`）**：
  1. 优先检查 `resolveActiveTeamName(config.getTeamContext()?.teamName)`。若存在活跃团队，返回 `{ listName: teamName, kind: 'team' }`。**团队模式始终优先。**
  2. 否则，当 `config.isGoalStagesEnabled?.() === true && !isTeammate()` 且 `config.getSessionId?.()` 规范化后非空时，返回 `{ listName: getGoalStagesListName(sessionId), kind: 'goal-stages' }`。
  3. 其余情况返回 `undefined`，保留原有的 `'No active team. Create a team first.'` 错误提示。
- **权限策略**：
  - 在 `team` 模式下，`TaskCreateInvocation.getDefaultPermission()` 与 `TaskUpdateInvocation.getDefaultPermission()` 继续返回 `'ask'`，保持团队模式下后台队友自动认领任务的提示注入防护边界。
  - 在单会话 `goal-stages` 模式下（`resolveTaskScope(this.config)?.kind === 'goal-stages'`），不存在后台队友自动认领任务的提示注入面，因此默认权限为 `'allow'`，支持无打断的自主阶段记录。
- **创建时声明依赖（`task_create` `blockedBy`）**：`TaskCreateParams`（`packages/core/src/tools/task-create.ts`）支持可选 `blockedBy?: string[]` 参数，使模型在创建依赖阶段时可一次性建立依赖边，无需再补发 `task_update`。每个上游 ID 均通过 `assertValidTaskId` 校验、去重后写入新任务，并同步回写到已有上游任务的 `blocks` 中（同时完整保留 `team` `'ask'` / `goal-stages` `'allow'` 权限边界）。
- **读取辅助函数、双向边规范化与持久化确认清除**：
  - 当 `sanitizeName(sessionId)` 为空或目录不存在时，`readGoalStages(sessionId)` 返回 `[]`；否则通过 `listTasks()` 读取、经 `toGoalStageItem()` 投影每个 `SwarmTask`，并在已加载阶段集合内自动补全双向 `blocks`/`blockedBy` 边（去重、保序、仅限有效且非自环的阶段 ID），确保单向落盘的依赖不会导致 DAG 箭头丢失。
  - `acknowledgeGoalStagePendingAction(sessionId, options?: AcknowledgeGoalStageOptions)` 在磁盘上持久化清除 `metadata.pendingAction`（写入 `{ metadata: { pendingAction: null } }`），支持按已校验的单个 `stageId`（`assertValidTaskId`）或省略 `stageId` 时按全会话所有匹配阶段执行；通过可选 `expectedPendingAction` 比对避免误清模型新写入的待确认事项，并返回最新的 `readGoalStages(sessionId)` 列表。

### 3. 标准阶段元数据（Metadata）约定

阶段复用 `SwarmTask.metadata`，由 `extractGoalStageMetadata(metadata)` 规范化提取以下三个可选字段：

| 字段名          | 类型       | 规范化规则与语义                                                   |
| --------------- | ---------- | ------------------------------------------------------------------ |
| `summary`       | `string`   | 去除首尾空白后的非空阶段结论，在推进或完成阶段时记录。             |
| `artifactIds`   | `string[]` | 该阶段产出的非空 Artifact ID 列表，用于关联可点击的阶段交付物。    |
| `pendingAction` | `string`   | 去除首尾空白后的非空待人工确认说明，用于阻塞态 Goal 请求用户拍板。 |

`GoalStageItem` 在保留标准任务字段（`id`、`subject`、`description`、`activeForm?`、`status`、`blocks`、`blockedBy`、`metadata?`）的同时，附带规范化后的 `summary?`、`artifactIds?` 和 `pendingAction?`。

### 4. 首轮系统提示词与 Goal 续跑上下文注入

为了确保模型在首轮即主动拆解多阶段 Goal，并在多次上下文压缩与守护进程重启后保留跨日阶段上下文，Goal Stages 提供两处严格默认关闭的提示词接入点：

- **首轮系统提示词指引（`packages/core/src/core/prompts.ts`）**：
  - `PromptToolSurface` 新增可选字段 `goalStagesEnabled?: boolean`，仅在主会话中按 `Boolean(config.isGoalStagesEnabled?.())` 注入（子代理永不注入）。
  - 在 `getToolGuidanceSection()` 中，仅当 `surface?.goalStagesEnabled === true` 且 `surface?.mainSession !== false` 时，紧随 `taskManagementToolGuidance` 追加一条简洁的 **Goal Stages** 指引，引导模型先用 `task_create`（带 `blockedBy`）拆分 3–8 个粗粒度阶段、阶段完成时通过 `task_update` 记录 `metadata: { summary, artifactIds }`（填精确 Artifact ID），并在等待人工审阅时保持阶段 `in_progress` 且设置 `metadata.pendingAction` 后再调用 `update_goal(status="blocked")`。
  - 当 `goalStagesEnabled` 省略或为 `false` 时，`getCoreSystemPrompt()` 输出与基线逐字节一致。
- **Goal 续跑与恢复上下文（`packages/core/src/goals/goal-continuation-prompt.ts`）**：`GoalContinuationHints` 新增可选字段：

```ts
goalStages?: {
  enabled: boolean;
  stages: readonly GoalStageItem[];
};
```

由于 `GoalContinuationPromptInput` 和 `GoalContinuationTurn` 均继承自 `GoalContinuationHints`，所有续跑链路共用同一契约：

- **当 `goalStages?.enabled === true` 时**：
  - 若 `stages.length > 0`，`renderGoalContinuationPrompt` 将精简阶段数组（`id`、`subject`、`status`、`blockedBy`、`summary`、`artifactIds`、`pendingAction`）经 `escapeJsonTagCharacters(JSON.stringify(...))` 序列化为 `<goal_stages_data>...</goal_stages_data>`，并采用与 `<goal_runtime_data>` 一致的不可信任务数据封装说明。
  - 追加 1–2 条简洁的常驻指引：
    - **尚未建阶段（`stages.length === 0`）**：引导模型使用 `task_create` 将多阶段工作拆分为 3–8 个粗粒度阶段（创建依赖阶段时直接传入 `blockedBy`，或通过 `task_update` 的 `addBlockedBy` 连接 DAG），在阶段完成时写入 `metadata: { summary, artifactIds }`（使用 `artifact` 工具返回的精确 Artifact ID），在需要人工审阅或授权时保持该阶段为 `in_progress`（不要提前标为 `completed`）并写入 `metadata: { pendingAction }` 后再调用 `update_goal(status="blocked")`。
    - **已有阶段（`stages.length > 0`）**：引导模型依据已持久化的阶段结论与 Artifact ID 从当前未完成阶段继续执行，阶段完成时通过 `task_update` 更新 `status: "completed"` 与 `metadata: { summary, artifactIds }`（填精确 Artifact ID），遇到人工决策阻塞时保持阶段为 `in_progress` 并记录 `metadata.pendingAction`。
- **当省略 `goalStages` 或 `enabled !== true` 时**：渲染结果与既有行为逐字节一致。
- **全量调用方接入**：`buildGoalContinuationParts` / `renderGoalContinuationTurn` 的全部三处生产调用方在 `config.isGoalStagesEnabled?.()` 为真时，均会读取 `readGoalStages(sessionId)` 并传入 `goalStages: { enabled: true, stages }`：
  1. `packages/cli/src/acp-integration/session/Session.ts`（`#drainGoalQueueExclusive`）
  2. `packages/cli/src/nonInteractiveCli.ts`
  3. `packages/cli/src/ui/hooks/use-llm-stream.ts`

### 5. 守护进程路由与 TypeScript SDK

- **HTTP 只读路由**：在 `packages/serve/src/routes/session.ts` 新增 `GET /session/:id/goal-stages`
  - **路由归属分类**：`live-session-owner` 作用域，使用 `withOwnerReadSession('GET /session/:id/goal-stages', ...)` 包装，与 `GET /session/:id/goal` 一致。在调用 `readGoalStages(sessionId)` 读取磁盘前，先通过 `runtime.bridge.getSessionSummary(sessionId)` 校验运行态归属，确保未知或未加载会话（包括单工作区守护进程）一律返回 `404`，绝不回退到其他运行时。
  - **遥测注册**：在 `packages/serve/src/server/telemetry.ts`（`legacySessionTelemetryRoutes`）注册 `{ method: 'GET', path: '/session/:id/goal-stages', attribution: 'handler_resolved', route: 'GET /session/:id/goal-stages' }`。
  - **响应格式**：HTTP `200` JSON `{ stages: DaemonSessionGoalStage[] }`，通过从 `@qwen-code/qwen-code-core/agents/team/goal-stages.js` 导入的 `readGoalStages(sessionId)` 从磁盘读取，经由共享 `serializeGoalStages()` 辅助函数投影 `{ id, subject, description, activeForm?, status, blocks, blockedBy, summary?, artifactIds?, pendingAction? }` 并省略未定义的可选属性。
- **HTTP 确认清除路由**：在 `packages/serve/src/routes/session.ts` 新增 `POST /session/:id/goal-stages/ack`
  - **路由归属分类**：`live-session-owner` 写路由，使用 `mutate({ strict: true })` 与 `withOwnerMutableSession('POST /session/:id/goal-stages/ack', ...)` 包装。对可选 JSON 请求体 `{ stageId?, pendingAction? }` 执行严格 Zod 校验（非法载荷返回 HTTP `400` `invalid_goal_stage_ack_request`），在落盘修改前先调用 `runtime.bridge.getSessionSummary(sessionId)` 校验运行态归属（单工作区下未知/未加载会话同样返回 `404`），随后调用 `acknowledgeGoalStagePendingAction(sessionId, ...)` 并返回 HTTP `200` `{ stages: DaemonSessionGoalStage[] }`。
  - **遥测注册**：在 `packages/serve/src/server/telemetry.ts`（`legacySessionTelemetryRoutes`）注册 `{ method: 'POST', path: '/session/:id/goal-stages/ack', attribution: 'handler_resolved', route: 'POST /session/:id/goal-stages/ack' }`。
- **TypeScript SDK（`@qwen-code/sdk/daemon`）**：
  - 导出 `DaemonSessionGoalStageStatus`、`DaemonSessionGoalStage`、`DaemonSessionGoalStagesResponse` 与 `DaemonSessionGoalStageAckRequest`。
  - 新增 `DaemonClient.sessionGoalStages(sessionId: string, clientId?: string): Promise<DaemonSessionGoalStagesResponse>` 与 `DaemonClient.acknowledgeSessionGoalStage(sessionId: string, request?: DaemonSessionGoalStageAckRequest, clientId?: string): Promise<DaemonSessionGoalStagesResponse>`。
  - 新增 `DaemonSessionClient.goalStages(): Promise<DaemonSessionGoalStagesResponse>` 与 `DaemonSessionClient.acknowledgeGoalStage(request?: DaemonSessionGoalStageAckRequest): Promise<DaemonSessionGoalStagesResponse>`。
- **向后兼容**：Web Shell 的 `sessionActions.getGoalStages()` 在遇到 `404` 或不支持该路由的旧版守护进程时优雅降级返回 `{ stages: [] }`，`sessionActions.acknowledgeGoalStage()` 优雅返回 `undefined`，不会报错。

### 6. Web Shell 可视化与控制交互

Web Shell 通过纯适配器与定制流程图组件（`GoalStageFlowGraph`）渲染 Goal Stages，并复用 `SessionWorkflowInspector` 与 `SessionWorkflowCockpit`，在开关关闭时不改动 `experimental.sessionWorkflow` 或 `PlanExecutionView` 的任何行为：

- **适配器、确认生命周期与投影模型（`goal-stages-adapter.ts`、`session-workflow-model.ts`）**：
  - 在阶段列表内补全双向 `blocks`/`blockedBy` 依赖边（去重、仅保留有效阶段 ID、排除自环），即使落盘 JSON 仅单向记录了 `blocks`，`TodoItem.blockedBy` 也能完整还原上游连线。
  - 将 `readonly DaemonSessionGoalStage[]` 转换为 `TodoItem[]`（`{ id, content: stage.subject, status: stage.status, blockedBy }`）、`ReadonlyMap<string, GoalStageDetail>`（`{ description, summary?, artifactIds, pendingAction? }`）以及 `pendingActionStageIds`。
  - 只要整体 Goal 尚未完成（`goalStatus !== 'complete'`），任何携带非空 `pendingAction` 的阶段（即便模型已将该阶段标为 `completed`）都会纳入 `pendingActionStageIds`，避免人工确认提示被静默吞掉。
  - 提供纯函数确认生命周期工具：`stripAcknowledgedPendingActions()` 与 `pruneAcknowledgedPendingActions()` 支持点击 **Confirm & Continue** 当帧 0ms 乐观消除待确认横幅与高亮（同时不屏蔽后续新产生的 `pendingAction`）；`shouldAutoResumeGoalAfterConfirmation({ beforeGoal, afterGoal, stages })` 在确认轮次结束后安全判断是否自动触发 `runGoalControl('resume')`（仅当 `goalId` 与 `revision` 未变、`afterGoal.status` 仍为 `blocked` 或 `paused`、存在未完成阶段且无新 `pendingAction` 时返回 `true`）。
  - 将 `pendingActionTodoIds` 透传至 `buildSessionWorkflowProjection()`（`session-workflow-model.ts`），使 `GoalStagesInlineCard`、`SessionWorkflowInspector`、`PlanExecutionView` 与全屏 `SessionWorkflowCockpit` 统一呈现 `attention` 状态，不再误显绿色 `Completed`。
  - 提供 `matchStageArtifacts()` 灵活交付物匹配：按精确 `artifact.id`、`artifactDisplayName(artifact)`、`artifact.title`、`artifact.workspacePath` 文件名，以及标题/展示名中以边界分隔的文件名 token（去除首尾空白、大小写不敏感，并按 `artifact.id` 去重）匹配会话 `artifacts`，即使模型在 `artifactIds` 中填入文件名或标题也能稳定渲染可点击交付物。
- **主对话内联流程图与阶段授权卡片（`GoalStagesInlineCard.tsx`）**：
  - 仅当 `usingGoalStages && goalStages.length > 0` 且处于主对话视图（`mainView === 'chat'`）时，直接渲染在主对话区中。
  - **头部操作条**：展示阶段进度徽标（如 `1/2`）、Goal 状态标签（当 `isTurnRunning` 为真时同步展示实时运行态）、折叠/展开切换（有阶段时默认展开）、半透明次级风格的 **Pause / Resume** 按钮（运行态下隐藏 **Continue**）以及 **Expand dependency graph（全屏流程图）** 入口。
  - **内联流程图**：在带 16px 点阵底纹的限高可滚动容器中嵌入定制组件 `GoalStageFlowGraph`（`GoalStageFlowGraph.tsx` + `.module.css`，复用 `layerPlanTodos` 计算拓扑分层，绘制带状态着色箭头的平滑三次贝塞尔 SVG 连线与哑光阶段卡片，内置 Lucide 状态图标与交付物标签），让横向阶段 DAG 节点、箭头连线与状态直接占据视觉中心；点击节点自动打开并同步右侧 `SessionWorkflowInspector`。`PlanExecutionView` 保持原样，继续服务旧版 `experimental.sessionWorkflow` 与全屏 `SessionWorkflowCockpit`。
  - **阶段授权 / 确认横幅**：当存在未确认的 `pendingAction` 阶段（且 Goal 未 `complete`）或未确认的 Goal `blocked` 状态（且 `!isTurnRunning`）时，呈现带 `3px` 琥珀色强调条的暖色横幅，展示 `pendingAction` 文案（或 Goal `lastReason`）、可点击的阶段交付物标签（点击在 `ArtifactPanel` 中打开）以及主按钮 **Confirm & Continue（确认并继续）**（即使流程图折叠也保持可见）。
- **四标签页检查器与 Precision Mission Telemetry 视觉体系（`SessionWorkflowInspector.tsx`、`goal-stages-timeline.ts`）**：
  - 新增可选属性 `goalContext?: SessionWorkflowGoalContext`，包含 `snapshot`、`busy`、`isTurnRunning`、`blockedBannerAcknowledged`、`hasPendingApproval`、`onPause`、`onResume`、`onConfirmContinue`、`stageDetails`、`stages` 以及会话 `messages`。未传入 `goalContext` 时，既有 `experimental.sessionWorkflow` 渲染逻辑 100% 保持不变。
  - 在 Goal 四标签页模式（`!canvasMode`）下采用无框化 **AGY Swarm / Precision Mission Telemetry** 视觉布局：单一主按钮层次（头部 **Pause / Continue** 降级为半透明次级控件，`var(--primary)` 仅留给行内操作尾栏中的 **Confirm & Continue**）、带微弱顶边高光的 `color-mix` 极细边框、去除嵌套双框的一体化暖琥珀色焦点卡片，以及贯穿 `.graphTabCanvas`、`GoalStagesInlineCard` 与 `SessionWorkflowCockpit` 的 16px 架构点阵画布背景。
  - 呈现精简头部（与 `isTurnRunning` 同步的脉冲实时状态指示点、次级 **Pause / Continue** 控件与全屏图入口）及下划线标签栏（`role="tablist"`）：
    - **`Overview`（默认）**：无框化高可读性结构，包含：（a）紧凑 `GOAL` 卡片，超长目标文本默认截断并提供 `Show full` / `Collapse` 展开切换；（b）一体化置顶 `Needs attention` / `Running` 焦点卡片（在 Goal 未 `complete` 时展示未确认的 `pendingAction` 阶段——即便阶段已标为 `completed`——以及未确认的 Goal `blocked`/`paused`/`hasPendingApproval`，在均衡的行内尾栏中放置可点击交付物标签与 **Confirm & Continue**；运行中则展示当前运行阶段；存在待关注事项时绝不误显绿色 `Completed`）；（c）单行 AGY 遥测进度胶囊，集成 18px SVG 环形进度圈、等宽 `{completed}/{total}` 计数、右侧微点状态读数以及 2px 底部 `role="progressbar"` 极细进度条（消除重复标题）；（d）直接排布在裸画布标题下的独立可展开 `Stages` 卡片，配备迷你进度条、按状态着色的 22px 编号徽章、`2px` 左侧强调轨选中态、旋转折叠箭头及原地内联详情抽屉（完整 `Stage summary`、带 `2px` 琥珀色强调条的 `Pending action` 提示条、紧邻总结下方的可点击 `Stage deliverables`、可点击 `Depends on` / `Unblocks` 依赖跳转与关联子代理）；（e）可折叠的 `Session deliverables` 底部汇总。当存在 Goal 但尚未创建阶段（`todos.length === 0`）时，仍清晰呈现 Goal 目标、状态与暂停/继续控制。
    - **`Log <count>`**：编辑级可搜索时间线事件流，由 `client/components/workflow/goal-stages-timeline.ts` 中的 `buildGoalStageLogEntries()` 从会话 `messages`（`task_create`、`task_update`、`artifact`、`update_goal`、子代理工具）提取；当转录记录经过压缩或稀疏时，自动回退生成阶段/交付物/待确认合成事件，配备 `:focus-within` 搜索聚焦光晕、等宽 `#seq · HH:MM` 元信息、带描边的角色/类型标签、可点击阶段/交付物跳转及右下角吸底毛玻璃 `↓ Latest` 快捷定位胶囊（`backdrop-filter: blur(10px)`）。
    - **`Graph`**：由 `buildGoalStageTimelineFrames()` 构建客户端渐进式时间轴回放快照，驱动点阵画布上的嵌入式 `GoalStageFlowGraph`（单节点回放帧居中展示），搭配无框顶部时间轴播控条（`|<`、`<`、`▶ / ⏸` 自动播放、`>`、极细自定义滑块、脉冲 `• Live` 回到实时态胶囊）、底部线段色样图例与全屏流程图入口。
    - **`Members <count>`**：当存在子代理活动时显示，按 `WORKING` 与 `STANDING BY` 分组展示首字母头像、状态点与最新进展，点击可跳转 `onOpenSubagent`。
- **App 接入、确认持久化、全屏 Cockpit、状态条与导出包隔离**：
  - `App.tsx` 从 `workspaceSettings` 读取 `experimental.goalStages`（`goalStagesEnabled`），在建立连接、重连、`goalSnapshot` 变化以及消息流中 `task_create`/`task_update` 工具调用完成时拉取 `sessionActions.getGoalStages()`（并通过 `sessionOwnerGuard` 防止切换会话导致陈旧响应覆盖），同时在 `usingGoalStages` 激活时于顶栏 `Workflow` 按钮上展示阶段进度与待关注标记。
  - 点击 **Confirm & Continue**（`handleGoalStageConfirmContinue`）时，`App.tsx`：（1）当帧执行 0ms 本地乐观确认，立即消除主对话区与右侧面板横幅；（2）并行调用 `sessionActions.acknowledgeGoalStage(...)` 持久化清除磁盘状态；（3）发送确认提示并将 `isTurnRunning: streamingState !== 'idle' || sessionHasActivePrompt` 与 `blockedBannerAcknowledged` 传入 `workflowGoalContext`；（4）待 `sendPrompt` 结束后刷新 Goal 与阶段列表，仅在 `shouldAutoResumeGoalAfterConfirmation(...)` 返回 `true` 时安全调用 `runGoalControl('resume')`（全程受 `sessionOwnerGuard` 保护）。
  - 计算 `usingGoalStages = goalStagesEnabled && (goalStages.length > 0 || Boolean(goalSnapshot?.goal))` 以及 `workflowSurfaceEnabled = sessionWorkflowEnabled || usingGoalStages`。当 `usingGoalStages` 为 `false` 时，现有 `sessionWorkflowTodos` 路径完全不变。
  - `GoalStatusStrip.tsx` 新增可选 `onOpenStages` 按钮（仅在 `goalStagesEnabled` 为真时传入），便于从状态条一键打开右侧阶段进度面板。
  - `SessionWorkflowCockpit.tsx` 新增可选 `showStepDetails` 属性（默认 `false`；在 `cockpit` 视图中绑定为 `!artifactPanelOpen`），确保窄视口下点击节点仍可查看阶段详情。
  - 全部 5 种语言的 `workflow.goal.*` 交互文案集中存放在 `client/components/workflow/goal-stages-messages.ts`，并通过 `packages/web-shell/vite.lib.config.ts` 中的 `goal-stages-messages.transcript-stub.ts` 替身隔离，确保 `packages/web-shell/dist/transcript.js` 增量严格为 **0 字节**。

### 7. 持久化与 Level-B 恢复

独立 `qwen serve` 为跨天 Goal Stages 会话提供 **Level-B 恢复能力**：

1. **浏览器断开 / 关闭标签页**：关闭或刷新 Web Shell 不会终止 ACP 子进程；阶段与 Goal 轮次在后台继续执行并持续落盘至 `~/.qwen`。重新连接后自动刷新 `GET /session/:id/goal` 与 `GET /session/:id/goal-stages`。
2. **守护进程或容器重启**：只要 `~/.qwen`（或配置的 `QWEN_HOME` / `QWEN_RUNTIME_DIR`）持久化在磁盘上，逻辑会话转录记录（`goal_state`）、阶段文件（`~/.qwen/tasks/goal-<sanitizedSessionId>/<id>.json`）与已记录的 Artifacts 均可在重启后完整保留。
3. **重新打开会话**：在 Web Shell 中重新打开会话时，系统恢复 Goal 快照并通过 `GET /session/:id/goal-stages` 从磁盘加载持久化阶段，立即还原阶段进度面板；现有 `activateRestoredWork()` 触发 Goal 续跑，同时 `#drainGoalQueueExclusive` 注入 `<goal_stages_data>`，使模型携带既有阶段结论与交付物 ID 从准确的未完成阶段继续推进。

## 设计决策与权衡

| 设计决策                                                       | 原因与权衡                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 通过 `task_create`/`update`/`list` 复用 `~/.qwen/tasks/`       | 避免另建第二套任务存储，也不必恢复已废弃/默认关闭的 `todo_write`；直接继承原子落盘与依赖关系字段。           |
| 仅在 `goal-stages` 模式下默认权限为 `'allow'`                  | 单会话阶段记账不存在后台队友自动认领任务的提示注入面；团队模式维持 `'ask'` 以保留既有安全边界。              |
| `resolveTaskScope()` 中团队模式严格优先                        | 避免同时开启 `agentTeam` 与 `goalStages` 时，同一会话的任务状态分裂到两个目录中。                            |
| `/session/:id/goal-stages` 与 `/ack` 采用 `live-session-owner` | 与 `GET /session/:id/goal` 的归属语义一致，严格通过 `getSessionSummary` 校验运行态归属且绝不回退至主运行时。 |
| 通过适配器复用 `SessionWorkflowInspector` / `Cockpit`          | 保持与 `experimental.sessionWorkflow` 一致的界面体验，同时用可选 `goalContext` 隔离 Goal 专属控件与展示。    |

## 不在范围内 / Phase 2 规划

以下能力明确归入后续阶段，不在 Phase 1 范围内：

- **外部作业监控自动唤醒（External job monitor auto-wake）**：基于外部调度器、CI 或长作业完成信号自动唤醒休眠会话，无需用户手动重连。
- **钉钉消息推送通知（DingTalk push notifications）**：当阶段完成、出现 `pendingAction` 或 Goal 结束时主动推送钉钉通知。
- **Managed Agent Server 对齐**：在 `packages/managed-agent-server`（Java/MySQL 多租户服务端）中持久化并提供 Goal Stages 能力。

## 风险与缓解措施

- **持久化任务内容引发提示注入**：注入 `<goal_stages_data>` 的阶段字段均经过 `escapeJsonTagCharacters()` 转义，并与 `<goal_runtime_data>` 一样明确标注为不可信数据。
- **影响 `experimental.sessionWorkflow` 或 `agentTeam`**：通过默认关闭的 `experimental.goalStages`、`resolveTaskScope()` 团队优先规则，以及 `SessionWorkflowInspector` 的可选 `goalContext` 实现严格隔离。
- **Web Shell 切换会话时的异步竞态**：异步 `getGoalStages()` 请求受 `sessionOwnerGuard` 保护，防止旧会话响应覆盖当前激活会话的阶段数据。
- **Web Shell 与守护进程版本错配**：`sessionActions.getGoalStages()` 将 `404` 或不支持的端点错误优雅降级为 `{ stages: [] }`。

## 验证计划与验收标准

### 验证计划

1. **构建与类型检查**：执行 `npm run build && npm run typecheck`。
2. **Core 单元测试**（`packages/core`）：
   - `goal-stages.test.ts`：覆盖列表名规范化、元数据提取、`readGoalStages` 双向 `blocks`/`blockedBy` 边补全、`acknowledgeGoalStagePendingAction`（单阶段、全阶段、`expectedPendingAction` 不匹配、非法 `stageId`、空会话）以及 `resolveTaskScope` 优先级（`team` > `goal-stages` > `undefined` 与队友守卫）。
   - `prompts.test.ts`：覆盖主会话启用 `goalStagesEnabled: true` 时注入首轮 **Goal Stages** 指引，以及省略或 `false` 时系统提示词逐字节一致。
   - `task-create.test.ts`、`task-update.test.ts`、`task-list.test.ts`：覆盖 `goal-stages` 作用域执行、`task_create` 可选 `blockedBy` 及上游 `blocks` 双向镜像、`goal-stages` 模式 `'allow'` 与 `team` 模式 `'ask'` 权限差异，以及关闭态报错保持不变。
   - `goal-continuation-prompt.test.ts`：覆盖 `<goal_stages_data>` 序列化与转义、空阶段与已有阶段指引文案（含 `blockedBy`、阻塞阶段保持 `in_progress` + `pendingAction` 及精确 Artifact ID），以及关闭态输出逐字节一致。
   - `tool-surface-budget.test.ts`：确认 `experimental.goalStages` 为 `false` 时默认工具面无变化。
3. **CLI、Serve 与 SDK 单元测试**（`packages/cli`、`packages/serve`、`packages/sdk-typescript`）：
   - `packages/cli`：`settings-docs-sync.test.ts`、`settingsSchema.test.ts` 与 `config.test.ts`，验证 `experimental.goalStages` 在 schema 与 `docs/users/configuration/settings.md` 中的同步及受限模式门控。
   - `packages/serve`：`session-goal-stages.test.ts` 与 `session-route-table.test.ts`，覆盖 `GET /session/:id/goal-stages` 与 `POST /session/:id/goal-stages/ack`（空阶段、持久化元数据、单/全阶段清除、`expectedPendingAction` 不匹配、非法请求体 `400`、路由与遥测注册，以及单/多工作区归属与未知会话 `404` 校验）。
   - `packages/sdk-typescript`：`DaemonClient.test.ts` 与 `DaemonSessionClient.test.ts`，覆盖 `sessionGoalStages()`、`acknowledgeSessionGoalStage()`、`DaemonSessionClient.goalStages()` 与 `DaemonSessionClient.acknowledgeGoalStage()`。
4. **Web Shell 单元测试**（`packages/web-shell`）：
   - `settings.test.ts` 与 `i18n.test.ts`：验证设置别名与全语言词典键一致性（并通过 `packages/web-templates` 构建确认 `transcript.js` 零字节泄漏）。
   - `goal-stages-adapter.test.ts`（含双向 `blocks` 补全、Goal 未完成时 `completed + pendingAction` 展示、ID/标题/路径文件名/边界分隔文件名交付物匹配、`stripAcknowledgedPendingActions`、`pruneAcknowledgedPendingActions` 与 `shouldAutoResumeGoalAfterConfirmation`）、`goal-stages-timeline.test.ts`（`buildGoalStageLogEntries` 与 `buildGoalStageTimelineFrames`）、`session-workflow-model.test.ts`（`pendingActionTodoIds` 投影）、`GoalStageFlowGraph.test.tsx`、`GoalStagesInlineCard.test.tsx`（含 `isTurnRunning` 与 `blockedBannerAcknowledged`）、`SessionWorkflowInspector.test.tsx`（覆盖 `Overview` / `Log` / `Graph` 回放 / `Members` 标签页、实时运行状态同步以及未传 `goalContext` 的旧版兼容性）、`SessionWorkflowInspector.css.test.ts`、`SessionWorkflowCockpit.test.tsx`、`SessionWorkflowCockpit.css.test.ts`、`session-workflow-surfaces.test.tsx`、`GoalStatusStrip.test.tsx`。
5. **独立 `qwen serve` 端到端验证**：
   - 验证 `GET /workspace/settings` 正确暴露 `experimental.goalStages`（关闭时 `default: false`，开启时 `effective: true`）。
   - 在 `~/.qwen/tasks/goal-<sanitizedSessionId>/` 写入持久化阶段，验证 `GET /session/:id/goal-stages` 正确返回 `summary`、`artifactIds` 和 `pendingAction`，且未知会话返回 `404`。
   - 重启 `qwen serve`（模拟跨天容器重启）并重新加载会话，验证阶段与 Goal 状态仍可通过 `GET /session/:id/goal-stages` 与 `GET /session/:id/goal` 完整读取。

### 验收标准

- 当 `experimental.goalStages: false` 时，Core、ACP、Serve、SDK 和 Web Shell 零行为变化、零视觉回归。
- 当 `experimental.goalStages: true` 时，单会话 Goal 无需建队即可静默创建和更新持久化阶段（默认权限 `'allow'`），而活跃团队会话仍保留 `'ask'` 权限与独立团队任务目录。
- 开启后，主会话首轮系统提示词与 ACP、非交互 CLI、交互 CLI 的 Goal 续跑提示词分别注入默认关闭的 Goal Stages 拆解指引与转义后的 `<goal_stages_data>`；关闭时输出均与既有行为逐字节一致。
- `GET /session/:id/goal-stages` 与 `POST /session/:id/goal-stages/ack` 严格遵循 `live-session-owner` 归属语义，并可通过 HTTP 与 `@qwen-code/sdk/daemon` 读取与持久化清除阶段 `pendingAction`。
- Web Shell 在主对话区内提供内联流程图与阶段授权卡片（`GoalStagesInlineCard`），并与右侧四标签页检查器（`Overview`、可搜索 `Log`、支持时间轴回放的 `Graph` 与 `Members`）及全屏 Cockpit 联动，具备 Precision Mission Telemetry 视觉层级、0ms 乐观确认消除 + 磁盘持久化 ack、`isTurnRunning` 实时运行态同步、安全的确认后自动恢复、可点击阶段级 Artifacts 与干净完成态汇总，且不影响关闭态下的 `experimental.sessionWorkflow`。
- 持久化阶段与 Goal 状态在守护进程重启后不丢失，重新打开会话可完整恢复。
