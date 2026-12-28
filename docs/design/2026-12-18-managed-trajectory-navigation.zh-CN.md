# Managed Agent 对话与轨迹双向跳转设计

[English](2026-12-18-managed-trajectory-navigation.md) | [简体中文](2026-12-18-managed-trajectory-navigation.zh-CN.md)

状态：已实现

## 问题背景

Web Shell 已经将共享的 `TrajectoryPanel` 复用于 Managed Agent 会话（`ManagedRightPanel` -> `ManagedTrajectoryView`），但对话消息与轨迹行之间的双向跳转此前仅在 Daemon 模式下可用：

1. `ManagedTrajectoryView` 未向 `TrajectoryPanel` 传入 `TrajectoryNavigation`，导致轨迹详情面板没有「在聊天中定位」按钮。
2. `ManagedSessionsPage` 未向 `ChatSurface` / `MessageList` 传入 `transcriptRef`、`trajectorySessionId` 和 `trajectoryOpenFromChat`，导致 Managed 对话中的工具卡片与助手回复没有「在轨迹中定位」按钮。
3. Managed 对话消息（`managed-session-messages.ts`）缺少 `sourceRecordIds` 与 `segmentId`，工具卡片将内部键 `${turnId}:${itemId}` 存放在 `tool.callId` 而将真实模型调用 ID 存放在 `tool.toolCallId`，同时 `managed-trajectory.ts` 未在工具帧上写入 `_meta.qwenTranscript`。
4. Managed 服务端 `EventIdentity` 将同一 Turn 内的全部助手文本与推理内容归属到同一个 `itemId`（`item_<turnId>_assistant`），靠 `contentPartId` / `part.partId` 区分被工具调用隔开的多段内容。若对话与轨迹两端不透传 `contentPartId`，多段回复或思考在两个方向上都会因重复命中而无法唯一定位。

## 目标与非目标

目标：

- 在统一 Web Shell（Managed 模式）、独立本地模式（`qwen serve --managed`）及嵌入式 `ManagedAgentWebShell` 中，打通 Managed 对话工具卡片与助手回复到轨迹面板的跳转。
- 打通 Managed 轨迹详情中用户消息、助手回复、思考（含 compact 模式折叠进工具组的思考）与工具行回到对话的定位，支持自动展开折叠回合，并按停靠全屏与浮层抽屉分别恢复布局或关闭抽屉。
- 支持跨 Turn 重复 `toolCallId` 以及同一 Turn 内共享 `itemId` 的多段回复/思考的精确消歧。
- 消除保活（keep-alive）轨迹标签页切回时刷新与聊天跳转目标同时到达的竞态，避免对着旧列表误报未找到并提前消费跳转目标。
- 守住 `managed-host` 零 `@qwen-code/sdk/*` 值导入边界，不增加文档导出闭包体积。

非目标：

- 逐请求 Token/Attempt 用量扩展与 P4 趋势图补齐（后续单独推进）。
- 在 `TrajectoryDetail` 内展示工具入参/输出正文（后续单独推进）。
- 服务端 schema 或 OpenAPI 变更。

## 设计方案

### 1. 跨投影身份对齐

- **透传权威 `contentPartId`（`java-managed-agent-event-projector.ts`）**：
  - `projectJavaAgentEvent` 在展开 `event.data` 之后写入顶层 `event.contentPartId`，使实时 SSE 增量与服务端 `EventIdentity` 保持一致。
  - `projectJavaAgentItem` 为 `output_text` 与 `reasoning` part 写入 `contentPartId: part.partId`，使物化历史回放与实时流拥有完全一致的段标识。
