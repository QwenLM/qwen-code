# Web Shell 对话工具降噪视图（`show-all` / `hide-successful` / `hide-all` / `zen`）

> 语言：[English](2026-12-22-web-shell-chat-noise-modes.md) | 简体中文

## 状态

已实现（2026-12-22）

## 背景与动机

在长会话——尤其是手机端窄屏查看或审阅多步骤 Agent 执行记录——中，大量连续成功的常规工具调用（`read_file`、`grep_search`、`edit`、命令检查等）以及回合内的中间旁白会迅速刷屏。我们需要提供一组纯客户端本地的视图降噪模式，在不改动后端事件与 transcript 持久化数据的前提下，一键过滤成功工具噪声、聚焦结果与问题，同时绝不隐藏交互审批、提问、错误或运行态反馈。

## 目标与非目标

### 目标

- 在客户端 `localStorage` 中持久化 4 种清晰模式，不改动后端事件流与存储数据：
  - `show-all`（默认）：完全保持现有行为不变，零额外扫描开销。
  - `hide-successful`：工具调用在**运行中可见**，执行成功后自动隐藏，**失败/报错项始终保留可见**。
  - `hide-all`：隐藏所有常规工具调用组（无论运行中还是已完成），模型工作时保留轻量运行态/思考态提示，**待审批、待提问、错误/失败永远不被隐藏**。
  - `zen`：除隐藏常规工具调用外，同时隐藏同一回合内的中间过程旁白，每个回合只保留用户消息与最终回复（若中途有用户插话/steer，其前已完成的回复同样保留）；**审批、提问、错误永远显示**。
- 与现有 `MessageList` 能力无缝兼容：`ToolGroup`、桌面回合摘要（`TurnCollapseRow`）、`AskUserQuestion`、`ToolApproval`、流式尾行 O(1) 优化以及页内搜索与消息定位（`scrollToMessage` / `useMessageLocate`）。
- 入口保持克制：仅作为浏览器本地设置项放入 **Settings → UI** 区域（紧随屏宽设置），**不在聊天顶部或输入框旁新增任何常驻按钮或横条**。
- 保持 `packages/web-shell` managed-host 产物零 daemon 运行时依赖，并通过 transcript stub 避免膨胀静态 HTML 导出体积。

### 非目标

- 不修改后端协议、daemon 存储或 transcript 数据结构。
- 不做 Screen reader 朗读广播或窗口标题朗读改造。

## 模式语义与豁免规则

### 不可违背的强制豁免（任何模式下永不隐藏）

在 `hide-successful`、`hide-all`、`zen` 三种降噪模式下，以下内容永远保留可见：

1. **待审批项**：任意匹配 `pendingApprovalCallId` 的工具调用（含递归嵌套的 `subTools`），以及尾部内联的 `<ToolApproval>` 卡片。
2. **提问项**：任意满足 `isAskUserQuestionToolName(tool.toolName)` 或 `isCompletedAskUserQuestion(tool)` 的工具调用（含递归 `subTools`，覆盖待回答的 `<AskUserQuestion>` 与已完成的 `QuestionAnswerMessage`）。
3. **错误与失败项**：
   - 任意 `status === 'failed'` 的工具调用或并行子代理（含嵌套 `subTools` 存在失败项的情况）。
   - 系统错误与取消消息（`variant === 'error'`、`source === 'turn_error'`、`source === 'prompt_cancelled'`、`insight_error`）。
4. **交互式富结果卡片**：任意 `rawOutput` 可解析为 MCP App / Generated UI 展示（`getMcpAppDisplay`）的工具调用（含嵌套 `subTools`）永远保留可见，包括 Generated UI 不可用时的回退摘要。
5. **定位/搜索临时展开项**：通过 `scrollToMessage` 显式跳转的目标消息、折叠思考项或特定 `callId`（页内搜索命中、轨迹跳转、子代理/工具定位）会在当前会话与当前模式下自动临时展开，切换会话或切换模式时立即清空。

### 细粒度过滤矩阵

