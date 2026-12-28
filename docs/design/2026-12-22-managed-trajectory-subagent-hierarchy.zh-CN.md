# Managed Agent 轨迹子代理层级投影

[English](./2026-12-22-managed-trajectory-subagent-hierarchy.md)

## 概述

补齐 Web Shell 轨迹面板在 Managed Agent 会话下的最后一个对齐缺口：复用现有已鉴权读面，将直接子会话（`child_agent` 与 `workflow` 运行）以 `depth = 1` 投影到发起它的父工具调用之下，无需任何后端、OpenAPI 或持久化改动。

## 背景与动机

此前 Managed 会话将子代理（`agent` / `workflow` 工具调用）运行在独立子会话中，而 `TrajectoryPanel` 只投影父会话自身转录，导致所有行深度恒为 `0`：

- 总览时间线永远不会出现第 2 泳道（`Subagent requests`）。
- 发起子会话的 `agent` / `workflow` 工具行没有 `subagentSummary`（`N req · M tools · Xs`）汇总，也没有子代理图标与详情面板标签。
- 子会话的模型请求、工具调用与助手消息在父会话轨迹中不可见，且无法按需加载子工具的持久化入参、输出与 Diff 详情。

`origin/main` 上已具备所需的全部关联数据：

- `session-activity/query`（`kind: 'tools'`，`managed-trajectory.ts` 已在读取）在每个发起子任务的工具调用（含前台/后台 `agent` 与 `workflow`）上已返回 `functionCallId`、`toolName` 与 `taskId`。
- `session-agent-trace/query`（`provider.diagnostics.listAgentTrace`）为 `child_agent` 返回经服务端鉴权与血缘校验的 `taskId -> { childSessionId, description }`。
- `tasks.get`（`provider.tasks.get`）可将剩余子会话任务（例如 `workflow` 或超出 trace 页上限的任务）解析为 `{ kind, childSessionId }`。
- 子会话同样暴露 `getTranscript`、`diagnostics.listActivity`、`diagnostics.getStatistics` 与 `diagnostics.getToolDetails` 读面。

## 设计方案

### 1. 关联解析与零开销快路径

- **具体调用身份**：每条转录工具调用优先用其持久化 `itemId` 作为标识（缺失时才回退裸 `callId`）。活动条目仅在双方唯一匹配时才与具体调用配对（按 `callId` 匹配，双方都有 `toolName` 时同时要求一致）；同一调用身份在分页中重复出现时保留最新一次测量。若一个 `callId` 在不同回合复用且无法唯一匹配，则跳过关联，绝不把某一回合的标签、计时、子帧或汇总错挂到另一回合。
- **跨转录分页的活动绑定**：`createManagedTrajectoryTranscriptClient` 跨转录页加载维护「活动条目 → 具体调用」绑定状态（刷新最新页时清空）。每个成功配对的活动条目——包括因子会话投影 12 个上限而未展开的发起调用——都归属其持久化调用。加载更早的转录页时，已被其他调用占用的活动条目会被排除；有界活动翻页会继续读取更旧的活动页，直至本页调用被覆盖或预算耗尽，仍无法唯一匹配的调用跳过关联，绝不继承更新回合的耗时或子任务。
- `managed-trajectory.ts` 中的 `readToolTimings` 在检查 `measurements.executionDurationMs` **之前**，从匹配的 `ManagedActivityInvocation` 收集 `taskLinks: { parentKey, parentCallId, taskId, toolName }[]`，因此运行中或缺少实测时长的发起工具同样能关联到子会话。
- 已知不产生子会话的工具名（`run_shell_command`、`shell`、`bash`、`monitor`）在发起任何查询前即被过滤。
- 当前页不存在候选 `taskId` 时，**零额外网络请求**——不会调用 `listAgentTrace` 或 `tasks.get`。
- 存在候选关联时：
  1. 分页读取 `provider.diagnostics.listAgentTrace`（最多 `AGENT_TRACE_PAGE_BUDGET = 2` 页，每页 `limit = 50`），直至全部候选 `taskId` 均已见过、`hasMore` 为假、`nextCursor` 缺失或达到 2 页上限；trace 已返回的任务（含尚未附着 `childSessionId: null` 或非法自引用）记为已见，避免重复回退查询 `tasks.get`。
  2. 仅在尚未凑满 `MAX_SUBAGENT_CHILDREN_PER_PAGE = 12` 个 trace 解析子会话之前，对仍未解析的关联按上限回退调用 `provider.tasks.get(parentSessionId, taskId)`（最多 `TASK_LOOKUP_BUDGET = 12` 次，并发 `4`），仅接受 `kind === 'child_agent' | 'workflow'` 且 `childSessionId` 非空且不等于 `parentSessionId` 的任务。
