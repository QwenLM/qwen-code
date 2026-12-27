# 基于 Event Ingest 的流式文本增量免落私有日志设计

[English](2026-12-11-managed-ephemeral-text-deltas.md) | [简体中文](2026-12-11-managed-ephemeral-text-deltas.zh-CN.md)

**状态：** 已实现（PR 待 CI 验收）  
**日期：** 2026-12-11  
**跟踪议题：** Part of `#19733`；构建于 `#19963`（[Hosted Harness 事件推送即时唤醒](2026-12-11-managed-event-ingest-wake.zh-CN.md)）与 [Hosted Harness 文本增量合并](2026-12-06-managed-harness-text-delta-coalescing.zh-CN.md) 之上

## 问题背景

即便 `HostedTextDeltaStream` 已按 `200ms` 窗口合并文本增量，Hosted Turn 流式输
出期间的每一批 assistant 文本增量仍需先执行一次完整的私有日志事务提交
（`POST /transactions:commit`），随后再由 `HostedEventIngest` 读出并推送至公开
事件流（`POST /events:ingest`）。

在流式输出密集的 Hosted Session 中，`message.delta` 占私有日志全部事件的约 97%
（`#19232` 实测 1,021 条事件中有 990 条，单次 30 秒流式 Turn 约 120–150 次事务）。
每次提交都要经历 writer/lease 校验、SHA-256 链式摘要、JSONL + Base64 编码、写入
`ma_session_journal_tx`、更新 `ma_session_head`、发送消费端直接忽略的
`authoritative_journal` 传输通知，并持续膨胀 OSS Journal Pack 归档与 Harness 内
存——然而崩溃恢复**从不**依赖 `message.delta` 断点续写半截文本（接管 Harness 会撤
回孤儿前缀并重新发起已持久化的 `HostedModelRequest`）。

## 目标

- 在与新版控制面完成能力协商后，消除流式 `message.delta` 对私有日志
  `POST /transactions:commit` 的写入，将单 Turn 私有日志提交从约 155 次降至约
  4–5 次（-97%）。
- 在多轮工具调用、撤回与 Turn 终态结算之间严格保持因果顺序
  （`text -> tool_call -> text -> retraction -> turn_complete`），包括跨越
  `MAX_EVENTS = 64` 分批截断边界。
- 完整保留 `#19963` 的首字延迟优化（每条消息首帧触发 `wake()` 立即推送）以及后续
  增量 `250ms` 稳态批量推送节奏。
- 在不修改私有日志封闭事件 Schema 的前提下，完整保留同进程重试撤回
  （`retract()`）与跨进程崩溃接管撤回（`retractOriginal()`）。
- 确保极端崩溃窗口（`message.committed` 已写入私有日志，但最后一批内存增量尚未经
  `POST /events:ingest` 推出前进程崩溃）**零丢字**，且在正常存活路径上**零额外
  SQL 查询**。
- 将单 Turn 未确认内存增量缓冲上限约束在 `64 KiB` 并对模型流施加背压，同时保证双
  向滚动升级兼容。

## 非目标

- 不修改 `JournalCommit`、私有日志表结构或 `message.retracted` 的私有日志 Schema
  校验规则。
- 不修改旧版 `GET /session/:id/events` 流式拉取路径（启用 `supportsEventIngest()`
  的现代控制面在新建提交、Pull 交接、恢复、取消与阻塞观察等所有路径上均只使用
  `POST /events:ingest`）。
- 不移除对历史日志或混合版本滚动升级期间持久化 `message.delta` 的回放兼容。

## 方案设计

### 1. 能力协商（`WriterGrant.ephemeralTextDeltas`）

在 Pull 唤醒、裸加载恢复与接管路由中，模型流式执行可能早于控制面调用
`POST /session/:id/events/push` 启动。因此能力协商放在任何 Session 打开前即完成
握手的 `WriterGrant`（由 `/writers:acquire` 与 `/writers:renew` 返回）上：

- Java `ManagedSessionStoreModels.WriterGrant` 新增布尔字段
  `boolean ephemeralTextDeltas`（由 `ManagedSessionStoreController.advertise`
  通告）。
