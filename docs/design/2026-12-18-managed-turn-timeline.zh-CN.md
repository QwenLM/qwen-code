# Managed Agent Turn 时间线与粗粒度平台等待摘要

[English](2026-12-18-managed-turn-timeline.md) | [简体中文](2026-12-18-managed-turn-timeline.zh-CN.md)

- **状态**：已实现（S4 切片——独立后端服务/控制器与 Web Shell 客户端/投影模块；已在同一 PR 中完成父端集成）
- **日期**：2026-12-18

## 问题背景

Managed Agent 会话目前已提供聚合的 token/耗时统计（`ManagedSessionDiagnosticsService`）、活动计数（`ManagedSessionActivityService`）以及子任务追踪记录（`ManagedAgentTraceService`），但尚缺少面向终端用户的统一执行时间线（`executionSpans`）和粗粒度每轮墙钟/平台等待摘要，无法直接供给 Web Shell 的共享 `UsageTimeline` 组件渲染。

缺少该数据与投影层会带来两个问题：

1. Managed 会话无法在 `TokenUsagePanel` 中复用 `UsageTimeline`，用户无法直观区分模型执行、子 Agent/工作流、审批等待与首响前的准备/排队等待。
2. 若在缺乏精确时间戳时草率拼接区间，可能伪造工具执行位置、把被截断的旧模型调用误判为平台等待，或向终端用户泄露内部微服务/RPC 术语。

## 目标

1. **零 DDL 的只读后端聚合**：新增 `ManagedTurnTimelineService`（`control-plane`）与 `ManagedTurnTimelineController`（`server`），完全基于已持久化的会话记录合成时间线与每轮摘要。
2. **仅暴露用户可理解的语义**：仅输出面向用户的粗粒度分类（`model_call`、`model_hook`、`model_compression`、`tool_call`、`child_agent`、`workflow`、`approval_wait`、`setup_or_queue`），绝不泄露内部基础设施组件名。
3. **严格诚实与 fail-closed 边界**：
   - 在读取任何存储之前先执行 `ManagedAgentService.requireReadableSession(tenantId, actorId, sessionId)` 鉴权。
   - 缺失准确起止时间戳时不伪造区间，无法准确计算的汇总字段返回 `null` 而非 `0`。
   - 数据源缺失时间戳或发生截断时，显式写入 `coverageReasons` 并将 `availability` 设为 `"partial"`。
4. **独立 Web Shell 客户端与纯函数投影**：提供带严格 `schemaVersion === 1` 与 `sessionId` 身份校验的只读查询模块，以及与 `UsageTimeline.tsx` 校验规则 100% 对齐、零 `daemon/**` 依赖的纯函数投影模块。

## 范围边界

- **本切片范围内（S4）**：
  - `ManagedTurnTimelineService` 与 `ManagedTurnTimelineController`（暴露 `POST /api/agent/web-shell/v1/session-turn-timeline/query` 与 `GET /v1/agents/sessions/{sessionId}/turn-timeline`，响应头带 `Cache-Control: no-store, private`）。
  - Web Shell 独立文件：`managed-usage-timeline-types.ts`、`managed-usage-timeline-client.ts`、`managed-usage-timeline.ts` 及其单元测试。
  - Java 单元测试（`ManagedTurnTimelineServiceTest`）、Spring Boot + H2 MockMvc 集成测试（`ManagedTurnTimelineControllerTest`）、`ModuleArchitectureTest`、双套 Checkstyle 与 SpotBugs。
- **无需数据库 DDL 变更**：
  - 时间线完全基于既有持久化记录合成，不涉及 `V1__managed_schema.sql` 或任何 Flyway 迁移修改。
- **在同一 PR 中由父端集成完成（位于独立 S4 切片之外）**：
  - 共享契约文件更新（`managed-agent-public-api.openapi.json`、`ApiModels.java`、`SurfaceRegistry.java`、`capability-parity/managed-surface.txt`）。
  - `ManagedUsageTab.tsx`、`TokenUsagePanel.tsx` 与国际化文案表的界面接线。

## 已持久化数据源与诚实性规则