- 单页解析出的去重子会话上限为 `MAX_SUBAGENT_CHILDREN_PER_PAGE = 12`（重复 `childSessionId` 保留首个发起工具；拒绝 `childSessionId === parentSessionId` 的自引用）。
- **跨分页去重**：`createManagedTrajectoryTranscriptClient` 按 `olderCursor` 以不可变前驱链存储每页新增的 `(parentKey, childSessionId)` 增量（翻 P 页仅占 O(P) 内存，刷新最新页时清空），确保跨两页分裂的发起工具（`tool_requested` 在旧页、`tool_completed` 在新页）只投影一次子会话，不重复累计请求、工具或助手文本；重读任一旧游标保持幂等，另一回合另一持久化条目复用同一原始 `callId` 时保持独立。

### 2. 有界子会话投影（`managed-trajectory-subagents.ts`）

对每个解析出的子会话（工作池并发上限 `SUBAGENT_FETCH_CONCURRENCY = 4`，响应调用方 `AbortSignal`）：

- 并行读取 `provider.getTranscript(childSessionId, { limit: 100 })` 与（开启 `modelStats` 时的）`readManagedTrajectoryStats(provider, childSessionId)`；若子转录含工具调用且开启 `toolTiming`，再读取 `readToolTimings(provider, childSessionId, ..., pageBudget = 2)`。
- `listAgentTrace`、`tasks.get`、任一子会话读取或单子投影过程抛出异常时优雅降级——仅丢弃该子会话帧，保持兄弟子会话与父会话轨迹页完整。
- 父侧与子侧工具计时帧构造及计划插入拼接共用 `createManagedToolTimingFrame` 与 `splicePlannedInsertions`，保持 `_meta.timing` 契约与插入顺序一致。
- 仅在具体父发起调用的工具帧（`tool_call` / `tool_call_update`）上标记 `_meta.subagentType = label`，使另一回合复用同一原始 `callId` 的工具不会获得该标签；子工具行本身不标记 `subagentType`，从而保留 `read_file`、`edit`、`run_shell_command` 各自的图标。
- 标签清洗会折叠空白、去除 `#`（防止破坏 `promptId` 分隔）、截断至 48 字符，缺省回退为 `'workflow'` 或 `'subagent'`；若 `${label}-${parentCallId}` 的任意连字符后缀与同页其他 `parentCallId` 冲突，则将标签中的 `-` 替换为空格，保证 `resolveParentTool` 的同页后缀无歧义。只存在于其他已加载页的调用 ID 在投影时不可知，由 `resolveParentTool` 以「当前回合优先、候选有歧义即跳过」兜底（见第 3 节）。
- 为子会话转录事件统一标记 `_meta.parentToolCallId = parentCallId`：
  - **跳过** `'accepted'` 与 `'user_shell'`，避免子提示词在父轨迹中打开虚假的顶层回合（`sdk-protocol` 对 `user` 块忽略 `parentToolCallId`）。
  - **保留** `assistant_delta`、`assistant_thought`、`context_compacted` 以及 `tool_requested` / `tool_started` / `tool_completed`。
  - 对子 `transcriptIdentity`（`managed-child:item:${encodeURIComponent(childSessionId)}:${encodeURIComponent(rawItemId)}`，文本分片片段用 `managed-child:seg:…:${encodeURIComponent(partId)}`）与子 `toolCallId`（`${encodeURIComponent(childSessionId)}/${encodeURIComponent(rawCallId)}`，当子会话在不同持久化条目间复用调用 ID 时追加 `~${encodeURIComponent(occurrenceKey)}`）做确定性隔离，确保即使父子原始调用 ID 相同或加载更早父页拼接后也绝不碰撞。
