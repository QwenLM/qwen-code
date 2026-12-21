# Managed Agent 逐请求与逐回合遥测对齐（P0）

[English](2026-12-18-managed-per-request-telemetry-parity.md) | [简体中文](2026-12-18-managed-per-request-telemetry-parity.zh-CN.md)

**状态：** 切片 P0-1 与 P0-2 已实现；切片 P0-3 与 P0-4 为计划中的后续切片。
**日期：** 2026-12-18
**基线：** `origin/main`（`7a8e0dcaea63`）

## 1. 问题背景

Web Shell 在 Legacy Daemon 会话与 Managed Agent 会话间复用了同一套可观测组件（`TokenUsagePanel`、`TrajectoryPanel`、`ComposerUsageStats`、`StreamingStatus`、`TurnExecution`、`ContextCompressionFeedback`）。目前 Managed 会话在多个展示面存在明显退化，根因集中在三点：

1. **逐请求遥测被 20 条上限截断且缺少逐请求 Token。** `ManagedModelDiagnostics` 只在 40 KiB 的 `hosted_session_statistics` 快照里保存最多 20 条滑动 `recent[]` 样本，且每条样本不含 `inputTokens`、`cachedTokens`、`thoughtsTokens`、`totalTokens`、`startedAt`、`firstVisibleOffsetMs`、`model`、`turnId` 和 `attemptId`。长会话会丢失逐请求明细，Trajectory P4 的 Token/Context 趋势与 `growth` 突增洞察无法计算，失败日志 `failures.recent` 也共用同一 20 条窗口且仅分 4 个粗桶（`http`、`transport`、`timeout`、`other`）。
2. **缺少全口径输出速度累加器、用户回合数与历史趋势。** `ManagedModelMetricBucket.timing` 缺少 `totalTimedGenerationMs`、`totalOutputSpeedTokens`、`totalOutputSpeedDurationMs`（导致 `ttftCount !== generationCount` 或样本截断时被迫退回仅含生成段的 `legacySpeed`）。`session-stats/query` 同样缺少来自 `ma_turn` 的权威 `promptCount` 以及分钟/回合维度的 `usageHistory`。
3. **聊天流内回合指标、实时重试退避与压缩前后对比缺失。** 聊天区回合折叠条缺逐回合 usage，流式状态条缺耗时秒表/流式 token/速率及实时重试退避倒计时，上下文压缩结算结果也未透出 `originalTokenCount` 与 `newTokenCount`（尽管 Hosted Harness 已将 `candidate.info` 写入 `summaryRef`）。

## 2. 目标与非目标

### 目标

- 在不改动 SQL 表结构、不引入 Flyway 迁移冲突的前提下，使 Managed 会话的逐请求与逐回合模型遥测完整对齐 Daemon。
- 严格保持对历史 `statistics.version = 1` 持久化资源与既有 v1 共享夹具的向后兼容。
- 暴露受租户与 actor 鉴权保护的分页逐请求模型观测读面（`hosted_model_attempts`），并在 `session-stats/query` 上以增量可选字段补齐与 Daemon 对齐的统计维度。
- 将 P0 拆分为 4 个可独立评审与合入的垂直切片（`P0-1` 至 `P0-4`），并与在飞 PR（`#21243`、`#21285`、`#21194`、`#21196`、`#21282`）保持最小重叠。

### 非目标

- 修改 `V1__managed_schema.sql` 或新增 Flyway 迁移脚本。
- 跨会话 / 工作区级全局用量仪表盘（`GET /usage/dashboard`）聚合（归入 P2）。
- 侧边栏会话摘要扩展（`ManagedAgentSessionSummary`）、Context Usage 的 `freeSpace`/`autocompactBuffer`、工具审批 `decisions` 以及子代理嵌套轨迹树（归入 P1）。

## 3. 切片划分与状态

| 切片     | 范围                                                                                                                                                                                                                                                                                      | 状态           |
| :------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------- |
| **P0-1** | 逐请求模型遥测持久化投影（`hosted_model_attempts`）、`statistics.version = 2` 输出速度累加器与增强样本、分页端点 `session-model-attempts/query`，以及 `session-stats/query` 增量字段（`promptCount`、`recentSamples` <= 200、`recentFailures` <= 50、`failuresByKind`、`usageHistory`）。 | **本变更实现** |
| **P0-2** | Web Shell 轨迹面板 P4 接线（分页拉取逐请求观测 -> Token/Context 趋势、`mostTokens`、`growth` 洞察）+ Usage & Time 面板接入 `UsageHistory`、`promptCount`、全口径输出速度与 200 样本趋势。                                                                                                 | **本变更实现** |
| **P0-3** | 聊天区 `TurnExecution` 逐回合 usage、`active_turn_started_at`、`user_shell.durationMs`、复用 `StreamingStatus`，以及经 `EventTransport` 广播瞬态 `model_retry_status` SSE 事件。                                                                                                          | 计划中后续切片 |
| **P0-4** | 从既有 `summaryRef`（`candidate.info`）提取并透出上下文压缩的 `original_token_count` / `new_token_count` / `original_token_count_is_estimated`，补齐前端压缩反馈与轨迹压缩拐点标记。                                                                                                      | 计划中后续切片 |