| 区间 / 摘要                                                                       | 已持久化数据源                                                                                                    | 有界上限                            | 产出与诚实性规则                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Turn 边界                                                                         | `SessionQueryStore.listTurns`（`ma_turn`）                                                                        | `20` 轮                             | 保留合法非负时间戳（`<= 8.64e15`）。仅当 `completedAt >= createdAt` 时计算 `wallMs = completedAt - createdAt`，否则为 `null`。当 `hasMore` 为真时记录 `turns_truncated`。                                                                                                                                                                                                                                                   |
| 模型区间（`kind: "model"`）                                                       | `ManagedExtensionRecordStore.findModelDiagnostics`（`recent` + `models`）                                         | 已持久化 `recent` 上限（`20`）      | 仅在 `at > 0` 且 `durationMs > 0` 时产出（`startMs = max(0, at - durationMs)`，`endMs = at`）。将 `modelKey` 映射为脱敏模型显示名，绝不暴露 64 位十六进制哈希。异常、影响时间的模型 `coverage.gaps`（不含仅影响 token 计数的 `missing_usage`）或截断记录 `model_samples_truncated` 与 `model_timestamps_incomplete`。                                                                                                       |
| 工具区间（`kind: "tool"`）                                                        | `ManagedExtensionRecordStore.findActivityStatistics` + `listActivity`                                             | `50` 条                             | 仅在记录包含明确的 `executionStartedAt`/`startedAt` 与 `executionCompletedAt`/`completedAt` 且 `startMs < endMs` 时产出。当前持久化工具事实仅记录 `requestedAt` 与 `measurements.executionDurationMs`，缺乏准确执行起止点，故诚实跳过并标注 `coverageReasons += "tool_timestamps_unavailable"`。                                                                                                                            |
| 子 Agent / 工作流区间（`kind: "agent"`）                                          | `ManagedExtensionRecordStore.listChildRuns`（`domain = 'child_run'`，`task_kind IN ('child_agent', 'workflow')`） | `50` 个任务                         | 仅在 `startedAt` 与 `settledAt` 均存在且 `settledAt > startedAt` 时产出，省略 `label` 由前端按语言本地化。未完成或不完整任务诚实跳过并标注 `agent_timestamps_incomplete`；`hasMore` 时记录 `agent_tasks_truncated`。                                                                                                                                                                                                        |
| 审批等待区间（`kind: "wait"`，`category: "approval_wait"`）                       | `EventProjectionStore.findTranscriptEvents`（`action.updated`）+ 可选 `ManagedActionStore.find` / `publicTurnId`  | `500` 条事件，`30` 次动作元信息查询 | 将 `"requested"` 与终态 `"decided"`、`"expired"` 或 `"cancelled"` 配对，满足 `resolvedAt > requestedAt` 时产出。未闭合审批绝不用当前时钟伪造结束时间，而是记录 `approval_wait_in_progress` 并将该 Turn 的 `approvalWaitMs` 保持为 `null`。历史截断或孤立终态记录 `approval_events_truncated` / `approval_timestamps_incomplete` 并同样保持 `approvalWaitMs` 为 `null`。                                                     |
| 准备 / 排队等待（`kind: "wait"`，`category: "setup_or_queue"`，`inferred: true`） | 由 `turn.createdAt` 到该 Turn 首个观测到的工作/等待起点推导                                                       | 每轮                                | 当 `firstWorkStartMs - turn.createdAt >= 50 ms` 且该 Turn 未受 `model_samples_truncated` 淘汰、整会话缺少模型统计（`statistics == null` 且存在缺口）或未归属重叠工作区间（`spans_unattributed`）影响时产出。`legacy_history` 等会话级粘性缺口仍在 `coverageReasons` 中标为 `availability = "partial"` 而不永久清空后续干净 Turn；当 `coverageReasons` 非空时，`workMs` 为已观测工作区间下界，`setupWaitMs` 为平台等待上界。 |

## API 契约（`schemaVersion: 1`）

### 路由端点

- `POST /api/agent/web-shell/v1/session-turn-timeline/query`（请求体复用 `WebShellSessionRequest { "sessionId": "<id>" }`）
- `GET /v1/agents/sessions/{sessionId}/turn-timeline`

两条路由均要求租户与调用方身份认证，统一走 `sessions.requireReadableSession(tenantId, actorId, sessionId)` 鉴权，并携带 `Cache-Control: no-store, private` 响应头。

### 响应结构

```json
{
  "schemaVersion": 1,
  "sessionId": "sess_...",
  "availability": "available | partial | not_recorded",
  "coverageReasons": ["..."],
  "truncated": false,
  "spans": [
    {
      "id": "wait:setup:turn_1",
      "kind": "wait",
      "category": "setup_or_queue",
      "turnId": "turn_1",
      "startMs": 10000,
      "endMs": 10500,
      "inferred": true
    }
  ],
  "turns": [
    {
      "turnId": "turn_1",
      "status": "COMPLETED",
      "createdAt": 10000,
      "completedAt": 20000,
      "wallMs": 10000,
      "setupWaitMs": 500,
      "approvalWaitMs": 1500,
      "workMs": 5000
    }
  ]
}
```

