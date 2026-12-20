# Managed Trajectory 阶段耗时与 Trace 钻取设计（P0 + P1）

> 语言：[English](./2026-12-17-managed-trajectory-phase-timings.md) | 简体中文

- **状态：** 进行中 —— 切片 **S2**（Java 后端脱敏阶段耗时模型、`V7__add_phase_timings.sql` 迁移、持久化读写及 Control-Plane / Adapters / Broker 真实采集接线）已在本切片落地；**S1**（P0）、**S3**（`@qwen-code/sdk-protocol`）、**S4**（只读诊断 API + OpenAPI + TypeScript Provider）与 **S5**（Web Shell 分段条与 `traceId` 钻取）作为兄弟切片跟进。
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

| 切片        | 范围                                                                                                                                       | 主要包 / 模块                                                                                                              | 交付状态                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| **S1 (P0)** | 在不新增后端持久化的前提下，在 Trajectory 中清晰呈现既有墙钟/请求/Worker `executionDurationMs` 空白耗时                                    | `packages/web-shell`                                                                                                       | 兄弟切片                                 |
| **S2 (P1)** | Java 脱敏耗时模型、`TraceContext.extractTraceId`、`V7__add_phase_timings.sql`、持久化读写及 Control-Plane / Adapters / Broker 真实采集接线 | `packages/managed-agent-server/{contracts,persistence,adapters,control-plane,runtime-broker,verification}`、`docs/design/` | **本切片已落地**                         |
| **S3 (P1)** | Turn/Tool 阶段耗时与可选 `traceId` 的共享 TypeScript 协议类型与 Schema                                                                     | `packages/sdk-protocol`                                                                                                    | 兄弟切片                                 |
| **S4 (P1)** | 只读 Managed 诊断 HTTP 接口、OpenAPI 规范、能力对齐声明与 TypeScript SDK Provider 接线                                                     | `packages/managed-agent-server/server`、`contracts/openapi`、`packages/sdk-typescript`                                     | 兄弟切片（消费 S2 contracts/repository） |
| **S5 (P1)** | Web Shell Trajectory 分段阶段耗时条、悬浮/展开明细及可选 `traceId` 复制/钻取                                                               | `packages/web-shell`                                                                                                       | 兄弟切片（消费 S3 + S4）                 |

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

### 4.3 共享协议契约（S3 —— 规划中）

- 在 `packages/sdk-protocol` 中新增向后兼容的可选 TypeScript 类型定义，精确镜像 `TurnPhaseTimings` 与 `ToolPhaseTimings` 的 camelCase 字段名以及可选 `traceId?: string`（32 位小写十六进制）。
- 所有阶段字段均保持可选，确保旧版服务端或部分采集场景平滑解码而不伪造 `0`。

### 4.4 只读诊断 API、OpenAPI 与 TypeScript Provider（S4 —— 规划中）

- 在 `packages/managed-agent-server/server` 中暴露只读 Managed 会话/Turn/Tool 阶段诊断接口，直接消费 S2 提供的 `SessionQueryStore` 与 `ToolExecutionRepository` 读取接口。
- 同切片同步更新 `managed-agent-public-api.openapi.json` 与 `capability-parity` 声明，使客户端可按能力位优雅探测。
- 在 `packages/sdk-typescript` 中对接该接口，随 Trajectory 历史页按需读取阶段诊断（不可用或未开启时不阻塞主转录渲染）。

### 4.5 Web Shell Trajectory 分段条与 Trace 钻取（S5 —— 规划中）

- 在 Web Shell Trajectory 的 Managed Turn 与 Tool 行渲染水平分段耗时条，清晰区分等待/调度开销（`claimWaitMs`、`environmentProvisionMs`、`harnessQueueWaitMs`、`harnessExecutionMs`、`approvalWaitMs`、`runtimeWaitMs`、`brokerDispatchMs`、`deliveryMs`）与 Worker `executionDurationMs` 及模型请求耗时。
- 仅在存在合法 32 位十六进制 `traceId` 时展示紧凑的可选复制/钻取入口；缺失阶段直接省略而不渲染 `0 ms` 占位符。

## 5. 验收标准

### S2 验收标准（本切片）

1. `V1__managed_schema.sql` 保持零改动，且 `ManagedSchema.requireFrozenBaseline` 通过。
2. 全新 H2 建库与从冻结 V1 升级至 V7 的 H2 连续性迁移均通过，保留既有 V1 历史行，并与 `ManagedSchemaProjection`、`ManagedSchemaContract` 完全一致。
3. `TurnPhaseTimings` 与 `ToolPhaseTimings` 严格拒绝负值、非整数、越界大数、重复键、未知/拓扑键以及超过 1024 UTF-8 字节的载荷；缺失字段序列化时省略，绝不写成 `0`。
4. `TraceContext.extractTraceId` 接受合法 W3C `traceparent`（自动将大写十六进制归一化为小写），对缺失/非法/全零输入返回 `null`，且永不返回 `tracestate` 或 `spanId`。
5. 写入 `ma_turn` 与 `ma_tool_execution` 的 `phase_timings_json` 不改变 `payload_digest`、`request_digest`、`version`、`record_version`、`ma_session_journal_tx` 及幂等重放行为。
6. 控制面（`HarnessCoordinator`）、适配器（`HarnessPoolConnector`、`HarnessRequestChannel`）、持久层（`JdbcManagedActionStore`、`JdbcToolExecutionPhaseTimings`）与 Broker（`RuntimeExecutionDispatcher`）采集真实观测耗时，既有 OTel Span 与 Micrometer 直方图行为保持不变，落盘异常优雅降级不阻塞主链路。
7. `ModuleArchitectureTest`、`ClassSizeRatchetTest`、双套 Checkstyle（`checkstyle:check` 与 `checkstyle:check@runtime-broker-checkstyle`）以及 SpotBugs（`compile spotbugs:check`）全部通过；MySQL 8.4 升级、迁移、阶段耗时合并/读取及锁超时集成门禁已在本地对 MySQL 8.4 实际验证（`PhaseTimingsMySqlIT`）并在 CI 中验证。

### S1 / S3 / S4 / S5 验收标准（后续切片）

1. **S1：** Trajectory 在不改后端表结构的前提下准确区分实测执行耗时与未归因墙钟空白。
2. **S3：** `@qwen-code/sdk-protocol` Schema 精确校验与 S2 一致的 camelCase 字段名及可选 32 位十六进制 `traceId`，保持向后兼容可选性。
3. **S4：** Managed 只读 HTTP 诊断接口、OpenAPI 契约、能力标志与 TypeScript SDK Provider 严格按租户/会话鉴权返回脱敏阶段耗时与 `traceId`，零拓扑元数据泄漏。
4. **S5：** Web Shell 渲染阶段耗时分段条与 `traceId` 钻取，且不回归实时 SSE 渲染、本地 daemon Trajectory 或 `managed-host` 零 daemon 隔离。