| 对话条目                                                                  | `show-all` | `hide-successful`                                                          | `hide-all`                                                                                                  | `zen`                                                                                   |
| ------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 用户消息 / `user_shell` / `btw` / 中途插话（`mid_turn_message_injected`） | 显示       | 显示                                                                       | 显示                                                                                                        | 显示                                                                                    |
| 工具调用：待审批 / 提问 / 失败                                            | 显示       | 显示                                                                       | 显示（即使回合折叠也透出可见）                                                                              | 显示                                                                                    |
| 工具调用：运行中（`pending` / `running` / `in_progress`）                 | 显示       | 显示                                                                       | 隐藏                                                                                                        | 隐藏                                                                                    |
| 工具调用：成功（`completed`）                                             | 显示       | 隐藏（豁免的 MCP App/Generated UI 卡片保留可见）                           | 隐藏（豁免的 MCP App/Generated UI 卡片保留可见）                                                            | 隐藏（豁免的 MCP App/Generated UI 卡片保留可见）                                        |
| 混合状态的 `tool_group` / `parallel_agents`                               | 全部显示   | 按工具粒度过滤：保留运行中 + 豁免项                                        | 按工具粒度过滤：仅保留豁免项                                                                                | 按工具粒度过滤：仅保留豁免项（剥离非流式 `thoughts`）                                   |
| `thinking` 思考块                                                         | 显示       | 显示                                                                       | 显示                                                                                                        | 隐藏                                                                                    |
| `plan` / 后台过程提示                                                     | 显示       | 显示                                                                       | 显示                                                                                                        | 隐藏（跨会话回复保留）                                                                  |
| 同回合中间 `assistant` 旁白                                               | 显示       | 显示                                                                       | 显示                                                                                                        | 隐藏                                                                                    |
| 回合最终 `assistant` 回复（及中途插话前已完成的回复）                     | 显示       | 显示                                                                       | 显示                                                                                                        | 显示                                                                                    |
| `TurnCollapseRow`（桌面回合摘要）                                         | 保持原样   | 保留；`hiddenCount` 按剩余可折叠步数更新；已折叠回合中的豁免失败项透出可见 | 已完成回合保留摘要（更新 `hiddenCount` 并透出失败项）；进行中回合显示轻量 `处理中` 计时提示且不平铺工具列表 | 已完成回合隐藏；进行中回合仅在尚未出现最终回复且无待审批/待提问时显示轻量 `处理中` 提示 |
| `turn_outputs`（文件变更 / 产物 / 定时任务）                              | 显示       | 显示                                                                       | 显示                                                                                                        | 显示                                                                                    |

紧凑模式下折叠进 `tool_group` 的思考项在 `hide-successful` 与 `hide-all` 中保留：过滤工具后，每个保留的思考项会重新关联到下一个保留的工具（若没有保留工具则渲染为独立思考行）。在 `zen` 中，非流式思考项默认隐藏，除非被定位临时展开显式命中；被定位的思考项会保留在工具组内，或没有保留工具时作为独立思考行输出。

### `zen` 模式下的中途插话（Steer）回复保留规则

在 Web Shell 中，用户中途插话会以 `source === 'mid_turn_message_injected'` 出现（适配器统一投影为 `role: 'system'` 并以用户气泡渲染，同时兼容 `role: 'user'` 形态）。在每个回合内：

- 按中途插话边界（以及跨会话回复起点）将回合内容划分为若干顺序子段。
- 对每个位于中途插话**之前**的子段：保留该子段内最后一条**已完成（`!isStreaming`）且非空**的 `assistant` 回复（含仅被被动 `background_task_completed` 拆开的连续回复段），确保插话前后上下文连贯可读。
- 对末尾子段：
  - 若回合**正在进行中**（`isLastTurn && isResponding`）：仅保留位于最后一个执行步骤（`tool_group` / `parallel_agents` / `plan`）之后的非空 `assistant` 消息；一旦模型在旁白后紧跟发出工具调用，该旁白即自动收起隐藏。
  - 若回合**已完成**：保留最终回复（最后一个执行步骤之后的尾段非空 `assistant` 及其连续段；若回合结束在工具调用上无后续文本，则回退保留该子段最后一条非空 `assistant` 回复）。

## 渲染管线与性能协作

1. **接入位置**：过滤位于 `MessageList` 的 `visibleItems` 投影末端（`applyTurnCollapse`、`applyBackgroundRoundCollapse`、`watchFixUi.apply` 之后，`hideFirstUserMessage` 之前），同时接收折叠后数组 `items` 与未折叠源数组 `sourceItems`（`displayItems`）。
2. **默认模式零开销**：当 `mode === 'show-all'` 时，`applyChatNoiseMode` 直接 O(1) 原样返回 `items`，零额外遍历或分配。
3. **兼容流式尾行 O(1) 优化**：
   - 在 `show-all`、`hide-successful`、`hide-all` 以及 `zen`（最终回复流式输出）下，流式尾行已存在于 `cached.value` 中，继续走原有 O(1) 原地更新路径，不重跑折叠或降噪扫描。
   - 在 `zen` 模式下，被隐藏的 `thinking` 尾行流式追加时直接 O(1) 复用 `cached.value`，不触发 `visibleItems` 重算。
   - 在降噪模式下，流式 `tool_group` 尾行（紧凑模式会把流式思考折叠进来）不会用未过滤原始消息原地覆盖，而是重新经过降噪过滤，避免隐藏工具在思考增量期间重新出现。