- TypeScript `HttpManagedSessionStores` 暴露
  `supportsEphemeralTextDeltas(): boolean`。
- 当 `supportsEphemeralTextDeltas()` 为 `false`（旧版控制面或本地非 HTTP 存储单
  测）时，`HostedTextDeltaStream` 原样保持向私有日志提交 `message.delta`。

### 2. 会话级内存缓冲（`HostedPromptDeltaBuffer`）

在 `HostedSession` 上维护按 `promptId` 索引的
`ephemeralDeltas?: Map<string, HostedPromptDeltaBuffer>`（而非仅放在单个
`HostedEventIngest` 实例内），从而保证早于 `POST /session/:id/events/push` 产生
的增量或推送器重建期间的未确认增量均按序保留：

- 每次合并后的增量块在背压等待结束后读取最新 `authority.committedSequence`
  （且不低于已确认的 `journalCursor`）作为锚点，写入
  `{ anchorSequence, deltaSeq: ++nextDeltaSeq, messageId, kind, text, byteLength }`
  （其中 `kind` 为 `'text' | 'thought'`），并在 `kind === 'text'` 时将
  `messageId` 记入 `streamedMessageIds`（避免仅流式推送思考流时误跳过可见文本的
  `_meta.reconcileAssistantText` 对账）。
- 每条消息的首个思考块与首个可见正文块均会触发 `onFirstDelta`（调用 `#19963` 的
  `wake()` 立即推送），确保思考流与正文的首字延迟均即时响应；后续续写块在不混拼
  `'thought'` 与 `'text'` 的前提下按[合并窗口](2026-12-06-managed-harness-text-delta-coalescing.zh-CN.md)
  合并，每个合并后的块也会唤醒一次推送。
  当控制面未协商 `ephemeralTextDeltas` 或缓冲进入 `abandoned` 状态时，思考增量直
  接跳过，不写入封闭 Schema 的持久化 `message.delta`。
- 未确认字节数上限为 `64 KiB`（`EPHEMERAL_DELTA_BUFFER_MAX_BYTES`，对齐
  `qwen.managed-agent.events.batch-max-bytes = 65536`）；达到上限时 `append()`
  最多等待 `30s`（`EPHEMERAL_DELTA_BACKPRESSURE_TIMEOUT_MS`）。当推送器因不可重
  试错误终止或背压等待超时时，缓冲进入 `abandoned` 状态、立即唤醒挂起的生产者、
  清空 `streamedMessageIds`（使中断消息在 `message.committed` 时走
  `_meta.reconcileAssistantText` 无损补齐），并将后续新消息回退至私有日志
  `message.delta`。
- 随 `IngestReceipt.deltaCursor`（或 `cursor`）推进裁剪已确认帧；当收到终态回执、
  `afterSequence` 越过 `turn.settled` 或 `HostedSession` 关闭时清理对应缓冲。

### 3. 锚点单列表传输协议与零额外 SQL 幂等去重

临时增量按真实执行顺序直接内联在 `IngestEventsRequest.events[]` 同一数组中，以当
前私有日志序号作为锚点（`id = anchorSequence`）：

```json
{
  "v": 1,
  "id": 5,
  "deltaSeq": 2,
  "messageId": "6b1e0f4c-...",
  "type": "session_update",
  "promptId": "d92a...",
  "data": {
    "sessionId": "sess_...",
    "update": {
      "sessionUpdate": "agent_message_chunk | agent_thought_chunk",
      "content": { "type": "text", "text": " world" }
    }
  }
}
```

- **组包算法（`HostedEventIngest.batch`）**：
  1. 先输出所有满足 `deltaSeq > deltaCursor && anchorSequence <= cursor` 的未确
     认临时增量（最多 `MAX_EVENTS = 64` 条）。若在排空 `<= cursor` 的增量前达到
     `64` 条上限，`through` 保持为 `cursor`（`afterSequence == throughSequence`）。
  2. 读取 `cursor` 之后的已提交私有日志事件；每推入一条日志事件 `je`，将
     `through` 更新为 `je.sequence`，并紧接着输出所有
     `anchorSequence === je.sequence` 的临时增量，直至达到 `MAX_EVENTS`。
