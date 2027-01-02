# Managed 轨迹数据层（S2）

[English version](2026-12-12-managed-trajectory-data-layer.md)

状态：已实现（仅数据层；UI 接线归 S3）
基线：`origin/main` `2b7e9e899d7`
切片：Managed/Daemon Web Shell 面板统一工程（S1–S8）中的 S2

## 问题

Daemon Web Shell 有「轨迹（Trajectory）」面板（`TrajectoryPanel`），由两条
daemon 协议路径供数：转录向后分页（`getSessionTranscriptPage`）与实时会话事件流
（`trajectory-live-store`）。Managed Agent 会话两条接线都没有：右栏是
`ManagedToolResultPanel`，而中立的 `ManagedAgentProvider` 协议究竟能供出哪些
轨迹数据，此前从未核实。

S2 的职责是端到端核查真实生产者、复用现有 Managed 协议补齐数据层缺口，并钉死
一份 S3 可消费的窄契约——S3 据此构造 `TrajectoryPageLoader` 并复用现有轨迹 UI。
S2 不碰 UI 文件（`App.tsx`、`ArtifactPanel.tsx`、`ManagedSessionsPage.tsx`、
`TrajectoryPanel.tsx` 归 S1/S3）。

## 生产者追踪（按基线提交核实）

1. **采集（Hosted Harness 内的 qwen CLI，
   `packages/core/src/managed-runtime/`）。** CLI 写原生日志记录：逐模型尝试的
   用量（`managed-hosted-model-usage-v2`，带 `turnId`、`model`、`statistics`、
   `context`）、会话统计快照（`managed-session-model-stats`：累计的请求/token/
   计时桶，外加 **上限 20 条**、最旧移出的 `recent` 样本数组——
   `managed-model-statistics.ts`）、工具测量（`tool.measured` 载体归约进活动
   投影）。
2. **摄入投影（控制面，`HarnessEventProjector.java`）。** Harness 源事件变成
   公共事件。工具事件只保留标量白名单（`kind`、`toolCallId`、`callId`、
   `title`、`titleIsMachine`、`status`、`name`、`sourceSequence`、`itemId`），
   外加一个有界例外：`todoSnapshot`——模型自写自由文本，仅在已提交的
   `todo_write` 完成且快照 ≤16 KiB 时复制（`safeToolData`，由
   `HarnessEventProjectorTest.forwardsOnlyBoundedCommittedTodoSnapshots`
   钉住）。**`_meta.timing` 与 `_meta.usage` 遥测帧不被保留**；
   `turn.completed` 只带 `stopReason`。因此转录里没有逐请求计时，也没有
   逐轮 token。
3. **持久化的有界投影（persistence）。**
   - `ManagedModelDiagnosticProjection`：每会话只保留 context 与 statistics
     各一条 `latest` DOMAIN 记录。逐尝试用量资源确实存在于日志
     （`model.attempt` 的 `usageRef`），但**没有任何 WebShell 读取面按尝试
     暴露它们**。
   - `ManagedActivityDiagnosticProjection`：逐调用工具事实
     （`hosted_tool_diagnostic`），带 `functionCallId`、`executionCallId`、
     `requestedAt`、admission/execution/delivery 状态，以及
     `measurements.executionDurationMs`（执行器实测、字符串编码 int64、可空）。
     覆盖包络：`availability`、`coverageReasons`、`coverageStartSequence`、
     `coveredThroughSequence`、`startedAt`。（`measurementStartSequence`
     只出现在统计响应里，活动页不携带。）
4. **读取路由（全部经 `requireReadableSession` 做租户+操作者门控）。**
   - `POST /api/agent/web-shell/v1/transcript/query`——物化 item + 其所属轮次
     事件的向后分页；**limit 1..100 条 item**、每页 8 MiB；返回 `olderCursor`、
     `hasMore`、`coveredSequence`。过期游标 → `400 invalid_message_cursor`；
     尾部未投影 → `503 message_projection_pending`；投影版本在游标下变化 →
     `409 message_projection_changed`。本路由绝不抛重放下限过期
     （`ReplayCursorExpired`）。
   - `POST /api/agent/web-shell/v1/events/stream`——按序列号续传的 SSE；游标
     低于重放下限时抛 `ReplayCursorExpired`
     （`ManagedAgentService.replayableEvents`，在 SSE 循环中捕获），表现为
     resync required 帧。
   - `POST /api/agent/web-shell/v1/session-activity-stats/query`——活动统计
     聚合（`ManagedDiagnosticActivityStats`：覆盖包络 + `statistics`，唯一
     携带 `measurementStartSequence` 的响应）；不是逐调用分页。
   - `POST /api/agent/web-shell/v1/session-activity/query`——逐调用分页
     （`kind: 'tools' | 'files' | 'skills'`，limit ≤ 100，不透明游标）：
     最新优先的调用事实，带 `functionCallId`、`measurements`、
     `hasMore`/`nextCursor` 与覆盖包络。
   - `POST /api/agent/web-shell/v1/session-stats/query`——最新模型统计快照
     （`ManagedDiagnosticStats`）。
