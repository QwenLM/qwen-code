# Managed Trajectory 阶段耗时与 Trace 钻取设计（P0 + P1）

> 语言：[English](./2026-12-17-managed-trajectory-phase-timings.md) | 简体中文

- **状态：** **S1–S5 已全部实现** —— 切片 **S1**（P0）、**S2**（Java 后端脱敏阶段耗时模型与 `V7__add_phase_timings.sql`）与 **S3**（`@qwen-code/sdk-protocol`）已合入；**S4**（只读诊断 API + OpenAPI + `capability-parity` + Web Shell Provider/Client）与 **S5**（Web Shell 分段耗时条、`Trace ID` 复制与安全 `buildTraceUrl` 外链钻取及 Playwright E2E）已在本分支栈落地。
- **日期：** 2026-12-17
- **相关设计：**
  - [Managed Agent Trace 阶段耗时设计](./2026-12-14-managed-agent-trace-phase-timings.zh-CN.md)
  - [Web Shell Managed Trajectory 复用设计](./web-shell-managed-trajectory-reuse.zh-CN.md)

## 1. 问题背景

在 Managed Agent 分布式部署中，一次用户 Turn 及其工具调用会跨越多个独立组件：Java 控制面（`HarnessCoordinator`、审批 Parking）、Harness 归属认领与请求通道（`HarnessPoolConnector`、`HarnessRequestChannel`）、Runtime Broker（`RuntimeExecutionDispatcher`、`SharedDispatchWait`）以及远端或沙箱 Worker 运行时。

当前 Web Shell Trajectory 在排查 Managed 慢轮次时存在两处核心可观测性断层：

1. **Trajectory 中的空白耗时无法解释：** Managed Trajectory 目前仅展示模型请求耗时与 Worker 侧 `executionDurationMs`（来自 `managed-tool-measurements/1`），却看不到等待 Harness 认领、Harness 通道排队、Runtime 环境供给、审批 Parking 等待、共享 Runtime 槽位排队、Broker 调度开销以及结果落盘/确认投递所占用的时间。用户只能看到消息与工具块之间漫长的空白间隔，无法定位瓶颈所在组件。
2. **既有 OpenTelemetry 与 Trajectory 割裂：** Java 控制面与 Runtime Broker 已经输出了 OTel Span、Micrometer 直方图，并在 `ma_turn` 和 `ma_tool_execution` 上持久化了 W3C `traceparent`（参见 [Managed Agent Trace 阶段耗时设计](./2026-12-14-managed-agent-trace-phase-timings.zh-CN.md)），但 Trajectory 界面既没有展示脱敏后的阶段耗时拆解，也没有提供经校验的 W3C `traceId` 用于值班排障钻取。

## 2. 架构边界与不变量

全部切片（S1–S5）必须严格遵守以下硬性边界：

1. **历史页与实时 SSE 颗粒度分离：** 阶段耗时拆解随 Trajectory 历史页按需读取，不塞进实时 SSE 增量帧中膨胀热路径。实时流式输出保持既有轻量增量契约；当 Turn 进入流式执行或 Tool 执行落盘后，即可通过只读诊断面查询阶段耗时。
2. **绝不修改测量协议与 Journal 摘要链：**
   - **不修改** `managed-tool-measurements/1`（`ManagedToolMeasurements`）或任何 Worker 测量包契约。
   - **不触碰** `ma_session_journal_tx`、`ma_turn.payload_digest`、`ma_tool_execution.request_digest`、规范 JSON 签名以及乐观锁 `version` / `record_version` 列。
   - `phase_timings_json` 与既有 `traceparent` / `tracestate` 列同级：纯诊断字段，严禁参与任何摘要、Journal 哈希链或幂等校验。幂等重放（命中 `Idempotency-Key` / `ma_request_receipt`）绝不得覆盖首次已记录的值，也不得破坏重放等价性。
3. **冻结 V1 基线与 V7 增量 Flyway 迁移：**
   - `V1__managed_schema.sql` 已被 `ManagedSchema.FROZEN_V1_SHA256` 锁死，严禁原地修改。
   - 表结构变更必须落在增量 Flyway 迁移文件中：`packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V7__add_phase_timings.sql`。
   - 仅为 `ma_turn` 和 `ma_tool_execution` 各新增可空列 `phase_timings_json VARCHAR(1024)`，不设外键，严格兼容 MySQL 8.4 `sql_mode`。
