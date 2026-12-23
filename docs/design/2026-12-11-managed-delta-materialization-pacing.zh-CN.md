# Managed Agent 流式增量后台物化降频设计

[English](2026-12-11-managed-delta-materialization-pacing.md) | [简体中文](2026-12-11-managed-delta-materialization-pacing.zh-CN.md)

**状态：** 已实现（PR 待 CI 验收）；§5 于 2026-12-13 修订（待 CI 验收）  
**日期：** 2026-12-11  
**跟踪议题：** Part of `#19733`

## 问题背景

在流式 Hosted Turn 期间，Hosted Harness 大约每隔 200–250 ms 会向
`ma_public_event` 提交一次合并后的文本或推理增量（`item.output_text.delta` /
`item.reasoning.delta`）。当前 `MessageMaterializer` 按
`qwen.managed-agent.events.materialize-interval`（默认 `100ms`）轮询
`ma_event_stream`，并对所有满足 `is_projection_pending = TRUE`
（`last_sequence > covered_sequence`）的 Session 立刻执行物化。

对于一次持续 30 秒的流式回复（约 120–150 次增量写入），后台物化器几乎会在每一
批增量到达后都被唤醒（单 Turn 约 100–120 个事务），反复加锁 `ma_event_stream`、
读取最新的 `ma_public_event`、加载并整行重写持续膨胀的 `ma_message.parts_json`、
再更新 `ma_event_stream.covered_sequence`。仅这一条后台流水线每个 Turn 就会产生约
700–1,000 条 SQL 与 O(N²) 级别的 `parts_json` 重写字节数；而实时客户端实际是直接
通过 SSE（读取 `ma_public_event`）渲染流式输出，并不依赖 `ma_message` 的毫秒级
中间态更新。

## 目标

- 在持续的文本/推理流式输出期间，将后台物化事务数与 `ma_message.parts_json` 重
  写次数降低一个数量级（默认 `2s` 窗口下，30 秒流式输出从约 100–120 批降至约
  15 批）。
- 实时打字流畅度零退化（SSE 直接读 `ma_public_event`，路径完全不变）。
- 保留以下场景的即时物化（`0ms` 延迟）：
  - 每个新 assistant 内容片段（`reasoning` 或 `output_text`）的首条增量（包括
    Turn 首个增量、从推理切换到可见回复文本的首条增量、工具调用之后回复文本的首
    条增量）；
  - 所有非增量事件（`turn.accepted`、`item.tool_call.updated`、
    `item.tool_result.updated`、`stream.reconciled` 等）；
  - 所有终态事件（`turn.completed`、`turn.failed`、`turn.cancelled`）。
- 持续输出不饿死：后续连续增量不会把已排期的到期时间继续往后顺延。
- 避免大量未到期的流式 Session 占满 `findMaterializationTargets` 的扫描窗口
  （`LIMIT 33`），并在多副本控制面间保持行为一致。
- 提供可配置开关（`qwen.managed-agent.events.delta-materialize-delay`，默认
  `2s`，设为 `0s` 可关闭降频）。

## 非目标

- 不修改 Hosted Harness 的 `DELTA_WINDOW_MS` 合并窗口（`200ms`）或 SSE 推送节奏。
- 不修改 `EventTransportConsumer`（RocketMQ 事件传输通知路径）或 `GET /items`
  重试语义。
- 不修改数据库连接池默认事务隔离级别。

## 方案设计

### 1. Schema 变更（`V1__managed_schema.sql`）

按 Managed schema 规则直接原地修改 `ma_event_stream`（不新增 V2+ 迁移脚本）：

- 新增列：
  `projection_due_at BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Earliest Unix epoch millisecond when pending projection should be picked up by the background materializer; 0 means immediately eligible.'`
- 将物化扫描索引从
  `idx_ma_stream_projection (stream_kind, is_projection_pending, gmt_modified)`
  扩展为：
  `idx_ma_stream_projection (stream_kind, is_projection_pending, projection_due_at, gmt_modified)`。
- 同步更新 `ManagedSchemaProjection.EVENT_STREAM` 与
  `ManagedSchemaTimeContractTest.TIMESTAMPS`。

列默认值 `DEFAULT 0` 保证所有现有的 `INSERT INTO ma_event_stream` 无需修改即可立
即可物化。

### 2. 配置项（`ManagedAgentSettings.Events`）

新增配置项 `qwen.managed-agent.events.delta-materialize-delay`：

- 在 `ManagedAgentProperties.Events` 中新增 `Duration` 类型字段，标注
  `@DurationUnit(ChronoUnit.SECONDS)`（遵循仓库对非亚秒级时长配置的单位约定；
  显式后缀如 `2s`、`500ms`、`0ms` 始终按所写单位解析）。
- 默认值：`2s`（字段默认值与打包的 `application.yml` 一致）。
- 启动校验：拒绝 `null` 或负值；`0s` / `0ms` 表示关闭降频。
- 在 `configuration-descriptions.json` 中补充中英文说明，并通过脚本重新生成
  `docs/users/managed-agent-configuration-reference.md` 与
  `docs/users/managed-agent-configuration-reference.zh-CN.md`。