5. **TS provider（`java-managed-agent-provider.ts`）。** `getTranscript` 把
   item + 尾部事件投影成按序列号排序的 `ManagedAgentSessionEvent[]`
   （`olderCursor`、`lastEventId = coveredSequence`、`history: 'items'`）；
   `subscribeEvents` 产出投影后的 SSE 事件，resync 时合成 `stream_gap`；
   `diagnostics.getStatistics` / `diagnostics.listActivity` 暴露上述两个有界
   投影。会话摘要带 `capabilities.diagnostics`。

## 边界（如实上报，不推测性建设）

这些是采集/读取面缺口，不是适配器缺陷。S3 必须渲染为「未记录」，绝不能写成
零或伪造行。

- **任意历史的逐请求计时与逐轮 token 没有暴露。** 生产者确实产出它们，但摄入
  丢弃遥测 meta，统计投影只保留累计总量加最新 ≤20 条样本（样本不带
  `turnId`）。完整对齐需要改摄入保留策略，或为 `model.attempt` 用量资源新增
  日志读取 API——属于新基础设施，超出 S2 范围，已上报协调者。
- **实时事件没有模型轮粒度。** Managed 实时事件描述的是轮次与工具调用，不是
  单次模型请求；因此适配器不发 `executionLifecycle`（请求）帧。消费方不得
  把统计 `recent` 样本按时间 join 到转录事件来合成请求行：样本不带轮次身份，
  这种 join 会在并发轮次（main/hook/compression 与子代理请求交错）之间错误
  归因测量。
- **工具时长只认执行器实测。** 记录的 `tool_started`/`tool_completed` 事件
  时间戳之间的墙钟差不是测量——它包含准入与排队等待——不得当作执行时长
  展示。历史 client 与实时落定携带的是活动投影的
  `measurements.executionDurationMs`；没有测量时计时保持缺失。
- **工具执行起点没有记录。** `requestedAt` 是准入时刻而非执行起点；历史工具
  计时帧省略 `startedAt`。实时 ended 帧只在「观测到的 `tool_started` 时间戳 +
  执行器实测时长」两者齐备时才组合发出。
- **子代理层级（S2 基线，已由 [2026-12-22-managed-trajectory-subagent-hierarchy.zh-CN.md](./2026-12-22-managed-trajectory-subagent-hierarchy.zh-CN.md) 补齐）。**
  子会话仍是独立的 Managed 会话，现已通过工具活动中的 `taskId` 与现有已鉴权读面
  （`session-agent-trace/query`、`tasks.get` 及有界的子会话转录/活动/统计读取），
  将直接子运行（`child_agent` 与 `workflow`）以深度 1 投影到父发起工具调用之下。

## 契约（S3 消费面）

新模块 `packages/web-shell/client/components/managed/managed-trajectory.ts`
（S2 所有）。一切走 provider 的已鉴权传输；不新增路由、不碰凭据、不跨会话读。

### 能力门控

```ts
managedTrajectoryCapabilities(provider, session): {
  history: boolean;      // provider.getTranscript（恒在）
  live: boolean;         // provider.subscribeEvents（恒在）
  toolTiming: boolean;   // diagnostics.listActivity && capabilities.diagnostics
}
```

S3 用这些声明门控面板入口，取代 `managedMode` 判断。仅有 `history`/`live`
也足以展示轨迹；计时面按下面的覆盖读取降级。会话级用量不属于本契约：用量
面板自行读取 diagnostics 投影。

### 历史分页

```ts
createManagedTrajectoryTranscriptClient(provider, request, options?): TrajectoryTranscriptClient
readManagedTrajectoryBootstrap(provider, sessionId, request, options?): Promise<{ page, lastEventId }>
```

`request` 是 provider 的 `ManagedAgentRequestOptions`（clientId、可选
signal）——与聊天面传的选项一致。client 实现
`trajectory/transcriptPageLoader.ts` 里**现有**的窄接口，因此 S3 的转换恰好
就是 `createTrajectoryPageLoader(client, sessionId, scope)`；bootstrap
helper 返回最新页与实时流续传所需的覆盖序列号。

- `limit` 收敛到 `MANAGED_TRAJECTORY_PAGE_LIMIT = 100`（服务端硬上限）；S3 给
  `useTrajectoryWindow` 传的 `pageSize` 应 ≤ 100。