4. **关闭白名单脱敏（零拓扑泄漏）：**
   - 仅允许持久化并返回非负整型毫秒耗时（`>= 0`）与有界非负整型计数（`dispatchAttempts >= 0`）。
   - 严禁持久化或暴露 `instance_id`、`boot_id`、主机名、SSH 路径、Worker URL、工具载荷、凭据、`tracestate`、`spanId` 或异常堆栈。
   - Trace 钻取仅通过 `TraceContext.extractTraceId(String)` 暴露经校验的 32 位小写十六进制 W3C `traceId`；非法或缺失的 `traceparent` 一律返回 `null`。
   - 缺失阶段保持缺席（Java 中为 `null`，JSON 序列化省略），**绝不伪造为 `0`**。
5. **`managed-host` 零 daemon 依赖：** Web Shell Trajectory 与 Managed 诊断客户端完全通过 Managed HTTP/SDK 契约工作，`managed-host` 保持零本地 daemon 依赖。
6. **非阻塞尽力采集：** 写入 `phase_timings_json` 时的任何失败必须捕获并仅记录 debug/warn 日志，绝不得阻塞、拖慢或改变 Turn 与 Tool 的主执行状态机。
7. **模块依赖与类行数棘轮：** `contracts` 与 `runtime-broker` 禁止依赖 Spring 或 SQL；`control-plane` 禁止依赖 SQL；禁止跨模块 split package；严禁调高 `ClassSizeRatchetTest` 上限。

## 3. 端到端切片规划（P0 + P1：S1–S5）

| 切片        | 范围                                                                                                                                       | 主要包 / 模块                                                                                                              | 交付状态         |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| **S1 (P0)** | 在不新增后端持久化的前提下，在 Trajectory 中清晰呈现既有墙钟/请求/Worker `executionDurationMs` 空白耗时                                    | `packages/web-shell`                                                                                                       | 已合入           |
| **S2 (P1)** | Java 脱敏耗时模型、`TraceContext.extractTraceId`、`V7__add_phase_timings.sql`、持久化读写及 Control-Plane / Adapters / Broker 真实采集接线 | `packages/managed-agent-server/{contracts,persistence,adapters,control-plane,runtime-broker,verification}`、`docs/design/` | 已合入           |
| **S3 (P1)** | Turn/Tool 阶段耗时与可选 `traceId` 的共享 TypeScript 协议类型与 Schema                                                                     | `packages/sdk-protocol`、`packages/sdk-typescript`                                                                         | 已合入           |
| **S4 (P1)** | 只读 Managed 诊断 HTTP 接口、OpenAPI 规范、能力对齐声明与 Web Shell Provider/Client 接线                                                   | `packages/managed-agent-server/{contracts,control-plane,server,verification}`、`packages/cli`、`packages/web-shell`        | 基础切片已实现   |
| **S5 (P1)** | Web Shell Trajectory 分段阶段耗时条、展开明细、`Trace ID` 复制与安全 `buildTraceUrl` 外链钻取及 Playwright E2E                             | `packages/web-shell`                                                                                                       | **本切片已落地** |

## 4. 详细契约

### 4.1 P0 基线（S1）

- 利用已有的转录 timing 帧与 `managed-tool-measurements/1` `executionDurationMs`，明确区分实测执行耗时与未归因墙钟空白。
- 建立统一的时间线视觉语法，使 P1 阶段分段可直接平滑叠加而不破坏既有展示。

### 4.2 Java 脱敏模型与持久化（S2 —— 已落地）

#### Schema 迁移（`V7__add_phase_timings.sql`）

```sql
ALTER TABLE ma_turn
    ADD COLUMN phase_timings_json VARCHAR(1024)
        COMMENT 'Trace-only sanitized JSON object of non-negative Turn phase timings; excluded from all digests and idempotency checks.';

ALTER TABLE ma_tool_execution
    ADD COLUMN phase_timings_json VARCHAR(1024)
        COMMENT 'Trace-only sanitized JSON object of non-negative Tool execution phase timings; excluded from all digests and idempotency checks.';
```