4. **页内搜索与定位消息（`scrollToMessage` / `useMessageLocate`）**：
   - 命中前同时用当前可见投影与源条目校验目标：精确消息/折叠思考 ID 优先于共享记录匹配；部分过滤后的 `tool_group` / `parallel_agents` 中指定 `callId` 必须仍在可见行中。
   - 并行子代理嵌套调用的定位目标按调用所属子工具节点的 `sourceRecordIds` 匹配，而非父代理节点记录。
   - 若目标位于 `displayItems` 中但被当前降噪模式隐藏，`revealTarget` 将其加入当前会话的临时展开集合，并同步展开可能包裹它的折叠回合或后台轮次，随后由既有延迟滚动副作用将其居中并高亮闪烁，不会报错或卡死；确实不存在的目标照常返回 `false`。切换会话或模式时临时展开立即清空。
   - 定位折叠思考项时显式保留该思考：有保留工具时重新关联到保留工具，无保留工具时输出为独立思考行。
5. **静态导出与子代理详情视图**：
   - `documentMode`（`WebShellTranscript` / HTML 导出）自动关闭降噪过滤，确保导出内容完整；transcript 打包通过 `.transcript-stub.ts` 零体积增长。
   - `SubagentDetail` 传入 `disableChatNoiseFilter`，确保用户主动打开子代理详情抽屉时始终能看到其完整工具执行过程。

## 客户端持久化与 Settings 入口

- 独立模块目录：`packages/web-shell/client/chat-noise-mode/`（零 daemon 运行时依赖）。
- 存储键：`window.localStorage` 中的 `qwen-code-web-shell-chat-noise-mode`（默认 `'show-all'`；非法值或存储异常均安全回退为 `'show-all'`，存储不可用时提供会话内内存回退）。当 `setItem` 写入失败但读取仍正常时，同页读者优先使用本次内存覆盖值，直到持久化成功或收到有效的跨标签页 `storage` 更新。
- 同步机制：同标签页通过模块订阅集合 + `CustomEvent` 即时同步；跨标签页通过 `storage` 事件同步。
- 设置入口：注册为浏览器本地设置 `builtin:chat-noise-mode`，位于 **Settings → UI** 分类紧随屏宽（`chatWidth`）之后，通过 `ChatNoiseModeSettingsRow`（`React.forwardRef`，复用共享 `SettingsRow` + `Badge` + `Select` 原语与 `useWebShellPortalRoot()`）渲染，支持设置内检索（`settings-search.ts`），并在独立文案模块 `chat-noise-mode-messages.ts`（配 `.transcript-stub.ts`）中补齐 Web Shell 全部 6 语（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`、`ja`）。

## 验收标准

- 单元测试覆盖：
  - 纯过滤函数 4 种模式、混合工具组/并行代理按项过滤、运行中/失败/待审批/提问/错误豁免（含嵌套 `subTools`、已折叠回合与 MCP App/Generated UI 卡片）、紧凑模式折叠思考的重关联与独立思考行、`zen` 中间旁白隐藏、中途插话前已完成回复保留、`hide-all` 与 `zen` 轻量运行态提示、紧凑模式流式思考过滤、并行子代理嵌套调用定位、共享记录旁白定位、折叠思考定位以及定位临时展开逻辑。
  - 持久化读写、非法值回退、存储异常回退（含 `setItem` 失败后读取旧值的覆盖一致性）、跨标签页同步。
  - `ChatNoiseModeSettingsRow` 渲染、`forwardRef`、切换持久化、Settings 面板集成与搜索命中、6 语 i18n 一致性与 transcript stub 检查。
  - `MessageList` DOM 集成测试：模式切换、运行态提示、以及 `scrollToMessage` 自动临时展开被隐藏工具与中间旁白。
- 完成 `packages/web-shell` 构建（含 managed-host 与 transcript）、typecheck、lint/format、`ts-file-size-ratchet` 与全部相关单测验证。
