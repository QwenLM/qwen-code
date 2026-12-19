# Managed Agent 会话级组件间调用耗时采集（服务端默认关闭，`managed-local` 默认开启）

[English](2026-12-18-managed-component-timings-server.md) | [简体中文](2026-12-18-managed-component-timings-server.zh-CN.md)

状态：已实现（S2 切片 —— 服务端旁路采集器、Capability 门控、只读诊断路由与 `managed-local` 默认开启）
日期：2026-12-18

## 问题陈述

在 Managed Agent Usage & Time 升级工程的前期研发 Dogfooding 阶段，研发人员需要直观定位单个会话内各组件间调用的耗时分布（Harness 认领与交换、Runtime Worker 调用与 SSH 端点解析、Session Store 提交与产物/发布读写、Client Files 中继、事件与 Turn 派发），且要求在不部署外部 OpenTelemetry/OTLP 后端、不改动任何持久化 Turn 表结构的前提下生效。同时，面向最终交付的生产部署必须默认完全关闭（零运行时开销），并支持通过单个配置开关一键关断。

## 目标与非目标

### 目标

- 通过 `ManagedTracer` 装饰器（`ComponentTimingTracer`），在 Span 结束时按 `(tenantId, sessionId)` 将 `managed_agent.*` 组件调用耗时旁路写入进程内有界内存采集器（`SessionComponentTimingCollector`），且不改变 OpenTelemetry 导出行为。
- 在 `qwen.managed-agent.telemetry.enabled=false` 时独立工作（无需外部 OTLP 后端）；两者同开时叠加装饰 `OtelManagedTracer`；两者均关闭时保持 `ManagedTracer.NOOP` 零开销。
- 在嵌套 Span、分离式 Span（`startDetached()` + `makeCurrent()`）以及跨线程包装器（`wrap(...)`、`inCurrentContext()`）中传递 `(tenantId, sessionId, turnId)`，确保 `managed_agent.runtime.worker_call`、`managed_agent.runtime.ssh.resolve_endpoint` 等子 Span 准确归属到所属会话，同时严防跨租户与跨会话串数据。
- 通过 `WebShellSessionCapabilities.componentTimings` 进行能力门控（仅在 `sessionComponentTimingsEnabled && visible && tasks` 时暴露 `true`，关闭时省略），并通过独立控制器（`ManagedComponentTimingsController`）提供只读诊断查询接口。
- 支持通过可选配置 `qwen.managed-agent.telemetry.trace-url-template` 为最近 Turn 渲染外部链路追踪链接，并对模板执行严格的 HTTP(S) 安全校验。
- 在 `managed-local` CLI 启动前门（`packages/cli/src/serve/managed-local-serve.ts`）中默认开启该开关，同时允许通过环境变量 `QWEN_MANAGED_AGENT_TELEMETRY_SESSION_COMPONENT_TIMINGS_ENABLED=false` 显式覆盖关闭。

### 非目标

- 不将组件耗时采样持久化到 MySQL/H2，不修改 `V1__managed_schema.sql` 或任何 Turn DAO/表结构。
- 不跨多副本聚合（响应 `scope` 明确声明为 `"process_memory"`）。
- 不涉及 Web Shell 前端展示（由 S3 切片负责）且不修改 `ManagedDiagnosticsController.java`（留给 S4 切片）。

## 架构与设计决策

### 1. 配置项与 Trace URL 模板安全校验

在 `ManagedAgentProperties.Telemetry` 中新增两项配置（同步登记到 `application.yml`、`configuration-descriptions.json` 及中英文配置参考页）：

- `qwen.managed-agent.telemetry.session-component-timings-enabled`（环境变量 `QWEN_MANAGED_AGENT_TELEMETRY_SESSION_COMPONENT_TIMINGS_ENABLED`，默认 `false`），通过 `ManagedAgentSettings.isSessionComponentTimingsEnabled()` 暴露给 `control-plane`。
- `qwen.managed-agent.telemetry.trace-url-template`（环境变量 `QWEN_MANAGED_AGENT_TELEMETRY_TRACE_URL_TEMPLATE`，默认 `""`）。

`Telemetry.validate()` 无论 `telemetry.enabled` 是否开启，都会对非空 `traceUrlTemplate` 执行严格校验：

- 长度上限 1024；拒绝任何控制字符、空白、`<`、`>`、`"`、`'` 与 `\`。
- 必须以 `http://` 或 `https://` 开头（大小写不敏感），必须包含 `{traceId}` 占位符，且不得包含其他 `{` 或 `}` 字符。
- 将 `{traceId}` 替换为 32 位十六进制示例后必须能解析为合法 `java.net.URI`，且具备 `http`/`https` 协议、非空主机名以及 `userinfo == null`（禁止凭据泄露与 `@` 主机混淆）。
- `renderTraceUrl(template, traceId)` 采用 fail-closed 策略：仅当 `traceId` 为非全零 32 位小写十六进制且模板合法时返回渲染链接，否则返回 `null`。