`ManagedSchemaContract.COLUMN_PHASE_TIMINGS_JSON`（`"phase_timings_json"`）、`ManagedSchemaContract.PHASE_TIMINGS_JSON_MAX_LENGTH`（`1024`）以及 `ManagedSchemaProjection`（`TURN` 与 `TOOL_EXECUTION`）同步更新至 V7。

#### 脱敏值对象（`com.alibaba.qwen.code.managedagent.contracts.telemetry`）

- **`TurnPhaseTimings`**（`MAX_JSON_BYTES = 1024`，关闭白名单）：
  - `claimWaitMs`（`Long`，可空，`>= 0`）—— 在 `HarnessPoolConnector.awaitClaim` 实测的等待 Harness holder 认领耗时。
  - `harnessQueueWaitMs`（`Long`，可空，`>= 0`）—— 在 `HarnessRequestChannel` 实测的请求通道排队耗时（优先取 `Outcome.queueWaitMillis()`，缺失时使用与 OTel/Micrometer 一致的单调时钟兜底）。
  - `harnessExecutionMs`（`Long`，可空，`>= 0`）—— 在 `HarnessRequestChannel` 实测的 Harness 侧请求执行耗时（优先取 `Outcome.executionMillis()`，已投递且缺失时使用单调时钟兜底）。
  - `environmentProvisionMs`（`Long`，可空，`>= 0`）—— 在 `HarnessCoordinator.prepareRuntime` 实测的 Runtime/工作区预热供给耗时（未发生工作区预热时省略）。
  - `dispatchAttempts`（`Integer`，可空，`>= 0`）—— `HarnessCoordinator` 观测到的单调递增最大派发尝试次数（`claimed.retryCount() + 1`）。
- **`ToolPhaseTimings`**（`MAX_JSON_BYTES = 1024`，关闭白名单）：
  - `approvalWaitMs`（`Long`，可空，`>= 0`）—— 审批动作创建（`ma_session_record.gmt_create`）至审批决议落定（`settled_at`）的实测等待耗时，按 `(tenant_id, session_id, prompt_id = turn_id, functionCallId = tool_call_id)` 严格匹配且仅在 `settled_at >= gmt_create` 时记录；无审批或发生时钟回拨时省略。
  - `runtimeWaitMs`（`Long`，可空，`>= 0`）—— 从 `RuntimeExecutionDispatcher.beginDispatch` 进入（含 `claimDispatch` / `claimValidatedDispatch`、`SharedDispatchWait`、`enterExecuting` 及外部 Shell 通道准备）至开始向 Worker 发起调用的实测等待耗时。
  - `brokerDispatchMs`（`Long`，可空，`>= 0`）—— 实测的纯 Broker 调度/传输/轮询开销：
    - 对带 `managed-tool-measurements/1`（v4 measured）且包含 Worker 侧 `diagnostics.measurements.executionDurationMs` 的调用：取 `max(0, invokeRoundTripMs - workerExecutionMs)`。
    - 对初始派发 RPC 在 settle 之前返回的异步 v3/v4 调用（且无 `executionDurationMs` 可用时）：取初始派发 RPC 的真实往返耗时。
    - 对不带 Worker `executionDurationMs` 的同步旧版 v2 调用：**保持省略（`null`）**，绝不把完整 Worker 执行时长伪造成 Broker 开销。
  - `deliveryMs`（`Long`，可空，`>= 0`）—— `RuntimeExecutionDispatcher` 中调用完成后的结果交付耗时，覆盖外部 Shell 结果搬运、`settleExecution` 与 `acknowledgePersistedTools`（失败或未知执行省略）。
- **`TraceContext.extractTraceId(String rawTraceparent)`**：严格校验 W3C `traceparent` 并仅返回 32 位小写十六进制 `traceId` 或 `null`，永不返回 `tracestate` 或 `spanId`。
- **序列化与严格校验规则：**
  - `toJson()` 省略 `null` 字段，全空时返回 `null`，并校验 UTF-8 字节长度 `<= 1024`。
  - `parse(String)` 启用 `FAIL_ON_TRAILING_TOKENS` 与 `FAIL_ON_READING_DUP_TREE_KEY`，强制校验 UTF-8 字节长度 `<= 1024`、顶层为 JSON 对象、拒绝白名单外任何键、要求数值为 `Long`/`Integer` 范围内的精确非负整数，空串或全空对象返回 `null`。
  - `parseOrNull(String)` 在读取或合并时遇到损坏历史行优雅降级为 `null`，避免阻断主流程。