- 从子会话 `stats.statistics.recent[]`（`source === 'main'`）投影子模型请求计时帧：
  - 发出 `kind: 'request'` 计时帧，携带 `subagentId = `${label}-${parentCallId}``与带子会话前缀的`qwen.session.recordId`。
  - 按子转录时间戳锚定位置；若子会话尚未产出任何转录块（例如首次模型请求即失败），锚定到子帧切片头部，仍能在第 2 泳道与 `subagentSummary` 中看到。
  - **绝不**为子请求发出 `singleRequestUsageFrame`，避免子会话 token 污染父会话主请求行。
- 在每个子工具的最后一帧之后紧随发出子工具计时帧，携带 `callId = scopedCallId`、`subagentId` 与不含 `#` 的 `promptId`。
- 将每个子会话的投影帧切片插入到对应父工具调用最后一帧之后（`order: 1`，紧随父工具自身计时帧 `order: 0` 之后；父会话主请求插入用 `order: 2`，回合阶段用 `order: -1`）。子切片内部，子工具计时帧用 `order: 0`，子请求插入用 `order: 1`。

### 3. 共享轨迹与工具详情调整

- **`buildTrajectory.ts`**：当前回合工具查找按用户回合重置，使不同回合复用同一原始 `callId` 时各自解析到自己的具体工具行（标签、计时、子引用与汇总），同时保留同回合重复调用 ID 的首写语义。若当前回合找不到子代理父调用 ID（例如后台代理的遥测在新用户回合之后才到达），会回退到整个窗口中唯一的匹配工具行；若该调用 ID 在窗口内复用产生歧义，则跳过关联。延迟到达的 depth=1 子工具计数、以及比工具块晚一个或多个回合才到达的工具计时帧 / 工具阶段帧，都使用同一「窗口感知」查找，使迟到帧仍能量到自己那一行而不是被丢弃。由 `<label>-<parentCallId>` 反解父调用时，**所有**连字符后缀先整体对当前回合匹配，任一后缀都不得在此之前抢占更早页的行；若多个后缀候选命中（任一范围内），则跳过归属，因此恰好拼成另一页调用 ID 的标签后缀不会抢走子代理。`addToolTiming` 改为读取 `timing.subagentId ?? subagentIdFromPromptId(timing.promptId)`（与 `addRequest` 对齐），即使 `parentCallId` 含 `#` 也能正确归属子代理工具计时。子代理工具数按「depth=1 子工具块 ∪ 子工具计时帧」并按父行 + 子调用 ID 去重累加，因此缺失实测耗时的子工具仍计数一次且保持未知耗时，不会显示 `0 tools`。
- **`buildTrajectoryLayout.ts`**：仅当行 `depth > 0` 且无父引用，或父引用缺失、歧义、成环时才标记未解析。子行的父工具已唯一解析时，不因该回合没有可折叠的主请求行而误报“找不到父调用”。
- **`summarizeTrajectory.ts`**：仅在存在 `depth > 0` 行时记录可选字段 `subagentRequestCount` 与 `subagentRequestFailures`，使 `applyTrajectorySummarySupplement` 用权威主会话请求数与主会话行数比较（而非主 + 子之和），并在合并时保留投影出的子代理请求数与失败数。
- **`managed-tool-details.ts` 与 `ManagedTrajectoryView.tsx`**：`managedToolDetailsLoader` 直接从行上持久化的作用域段标识（`managed-child:item:<session>:<item>`）解码子会话与原始 `itemId`，不再依赖受窗口大小限制的目标映射。点击任意 `depth = 1` 子工具行即可按需加载其持久化入参、输出、Diff 与 Shell 结果；畸形或无法解析的合成 `managed-child:` ID 直接返回空，绝不向父会话发请求。