## 4. 详细设计（切片 P0-1 与 P0-2）

### 4.1 零迁移持久化模型

`ma_session_record` 已支持类型化领域投影（`record_kind = 'DOMAIN'`），自带唯一键 `(tenant_id, session_id, domain, record_id)`、键集分页索引 `idx_ma_record_session_delivery (tenant_id, session_id, domain, delivery_state, gmt_create, record_id)`、`turn_id VARBINARY(512)` 列以及 `ma_resource_ref` 引用计数回收机制。

- **新增领域：** `hosted_model_attempts`（`ManagedModelDiagnostics.ATTEMPTS_DOMAIN`）
- **投影资源类型：** `managed-model-attempt-projection`（`ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND`，`schema_version = 1`，`storage_kind = 'MYSQL_INLINE'`，上限 64 KiB，单条约 350 字节）
- **记录主键：** `record_id = executionId`（`ModelInvocationObservation` 生成的标准小写 UUID）
- **排序键：** `gmt_create = at`（观测结束时间戳 ms），平局按 `record_id` 排序
- **回合过滤列：** `turn_id` 存 `turnId` 的 UTF-8 原始字节，不存在时为 `NULL`。

每次 `ManagedModelDiagnosticProjection.projectModelStatistics(...)` 在 Session head 围栏内提交统计快照时，始终更新 O(1) 覆盖单行的 `statistics.version = 2` 聚合快照；仅当 `qwen.managed-agent.diagnostics.persist-model-attempts` 开启时（标准服务端部署默认 `false`，`managed-local` 默认 `true`），再由 `ManagedModelAttemptProjection` 将 `statistics.recent[]` 中尚未落盘的 `executionId` 投影写入 `hosted_model_attempts`：

1. 先用单条 `SELECT record_id FROM ma_session_record WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ? AND domain = 'hosted_model_attempts' AND record_id IN (...)` 批量查重。
2. 对缺失的 `executionId`，将规范不可变 JSON 写入 `ma_resource`（正常插入成功路径跳过回读，仅在 `DuplicateKeyException` 分支回读校验摘要），随后使用 `batchUpdate` 批量插入 `ma_session_record` 与 `ma_resource_ref`（`owner_kind = 'SESSION_RECORD'`），不执行多余的 `DELETE FROM ma_resource_ref`。
3. 实施单会话 **1,000** 条滚动保留上限（`DEFAULT_MAX_ATTEMPTS_PER_SESSION = 1,000`）：常规会话未超限时零额外 `COUNT(*)` 查询；当 `totals.requests.total` 超过上限时，在同一提交事务内按最旧顺序批量淘汰超出的 `hosted_model_attempts` 记录、对应 `SESSION_RECORD` 引用以及不再被引用的 `managed-model-attempt-projection` 资源。
4. 同时兼容 `statistics.version = 1`（从 `models[]` 回填模型名，未知 token/turn 字段置 `null`）与 `statistics.version = 2`（完整保存 21 个字段）。由于 `recent[]` 跨提交滑动且写入按 `executionId` 幂等，重试或重启不会漏记或重复落盘。

### 4.2 向后兼容的 `statistics.version = 2` 契约

沿用现有 3 种资源类型（`managed-hosted-model-usage-v2`、`managed-hook-model-usage-v2`、`managed-session-model-stats`），恢复、保留期与归档白名单无需改动。

