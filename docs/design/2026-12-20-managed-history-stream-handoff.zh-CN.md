# Managed Agent 历史回放到事件流低延迟交接设计

[English](2026-12-20-managed-history-stream-handoff.md) | [简体中文](2026-12-20-managed-history-stream-handoff.zh-CN.md)

**状态：** 已实现（本地聚焦 H2、MySQL 8.4、Checkstyle 与 SpotBugs 已通过；待完整 CI 门禁验收）  
**日期：** 2026-12-20  
**关联 Issue：** `#21539`

## 问题背景

在引入增量物化节流（`#19959`）后，同一内容分片上的续写 `item.output_text.delta` 与 `item.reasoning.delta` 会在 `ma_public_event` 中累积至多 `qwen.managed-agent.events.delta-materialize-delay`（默认 `2s`），再由 `MessageMaterializer` 批量投影到 `ma_message`，从而将后台写放大降低一个数量级。

但当前 ACP `session/load` 路径（`ManagedAcpController.deliverSessionLoad`）仍调用 `ManagedAgentService.listPublicItems`，底层走 `AgentMessageProjection.findMessagePage(..., backward = false)`。按照既有前向导出契约，无游标的正向首页（`!backward && cursor == null`）只要发现 `covered_sequence < last_sequence` 就会返回可重试的 `503 message_projection_pending`，以避免导出残缺历史。这导致 `ManagedAcpController.loadItemsPage` 以 `50ms` 间隔轮询，最长等待 `3s`：

- 客户端在长回复流式输出期间重连时，即使未物化后缀已经持久化在事件日志中，仍需等待长达约 2s 才能收到第一帧历史消息。
- 每次 `50ms` 重试都会执行权限校验（`requireReadableSession`）、开启 `REPEATABLE_READ` 只读事务查询 `ma_session` 与 `ma_event_stream`，并调用 `store.isControlWriterActive`，将单次 `session/load` 放大为约 160–200 次无效 SQL 读。
- 在每 `200ms` 提交一次 delta 的持续流式场景中，如果前一个 `2s` 物化窗口刚追平、下一条续写 delta 恰在 `50ms` 休眠间隙内提交并开启下一个 `2s` 窗口，`loadItemsPage` 甚至可能错过极短的 `covered_sequence == last_sequence` 窗口，在 `3s` 截止时直接超时失败。

与此同时，如果只是简单地放宽正向分页的 `covered_sequence < last_sequence` 检查，会暴露三个关键正确性隐患：

1. **多页实时内容漂移**：`MessagePosition` 游标仅固定了条目成员集合（`first_sequence <= through`），而每一页都是在各自独立的 `REPEATABLE_READ` 事务中读取 `ma_message` 的当前实时内容。若在第 1 页确立 `through = C1` 后、第 $k$ 页读取前后台物化推进到 `C2 > C1` 并就地更新了已存在的活跃消息或工具调用，第 $k$ 页会返回 `C1` 之后的内容，与后续从 `afterSequence = C1` 续接的事件流组合时会产生重复文本或跨工具调用乱序。
2. **ACP 流式通道不可渲染事件与单 Turn 限制**：`ManagedAcpFrames.event(...)` 不会把 `turn.accepted`、`item.input.added`、`user_shell.completed` 翻译为 `user_message_chunk`，且 `serveSessionStream` 仅转发匹配单一 `binding.promptTurnId()` 的 Turn 事件。若未物化后缀中包含这些事件或跨越多个 Turn，直接交接会导致历史静默丢失。
3. **活跃 Turn 完成竞态**：`deliverSessionLoad` 此前在翻完所有历史页之后才调用 `findActiveTurnId`。若活跃 Turn 在第 1 页与 `bindSession` 之间提交终止事件并转为 `COMPLETED`，`adoptTurnId` 将为 `null`，`serveSessionStream` 会静默丢弃 `(through, terminal]` 的全部剩余 delta 与终止通知。

