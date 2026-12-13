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
- **子代理身份不投影进主转录。** 子会话是独立的 Managed 会话；轨迹行深度恒 0。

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
  `tool_call_update`（`completed`/`failed`/`cancelled`）。`tool_result_updated`、
  `user_shell`、生命周期与上下文事件不产生块帧（结果文本归 S6 面；shell 归
  S8；轮次边界由 user 行推导）。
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
- 轮次落定（`completed`/`failed`/`cancelled`）触发**一次**有界活动读取；对每个
  已观测到起点且测量可用的待决调用发 ended 帧（`executionStatus`/`outcome` 取
  记录的执行状态，`endedAt` 取落定事件，`executionDurationMs` 取测量值）。
  违反 `endedAt ≥ startedAt` 的帧直接丢弃，绝不修正。没有测量时，overlay 由
  S3 在 `onTurnSettled` 触发的窗口刷新落定。落定读取失败同样降级：不发 ended
  帧、feed 保持存活、`onTurnSettled` 照常触发。观测到的起点在轮次落定时即被
  消费，与读取结果无关——本 feed 中已完成的调用不会被良构流再次完成，跨失败
  读取保留起点会为每个调用泄漏一条记录。
- feed 链接调用方的 `request.signal`：中止它会中止 SSE 订阅并结束 feed；已
  中止的 signal 直接拒绝订阅。`onAlive` 原样转发给 `subscribeEvents`。并发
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

### 会话级覆盖读取

```ts
readManagedTrajectoryToolCoverage(provider, sessionId, request): Promise<ManagedTrajectoryToolCoverage | undefined>
```

- 工具覆盖以 `limit: 1` 的有界读取返回活动包络的覆盖字段（`availability`、
  `coverageReasons`、`coverageStartSequence`、`coveredThroughSequence`、
  `startedAt`），供 S3 点名计时列未覆盖的范围。provider 无活动列表、读取
  失败或应答不是 tools 页时返回 `undefined`——与兄弟读取同一降级语义；
  覆盖读取失败绝不拖垮面板。
- 会话级模型统计刻意不在本契约内承载。它是不带轮次身份的会话聚合，无法归因
  到轨迹行；用量面板自行读取 `diagnostics.getStatistics`。

## 安全与隔离

- 所有读取走 `ManagedAgentProvider` 的已鉴权传输；租户/操作者鉴权留在服务端
  （每条路由的 `requireReadableSession`）。适配器不新增路由、不处理凭据。
- 工具事件经服务端白名单：标量外加有界的 `todoSnapshot` 例外（已提交的
  `todo_write`、≤16 KiB 模型自写文本）。适配器的帧只复制 `toolCallId`、
  `toolName`、`title` 与状态——不携带原始工具参数、结果或 todo 快照。所携带
  内容仍经过 SDK normalizer 现有脱敏边界。
- 统计与活动读取是服务端有界投影（≤20 样本、每页 ≤100 条、字节预算）；适配器
  在其上再加自己的页预算。

## 受影响文件

- `packages/web-shell/client/components/managed/managed-trajectory.ts`（新增）
- `packages/web-shell/client/components/managed/managed-trajectory.test.ts`（新增）
- `packages/web-shell/client/components/managed/managed-trajectory.real-link.test.ts`（新增）
- `docs/design/2026-12-12-managed-trajectory-data-layer{.md,.zh-CN.md}`（新增）

E2E 测试计划/结果（`.qwen/e2e-tests/`）是 git 忽略的工作产物，在 PR 验证
评论中报告。

无 Java 改动：现有路由已供出契约携带的每个字段。无 UI 改动。

## 验证

- 适配器定向 vitest 套件（分页、映射、计时连接、实时落定、错误映射、能力门控、
  降级）。
- 提交的真实链路测试（`managed-trajectory.real-link.test.ts`）：真实
  `JavaManagedAgentClient` + provider 走真实回环 HTTP，对契约忠实服务器驱动
  真实 SDK reducer、轨迹投影与真实 live store（链路无 mock）。
- 仓库根 `npm run build && npm run typecheck`。
- 完整 hosted-harness E2E 与 Java 套件仍归 CI（SDK Java fast/full 车道）；本切片
  未改 Java 源码。

## 开放问题

- 协调者是否要为逐请求历史另开跟进切片（摄入保留或日志读取 API）。S2 上报
  边界，不推测性建设。
- S3 可把 live feed 与 `use-managed-session.ts` 拥有的聊天订阅多路复用；契约
  保持 feed 自包含，两种接线都成立。