- 把投影事件映射成现有 SDK reducer 已能消费的 `DaemonEvent` `session_update`
  帧：`accepted` → 每个 prompt 文本块一条 `user_message_chunk`；
  `assistant_delta` → `agent_message_chunk`；`assistant_thought` →
  `agent_thought_chunk`；`tool_requested` → `tool_call`（status `pending`）；
  `tool_started` → `tool_call_update`（`in_progress`）；`tool_completed` →
  `tool_call_update`（`completed`/`failed`/`cancelled`）。已完成的 `user_shell`
  事件/物化 item 展开为 SDK 的用户 shell 事件序列：`user_shell_command`、输出
  非空时附带 `shell_output`（`source: 'user-shell'`）、以及携带 `exitCode`、
  `timedOut`、`aborted`、`truncated`、`error` 的 `user_shell_result`；三者共享
  `executionId`（取 `executionId` 或 item `id`）、`serverTimestamp = event.at`
  与 item 身份，使共享 reducer 生成一条按 `segmentId` 键控的轨迹 `other` 行。
  记录的 `truncated` 标记会保留在块上，使详情面板展开后仍提示「Output preview
  truncated」，同时复制内容保持原记录文本不变。`tool_result_updated`、
  生命周期与上下文事件不产生块帧（结果文本归 S6 面；轮次边界由 user 行推导）。
- **上下文压缩会被记录并投影。** 压缩操作以 `compressed` 落定时，服务端按压缩
  修订号追加一条幂等的 `context.compacted` 公共事件，携带从已持久化候选中读到的
  记录元数据 `contextCompression`（`phase: 'done'` 的 token 数、估算标记与可选
  警告）；候选或其清单直接从首次校验后的资源读取字节解析，超过内联资源上限的
  候选再按顺序重组分片资源。元数据在落定前尽力读取，有效载荷随完成操作、释放下
  一轮准入限制的同一条存储事务一起提交；该事务
  先锁会话行再更新操作，与扩展配置空闲检查保持会话优先的加锁顺序。消息投影将其
  物化为无轮次的 `context_compaction` item；适配器发出带记录字段
  `_meta.contextCompression` 与可读压缩句子的 `agent_message_chunk` 帧。共享
  轨迹分析据此渲染 Context `↓` 点，行保持记录身份；缺少非负整数 token 数的
  畸形元数据不产生标记，绝不伪造。与独立 Shell 行一样，压缩行不继承上一轮模型
  请求的折叠组。实时压缩事件保留事件序号；视图把重叠的等待合并到最高待处理序号，
  以间隔 200 ms、整轮等待共享探测预算的可取消重试轮询。当前序号的探测读取失败会
  结束等待并刷新；较旧序号的探测失败时若已有更新序号到达，则继续探测新目标。
  连续 15 次探测仍未刷新的这一轮结束时，视图先刷新以展示已被投影覆盖的行：若
  该轮期间目标已推进，则给更新序号再一轮等待；若目标整轮未变且仍未覆盖，该次
  刷新后停止等待，由下一个实时事件或手动刷新接手，因此不会留下无限期定时器。
- **独立 Shell 行不归入模型请求。** 已完成的 `user_shell` 行在 Session 空闲时
  执行，因此不带 request index，也不继承上一轮模型请求的折叠组；首条真实提问
  之前的独立 Shell 命令由第一个真实回合接管，不会在其前面多出一个不完整回合
  （partial turn）；仅含 Shell 命令的历史也不会标成不完整回合（不显示「接上文」）。
- **纯附件提问仍然开启轮次。** 只要存在 image/resource 块，服务端就把规范化
  后的原始 input 存为 `attributes.inputAttachments`，TS 投影器把该数组原样
  当作 prompt——因此仅图片或仅文件的提问不带任何文本块。对没有文本块的
  prompt，适配器为每个记录的附件发一条标签帧（`[image]`；从
  `managed-input:///` resource URI 解码出的 `[file: <name>]`；名字缺失或
  无法解码时 `[file]`），各带独立的位置式 segment。标签只是点名记录的附件，
  绝不虚构提问文本。文本与附件混合的 prompt 以文本块为准，不发标签。
- **行身份**：文本帧从物化 `itemId` 打 `_meta['qwen.session.recordId']`，并打
  `_meta.qwenTranscript`（`sourceRecordIds = [itemId]`）。segment 按帧类型
  区分：assistant/thought delta 用 `segmentId = contentPartId`（缺省回退
  `itemId`——物化历史 item 不带 `contentPartId`）；同一条 accepted 消息的
  prompt 块用位置式 segment `${itemId}#${index}`（投影器不会给 prompt 块
  `contentPartId`）。轨迹行键取 `segmentId ?? sourceRecordIds[0] ?? block.id`，
  因此前插更旧页时行键——以及选择/折叠状态——保持稳定。reducer 的合并判定
  （`canMergeTextDelta`）通常要求同 segment，但当双方都是带非空
  `sourceRecordIds` 的 recorded user 块时刻意跳过 segment 检查，并在
  segment 不同时插入 `\n` 分隔——正是这条跨 segment 合并把一次提问的多个
  prompt 块折叠为单个 user 行并以换行分隔。工具行按 `toolCallId` 键控，
  无需印记。