## 目标

- 为 Java 调用方（`EventProjectionStore`、`ManagedAgentStore`、`ManagedAgentService`）以及内置 ACP `session/load` 适配器提供专用的按时间序“历史→事件流交接”读取能力。
- 消除活跃流式节流期间约 2s 的首页等待与高频 `50ms` SQL 轮询读，同时完整保留 `#19959` 的批量物化写优化。
- 保证历史严格按时间序精确覆盖至首页确立的 `throughSequence`，并与公开事件后缀 `(throughSequence, ∞]` 无缺漏、无重复组合——包括翻页过程中有新 delta 提交、甚至后台物化就地更新了活跃消息/工具项的场景。
- 完整保留 replay-floor 保护（`covered_sequence < replay_floor_sequence` → `503 message_projection_pending`）、游标作用域与投影版本失效校验（`409 message_projection_changed`），并在无法安全交接时提供有界的 fail-closed 失败路径。
- 保持现有前向导出（`GET /v1/agents/sessions/{id}/items` 与 `POST /api/agent/web-shell/v1/sessions/export/query`）的新鲜度语义完全不变。

## 非目标

- 不修改 `V1__managed_schema.sql`、OpenAPI 路由、WebShell 生成类型，也不削弱 `delta-materialize-delay` 写合批策略。
- 不恢复 `ma_snapshot` 持久化快照表、不引入进程内历史缓存，也不在读路径上同步触发按需物化写操作。
- 不跨多次分页调用或 SSE 网络发送过程长持数据库事务。

## 设计方案

### 1. 契约层（`StoreModels`、`EventProjectionStore`）

在 `StoreModels` 中新增不可变交接模型：

- `UnprojectedTail(boolean truncated, Set<String> eventTypes, Set<String> turnIds)` 及常量 `UnprojectedTail.EMPTY`。
- `MessageHandoffPage(List<ItemRecord> items, Map<String, Map<String, Object>> usage, boolean hasMore, String nextCursor, long coveredSequence, long throughSequence, long lastSequence, String activeTurnId, UnprojectedTail unprojectedTail)`。

在 `EventProjectionStore` 中新增 `findMessageHandoffPage(String tenantId, String sessionId, String cursor, int limit)`，并在 `ManagedAgentStore` 上以 `@Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true, isolation = Isolation.REPEATABLE_READ)` 暴露。原有 `findMessagePage(...)` 方法保持完全不变。

### 2. 持久层（`MessageHandoffReader` / `MessageHandoffRewind`）

为遵守 `ClassSizeRatchetTest` 对 `AgentMessageProjection` 的行数上限（819 行），将交接分页读取与漂移项重建逻辑抽离到 `com.alibaba.qwen.code.managedagent.persistence` 包内独立的包级协作类。

#### 首页（`cursor == null`）

- 校验 Session 存在性与分页大小（`limit` 在 `1..100`）。对 H2 历史页，会话查询会在同一 `REPEATABLE_READ` 事务内用条件恒假的左连接打开 `ma_message`、`ma_resource`、`ma_public_event` 和 `ma_turn`（见[快照设计](2026-12-25-managed-message-page-snapshot.zh-CN.md)）。
- 在同一 `REPEATABLE_READ` 只读事务内查询 `ma_event_stream`（`covered_sequence`、`projection_version`、`last_sequence`、`replay_floor_sequence`）与当前活跃 `turn_id`（在 Session 最新 20 个 Turn 中取最新一个 `ma_turn.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')`，与 `findActiveTurnId` 的搜索窗口一致；`idx_ma_turn_session_created` 不含 status 列，不设上界会让空闲 Session 扫描全部 Turn 历史）。
- 若 `covered < replay_floor_sequence`，抛出可重试 `503 message_projection_pending`。
- **不再**因为 `covered < last_sequence` 抛出 `503`。
- 仅当 `covered < last_sequence` 时，通过唯一索引 `uk_ma_public_event_business_key` 对 `(covered, last]` 执行一次有界轻查询（`SELECT event_type, turn_id ... LIMIT 257`，不读取 `data_json`）构造 `UnprojectedTail`；若 `covered == last` 则跳过查询，直接返回 `UnprojectedTail.EMPTY`。
- 复用 `MessagePageCandidates.find`（`first_sequence <= covered`）与既有 `8 MiB` 字节预算筛选并加载 `ma_message` 行。由于首页在同一 `REPEATABLE_READ` 快照内读取 `ma_event_stream` 与 `ma_message`，所有返回项天然满足 `item.lastSequence() <= covered`。
- 续页游标编码为 **`version = 2`** 且 `backward = false` 的 `MessagePosition`，与现有 `version = 1` 的导出游标和反向游标严格隔离，混用一律返回 `400 invalid_message_cursor`。