- **对话消息身份（`messageTypes.ts`、`managed-session-messages.ts`、`compactToolGroups.ts`）**：
  - 在 `DaemonMessageMeta` 与 `DaemonToolGroupMessage['thoughts']` 上增加可选字段 `segmentId?: string`。
  - 基于 `data.itemId` 为 `user`、`assistant`、`thinking`、`tool_group` 及每条 `ACPToolCall` 写入不可变 `sourceRecordIds`；基于 `data.contentPartId` 为 `assistant` 和 `thinking` 写入 `segmentId`（若同一气泡合并了不同 part 则清空 `segmentId`，避免误指向）。
  - `compactToolGroups` 折叠 `thinking` 进 `tool_group` 时保留 `segmentId`。
  - `snapshotManagedMessages` 浅拷贝 `sourceRecordIds`，防止增量追加修改历史快照。
- **轨迹工具记录身份（`managed-trajectory.ts`）**：
  - 在 `toolFrame` 中附加 `_meta: transcriptIdentity(data)`，让 Managed `ToolCallBlock` 携带 `sourceRecordIds: [itemId]` 用于同调用 ID 的实例消歧。
- **双向匹配（`trajectory-links.ts`、`ToolGroup.tsx`、`MessageItem.tsx`、`AssistantMessage.tsx`）**：
  - 为 `ChatTarget` 的 records 变体增加可选 `segmentId?: string`，两端均存在 `segmentId` 时要求精确相等。
  - `ToolGroup` 直接在属性中传入 `callId: tool.toolCallId?.trim() || tool.callId`（不向文档导出闭包引入任何新依赖）；Managed 事件投影、对话消息投影与轨迹帧构造均在边界处对 `toolCallId` 做 trim，链接匹配两端统一按 trim 后的 ID 比较。
  - `chatTarget` 匹配工具时同时检查 `tool.callId === callId || tool.toolCallId === callId`，按 `sameOccurrence(tool.sourceRecordIds ?? message.sourceRecordIds, row.block.sourceRecordIds)` 消歧，并返回**对话侧的 `tool.callId`**，使 `MessageList.scrollToMessage` 无需改动即可直接展开并闪烁高亮对应工具行。
- **共享 reducer 的重复工具调用 ID 消歧（`packages/sdk-protocol/src/ui/transcript.ts`）**：
  - Managed 模型可能在跨 Turn 复用同一 provider `toolCallId`，而 reducer 原先仅按 `toolCallId` 索引工具块，会把两次调用合并为一行。
  - `tool.update` 现在按 `segmentId`（每个 Managed 工具帧上持久化的 item id）解析目标块：若映射块携带不同且非空的 `segmentId`，则不能再接收该更新，reducer 会更新 `segmentId` 相同的块或新建块。Daemon 工具帧不带 `segmentId`（同一次调用的创建帧与结果帧本来就携带不同记录 ID），因此继续沿用裸 call-id 映射不变。
  - 回合取消改为遍历全部保留的工具块而非 call-id 映射，确保所有在飞 occurrence 都落定。

### 2. 导航 Hook 与右栏桥接

- 在 `trajectory-navigation.ts` 中抽出共享的 `locateTrajectoryRowInChat`，使 Daemon 与 Managed 复用同一套会话校验、布局恢复/抽屉关闭、`requestAnimationFrame` 测量等待与 compact 折叠思考回退逻辑。
- 新增零 daemon 依赖的 `useManagedTrajectoryNavigation`（`client/trajectory/use-managed-trajectory-navigation.ts`），以 `${provider.storageKey}\0${sessionId}` 作为归属键实现跨 provider 隔离：
  - 仅在 `sessionId`、`canOpenTrajectory` 和 `interactive` 均满足时提供 `trajectorySessionId`、`openFromChat` 与 `trajectoryNavigation`。
  - 右栏关闭、`interactive` 变为 `false` 或 `(provider, sessionId)` 归属变化时自动清理挂起跳转。