#### 为 S4 预置的 Repository 读写接口

- **`TurnExecutionStore`**：
  - `mergeTurnPhaseTimings(String tenantId, String sessionId, String turnId, TurnPhaseTimings timings)` —— 不开事务的比较并写入（compare-and-set）合并，仅更新 `ma_turn.phase_timings_json`：一个 Turn 的首次写入只有一条条件 UPDATE；并发写入失败时重读该列再重试（最多三次，尽力而为）。
- **`SessionQueryStore`**（返回 `TurnPhaseDiagnostics(String turnId, String promptId, TurnPhaseTimings phaseTimings, String traceId)`）：
  - `findTurnPhaseDiagnostics(String tenantId, String sessionId, String turnId)`
  - `listTurnPhaseDiagnostics(String tenantId, String sessionId)`
  - `findTurnPhaseDiagnosticsByPromptIds(String tenantId, String sessionId, Collection<String> promptIds)`
- **`ToolExecutionRepository`**（返回 `ToolExecutionPhaseDiagnostics(String executionCallId, String turnId, String toolCallId, ToolPhaseTimings phaseTimings, String traceId)`）：
  - `mergePhaseTimings(String executionCallId, ToolPhaseTimings timings)` —— 事务内行锁合并，仅更新 `ma_tool_execution.phase_timings_json`，并在缺失 `approvalWaitMs` 时按多租户隔离条件尽力回填已落定 `ma_session_record` `ACTION` 行的审批耗时。
  - `mergePhaseTimingsByToolCall(String harnessSessionId, String turnId, String toolCallId, ToolPhaseTimings timings)`
  - `findPhaseDiagnostics(String executionCallId)`
  - `listPhaseDiagnosticsBySession(String harnessSessionId)`
  - `listPhaseDiagnosticsByToolCalls(String harnessSessionId, Collection<String> toolCallIds)`

### 4.3 共享协议契约（S3 —— 已本地实现）

- 在 `packages/sdk-protocol` 中新增向后兼容的可选 TypeScript 类型定义，精确镜像 `ToolPhaseTimings`（`DaemonTranscriptToolPhaseBreakdown`）的 camelCase 字段名以及可选 `traceId?: string`（32 位小写十六进制），并导出严格校验器 `normalizeTranscriptTraceId` 与 `extractToolPhaseBreakdown`。
- 所有阶段字段均保持可选，确保旧版服务端或部分采集场景平滑解码而不伪造 `0`。

### 4.4 只读诊断 API、OpenAPI 与 Web Shell Provider（S4 —— 本切片已落地）

- **配置开关（`qwen.managed-agent.diagnostics.expose-trace-id`，默认 `true`）：**
  - 在 `ManagedAgentSettings.Diagnostics`、`ManagedAgentProperties.Diagnostics` 与 `application.yml` 中声明；同时同步 `packages/managed-agent-server/configuration-descriptions.json` 与中英文配置参考文档。
  - 为 `false` 时，Turn 与 Tool 诊断响应中的 `traceId` 一律返回 `null`，且组件耗时诊断接口（`component-timings` / `session-component-timings/query`）中的 `recentTurns[].traceId`、`recentTurns[].traceUrl` 与 `slowCalls[].traceId` 同步脱敏为 `null`（其余耗时字段保留）；对于仅记录了 `traceId` 而无阶段耗时的 Turn 页，`availability` 返回 `not_recorded` 以避免侧信道泄露隐藏的 `traceId`。为 `true` 时仅返回通过 `TraceContext.normalizeTraceId` 校验的非全零 32 位小写十六进制 `traceId`，永不返回 `tracestate` 或 `spanId`。