#### 后续页（$k \ge 2$，`cursor != null`）

- 解码并校验 `version = 2` 交接游标：作用域、`backward == false`、`projection_version` 一致性（重建后返回 `409 message_projection_changed`）、`through <= covered` 与 `sequence <= through`。
- 同时校验 `covered >= replay_floor_sequence`（否则 `503 message_projection_pending`）以及 **`position.through() >= replay_floor_sequence`**；若回放水位线已在翻页期间越过 `through`，则后续事件流续接必然触发 `ReplayCursorExpired`，此处直接 fail-closed 返回 `409 message_projection_changed`。
- 通过 `MessagePageCandidates.find` 在 `first_sequence <= through` 范围内选取本页条目，任何 `first_sequence > through` 的新增条目自动排除。
- **快路径**：若本页所有条目均满足 `item.lastSequence() <= through`，零额外 SQL 直接返回。在 `projection_version` 不变且所有 `ma_message` 写入均推进 `last_sequence` 的前提下，此类条目内容必然与 `through` 时刻完全一致。
- **有界漂移重建路径**（仅当本页存在 `item.lastSequence() > through` 的条目时触发）：
  - 校验漂移跨度 `covered - through <= 1024`，通过 `uk_ma_public_event_business_key` 有界读取 `(through, covered]`（`LIMIT 1025`），验证序列号从 `through + 1` 至 `covered` 严格连续且不包含 `stream.reconciled`；否则 fail-closed 抛出 `409 message_projection_changed`。
  - **Assistant `message` 条目**（`type = "message"`、`role = "assistant"`）：对 `(through, covered]` 中命中该条目的 `item.output_text.delta`、`item.reasoning.delta` 以及该 Turn 终态事件执行逆序回卷，截断前严格校验 `part.text().endsWith(deltaText)`，在 `part.firstSequence == event.sequence` 且文本回空时移除 `through` 之后新建的分片；若该 Turn 在 `through` 之后结算则将条目状态恢复为 `"in_progress"`，并将 `lastSequence` 钳位至 `<= through`。`revision` 与 `updatedAt` 保留实时值。ACP 帧只读取文本分段的 `updatedAt`，用作[消息时间](2026-12-24-managed-turn-usage-and-duration.zh-CN.md)；回卷后的分段可能先显示较晚的时间，直到事件后缀送达设置该时间的文本。该路径天然兼容内联 `parts_json` 与 `>64 KiB` 的 `ma_resource` 大消息体、推理→正文切换以及 `text → tool_call → text`。
  - **非 Assistant 漂移条目**（`tool_call`、用户 `message`）：若 `item.firstSequence() > replay_floor_sequence`，通过 `idx_ma_event_turn` 有界读取 `[item.firstSequence(), through]` 区间内的该 Turn 事件（`LIMIT 1025`），使用与 `AgentMessageProjection` 完全一致的内存投影规则（`materializeTool` / `materializeInput` / `settleTurnItems`）重放至 `<= through`。
  - **有界失败路径（Fail-Closed）**：任何不变量或上限不满足（事件间隙、`stream.reconciled`、后缀不匹配、事件数超限、未识别事件修改，或非 Assistant 条目 `firstSequence <= replay_floor_sequence`）均立即抛出 `409 message_projection_changed`。