- `statistics.version = 1` 维持原有封闭键集校验（5 个 `timing` 键、12 个 `sample` 键），既有 `managed-model-statistics-v1.fixtures.json` 保持原样全部通过。
- `statistics.version = 2` 扩展两个封闭对象：
  - **`timing`（8 个键）：** 新增 `totalTimedGenerationMs`、`totalOutputSpeedTokens`、`totalOutputSpeedDurationMs`，计算口径与 `packages/core/src/telemetry/uiTelemetry.ts` 保持一致：
    - `ttftMs` 存在时累加 `ttftCount` 与 `totalTtftMs`；
    - `ttftMs` 与 `generationMs` 同时存在时将 `generationMs` 计入 `totalTimedGenerationMs`；若计费输出 `output > 0`，则分别累加 `output` 至 `totalOutputSpeedTokens`、`ttftMs + generationMs` 至 `totalOutputSpeedDurationMs`。
  - **`recent[]` 样本（21 个键）：** 保留全部 12 个 v1 字段，新增 `startedAt`（非负安全整数）、`model`（可空字符串，<= 128 UTF-8 字节）、`turnId`（可空字符串，<= 512 字节）、`attemptId`（可空字符串，<= 512 字节）、`firstVisibleOffsetMs`（可空计数器）、`inputTokens`、`cachedTokens`、`thoughtsTokens`、`totalTokens`（均可空计数器）。
- **单调升级：** `ManagedSessionDiagnostics` 恢复历史 v1 快照后，在记录新观测或发布前自动在内存中升级为 v2（3 个新速率累加器优先由保留的 v1 样本重建，否则由 v1 累计结转，两者都没有时初始化为 `0`，旧样本补齐默认值）。Java 侧强制 `statistics.version >= previous.version`（允许 v1 -> v2，拒绝 v2 -> v1 降级）并校验所有共有累计字段单调不减。
- **子树汇总（`ManagedSessionUsageRollup`）：** 仅当汇总树内所有已观测快照均为 `version = 2` 时，汇总结果才输出 `version = 2` 与累加后的 3 个新速率字段；若混有 v1 子会话则剥离 v2 专属字段并输出 `version = 1`，避免输出速度分母被低估。
- **所有读面上的回合标识都是公开 Turn id。** 观测落盘时记录的是 Harness prompt id（`ma_turn.prompt_id`），因为这是 Harness 唯一知道的回合标识。读侧在任何数据离开服务之前经 `ma_turn` 翻译：`context.turnId`、`recentSamples`、`recentFailures`、`statistics.recent[]` 与分页结果都携带公开 Turn id（与 transcript、Tasks、Turn 准入所用一致）；不属于该 Session 公开 Turn 的 prompt（例如 wake-reconcile prompt）读作 `null`（`context.turnId` 不可为空，此时保留已存的 id）；`turn_id` 过滤参数接收公开 id，未知 id 返回空页。子树汇总会将 `turnId`/`attemptId` 置空，因为这些标识只在各自 Session 内才有意义。
- **Core 观测透传：**
  - `ModelInvocationObservation` 增加可选 `startedAt?: number` 与 `firstVisibleOffsetMs?: number`，由 `LoggingContentGenerator` 写入（`firstVisibleAt - startTime`）。
  - `ManagedSessionDiagnostics.run(source, operation, scope)` 与 `ManagedHookActivationController` 通过异步上下文/attempt 作用域为每次观测打上 `turnId` 与 `attemptId`。

### 4.3 查询接口与 OpenAPI 契约

#### 新增分页端点：逐请求模型观测

- **Public 路由：** `GET /v1/agents/sessions/{sessionId}/model-attempts`（`turn_id`、`source`、`cursor`、`limit`）
- **Web Shell 路由：** `POST /api/agent/web-shell/v1/session-model-attempts/query`（`{ sessionId, turnId?, source?, cursor?, limit? }`）
- **权限与缓存：** `RuleClass.READER_ACTOR`（`Capability.SESSION_MODEL_ATTEMPTS`），任何数据库读取前必须先过 `sessions.requireReadableSession(tenantId, actorId, sessionId)`；响应带 `Cache-Control: private, no-store`。
- **边界与游标：** `limit` 范围 `[1, 200]`（默认 `50`）；`source` 允许 `main | hook | compression`；`turnId` 最长 128 字符；游标采用 Base64URL 编码，以 SHA-256 subject 摘要绑定 `(tenantId, actorId, sessionId, turnId, source)` 及快照上界 `upperSequence`、`lastAt`、`lastExecutionId`（与 `ManagedSessionActivityService` 同构）。单页强制 1 MiB 字节预算与 512 行扫描上限，触顶返回 `partial` 与 `page_budget_exhausted`。

- **部署开关与能力门控：** `qwen.managed-agent.diagnostics.persist-model-attempts`（环境变量 `QWEN_MANAGED_AGENT_DIAGNOSTICS_PERSIST_MODEL_ATTEMPTS`）在标准多租户服务端默认 `false`，在 `managed-local` 默认 `true`。`WebShellSessionCapabilities.modelAttempts` 仅在开关开启、会话可见且已绑定 Workspace 时返回 `true`，否则省略。开关关闭时 `session-model-attempts/query` 直接返回 `availability: "unsupported"` 且零查库，Web Shell 同步跳过 `listModelAttempts` 与 `includeHistory=true` 请求。