- **持久化独立开关（`qwen.managed-agent.diagnostics.phase-timings-persistence-enabled`，默认 `true`，后续增量 #21706）：**
  - 与 `expose-trace-id` 并列声明于 `ManagedAgentSettings.Diagnostics`、`ManagedAgentProperties.Diagnostics` 与 `application.yml`（环境变量 `QWEN_MANAGED_AGENT_DIAGNOSTICS_PHASE_TIMINGS_PERSISTENCE_ENABLED`），并同步 `configuration-descriptions.json` 与中英文配置参考文档。
  - 设为 `false` 时，Turn 派发/重试（`HarnessCoordinator`、`AgentTurnPhaseTimings`）、审批落定（`JdbcManagedActionStore`）与 Tool 执行（`RuntimeExecutionDispatcher`、`JdbcToolExecutionPhaseTimings`）均不再执行任何 `phase_timings_json` 读写或审批耗时回填查询，而 OpenTelemetry Span、Span 属性、Micrometer 指标及 `traceparent` 传播继续按各自配置正常工作。
  - 外部管理库的结构校验（`ManagedSchema.ValidationOptions.forPhaseTimingsPersistence(false)`，已接入 `schema.initialize-enabled=false` 时的 `ManagedAgentPersistenceConfiguration` 与 `ManagedAgentPreflight`）允许 `ma_turn.phase_timings_json` 与 `ma_tool_execution.phase_timings_json` 缺失任一列或两列，对已存在的列继续严格校验（可空 `VARCHAR(1024)`），且继续拒绝一切其他结构不匹配。非诊断热路径查询（`AgentStoreRows`、`JdbcToolExecutionRepository.findHarnessExecutions`、`WorkspaceRecoveryReader`）通过 `ManagedSchemaProjection.columnsWithout(...)` 排除 `phase_timings_json`，避免缺列库在运行或恢复期报错。`V7__add_phase_timings.sql`、Flyway 历史、Flyway baseline 严格校验与已有数据全部保留。
  - 关闭持久化时，Turn 与 Tool 只读诊断接口均不在 SQL 中查询 `phase_timings_json`，统一返回 `phaseTimings: null`（绝不补零），同时保留会话权限校验与 `expose-trace-id` 规则（当持久化与 `expose-trace-id` 均关闭时，`ManagedSessionActivityService` 直接跳过 `ma_tool_execution` 查询）。`ManagedSessionTurnTimingsService` 在存在可见 `traceId` 时返回 `availability: "partial"`，否则返回 `"unsupported"`（在 `expose-trace-id=false` 时不泄露隐藏 `traceId` 的存在性）。
  - **Web Shell 影响与重新启用前提：** Web Shell Trajectory 自动降级为 P0 粗粒度 Turn 阶段（`wallMs`、`dispatchWaitMs`、事件推导的 `environmentProvisionMs`、模型 `requestMs`）、执行器实测工具 `executionDurationMs` 及可选 `traceId` 钻取（当 `expose-trace-id=true`），无 `0 ms` 伪造占位；服务端落库的 P1 Turn/Tool 阶段拆解不可用。在外部管理的数据库上重新启用 `phase-timings-persistence-enabled=true` 前，必须先为 `ma_turn` 与 `ma_tool_execution` 补齐 V7 可空 `VARCHAR(1024)` 的 `phase_timings_json` 列。
- **双面 Turn 阶段耗时只读接口（`Cache-Control: private, no-store`，复用 `sessions.requireReadableSession` 强隔离，跨租户/越权统一 404）：**
  - Public：`GET /v1/agents/sessions/{sessionId}/turn-timings`（支持可选 `turn_id` 单值过滤，或 subject-bound `cursor` + `limit`（1..100，默认 20）分页；`cursor` 与 `turn_id` 互斥，同时传入返回 HTTP 400 `invalid_cursor`）。
  - WebShell：`POST /api/agent/web-shell/v1/session-turn-timings/query`（`WebShellTurnTimingsQueryRequest`：`sessionId` 必填，可选 `turnIds`（最多 100 条）、与 `turnIds` 互斥的 `cursor`（同时传入返回 HTTP 400 `invalid_cursor`）、`limit`（1..100：无 `turnIds` 分页时默认 `20`；传 `turnIds` 且省去 `limit` 时返回全部匹配项，最多 100 条；同时传 `turnIds` 与 `limit` 时按 `limit` 截断、省略 `nextCursor`，且仅当匹配数超过 `limit` 时 `hasMore` 为 `true`），拒绝未知字段）。
  - 响应体 `ManagedDiagnosticTurnTimingsPage`：`{ schemaVersion: 1, sessionId, availability: "available" | "partial" | "not_recorded" | "unsupported", items: [{ turnId, promptId, phaseTimings, traceId }], hasMore, nextCursor }`。