### 3. 写入侧到期时间维护（`AgentEventJournal`）

在 `AgentEventJournal.appendEvents` 中，当且仅当满足以下全部条件时，将当前批次
`records` 判定为**续写增量批次**：

1. `deltaMaterializeDelayMs > 0`；
2. 紧邻批次之前一条事件 `initialPrevious` 存在且 `contentPartId` 非空；
3. `records` 中每一条事件都满足 `EventIdentity.continuesPrevious(type)`
   （`item.output_text.delta` 或 `item.reasoning.delta`）、非终态
   （`!record.terminal()`），且与 `initialPrevious.contentPartId()` 相同。

随后复用原有的 `UPDATE ma_event_stream` 语句（零新增 SQL）：

- **续写增量批次**：

  ```sql
  UPDATE ma_event_stream
  SET projection_due_at = CASE WHEN last_sequence > covered_sequence
                               THEN projection_due_at
                               ELSE ? END,
      last_sequence = ?,
      gmt_modified = ?
  WHERE tenant_id = ? AND session_id = ?
    AND stream_kind = 'SESSION' AND stream_id = ''
  ```
  - 将 `projection_due_at` 赋值放在 `last_sequence = ?` **之前**，从而保证
    MySQL（从左到右求值 `SET`）与 H2（按更新前旧值求值右端表达式）都基于更新
    前的 `last_sequence` 和 `covered_sequence` 判断。
  - 若当前已追平（`last_sequence == covered_sequence`），设置
    `projection_due_at = now + deltaMaterializeDelayMs`（上溢时饱和到
    `Long.MAX_VALUE`）。
  - 若当前**已有未物化事件**（`last_sequence > covered_sequence`），原样保留
    `projection_due_at`：
    - 已有非零到期时间不会被后续增量向后顺延（避免饿死）；
    - 已有待即时物化事件（`projection_due_at = 0`，例如首条增量刚写入、尚未等到
      下一个 `100ms` 轮询周期时又来了第二条增量）不会被后续续写增量误延迟。

- **非续写批次**（任意新内容片段的首条增量、任意非增量事件、任意终态事件，或
  `0s` 关闭降频）以及经由 `AgentEventJournal.appendEvent` 写入的所有单条事件（包
  括 `turn.accepted`、恢复写入的 `turn.failed`、`stream.reconciled` 等）：

  ```sql
  UPDATE ma_event_stream
  SET projection_due_at = 0, last_sequence = ?, gmt_modified = ?
  WHERE tenant_id = ? AND session_id = ?
    AND stream_kind = 'SESSION' AND stream_id = ''
  ```

### 4. 扫描 / 物化 / 延后侧（`AgentMessageProjection`）

- **`findMaterializationTargets(int limit)`**：增加条件
  `AND p.projection_due_at <= ?`（绑定 `clock.millis()`），并按
  `ORDER BY p.projection_due_at ASC, p.gmt_modified ASC LIMIT ?` 排序。
  - 直接命中 `idx_ma_stream_projection (stream_kind, is_projection_pending, projection_due_at, gmt_modified)`
    索引范围扫描，无 filesort。
  - 未到期的流式 Session 在 `LIMIT` 之前即被 SQL 过滤，不会挤占即时事件
    （`projection_due_at = 0`）或刚结束 Turn 的 32 个扫描名额。
- **`materializeNextBatch(...)`**：推进 `covered_sequence` 时同步将
  `projection_due_at` 重置为 `0`。
  - 若已追平（`covered_sequence == last_sequence`），下一条续写增量将开启新的
    `deltaMaterializeDelayMs` 窗口；
  - 若仍有积压（`last_sequence > covered_sequence`），保持 `projection_due_at = 0`
    让下一次轮询立即排空剩余事件，不再额外等待。
- **`deferMaterializationTarget(...)`**：同步将 `projection_due_at = now` 与
  `gmt_modified = now`（使用 `clock.millis()`）一起更新。
  - 故障 Session 仍满足 `projection_due_at <= now` 可被重试，但在新索引排序下会
    正确轮转到更新的即时行（`projection_due_at = 0`）及更早到期行
    （`projection_due_at < now`）之后。

### 5. 由事件唤醒的物化轮次（2026-12-13 修订）

固定的 `100ms` 调度让每个副本在空闲时也有约 9 次 JDBC/秒的开销（`#20215`）。
现在每一轮都由本副本的 `MaterializePassTrigger` 触发：

- **提交之后。** committed-event 发布器在本地 hub 分发之后立即通知触发器，所以
  提交了 Session 事件的副本会马上运行一轮。每次追加 Session 事件都会在提交后
  发布，所以提交事件的副本不会漏掉任何一次。
- **降频增量到期时。** 每次提交还会请求在"提交时间加 `delta-materialize-delay`"
  时运行一轮，并向上取整到间隔的整数倍。续写增量批次最晚在开启其窗口的那次提交
  之后这么久到期，所以这一轮一定能覆盖它。
- **有实际工作的一轮之后。** 运行过批次、或发现选择窗口已满的一轮，会再请求
  一轮，用来排空超过 200 条批次上限的积压，并确认该 Session 已追平。