### 3. 控制面服务层（`ManagedAgentService`）

在不修改 `ApiModels`、OpenAPI 或任何现有 HTTP 路由的前提下，提供面向 Java 调用方的专用方法：

- 记录 `StoreModels.MessageHandoffPage`（含 `items`、`usage`、`hasMore`、`nextCursor`、`coveredSequence`、`throughSequence`、`lastSequence`、`activeTurnId`、`unprojectedTail`）。
- 新增 `ManagedAgentService.listPublicItemsForHandoff(tenantId, actorId, sessionId, cursor, requestedLimit)`：执行 `requireReadableSession` 与 `limit(requestedLimit)` 校验后委托 `store.findMessageHandoffPage`。
- 原有 `listPublicItems` 与 `exportPage` 保持完全不变。

### 4. ACP 适配层（`ManagedAcpController`）

改造 `deliverSessionLoad` 与 `loadItemsPage` 接入 `sessions.listPublicItemsForHandoff`：

- 在首页（`cursor == null`）且 `coveredSequence < lastSequence` 时，先证明未物化后缀可与 ACP 流式渲染安全组合：
  - 安全条件：`activeTurnId != null`、`!unprojectedTail.truncated()`、`unprojectedTail.eventTypes()` 不包含 `{"turn.accepted", "item.input.added", "user_shell.completed", "stream.reconciled"}`，且 `unprojectedTail.turnIds()` 中所有条目均等于 `activeTurnId`（缺少 `turn_id` 的 `item.*`/`turn.*` 事件记入空串哨兵 `""`，永不匹配）。
  - 对于处于 2s 节流窗口内的活跃续写 delta，第 1 次尝试即满足条件 → **0 次重试、0 次休眠**。
  - 若未物化后缀包含上述不可流式渲染事件、跨 Turn 或已终态 Turn，这些事件在 `#19959` 中均会将 `projection_due_at` 重置为 `0` 并立刻唤醒 `MaterializePassTrigger`，此时沿用现有有界 `50ms` 重试（`3s` 上限）快速追平；若投影确实卡住则有界返回 `503 message_projection_pending`。
- 直接复用首页快照中捕获的 `activeTurnId` 传入 `store.bindSession(connHash, sessionId, throughSeq, activeTurnId, throughSeq)`（仅当首页未观察到活跃 Turn 且无未物化后缀时才按需回退），彻底消除翻页期间 Turn 恰好完成导致 `adoptTurnId == null` 进而静默丢失后缀的竞态。若该 Turn 结算后、`bindSession` 前又开始了更新的 Turn，绑定仍跟随首页 Turn：改为跟随新 Turn 会丢掉首页 Turn 在位点之后、交接时留给事件流补齐的事件；而绑定本来就不会跟随它未发起也未采纳的后续 Turn，新 Turn 无论如何都在下一次 load 时出现。

## 设计决策与权衡

1. **新增专用交接读接口而非修改 `listPublicItems`**：保持前向导出新鲜度契约零回归，且不触发 OpenAPI / WebShell 契约变更。
2. **在 `MessagePosition` 中以 `version = 2` 标识交接游标**：以最小代码量实现导出、反向历史与正向交接三类游标的严格隔离，零序列化兼容风险。
3. **对跨页漂移条目做事务内有界精确重建，而非直接报错重试**：ACP `session/load` 等流式调用方在拿到第 1 页后就会立即向 SSE 刷出首帧以降低 TTFF；若后台物化触发跨页变更就抛错，会迫使流断开或做无界内存缓冲。对 Assistant 消息采用逆序回卷仅需读取 `(through, covered]` 的少量增量事件（通常 1–10 行），无需扫描整个 Turn 历史，并保留严格的 fail-closed 边界。
4. **通过 `UnprojectedTail` 元数据解耦 ACP 规则**：`contracts` 与 `persistence` 不耦合 ACP 协议细节，同时让 ACP 在 `covered < last` 时通过单次不读 `data_json` 的索引查询即可证明后缀可组合性。

