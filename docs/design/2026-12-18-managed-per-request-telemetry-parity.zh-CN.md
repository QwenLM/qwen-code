# Managed Agent 模型遥测对齐（v2 全口径输出速度与权威回合数）

[English](2026-12-18-managed-per-request-telemetry-parity.md) | [简体中文](2026-12-18-managed-per-request-telemetry-parity.zh-CN.md)

- **状态：** 已实现（拆分方案 PR 1 / 2 已于 #21300 合入；PR 2 的 OTel 逐请求收口见 [2026-12-22-managed-otel-per-request-telemetry.zh-CN.md](2026-12-22-managed-otel-per-request-telemetry.zh-CN.md)）
- **日期：** 2026-12-18（2026-12-21 按架构评审收口更新）
- **影响范围：** `packages/core`（`managed-model-statistics`）、`packages/managed-agent-server`（`contracts`、`persistence`、`control-plane`）、`packages/web-shell`（`managed-usage-stats`）

## 1. 背景与架构拆分决策

Managed Web Shell 的输入框用量栏（Composer Usage）和用量与耗时面板（Usage & Time）在两项云端多租户与本地 `managed-local` 共同受益的会话级指标上需要与本地 Daemon 对齐：

1. **全口径有效输出速度（`tokens / (ttftMs + generationMs)`）：** 在 `statistics.version = 1` 中，桶级 `timing` 仅记录 `ttftCount`、`totalTtftMs`、`generationCount`、`totalGenerationMs`、`throughputOutputTokens`（且后三项仅计入 `generationMs >= 100 ms` 的请求）。一旦会话请求数超过 `recent[]` 的 20 条窗口，或混有 `<100 ms` 短回复，Web Shell 无法算出与 Daemon 同口径的有效输出速度，只能退回旧版纯生成速度。
2. **权威用户回合数（`promptCount`）：** `managed-usage-stats.ts` 此前硬编码 `promptCount: 0`，因为 `session-stats/query` 未返回会话在 `ma_turn` 中的回合计数。

### 为何将逐请求明细与 Trajectory P4 拆入后续 OTel PR

结合 PR #21300 评审结论，为避免向核心业务库引入 O(N) 写放大、500 条回溯读放大、跨语言双写聚合逻辑或难以回收的 OpenAPI 契约债，本工作拆为两个清晰 PR：

- **PR 1（本 PR —— O(1) 核心库开销，云端与本地默认全开）：**
  - 将既有 O(1) 覆盖单行的 `hosted_session_statistics` 快照从 `version: 1` 升级为 `version: 2`，仅在桶级 `timing` 中新增 3 个累加器（`totalTimedGenerationMs`、`totalOutputSpeedTokens`、`totalOutputSpeedDurationMs`），保持 `recent[]` 原有 12 键与 40 KiB 快照上限不变。
  - 复用既有 `ManagedExtensionRecordStore`（委托给 `ManagedModelDiagnosticProjection`），通过单条命中 `idx_ma_turn_session_created` 的索引查询 `SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?` 在 `session-stats/query` 返回权威 `promptCount`。
  - 修复 `JdbcManagedExtensionRecordStore` 使 `schemaVersion >= 2` 的 `history_maintenance`（含手动压缩 v3）附带的 `modelStatsRef` 照常更新 O(1) `latest` 统计快照。
  - 更新 Web Shell `managed-usage-stats.ts` 消费 v2 全口径速度累加器与 `promptCount`，服务 Composer 与 Usage & Time 面板。
- **PR 2（计划中的后续轻量 PR —— 基于 OTel 统一收口逐请求观测）：**
  - 在现有 `qwen-code.llm_request` OTel Span 上补齐少量缺失属性（`generation_ms`、`first_visible_offset_ms`、`execution_id`、`source`），统一复用 `gen-ai-usage.ts` 采集口径。
  - 在 `managed-local` 下增加按 `session.id` 分片的轻量本地 OTel Exporter（零侵入 `ma_session_record` / `ma_resource` / `ma_resource_ref`）。
  - 将 `uiTelemetry.ts` / `usage-history.ts` 的分钟表、回合表、失败分类与有效速度聚合抽成无状态 TS 纯函数，供 Daemon、`managed-local` 与未来云端 OTel/SLS 读面共用，统一承载 Trajectory P4 与 `UsageHistory`。

## 2. 统计快照契约（`version: 1 -> 2`）

`statistics.version = 2` 中每个 `ManagedModelMetricBucket.timing` 对象包含 8 个非负安全整数键（5 个 v1 原有键 + 3 个 v2 增量累加器）：