### 2. Tracer 装配矩阵与零开销默认

`ManagedTelemetryConfiguration` 注册 `SessionComponentTimingCollector` Bean，并按四种开关组合精确装配 `ManagedTracer`：

| `telemetry.enabled` | `session-component-timings-enabled` | `ManagedTracer` 实例                                       |
| ------------------- | ----------------------------------- | ---------------------------------------------------------- |
| `false`             | `false`                             | `ManagedTracer.NOOP`（零开销）                             |
| `false`             | `true`                              | `ComponentTimingTracer(ManagedTracer.NOOP, collector)`     |
| `true`              | `false`                             | `OtelManagedTracer(openTelemetry, inboundForceSampled)`    |
| `true`              | `true`                              | `ComponentTimingTracer(OtelManagedTracer(...), collector)` |

### 3. 跨 Span 上下文传递与租户/会话隔离

`ComponentTimingTracer` 在装饰底层 Tracer 的同时维护 `ThreadLocal<TimingFrame>` 帧栈：

- 每个已启动的 Span（包括不入库的父 Span 如 `managed_agent.runtime.tool_execute`）均通过 `volatile` 字段实时暴露其 `(ownTenantId, ownSessionId, ownTurnId)`，即便父 Span 在 `start()` 之后才补设 `session.id` 或 `managed_agent.turn_id`，子 Span 仍可实时继承。
- 分离式 Span（`startDetached()`）在创建时捕获父帧，在 `SpanHandle.makeCurrent()` 时激活自身帧，使得嵌套在 `managed_agent.runtime.worker_call` 内的 `managed_agent.runtime.ssh.resolve_endpoint` 可继承会话上下文，且即便 `end()` 在异步 HTTP 客户端线程回调也能准确归属。
- `wrap(Runnable)`、`wrap(Callable)`、`wrap(Supplier)`、`inCurrentContext()` 与 `wrap(ExecutorService)` 在跨线程派发时传递上下文帧，并在 `finally` 中恢复原帧（原帧为空时调用 `ThreadLocal.remove()`），防止线程池脏上下文泄漏。
- `root()`、显式 `parent(TraceContext)` 与 `makeCurrent(TraceContext)` 会切断对当前线程旧会话上下文的继承。
- 若子 Span 显式设置了不同的 `managed_agent.tenant_id`，绝不继承父 Span 的 `session.id` 与 `managed_agent.turn_id`；若设置了不同的 `session.id`，绝不继承父 Span 的 `managed_agent.turn_id`。

### 4. 有界内存采集与敏感字段清洗

`SessionComponentTimingCollector` 严格按 `(tenantId, sessionId)` 分桶存储：

- **会话桶 LRU 上限**：最多保留 256 个活跃会话（`ConcurrentHashMap` + 单调 `accessSequence`；仅在超过上限时于独立淘汰锁下移除最久未活跃桶）。
- **单会话内存上限**：单会话采样阈值 200 条（超过时置 `truncated=true` 且不在堆内保留原始采样数组）、最多 5 个固定分组聚合器以及最多 20 条 Top 慢调用（按 `durationMs DESC, startedAt DESC` 排序）。桶内采用 per-session 细粒度同步，不同会话间零锁竞争。
- **固定 5 组（覆盖 21 个 `managed_agent.*` Span）**：
  - `harness`：`managed_agent.turn.claim_wait`、`managed_agent.harness.exchange`
  - `runtime_worker`：`managed_agent.runtime.provision`、`managed_agent.runtime.worker_call`、`managed_agent.runtime.ssh.resolve_endpoint`、`managed_agent.runtime.observation_pull`、`managed_agent.package.prepare`、`managed_agent.child_workspace.git`
  - `session_store`：`managed_agent.session_store.commit`、`managed_agent.artifact.read`、`managed_agent.publication.upload`、`managed_agent.publication.verify`
  - `client_files`：`managed_agent.client_files.relay`
  - `event_dispatch`：`managed_agent.event_transport.publish`、`managed_agent.event_transport.consume`、`managed_agent.turn.admit`、`managed_agent.turn.dispatch`、`managed_agent.turn.wake`、`managed_agent.turn.recover`、`managed_agent.side_query.execute`、`managed_agent.operation.execute`