- **增量扩展 `session-activity/query`（`kind=tools`）：**
  - 在 `ManagedSessionActivityService` 中通过可选注入的 `ToolExecutionRepository` 按 `(tenantId, session.sessionId())` 做租户隔离批量读取（经 `INNER JOIN ma_runtime_binding` 过滤 `tenant_id` 并在 Java 侧二次复核；优先按 `executionCallId` 匹配，其次按 `functionCallId` 唯一匹配且排除 `:process` 后台子行，未注入或无记录时平滑降级为 `null`），在不修改既有 `measurements.executionDurationMs` 与其它任何字段的前提下追加可选 `phaseTimings` 与受开关门控的 `traceId`。
- **OpenAPI、`SurfaceRegistry`、`capability-parity` 与 Web Shell TS Provider/Client：**
  - 更新 `managed-agent-public-api.openapi.json`（递增 `info.version`）、`SurfaceRegistry`（`SESSION_TURN_TIMINGS`）、`SurfaceAdmissionAcceptanceTest`、`ManagedAgentApiContractTest`、`managed-surface.txt` 与 `packages/cli/src/serve/capability-parity.ts`，并重生成 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`。
  - 在 `managed-agent-provider.ts` 导出 `ManagedTurnPhaseTimings`、`ManagedToolPhaseTimings`、`ManagedDiagnosticTurnTimingItem`、`ManagedDiagnosticTurnTimingsPage`、`ManagedDiagnosticToolActivity` 与 `ManagedDiagnosticTurnTimingsQuery`；在 `ManagedDiagnosticsProvider` 新增可选 `listTurnTimings?(sessionId, options?)`。
  - 在 `java-managed-agent-client.ts` 与 `java-managed-agent-provider.ts` 接线 `/api/agent/web-shell/v1/session-turn-timings/query`、支持 `enableTurnTimings?: boolean` 能力位门控与 `requireDiagnosticSnapshot` 身份校验，并向后兼容旧服务端（缺省新字段返回 `undefined`/`null`）。

### 4.5 Web Shell Trajectory 分段条与 Trace 钻取（S5 —— 已本地实现）

- **并行读取 Turn 阶段耗时与静默降级（`managed-trajectory.ts`、`managed-trajectory-phases.ts`）：**
  - 收集当前转录页去重后的有效 `turnId`（上限 `<= 100`），与 `listActivity` / `getStatistics` 并行调用 `provider.diagnostics.listTurnTimings(sessionId, { ...request, turnIds })`。
  - 若 `listTurnTimings` 不可用、返回空或抛错（如旧服务端 `404`/`501` 或瞬时 `500`），静默降级为 P0 粗阶段，绝不阻断转录读取，也绝不将主转录标为 `partial`。
  - 合并 P1 的 `claimWaitMs`、`harnessQueueWaitMs`、`harnessExecutionMs`、`dispatchAttempts` 与经校验的 `traceId` 到 `TrajectoryTurn`，同时保留 P0 的 `wallMs`、`dispatchWaitMs`、`environmentStartedAt`、`environmentStatus`；若服务端返回了 `environmentProvisionMs`，则覆盖 P0 时间戳差值；未记录字段保持 `undefined`（绝不补零）。
- **Tool 阶段拆解与 `executionDurationMs` 契约守卫：**
  - `readToolTimings` 经 S3 `extractToolPhaseBreakdown` 与 `normalizeTranscriptTraceId` 同步读取并清洗 `item.phaseTimings` 和 `item.traceId`。
  - 当 `measurements.executionDurationMs` 存在时，将 `phaseBreakdown` 与 `traceId` 一并写入 `_meta.timing` 帧（经 S3 `extractTranscriptTiming` 解码）；当 `measurements.executionDurationMs` 缺失时，经私有 `_meta.managedToolPhase` 帧透传，保持 `row.timing` 为 `undefined`，绝不将等待耗时伪造成 `durationMs`。
- **低噪音 UI 呈现（`TrajectoryPanel.tsx`、`TrajectoryDetail.tsx`、`turn-phase-detail.tsx`、`tool-phase-detail.tsx`）：**
  - 主列表工具行保持单行紧凑，绝不拆成子组件 RPC 多行；仅当已记录非执行组件总开销（`approvalWaitMs + runtimeWaitMs + brokerDispatchMs + deliveryMs`）`>= 1000ms` 时，在行尾展示极简次级等待标注。
  - Tool 详情的 `Duration` 行继续只展示执行器实测 `executionDurationMs`，下方渲染水平多段耗时条与紧凑图例（审批等待 / 环境等待 / Broker 传输 / 执行器实测 / 结果交付），缺失阶段直接省略、不出现 `0 ms` 占位符。
  - Turn 详情在存在 P1 细粒度阶段时升级为完整组件阶段分段条与事实行（含 `dispatchAttempts`），仅有 P0 字段时平滑保持 P0 视图。
- **折叠区 `Trace ID` 复制与 `buildTraceUrl` 严格 URL 安全校验：**
  - 在 Turn、Tool 与 Request 详情的折叠「标识符（Identifiers）」区块中展示经校验的 32 位小写十六进制 `Trace ID`（只读等宽展示 + 一键复制按钮）。
  - 可选回调 `buildTraceUrl?: (traceId: string) => string | undefined` 从 `ManagedAgentWebShell` / `ManagedSessionsPage` / `ManagedRightPanel` / `managed-trajectory-contribution` / `ManagedTrajectoryView` 向下透传至 `TrajectoryPanel` → `TrajectoryDetail`，保持 100% 向后兼容。
  - `resolveSafeTraceUrl` 二次校验 `traceId` 后以无 base 参数的 `new URL(url)` 解析回调返回值，仅放行 `protocol === 'http:' || protocol === 'https:'`，严格拦截 `javascript:`、`data:`、`vbscript:`、相对路径、协议相对路径及回调异常；合法外链强制携带 `target="_blank" rel="noopener noreferrer"`。
  - 12 个新增文案键全部同步覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 五套语种目录（`window-messages.ts` 与 `i18n-zh-tw.ts`）。

## 5. 验收标准

### S2 验收标准（本切片）

1. `V1__managed_schema.sql` 保持零改动，且 `ManagedSchema.requireFrozenBaseline` 通过。
2. 全新 H2 建库与从冻结 V1 升级至 V7 的 H2 连续性迁移均通过，保留既有 V1 历史行，并与 `ManagedSchemaProjection`、`ManagedSchemaContract` 完全一致。
3. `TurnPhaseTimings` 与 `ToolPhaseTimings` 严格拒绝负值、非整数、越界大数、重复键、未知/拓扑键以及超过 1024 UTF-8 字节的载荷；缺失字段序列化时省略，绝不写成 `0`。
4. `TraceContext.extractTraceId` 接受合法 W3C `traceparent`（自动将大写十六进制归一化为小写），对缺失/非法/全零输入返回 `null`，且永不返回 `tracestate` 或 `spanId`。
5. 写入 `ma_turn` 与 `ma_tool_execution` 的 `phase_timings_json` 不改变 `payload_digest`、`request_digest`、`version`、`record_version`、`ma_session_journal_tx` 及幂等重放行为。
6. 控制面（`HarnessCoordinator`）、适配器（`HarnessPoolConnector`、`HarnessRequestChannel`）、持久层（`JdbcManagedActionStore`、`JdbcToolExecutionPhaseTimings`）与 Broker（`RuntimeExecutionDispatcher`）采集真实观测耗时，既有 OTel Span 与 Micrometer 直方图行为保持不变，落盘异常优雅降级不阻塞主链路。
7. `ModuleArchitectureTest`、`ClassSizeRatchetTest`、双套 Checkstyle（`checkstyle:check` 与 `checkstyle:check@runtime-broker-checkstyle`）以及 SpotBugs（`compile spotbugs:check`）全部通过；MySQL 8.4 升级、迁移、阶段耗时合并/读取及锁超时集成门禁已在本地对 MySQL 8.4 实际验证（`PhaseTimingsMySqlIT`）并在 CI 中验证。

### S4 验收标准（本切片）

1. `qwen.managed-agent.diagnostics.expose-trace-id` 默认为 `true`，设为 `false` 时 Turn 与 Tool 诊断响应中的 `traceId` 一律返回 `null`，且组件耗时接口的 `recentTurns[].traceId`/`traceUrl` 与 `slowCalls[].traceId` 同步脱敏；中英文配置参考文档与 `configuration-descriptions.json` 通过 `--check` 校验。
2. `GET /v1/agents/sessions/{sessionId}/turn-timings` 与 `POST /api/agent/web-shell/v1/session-turn-timings/query` 双面返回完全一致的 `ManagedDiagnosticTurnTimingsPage` 与 `Cache-Control: private, no-store`，越权/跨租户统一返回 404，`turnIds`/`limit`/`cursor` 边界严格校验。
3. `session-activity/query`（`kind=tools`）精确合并工具 `phaseTimings` 与 `traceId`，不破坏既有 `measurements.executionDurationMs`，无 `ToolExecutionRepository` 时优雅降级为 `null`，`kind=files|skills` 零变更。
4. `ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、`SurfaceAdmissionAcceptanceTest`、`ManagedSurfaceCaptureTest`、`ModuleArchitectureTest`、`ClassSizeRatchetTest`、双套 Checkstyle、SpotBugs 与 `packages/cli` `capability-parity.test.ts` 全部通过。
5. `packages/web-shell` 重生成 `managed-agent-api.ts` 无漂移，Provider/Client 导出契约与聚焦单测、typecheck/build 通过，且旧服务端无新字段时平滑兼容。