### 不变量约束

1. `spans` 严格有界，上限 `200` 条；超限时保留最新的 `200` 条，置 `truncated: true` 并记录 `"spans_truncated"`。
2. 每条产出的 span 均满足 `0 <= startMs < endMs <= 8_640_000_000_000_000`、`id` 唯一、省略为 `null` 的可选字段（`category`、`label`、`agentId`、`turnId`），并按 `(startMs, endMs, id)` 升序排列。
3. `turns` 上限 `20` 条，按 `(createdAt, turnId)` 升序排列。同一 Turn 内重叠的工作区间或审批等待区间先裁剪至 `[turn.createdAt, turn.completedAt]` 再按并集求和，避免并发区间重复计数。
4. `spans` 与 `turns` 均为空时 `availability` 为 `"not_recorded"`；有数据且 `coverageReasons` 为空且 `truncated === false` 时为 `"available"`；其余情况为 `"partial"`。

## Web Shell 客户端与投影设计

1. **`managed-usage-timeline-types.ts`**：定义 `ManagedTurnTimelineSnapshot`、`ManagedTurnTimelineSpan`、`ManagedTurnTimelineTurnSummary`、`ManagedUsageTimelineProjection` 与 `ManagedUsageTimelineLabels`。
2. **`managed-usage-timeline-client.ts`**：
   - 通过 `validateManagedTurnTimelineSnapshot`（由 `JavaManagedAgentProvider.getTurnTimeline` 调用）严格校验 `schemaVersion === 1`、`sessionId === expectedSessionId`、`availability` 枚举与数组/布尔字段类型，不匹配时抛出 `ManagedTurnTimelineIdentityError`，防止跨会话数据串扰。
3. **`managed-usage-timeline.ts`**：
   - 纯函数 `projectManagedTurnTimeline(snapshot, labels?)` 与 `UsageTimeline.tsx` 的 `recorded()` 过滤规则 100% 对齐（非空唯一 `id`、合法 `kind`、安全整数且 `0 <= startMs < endMs <= 8.64e15`、剥离控制字符、由调用方传入本地化分类标签以避免在 `I18nProvider` 边界外直接调用 `t()`）。
   - 提供 `mergeManagedTimelineIntoPanelSnapshot(base, timeline, labels?)`（含严格 `schemaVersion === 1` 与 `sessionId` 匹配守卫），便于 `ManagedUsageTab` 以极少量代码完成接入。

## 约束与风险

- **路由注册表与 OpenAPI 同步**：新增 `@RestController` 路由在父会话集成时需同步登记到 `SurfaceRegistry`、`capability-parity/managed-surface.txt` 与 `managed-agent-public-api.openapi.json`，以保持 `SurfaceRegistryGateTest` 与 `ManagedAgentApiContractTest` 通过。
- **工具时间戳覆盖度**：在工具活动持久化层补齐精确执行起止时间戳之前，工具区间会诚实省略并通过 `tool_timestamps_unavailable` 披露。
- **事件窗口深度**：`MAX_EVENT_SCAN = 500` 保证了长会话的单次查询有界开销；事件极密集的会话可能对较老的 Turn 标注 `approval_events_truncated`。

## 验证计划与验收标准

1. Java 单元测试（`ManagedTurnTimelineServiceTest`）覆盖：鉴权先于存储读取、空会话 `not_recorded`、完整区间合成与零内部词泄露、无准确起止时间戳的工具活动诚实跳过、`samplesTruncated` 下的 `setup_or_queue` 守卫、未闭合审批不造结束时间、以及 `MAX_SPANS = 200` 上限截断。
2. Java Spring Boot + H2 MockMvc 集成测试（`ManagedTurnTimelineControllerTest`）覆盖：两条 HTTP 路由一致响应、`Cache-Control: no-store, private`、跨租户/异调用方 `404` 以及空白 `sessionId` 返回 `400`。
3. `ModuleArchitectureTest`、双套 Checkstyle（`checkstyle:check` 与 `checkstyle:check@runtime-broker-checkstyle`）以及 SpotBugs 均 0 违规通过。
4. Web Shell 单元测试（`managed-usage-timeline-client.test.ts`、`managed-usage-timeline.test.ts`）覆盖客户端身份校验、纯函数投影不变量及真实 `UsageTimeline` 组件渲染；Oxlint、ESLint、Prettier 与 `packages/web-shell` TypeScript typecheck 均 0 错误通过。