- **13 项阶段耗时键**：`claim_wait_ms`（取自 `turn.claim_wait` 总时长）、`enqueue_ms`、`queue_wait_ms`、`execution_ms`、`provision_ms`（取自 `runtime.provision` 总时长）、`prepare_ms`、`dns_ms`、`connect_ms`、`tls_ms`、`response_headers_ms`、`response_body_ms`、`ssh_connection_ms`、`ssh_forward_ms`。
- **数据脱敏**：`route` 仅接受以 `/` 开头的规范低基数 `http.route`（最长 128 字符，拒绝 `://`、`?`、`#`、`@`、`\`、`..`、`.sock`、`/tmp/`、`/var/run/` 以及空白/控制字符）；`outcome` 仅保留 `[A-Za-z0-9._-]{1,64}`；绝不保留任何 payload、token、主机名或 socket 路径。

### 5. Capability 门控与只读 API 契约

- `ApiModels.WebShellSessionCapabilities` 新增 `@JsonInclude(JsonInclude.Include.NON_NULL) Boolean componentTimings` 及向后兼容构造重载；`ManagedAgentService` 仅在 `sessionComponentTimingsEnabled && visible && tasks` 时填入 `Boolean.TRUE`，否则传 `null` 省略。
- `ManagedComponentTimingsController` 挂载两条只读路由：
  - `GET /v1/agents/sessions/{sessionId}/component-timings`
  - `POST /api/agent/web-shell/v1/session-component-timings/query`（复用 `WebShellSessionRequest`，并通过 `@JsonAnySetter` 拒绝未知字段）
- 两条路由均执行 `TenantContext.requireActorId()` 与 `sessions.requireReadableSession(tenantId, actorId, sessionId)` 鉴权，响应头固定为 `Cache-Control: no-store, private`，响应体携带 `schemaVersion: 1`、`scope: "process_memory"`：
  - 开关关闭时：返回 `availability: "disabled"`、`capturedSince: null`、`updatedAt: null`、`truncated: false` 以及空数组，绝不访问采集器与 Turn 存储、不泄露任何历史内存数据。
  - 开关开启时：按采集情况返回 `availability: "available"` 或 `"not_recorded"`、分组统计与 Top 20 慢调用，以及从 `AgentStateStore` 只读查询的最多 20 条最近 Turn（提取 `TurnRecord.traceContext()` 32 位 hex `traceId` 并按模板渲染 `traceUrl`）。

### 6. CLI `managed-local` 前门默认开启

`packages/cli/src/serve/managed-local-serve.ts` 在生成 `SPRING_APPLICATION_JSON` 时默认注入 `'qwen.managed-agent.telemetry.session-component-timings-enabled': true`；若进程环境中用户已显式设置 `QWEN_MANAGED_AGENT_TELEMETRY_SESSION_COMPONENT_TIMINGS_ENABLED`，则尊重用户环境变量不覆盖，保证研发开箱即用且可一键关闭。

## 约束与风险

- **单实例进程内口径**：数据仅反映当前处理请求的控制面实例启动后（及 LRU 窗口内）的内存观测，不代表持久化全量历史；前端需如实呈现 `scope: "process_memory"` 与 `truncated` 标记。
- **最多 20 条 Turn 逐条查 `traceContext`**：诊断查询时最多触发 20 次主键读，仅用于按需只读诊断，不在 Turn 主执行热路径上。
- **OpenAPI 与前端类型同步**：S3 切片或父会话集成时，若使用从 OpenAPI 自动生成的 TypeScript 类型，请基于更新后的 `managed-agent-public-api.openapi.json` 重新生成。

## 验证计划与验收标准

- Java 单元测试、契约测试与架构测试全部通过：`SessionComponentTimingCollectorTest`、`ComponentTimingTracerTest`、`ManagedComponentTimingsControllerTest`、`ManagedTelemetryIntegrationTest`、`ManagedAgentSessionCapabilitiesTest`、`ModuleArchitectureTest`、`SurfaceRegistryGateTest`、`ManagedAgentApiContractTest`、`SurfaceAdmissionAcceptanceTest`、`ManagedAgentPropertiesTest`。
- 全部 14 个 Maven 模块通过双套 Checkstyle（`checkstyle-google`、`checkstyle-alibaba`）与 SpotBugs 零违规检查。
- `node scripts/generate-managed-agent-configuration-reference.mjs --check` 与 `node --test scripts/tests/generate-managed-agent-configuration-reference.test.mjs` 全部通过。
- CLI 定向测试 `managed-local-serve.test.ts`、`managed-local-serve.frontdoor.test.ts`、`capability-parity.test.ts` 以及 ESLint 和 TypeScript 类型检查全部通过。