- **解码校验（`HarnessEventIngest.decode`）**：
  从 `previous = request.afterSequence()`、`previousDelta = 0` 开始：
  - 持久化事件信封（无 `deltaSeq`）：要求
    `id > previous && id <= throughSequence`，并令 `previous = id`。
  - 临时增量信封（带 `deltaSeq` 与不含 `:` 的 `messageId`）：要求
    `id == previous && id <= throughSequence` 且 `deltaSeq > previousDelta`，并
    令 `previousDelta = deltaSeq`。`message_retracted` 与
    `_meta.reconcileAssistantText` 同样拒绝含 `:` 的 `messageId`。
- **Turn 持久化增量游标（`ma_turn.harness_last_delta_id`）**：
  - 原地修改 `V1__managed_schema.sql`，在 `ma_turn` 新增
    `harness_last_delta_id BIGINT UNSIGNED NOT NULL DEFAULT 0`（在
    `recordAdmission` 与 `recordRecoveryAdmission` 切换 `harness_event_epoch` 时
    同步重置为 `0`）。
  - `AgentTurnExecution.recordHarnessEvents` 对持久化事件按
    `sourceId > lastSourceId` 接纳，对临时增量按
    `sourceId >= lastSourceId && deltaId > lastDeltaId` 接纳，并在既有的单条
    `UPDATE ma_turn` 语句中同时更新两个游标列（零额外 SQL）。
  - 临时增量写入 `ma_public_event.source_key` 的格式为
    `bootId + ":" + eventEpoch + ":d:" + messageId + ":" + deltaSeq + ":" + anchorSeq`。
  - `IngestReceipt`（以及 `409 managed_event_ingest_cursor_mismatch` 详情）返回
    `deltaCursor = harness_last_delta_id`。

### 4. 撤回机制（`retract()` 与 `retractOriginal()`）

- **同进程重试（`retract()`）**：直接从 `HostedPromptDeltaBuffer` 丢弃当前
  `messageId` 尚未发出的分片；若该 `messageId` 已向缓冲写入过分片，则提交 1 条
  `message.retracted` 私有日志事件，令
  `fromSequence = Math.max(1, firstAnchorSequence)`（完全兼容现有封闭 Schema）。
- **跨进程接管（`retractOriginal(messageId, source)`）**：若存在旧版持久化
  `message.delta` 则沿用原 `[firstDelta, lastDelta]` 区间；否则定位
  `source.sourceActivation` 下未完成的 `model.attempt`（`state === 'started'`），
  以 `fromSequence = started.sequence`、`throughSequence = authority.committedSequence`
  写入 1 条 `message.retracted`（满足
  `1 <= fromSequence <= throughSequence < retractionSequence`）。
- **控制面处理（`AgentTurnExecution.retractHarnessTurnOutput`）**：当携带
  `messageId` 时，从临时增量行的 `source_key` 结构化解析 `messageId` 分段做精确
  相等匹配（即便两条消息共享同一锚点序号也绝不误伤前序已完成轮次），同时对持久化
  `message.delta` 保留原 `harnessSourceId` 区间匹配。当匹配 0 行（旧进程在推出任
  何增量前即崩溃）时跳过无意义的投影重建并正常推进游标。

### 5. 崩溃尾部差量补齐（`_meta.reconcileAssistantText`）

若旧进程 `boot_A` 已将 `message.committed` 写入私有日志，但在推出最后一批内存增
量前崩溃，接管进程 `boot_B` 会从 `afterSequence` 重推 `message.committed`：

- 在 `observation-routes.ts` 中，当 `supportsEphemeralTextDeltas()` 开启且
  assistant `message.committed` 含有非空可见文本时：
  - **本进程已完成流式输出的消息**（`streamedMessageIds.has(uuid)`）：所有临时增
    量均已排在 `anchorSequence < event.sequence` 并在 `message.committed` 之前送
    达，仅发送普通 `managed_journal_event`，**不附带**对账元数据（Java 侧零额外
    SQL）。
  - **跨进程恢复重推或挂载 `Stop` / `MessageDisplay` Hook 未走流式的消息**
    （`!streamedMessageIds.has(uuid)` 且 `!hasMessageDeltaBefore`）：附带
    `_meta.reconcileAssistantText = { messageId: uuid, text }`。