- **兜底。** 其余时候每秒运行一轮，覆盖提交事件的副本在自己那一轮之前挂掉的
  情况，以及失败目标的重试。
- **间隔。** `materialize-interval` 现在表示相邻两轮之间的最短间隔，所以繁忙
  副本的扫描频率不会高于以前。失败目标的退避仍按轮次计数；空闲时每秒一轮，
  所以它的重试间隔会拉得更长。

触发器本身没有任何依赖。物化器依赖 store，store 依赖发布器，发布器依赖触发器，
所以由配置在两者都创建之后再把物化器的一轮交给触发器。把 `materialize-interval` 设为 `1h` 来
自行驱动物化的测试上下文，仍然像固定调度时一样只在启动时运行一轮。

空闲副本现在每秒扫描一次，而不是约 9.3 次；它会立即物化一次提交，而不是平均
等待 50 ms 到下一个 tick；繁忙副本最多等待一个间隔，与以前相同。降频增量仍按
到期时间物化。只有提交事件的副本在自己那一轮之前
挂掉时，这些事件才会最多多等一秒。

## 设计决策与理由

1. **采用数据库列 `projection_due_at` 而非 `MessageMaterializer` 内存节流**：
   内存跳过会破坏多副本一致性，并导致 33 个以上并发流式 Session 占满
   `findMaterializationTargets(33)`、饿死刚结束的 Session。在 SQL 索引层过滤可
   同时解决这两个问题，且不增加任何额外 SQL。
2. **基于 `contentPartId` 判定续写，而非仅看事件类型**：
   `EventIdentity.textIdentity` 会在每个新的文本/推理块、从 `reasoning` 切换到
   `output_text`、或工具调用后重新开始文本输出时分配新的 `contentPartId`。比对
   `initialPrevious.contentPartId()` 可确保每个新片段的首条增量立即物化，仅对同
   一片段的续写增量降频。
3. **`last_sequence > covered_sequence` 时统一保留原 `projection_due_at`**：
   同时满足不饿死（保留最早的非零到期时间）与不误延迟（保留尚未消费的 `0` 即时
   标记）。

## 约束与风险

- **流式过程中的正向 `GET /items` 读取**：无游标正向 `GET /items` 原本就会在
  `covered_sequence < last_sequence` 时返回可重试的
  `503 message_projection_pending`。流式输出期间续写增量的追平窗口从约 100 ms
  放宽至最长 `2s`；WebShell 对话视图（`backward = true`）读取至
  `covered_sequence` 并叠加 SSE，且 Turn 结束时终态事件会将 `projection_due_at`
  清零，所以仍会在提交事件的副本上立即物化，与上一轮的间隔最多一个
  `materialize-interval`。
- **跨副本时钟偏移**：`projection_due_at` 读写均使用控制面 `Clock` Bean
  （`clock.millis()`）。它仅作为 2 秒级别的批处理提示，不承担正确性锁或租约栅栏
  职责，毫秒级 NTP 时钟偏差无影响。
- **直接调用 `materializeNextBatch` 与 `EventTransportConsumer`**：直接调用方及
  RocketMQ 事件传输通知仍按需立即物化，不受 `projection_due_at` 限制。

## 验证计划与验收标准

- **Schema 与配置契约（H2）**：`ManagedSchemaTest`、
  `ManagedSchemaProjectionTest`、`ManagedSchemaTimeContractTest`、
  `ManagedAgentPropertiesTest`、`ClassSizeRatchetTest` 以及
  `node scripts/generate-managed-agent-configuration-reference.mjs --check`
  全部通过。
- **降频行为单测（H2）**：验证首条增量立即物化（`due = 0`）、续写增量设置
  `due = now + delay` 并在时钟到达前被过滤、连续续写增量不顺延 `due`、待即时物
  化事件（`due = 0`）不被后续续写增量误延迟、推理切文本及非增量/终态事件重置
  `due = 0`、`0s` 关闭降频，以及 `deferMaterializationTarget` 正确轮转到即时行之
  后。
- **真实 MySQL 8.4 集成验证**：验证 `SET projection_due_at = CASE WHEN last_sequence > covered_sequence ... , last_sequence = ?`
  的从左到右求值语义、验证 `EXPLAIN` 命中 `idx_ma_stream_projection` 且无
  filesort，并运行现有 MySQL schema 与并发集成测试。
- **静态检查**：`checkstyle:check` 与 `spotbugs:check` 零告警。
- **由事件唤醒的物化轮次（§5）**：`MaterializePassTriggerTest` 在手动推进的
  调度器上驱动触发器：启动时运行一轮、提交把下一轮提前到间隔、有实际工作的
  一轮之后紧接一轮、降频增量到期时运行一轮、与某一轮竞争的提交在该轮之后再
  运行一轮、失败的一轮仍安排下一轮，以及关闭。`CompositeCommittedEventPublisherTest`
  检查发布会唤醒触发器，`MessageMaterializerTest` 检查后续轮次信号。重跑空闲
  probe 时，物化任务应从每副本约 9.3 次 JDBC/秒降到约 1 次。