## 约束与风险

- **H2 与 MySQL `REPEATABLE_READ` 快照差异**：MySQL InnoDB 在事务首条 `SELECT` 时为所有表建立一致 MVCC 视图，而 H2 在表首次访问时建立表级快照。共享的历史页会话查询在 H2 上以条件恒假的左连接打开 `ma_message`、`ma_resource`、`ma_public_event` 和 `ma_turn`，确保事务内后续读取都落在同一快照切面（见[快照设计](2026-12-25-managed-message-page-snapshot.zh-CN.md)）。真实 MySQL 8.4 集成测试验证 InnoDB 行为与执行计划。
- **有界回卷上限（`1024` 条事件）**：若相邻两页之间物化推进超过 1024 条事件，后续页将 fail-closed 返回 `409 message_projection_changed`，避免无界扫描。
- **首页之后的 `409` 不会让加载干净地重来**：ACP `session/load` 一旦已发出帧，任何错误都会结束控制流（既有的加载中途失败路径）。重连后 `session/load` 从新的首页位点重新执行，并跳过已投递的帧偏移，因此这些帧中的条目保持旧状态。任何加载中途中断本就如此；交接只是让自身的 `409` 保持罕见（相邻两页之间出现事件缺口、对账事件或超过 1024 条事件），并未让续传变得精确。
- **类行数棘轮限制**：`AgentMessageProjection` 通过 `MessagePageCandidates` 与交接读取器共享分页选择与行读取，上限由 819 行下调至 797 行；新增交接逻辑放入独立协作类 `MessageHandoffReader` / `MessageHandoffRewind`。

## 验证计划与验收标准

- **Before/After 性能对比（H2 与 MySQL 8.4）**：预置需多页翻页的历史消息，启动 Turn、物化首条文本 delta 后按 `200ms` 频率在默认 `2s` 节流窗口下持续写入续写 delta，在窗口不同偏移点触发 `session/load` 并与同规模空闲 Session 对比，分别报告首历史帧与加载完成 p50/p95 耗时、pending 重试次数、单次 load SQL 读次数以及每 Turn 物化写次数。
- **受控交错测试（H2 与 MySQL 8.4）**：
  - 第 1 页确立 `C1` 后新 delta 提交但未物化 → 历史按时间序 + 事件后缀消费至终态，无缺漏无重复。
  - 第 1 页确立 `C1` 后新 delta 提交**且在第 2 页前完成物化**，就地修改活跃 Assistant 消息（涵盖内联体、`>64 KiB` `ma_resource` 消息体、推理→正文切换、`text → tool_call → text` 及页间 Turn 结算）→ 历史精确回卷 + 事件后缀续接至终态，无缺漏无重复。
  - 活跃 `tool_call` 在页间收到 `item.tool_result.updated` 并物化 → 精确重建至 `<= through`，随后由事件流补齐结果，无缺漏无重复。
  - 活跃 Turn 在第 1 页与 ACP `bindSession` 之间完成 → 依然在 `throughSequence` 处采纳该 Turn，完整输出剩余 delta 与 `adoptedTurnSettled`。
  - 回卷等价性：助手消息（新分片、结算）、工具调用（结果中含被跳过的过期 `projection_revision`）、仅被结算的工具调用以及重复投递的用户输入都在页间漂移后，用同一游标重读同一批页面，结果与位点时读到的行完全一致。