- Java 侧（`TurnDeltaReconciliation`）仅在存在 `_meta.reconcileAssistantText` 时，
  在同一个 `recordHarnessEvents` 事务内（且在该消息可能携带的 `tool_call_update`
  投影之前）按批次执行单次 `idx_ma_event_turn` 查询，并按解析后的 `messageId`
  分组计算该消息已落库的文本前缀：
  - 前缀完全一致：无操作；
  - 已落库文本为真前缀：仅合成并追加 1 条包含缺失后缀
    `text.substring(projected.length())` 的 `item.output_text.delta`；
  - 存在不一致脏前缀：置空该 `:d:<messageId>:` 旧增量、重建 Turn 文本后追加完整
    `text`。

## 设计决策与理由

1. **在 `WriterGrant` 而非 Prompt 提交接口协商能力**：覆盖在 `/events/push` 到达
   前即已开始流式执行的 Pull 恢复与接管 Turn。
2. **在 `events[]` 单列表内联锚点信封而非拆成双数组**：用 5 行解码不变量即可在多
   轮工具调用与 `MAX_EVENTS = 64` 分页下维持严格全局因果序。
3. **保持 `message.retracted` 私有日志 Schema 封闭不变**：复用
   `[started.sequence, committedSequence]` 与 `messageId`，无需改动历史恢复校验
   器与契约夹具。
4. **用 `!streamedMessageIds.has(uuid)` 门控 `reconcileAssistantText`**：让
   99.99% 正常存活 Turn 完全不产生对账 `SELECT`，同时保证崩溃尾部恢复与 `Stop`
   Hook 非流式消息 100% 不丢字。

## 约束与风险

- **内存上限**：每个活跃 Turn 在 Harness 进程内最多缓存 `64 KiB` 未确认文本增量，
  终态确认或 Session 关闭即释放。
- **流式中途崩溃的未推出文本**：若 Harness 在写入 `message.committed` **之前**崩
  溃，最多丢失最近 `250ms`（控制面故障退避期间最多 `64 KiB`）尚未推出的增量；接管
  流程原本就会撤回旧半截输出并重新请求模型，因此完全安全。一旦 `message.committed`
  落入私有日志，`reconcileAssistantText` 保证一字不丢。

## 验证计划与验收标准

- **TypeScript（`packages/core` 与 `packages/cli`）**：
  - `http-managed-session-store.ephemeral-deltas.test.ts`：验证
    `WriterGrant.ephemeralTextDeltas` 与 `IngestReceipt.deltaCursor` 解析及续租传
    递。
  - `hosted-text-deltas.test.ts`：验证启用内存缓冲时私有日志 `message.delta` 提
    交次数为 0、首帧触发 `onFirstDelta`、`64 KiB` 背压阻塞与确认释放、`retract()`
    与 `retractOriginal()` 行为，以及未启用时的回退兼容。
  - `event-ingest.ephemeral.test.ts`、`event-ingest.test.ts`、
    `observation-routes.test.ts` 与
    `hosted-harness-session.ephemeral-deltas.test.ts`：验证多轮工具调用因果保序、
    `MAX_EVENTS = 64` 截断不提前推进 `throughSequence`、`flush()` / `park()` 排
    空、错误退避保持、`cursor_mismatch` 游标同步，以及恢复重推附带
    `_meta.reconcileAssistantText` 而存活直推不附带。
- **Java（`packages/managed-agent-server`，H2 + MySQL 8.4）**：
  - `ManagedSchemaTest`、`ManagedSchemaProjectionTest`、
    `ManagedSessionStoreControllerTest`、`ManagedStoreDecompositionTest`、
    `ClassSizeRatchetTest`、Checkstyle 与 SpotBugs 全部通过。
  - `HarnessEventIngestTest` 与 `HarnessEventIngestMySqlIT`：在 H2 与真实 MySQL
    8.4 上验证纯临时增量批次（`afterSequence == throughSequence`）、基于
    `harness_last_delta_id` 的重试幂等、多轮按 `messageId` 精确撤回不伤前序轮次，
    以及 `reconcileAssistantText` 崩溃尾部差量补齐。