### 后续增量 #21706 验收标准（阶段耗时持久化开关）

1. 未配置 `qwen.managed-agent.diagnostics.phase-timings-persistence-enabled` 或显式设为 `true` 时，结构校验、持久化与 Turn/Tool 诊断行为与既有实现完全一致。
2. 设为 `false` 时，Turn 派发/重试、审批落定与 Tool 执行不再发起任何阶段耗时 SQL 读写（通过捕获 SQL 验证），同时 OTel Span、Span 属性与 Micrometer 指标按各自配置继续工作（通过导出的 Span 验证）。
3. 外部管理库的结构校验（无 Flyway 历史表调用 `ManagedSchema.validate`）在 MySQL 8.4 上完整覆盖 `ma_turn.phase_timings_json` 与 `ma_tool_execution.phase_timings_json` 四种存在/缺失组合：关闭模式下四种组合在已存在列符合 DDL 时全部通过，已存在列类型/宽度/可空性漂移或其他无关结构不匹配仍拒绝，且保留 `V7__add_phase_timings.sql`、Flyway 历史与已有数据。
4. 关闭持久化时，Turn 与 Tool 诊断查询省略 `phase_timings_json` 列、一致返回 `phaseTimings: null` 且绝不补零（存在可见 `traceId` 时 `availability` 为 `"partial"`，否则为 `"unsupported"`），保持会话鉴权与 `expose-trace-id` 规则，并文档化 Web Shell 影响与重新启用前的结构要求。