- 通过 `ManagedRightPanel` -> `managedTrajectoryContribution` -> `ManagedTrajectoryView` 透传 `trajectoryNavigation`，由 `ManagedTrajectoryView` 绑定自身的 `loadPage` 组装成 `TrajectoryNavigation`（满足 `TrajectoryPanel` 的 `chat?.loader === loadPage` 身份校验）。关闭活动中的 Trajectory 标签页时，`ManagedRightPanel.closeTab` 会同步调用 `trajectoryNavigation.consume()`，因为卸载面板体不会触发 `active` 切换清理，且之后重新打开 Trajectory 标签页绝不能重放过期目标。
- `ManagedSessionsPage` 向 `ChatSurface` 传入 `transcriptRef={messageListRef}`、`trajectorySessionId` 与 `trajectoryOpenFromChat`，并向 `ManagedRightPanel` 传入 `trajectoryNavigation`。

### 3. 保活切回刷新协调

- `ManagedTrajectoryView` 在 `active` 从 `false -> true` 时，通过前值状态模式在提交前同步递增 `refreshRevision`，让 `TrajectoryPanel` 在同一提交中同时看到待刷新标记 `refreshPending` 与新的 `navigation.target`。
- `TrajectoryPanel` 若在当前保留行中未命中 `navigation.target` 且 `status === 'loading' || refreshPending`，则暂缓消费目标直至刷新落地，避免对着旧列表误报未找到；若当前列表已命中或读者正停留在历史旧页（`windowMode !== 'latest'`），则立即处理不等待。
- 当 `ManagedTrajectoryView` 的 `active` 从 `true -> false` 时，立即消费当前会话未完成的跳转目标，防止之后切回标签页时旧跳转复活。

## 约束与风险

- **零 daemon 边界**：通过 `client/chat-core/boundary.test.ts` 验证，`use-managed-trajectory-navigation.ts` 与 `trajectory-navigation.ts` 不含任何 daemon 值导入。
- **文档导出体积预算**：`ToolGroup.tsx`、`MessageItem.tsx` 与 `AssistantMessage.tsx` 不引入新的运行时 import，`TrajectoryLink` 仍由 `TrajectoryLink.transcript-stub.tsx` 替换。
- **文件体积棘轮**：导航状态独立在 `use-managed-trajectory-navigation.ts` 中，`ManagedSessionsPage.tsx` 净增行数远低于 80 行警告线。
- **既有范围边界**：点击尚未落定的运行中工具，或定位当前已加载窗口之外的更早历史记录时，展示与 Daemon 一致的「无法唯一定位」诚实提示。

## 验证计划与验收标准

- 单元测试（`trajectory-links.test.ts`、`java-managed-agent-event-projector.test.ts`、`compactToolGroups.test.ts`、`ToolGroup.trajectory-link.test.tsx`、`sdk-typescript/test/unit/transcript-repeated-tool-calls.test.ts`）：覆盖 Managed `toolCallId` -> 对话侧 `callId` 映射、带空白 ID 的 trim 匹配、跨 Turn 重复 `callId` 消歧、同 `itemId` 多段 `segmentId` 消歧（含折叠思考）、实时与物化 `contentPartId` 一致性、reducer 按 `segmentId` 拆分重复调用 ID（同时保持 Daemon 调用/结果记录合并）、取消所有在飞 occurrence，以及 summaryOnly 跳转目标。
- 集成与 DOM 测试（`use-managed-trajectory-navigation.test.tsx`、`projectTrajectoryWindow.test.ts`、`ManagedTrajectoryView.test.tsx`、`ManagedRightPanel.test.tsx`）：覆盖 hook 门控与清理、停靠与抽屉定位、折叠思考回退、保活切回刷新竞态、关闭标签页取消未消费跳转、重复调用 ID 投影为独立行并可链接，以及真实 `ManagedSessionsPage` -> `ManagedRightPanel` -> `ManagedTrajectoryView` -> `MessageList` 全链路双向跳转与折叠回合自动展开。
- 回归与门禁检查：`ManagedSessionsPage.test.tsx`、`ManagedRightPanel.test.tsx`、`TrajectoryPanel.test.tsx`、`AppTrajectoryLocate.test.tsx`、`boundary.test.ts`、`ts-file-size-ratchet.mjs`、`web-shell` 构建/类型检查/`managed-host` 构建、`web-templates` 文档导出构建及 lint/format 检查全部通过。