#### `GET /v1/agents/sessions/{sessionId}/stats` 与 `POST /api/agent/web-shell/v1/session-stats/query` 增量字段

`GET /v1/agents/sessions/{sessionId}/stats` 新增 `include_history` 查询参数（布尔，默认 `false`），`POST /api/agent/web-shell/v1/session-stats/query`（`WebShellModelStatsRequest`）新增可选 `includeHistory`（布尔，默认 `false`）。高频轻量调用方（`ComposerUsageStats`、`ManagedInvocationTree`、诊断弹窗、Trajectory）不传 `includeHistory`，仅获取 O(1) `statistics` 快照与 `promptCount` 而不触发 500 条明细回溯；仅 `ManagedUsageTab` 在 `capabilities.modelAttempts === true` 时按需传 `includeHistory: true` 获取以下增量历史字段（开关关闭时服务端同样直接跳过）：

- `promptCount`：权威用户回合数（`COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?`）。
- `recentSamples`：最多 **200** 条最新持久化模型观测（按时间正序），从 `hosted_model_attempts` 读取（附带 `recentSamplesTruncated: boolean`）。
- `recentFailures`：独立保留最多 **50** 条最新失败观测（`outcome != 'success'`，按时间正序），含 `executionId`、`at`、`source`、`model`、`modelKey`、`turnId`、`outcome`、`failureKind`、`statusCode`、`kind`（如 `http_429`、`timeout`、`transport`、`other`）。
- `failuresByKind`：在有界观测窗口内统计的细分失败类别计数映射。
- `usageHistory`：`{ truncated, minutes[], turns[] }`，基于最多 **500** 条最新观测、最新 `ma_turn` 行（走 `idx_ma_turn_session_created` 索引）以及已结算的 `history_maintenance` 压缩记录计算：
  - `minutes[]`（最多 60 个分钟桶，按时间正序）：`startMs`、`requests`、`errors`、`durationMs`、`cacheInput`、`cached`、`contextTokens`、`retry`、`compression`、`modelChange`。
  - `turns[]`（按时间正序）：`turnId`、`startMs`、`requests`、`errors`、`slowestMs`。

### 4.4 Web Shell 前端接线（切片 P0-2）

- **Provider 与 Client（`java-managed-agent-client.ts`、`managed-agent-provider.ts`、`java-managed-agent-provider.ts`）：** 暴露 `diagnostics.listModelAttempts(sessionId, { clientId, turnId?, source?, cursor?, limit?, signal? })`，对接 `POST /api/agent/web-shell/v1/session-model-attempts/query`，并由 `requireDiagnosticSnapshot` 强制校验 `schemaVersion === 1` 与 `sessionId` 一致。
- **Usage & Time 与 Composer（`managed-usage-stats.ts`）：**
  - 直接消费 v2 全口径输出速度累加器（`totalTimedGenerationMs`、`totalOutputSpeedTokens`、`totalOutputSpeedDurationMs`），长会话样本截断时也不再退回 `legacySpeed`；仅对历史 v1 快照回退原有启发式推算。
  - 将权威 `stats.promptCount` 透传到 `ComposerUsageStats` 与 `TokenUsagePanel`。
  - 优先采用 `stats.recentSamples`（≤200 条）与 `stats.recentSamplesTruncated`，替代 20 条的 `statistics.recent` 窗口。
  - 消费独立的 `stats.recentFailures`（≤50 条），并在细粒度窗口覆盖该模型桶全部 HTTP 失败时，将粗 `http` 桶细化为精确状态码（如 `429`、`503`），不丢弃窗口外累计总数。
  - 将 `stats.usageHistory` 映射到 `SessionUsagePanelSnapshot.usageHistory`，驱动 `UsageHistory` 渲染分钟表与回合表。
- **Trajectory P4（`managed-trajectory-stats.ts`、`managed-trajectory.ts`）：**
  - 并发分页拉取 `diagnostics.listModelAttempts`（`source: 'main'`、`limit: 200`，最多 5 页 = 1,000 条请求）；若老后端未暴露该接口或无投影记录，自动降级至 `stats.recentSamples` / `statistics.recent`。
  - 为每条主对话请求发射带 `startedAt`、`model`、`ttftMs`、`firstVisibleOffsetMs`、`promptId: turnId` 的计时帧及配套 `_meta.usage` 帧（单侧缺失时带精确 `usageMissing` 标记，不伪造 `0`），优先按 `turnId` 锚定到所属 Turn 再按时间戳定位，完整解锁 Trajectory P4 的 Token 趋势、Context 增长曲线、`mostTokens` 与 `growth` 突增洞察。