### S1 / S3 / S5 验收标准（已本地验证）

1. **S1：** Trajectory 在不改后端表结构的前提下准确区分实测执行耗时与未归因墙钟空白。
2. **S3：** `@qwen-code/sdk-protocol` Schema 精确校验与 S2 一致的 camelCase 字段名及可选 32 位十六进制 `traceId`，保持向后兼容可选性。
3. **S5：**
   - Web Shell 并行查询 `listTurnTimings`（去重上限 `<= 100`），服务端实测 `environmentProvisionMs` 覆盖 P0 差值，遇 `404`/`500`/`501` 静默降级为 P0 且绝不标为 `partial`。
   - Tool `phaseBreakdown` 与 `traceId` 正确透传且在 `executionDurationMs` 缺失时不伪造 `durationMs`；主列表保持单行且仅当非执行开销 `>= 1000ms` 时显示行尾轻量等待标注。
   - Turn 与 Tool 多段耗时条仅渲染已记录阶段且无 `0 ms` 占位符；`Trace ID` 置于折叠「标识符」区块，提供一键复制与严格仅放行 `http:`/`https:` 的 `buildTraceUrl` 外链校验（拦截 `javascript:`/`data:`/`vbscript:`/相对路径）。
   - 已本地通过聚焦单测（`managed-trajectory-phases.p1.test.ts`、`TrajectoryPhase.p1.test.tsx`、`boundary.test.ts`）、桌面（`1280px`）与移动（`390px`）视口 Playwright E2E（`managed-trajectory-phase-timings.spec.ts`，零横向溢出）、包级 build/typecheck 及 TS 行数棘轮守卫，保持 `managed-host` 零 daemon 隔离。