| 字段                         | 语义（与 `uiTelemetry.ts` 同口径）                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `totalTimedGenerationMs`     | 所有同时记录了 `ttftMs` 与 `generationMs` 的请求的 `generationMs` 之和（包含 `<100 ms` 短回复）。 |
| `totalOutputSpeedTokens`     | 上述请求中有效计费输出 token（`> 0`）之和。                                                       |
| `totalOutputSpeedDurationMs` | 上述请求中 `ttftMs + generationMs` 之和。                                                         |

- `recent[]` 维持原 v1 12 键结构（最多 20 条）与 40 KiB 快照字节上限不变。
- `ManagedModelDiagnostics.requireStatistics` 同时接受 `version: 1`（5 键 `timing`）与 `version: 2`（8 键 `timing`），严格拒绝版本与字段混用或未知版本。
- `ManagedModelDiagnosticProjection` 强制版本号单调不降（`statistics.version >= previous.version`），允许 `1 -> 2` 升级并拒绝 `2 -> 1` 降级。
- `ManagedSessionUsageRollup` 在子树内所有已观测会话均为 v2 时汇总 3 个 v2 计时累加器并输出 `version: 2`；当子树混含 v1 会话时剥离 3 个 v2 计时键并降级为 `version: 1`。

### v1 -> v2 单调升级规则

当 `recordManagedModelObservation` 或 `upgradeManagedModelStatisticsToV2` 升级恢复的 v1 快照时：

1. **桶内请求全部仍在 `recent[]` 窗口内（`samples.length === bucket.requests.total`）：** 直接按保留样本精确重建 3 个 v2 速度累加器。
2. **桶内请求已超出 `recent[]` 窗口（`samples.length < bucket.requests.total`）：** 只要 `generationCount > 0` 即把 `totalGenerationMs` 结转进 `totalTimedGenerationMs`；仅当 `throughputOutputTokens > 0` 时结转 `totalOutputSpeedTokens = throughputOutputTokens`、`totalOutputSpeedDurationMs = totalGenerationMs + Math.round(generationCount * averageTtftMs)`（全部计时请求均有生成窗口时精确，混含短回复时为估算）。零输出桶保持 `totalOutputSpeedTokens = 0`、`totalOutputSpeedDurationMs = 0`，同时保留 `totalTimedGenerationMs`。

## 3. 公开契约与 Web Shell 消费

- **OpenAPI（`managed-agent-public-api.openapi.json`）：**
  - `ManagedModelStatisticsSnapshot.version`：`enum: [1, 2]`。
  - `ManagedModelStatisticsBucket.timing`：新增可选非负整数 `totalTimedGenerationMs`、`totalOutputSpeedTokens`、`totalOutputSpeedDurationMs`。
  - `ManagedDiagnosticStats`：新增可选非负整数 `promptCount`（本会话在 `ma_turn` 中的权威回合数）。
  - 零新增端点、零新请求 schema、零数据库迁移、无需额外开关。
- **Web Shell（`managed-usage-stats.ts`）：**
  - `bucketOutputSpeedWindow` 优先直接读取 v2 的 `totalOutputSpeedTokens` / `totalOutputSpeedDurationMs`（即使 `samplesTruncated: true` 也不再退化），对旧版 v1 快照保留既有启发式回退。
  - `bucketGenerationMetrics` 将 `totalTimedGenerationMs` 透传为 `totalTimedGenerationDurationMs`。
  - `managedDiagnosticStatsToUsageSnapshot` 与 `managedDiagnosticStatsToPanelSnapshot` 透传校验后的 `stats.promptCount`（含零请求与无已知用量信封）。

## 4. 验证与验收标准

- 共享 v1 与 v2 JSON 契约夹具（`managed-model-statistics-v{1,2}.fixtures.json`）在 Core（`managed-model-statistics.test.ts`）与 Java（`ManagedModelDiagnosticsTest`）两端一致通过。
- Core 单元测试覆盖 v2 累加、v1->v2 样本精确重建与超窗结转（含零输出桶）及严格封闭对象校验。
- Java 测试覆盖 v1->v2 单调升级、v2->v1 降级拒绝、`history_maintenance` `schemaVersion: 3` 统计投影、`countSessionTurns` 租户/会话隔离、子树 v2/混合 v1 汇总与 `OpenApiContract` 契约校验。
- Web Shell 单元测试覆盖截断长会话下的 v2 有效输出速度、v1 回退以及 Composer 与 Usage & Time 快照的 `promptCount` 透传。