- **保护与失败路径回归**：
  - `covered < replay_floor_sequence` → `503 message_projection_pending`。
  - 翻页期间 `replay_floor_sequence` 越过 `through` → `409 message_projection_changed`。
  - 翻页期间投影重建（`projection_version` 递增）→ `409 message_projection_changed`。
  - 漂移区间内出现事件缺口、`stream.reconciled` 或超过 1024 条事件 → `409 message_projection_changed`；超过 256 条的未物化尾部被标记为 `truncated`。
  - 跨模式游标混用（`version = 1` 与 `version = 2`）→ `400 invalid_message_cursor`。
  - 原有前向导出（`listPublicItems` / `exportPage`）在 `covered < last` 时仍严格返回 `503 message_projection_pending`。
  - ACP 在未物化后缀包含 `turn.accepted`、`item.input.added`、`user_shell.completed`、`stream.reconciled`、多 Turn 或已终态 Turn 时走有界重试并在投影卡死时以 `503` 闭环失败。
- **静态检查与架构门禁**：`ClassSizeRatchetTest`、`ModuleArchitectureTest`、双套 Checkstyle、SpotBugs 及聚焦的 MySQL 8.4 Failsafe 集成测试。

### 本地验证结果汇总

- **聚焦 H2 单元、ACP、架构与类大小棘轮测试（全部通过）**：
  - `ManagedMessageHandoffTest`（10/10）
  - `ManagedAcpSessionLoadHandoffTest`（4/4）
  - `ManagedHandoffBenchmarkTest`（1/1，CI 紧凑模式；完整 2s 节流模式通过）
  - `ManagedAgentAcpIntegrationTest`（50/50）、`ManagedAgentAcpMultiNodeTest`（3/3）
  - `ManagedMessagePagingTest`（10/10）、`ManagedSnapshotNumericPagingTest`（7/7）、`DeltaMaterializationPacingTest`（5/5）
  - `ClassSizeRatchetTest`（1/1）、`ModuleArchitectureTest`（1/1）
- **真实 MySQL 8.4.13 Failsafe 集成测试（全部通过）**：
  - `ManagedMessageHandoffMySqlIT`（12/12，review 轮新增用例在 MySQL 8.4.4 上运行；包含 200 条多事件类型样本下 `EXPLAIN` 验证命中 `uk_ma_public_event_business_key` 且无 filesort，以及活跃 Turn 查询沿 `idx_ma_turn_session_created` 扫描且无 filesort）
  - `DeltaMaterializationPacingMySqlIT`（6/6）
  - `ManagedAgentPackagingIT`（3/3）
- **静态分析**：
  - `checkstyle:check` 与 `checkstyle:check@runtime-broker-checkstyle`：全部 15 个模块（含 `verification`）0 违规。
  - `spotbugs:check`：全部 14 个生产模块 0 告警。
- **完整 2s 默认节流基准对比（`-Dqwen.handoff.benchmark.full=true`，`pacing=2000ms`、`delta=200ms`、60 条历史消息 / 2 个 ACP 分页、5 个窗口偏移点）**：
  - `idle-after`：首页 `p50 = 2.4ms` / `p95 = 15.8ms`，加载完成 `p50 = 3.5ms` / `p95 = 24.1ms`，`avgRetries = 0.0`，`avgSqlReads = 8.0`，`timeouts = 0`
  - `stream-before`（旧 `findMessagePage` + 50ms 轮询，3s 截止）：首页 `p50 = 2750.2ms` / `p95 = 3044.3ms`，加载完成 `p50 = 2752.6ms` / `p95 = 3044.3ms`，`avgRetries = 48.4`，`avgSqlReads = 101.6`，`timeouts = 2/5`，`matWrites/turn = 7`
  - `stream-after`（`findMessageHandoffPage`）：首页 `p50 = 5.3ms` / `p95 = 6.9ms`，加载完成 `p50 = 8.4ms` / `p95 = 9.3ms`，`avgRetries = 0.0`，`avgSqlReads = 9.0`，`timeouts = 0/5`，`matWrites/turn = 6`
- **待 CI 门禁完成**：完整单元测试分片、完整 `mysql-integration`、`HostedAcpIT` 与 `fault-gates` 将由 CI 最终验收。