## 5. 约束与风险

- **起始于 v1 的会话：** 恢复的 v1 快照升级时，若某个桶的全部请求仍作为样本保留（合计最多 20 条），其 3 个输出速度累加器由这些样本精确重建，与逐条记录时的结果一致。样本窗口已装不下的桶，则结转 v1 的生成窗口累计（生成窗口不少于 100 ms 的请求）：生成时间始终结转，输出速度累计仅在这些请求有输出时结转，并给每个这类请求记上该桶的平均首 token 时间（每个有 TTFT 的请求都有生成窗口时精确，否则为估算，因为 v1 从未累计短回复或缺少输出用量的成功请求）。样本与累计都没有的桶从 `0` 起算。其余计数器保留完整历史。
- **`JdbcManagedExtensionRecordStore` 行数棘轮：** 当前在 `class-size-ratchet.properties` 中钉死为 `2142 / 2142` 行。所有新增持久层代码必须落在独立小类（`ManagedModelAttemptProjection`、`JdbcManagedModelAttemptStore`）中，不得增加 `JdbcManagedExtensionRecordStore` 行数。
- **快照体积上限：** `statistics` 仍受 40 KiB、`envelope` 仍受 64 KiB 上限约束。20 条 v2 样本约增加 7 KiB；若触及上限，`boundManagedModelStatistics` 仍优先裁剪最早的 `recent` 样本，而已提交的观测已永久留存在 `hosted_model_attempts` 中。
- **历史未投影会话：** P0-1 之前产生的会话在下次提交统计前在 `hosted_model_attempts` 中尚无记录。`session-model-attempts/query` 返回 `availability: "not_recorded"`（未绑定工作区会话为 `"unsupported"`）与空 `items[]`，`session-stats/query` 优雅降级且不伪造缺失 token。
- **查询上界控制：** `session-stats/query` 回溯观测固定上限 500 条（超出即置 `usageHistory.truncated = true`），保证 H2 与 MySQL 下单次查询延迟和内存有界。

## 6. 验证计划与验收标准

1. **Core 单测与共享夹具：**
   - `model-observation.test.ts` 验证 `startedAt` 与 `firstVisibleOffsetMs`。
   - `managed-model-statistics.test.ts` 与 `managed-session-diagnostics.test.ts` 验证既有 `managed-model-statistics-v1.fixtures.json`（零改动通过）与新增 `managed-model-statistics-v2.fixtures.json`、v1 -> v2 升级、与 `uiTelemetry.ts` 一致的输出速度累加公式以及 `turnId`/`attemptId` 透传。
2. **Java 验证：**
   - `ManagedModelDiagnosticsTest` 校验 v1 与 v2 两套共享夹具。
   - `ManagedModelAttemptProjectionTest` 验证幂等投影、批量去重、分块批量资源读取、v1 -> v2 升级（含 v1 模型名解析）、v2 -> v1 拒绝、超过 20 条观测完整保留并分页、`turnId`/`source` 过滤以及 keyset 分页压缩时间戳扫描；`ManagedModelHistoryAggregatorTest` 直接验证截断上限、失败类型分类、回合合并与分钟标记。
   - `ManagedSessionDiagnosticsServiceTest` 使用 `OpenApiContract` 校验 `ManagedDiagnosticStats` 与 `ManagedDiagnosticModelAttemptsPage`，覆盖先鉴权后读库、`promptCount`、`recentSamples`、`recentFailures`、`failuresByKind` 与 `usageHistory`。
   - `SurfaceRegistryGateTest`、`SurfaceAdmissionAcceptanceTest`、`OpenApiContractTest`、`ModuleArchitectureTest`、`ClassSizeRatchetTest` 及双 Checkstyle（`checkstyle:check`、`checkstyle:check@runtime-broker-checkstyle`）全部通过。
   - 在真实 MySQL（`READ-COMMITTED`）上验证 `hosted_model_attempts` 分页与 `ma_turn` 索引查询。
3. **Web Shell 契约生成：**
   - 运行 `npm run generate:managed-agent-api --workspace=@qwen-code/web-shell` 重新生成类型定义并通过 `managed-agent-api.test.ts`。
   - `npm run build && npm run typecheck` 全绿。