## 约束与非目标

- **两层深度（`depth = 0` / `depth = 1`）。** Managed 托管运行时已对子会话强制 `childDepth === 0`（见 `docs/design/2026-10-09-managed-workflow-child-kind.zh-CN.md`），且 `TrajectoryPanel` 本身是两层模型；不递归拉取孙会话。
- **不做子会话实时 SSE 复用。** 不为每个子会话单独订阅 SSE；子会话活动随首次加载、手动刷新及父回合落定（`onTurnSettled`）刷新呈现，与 `user_shell` 和 `context_compacted` 保持一致。
- **每个子会话单页最新转录（`limit = 100`）。** 若需完整翻页查看超长子会话，可直接打开该子会话查看。
- **不改后端 API、OpenAPI 契约、数据库表结构或 `ManagedTrajectoryCapabilities` 形状。**

## 验收标准

1. 不含子会话 `taskId` 的 Managed 父会话对 `listAgentTrace`、`tasks.get` 与子会话端点发起零次请求。
2. 当父会话的 `agent` 或 `workflow` 工具调用带有 `taskId` 时，能解析对应子会话、在父工具上标注 `subagentType`，并在父工具下嵌套投影子请求（`depth = 1`、第 2 泳道）、子工具（`depth = 1`、隔离 `toolCallId`）与子助手/思考消息（`depth = 1`）。
3. 父发起工具正确汇总显示 `subagentSummary`（`requests`、`tools`、`requestMs`），其子工具数来自子模型请求及「depth=1 子工具块 ∪ 子工具计时帧」去重并集；每个子工具调用只计一次，缺失实测耗时时仍计数且保持未知耗时；子会话的 `accepted` 提示不会生成虚假顶层回合；子会话 token 不会污染父会话主请求行。
4. 父子之间、兄弟子会话之间或跨回合（同页及跨页，含分页活动条目与子会话上限截断场景）复用相同原始 `toolCallId` 时不会合并或串扰块、汇总、标签、计时或子会话归属；无法唯一匹配的歧义复用调用跳过关联而非错误归属。
5. 在 `TrajectoryPanel` 中点击 `depth = 1` 子工具行时，通过解码行上的作用域段标识按 `childSessionId` + 原始 `itemId` 拉取工具详情并渲染真实入参、输出与 Diff（不受已加载页数影响）；畸形合成 ID 绝不查询父会话。
6. 当主会话 `recent[]` 被截断且同时存在投影子代理请求时，`applyTrajectorySummarySupplement` 同时保留权威主会话请求数/时长与子代理请求数/失败数。
7. `listAgentTrace`、`tasks.get` 或任一子会话读取失败/缺失时优雅降级，不影响父会话轨迹正常渲染。
8. 子行的父工具已唯一解析时，即使该回合没有主请求行（例如父会话统计读取失败），也不会误报“找不到父调用”；真正缺失、歧义、成环或无父引用的 `depth > 0` 行仍显示提示。
9. 后台子代理在后续用户回合之后才到达的请求/工具遥测，仍能归属到更早回合中唯一的启动工具（requests、tools、requestMs 与子行父引用），而窗口内复用产生歧义的调用 ID 会跳过关联。比工具块晚更多回合到达的工具计时帧 / 工具阶段帧仍能量到该行；恰好拼成另一页调用 ID 的标签后缀不会抢走子代理——当前回合的父调用优先，多个后缀候选命中时跳过归属。