- **工具计时帧**：`toolTiming` 可用时，在有界页预算（默认 4 页 × 100）内
  newest-first 走 `diagnostics.listActivity('tools')` 覆盖本页的
  `toolCallId`，按 `functionCallId` 连接，仅当
  `measurements.availability === 'available'` 且 `executionDurationMs` 可解析
  为有限非负整数时发 `_meta.timing` 帧（`kind: 'tool'`、`callId`、
  `durationMs`、`toolStatus`、`toolName`）。一旦本页每个调用都在活动页中
  _被见到_（无论可否度量）即停止遍历——进行中/被拒绝/不在 scope 的调用
  不可能在更旧页获得测量，不应耗掉剩余预算。帧插在该工具本页最后一条事件
  之后；`buildTrajectory` 按 `callId` 配对到工具行。绝不推导 `startedAt`。
  活动读取失败降级为「无计时帧」——转录页本身完整，绝不因诊断失败标
  `partial`。
- **不发请求计时帧与 usage 帧**（见上文边界）。
- 错误映射复用窗口钩子现有失败语义：`invalid_message_cursor` 与
  `message_projection_changed`（投影版本在游标下变化）以
  `body.code = 'invalid_transcript_cursor'` 重抛（→ `expired`，回到最新）；
  `cursor_expired` 同样防御性映射，尽管转录路由本身绝不抛它（重放下限过期
  归 `/events/stream`）。`message_projection_pending` 以
  `body.code = 'transcript_projection_pending'` 重抛（→ `unreadable`，
  可重试——走 hook 的通用臂；hook 今天并不键控这个独立码，携带它是为了
  键控它的消费者）。其余错误原样透传。

### 实时事件

```ts
managedTrajectoryLiveFrames(event): DaemonEvent[]          // 纯映射
createManagedTrajectoryLiveFeed(provider, sessionId, opts) // AsyncIterable<DaemonEvent>
```

- `tool_started` → `_meta.toolLifecycle` started 帧
  （`executionId = callId`、`startedAt = event.at`——服务端记录的起点）。
- `user_shell` 不发实时生命周期帧；feed 通过
  `onTurnSettled({ resetLiveOverlays: false })` 请求窗口刷新，使已完成的命令
  从转录 item 页加载，同时不扰动运行中的工具 overlay。
- `context_compacted` 同样通过 `onTurnSettled({ resetLiveOverlays: false })`
  请求窗口刷新，使其物化 item 与压缩标记从转录 item 页加载。
- 轮次落定（`completed`/`failed`/`cancelled`）触发**一次**有界活动读取；对每个
  已观测到起点且测量可用的待决调用发 ended 帧（`executionStatus`/`outcome` 取
  记录的执行状态，`endedAt` 取落定事件，`executionDurationMs` 取测量值）。
  违反 `endedAt ≥ startedAt` 的帧直接丢弃，绝不修正。没有测量时，overlay 由
  S3 在 `onTurnSettled` 触发的窗口刷新落定。落定读取失败同样降级：不发 ended
  帧、feed 保持存活、`onTurnSettled` 照常触发。观测到的起点在轮次落定时即被
  消费，与读取结果无关——本 feed 中已完成的调用不会被良构流再次完成，跨失败
  读取保留起点会为每个调用泄漏一条记录。
- feed 链接调用方的 `request.signal`：中止它会中止 SSE 订阅并结束 feed；已
  中止的 signal 直接拒绝订阅。并发
  `next()` 调用合法（FIFO 等待队列保证每个调用者都被唤醒）。
- `stream_gap` → `state_resync_required`（live store 失效；S3 重载转录并按
  `coveredSequence` 续传）。provider 也把 `stream.reconciled`（Harness 恢复
  撤回了早先的 delta）投影成 `stream_gap`，因此 reconciliation 触发同一条
  重载路径，而不是保留被撤回的文本。
- 流建立时产出一条合成 `replay_complete` 传输信号，使 store 在 S3 的 epoch 下
  转入 `live`。它不携带数据。
- S3 用同一 client 的最新转录页驱动 `trajectoryLiveStore.begin`
  （`lastEventId = coveredSequence`），并用自己的 epoch `ingest` feed 帧；
  序列去重走 store 现有的 `event.id` 门。
- 不发请求生命周期帧（见上文边界）。
