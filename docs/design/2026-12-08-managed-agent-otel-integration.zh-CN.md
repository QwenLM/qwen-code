# Managed Agent OpenTelemetry 集成设计

[English](2026-12-08-managed-agent-otel-integration.md) | [简体中文](2026-12-08-managed-agent-otel-integration.zh-CN.md)

状态：一期、二期与二点五期（Java/TS 全子系统追踪、OTLP 指标导出与审计加固）已实现，2026-12-14。初始现状基线核对基于 `main` 提交 `cfd2193af7b`。

## 1. 问题背景与现状

Qwen Code 的本地 CLI 与 `qwen serve` daemon 已经内置了 OpenTelemetry（OTel）Tracing、Metrics 和日志关联能力（见 `docs/developers/development/telemetry.md`、`docs/developers/daemon/19-observability.md`）。但 Managed Agent 体系——Java `managed-agent-server`（控制面 + Runtime Broker）、Pull 模式 Node.js Hosted Harness（`qwen serve --profile hosted-harness`）及 Runtime Worker——目前尚不具备端到端分布式链路追踪能力：

1. **`managed-agent-server` 尚无 OTel 接入**：
   - `packages/managed-agent-server/server/pom.xml` 仅以 `<optional>true</optional>` 声明了 `spring-boot-starter-actuator` 与 `io.micrometer:micrometer-core`，仅暴露 `/actuator/health`、`/actuator/info`、一个健康检查（`harnessContractHealthIndicator`）以及两个 claim 需求 Gauge（`managed.harness.claim.demand`、`managed.harness.claim.oldest_age`）。
   - 全仓未引入 `micrometer-tracing*`、`opentelemetry-*` 或 OTLP Exporter 依赖，也无 `qwen.managed-agent.telemetry.*` 配置项。
   - `RequestIdFilter` 仅将 `X-Request-Id` 写入 SLF4J MDC（`requestId`），未解析、生成或透传 W3C `traceparent` / `tracestate`。
   - `HarnessRequestChannel.HEADERS` 白名单仅放行 6 个协议头（`accept`、`accept-encoding`、`content-type`、`x-qwen-harness-protocol-version`、`x-qwen-harness-boot-id`、`x-qwen-client-id`），在将请求入队 `ma_harness_request` 时会丢弃 `traceparent` / `tracestate`。
   - `HttpRuntimeTransport` 及各 Runtime Provisioner 未生成客户端 Span，也未向 Worker 透传 `traceparent`。
   - 现有 `/v1/agents/sessions/{sessionId}/agent-trace`、`/stats`、`/context-usage`、`/activity-stats`（`ManagedDiagnosticsController`）属于基于 SQL 投影的会话业务诊断接口，并非 OpenTelemetry 遥测。

2. **Hosted Harness（`qwen serve --profile hosted-harness`）侧存在与 `serve daemon` 的 Span 缺口**：
   - Hosted Harness 复用了 `run-qwen-serve.ts` 的启动链（`initializeTelemetry`、`daemonInboundTraceIdCaptureMiddleware`、`daemonTelemetryMiddleware`），本身具备 OTel SDK 初始化和入站 `traceparent` 提取能力。
   - 但 Hosted Harness 执行 Turn 走的是独立的 `packages/cli/src/serve/hosted-harness-session/turn.ts`、`hosted-harness-model.ts` 和 `hosted-workspace-tool-turn.ts`，**并未复用 `GeminiClient.sendMessageStream`、`acp-integration/Session.ts` 或 `CoreToolScheduler`**。因此目前只有底层 `LoggingContentGenerator`（`qwen-code.llm_request`）和 `HookEventHandler`（`qwen-code.hook`）会产生核心 Span；**`qwen-code.interaction`、`qwen-code.tool`、`qwen-code.tool.execution`、`qwen-code.tool.blocked_on_user` 和 `qwen-code.subagent` 均缺失**。
   - `POST /session/:id/prompt` 返回 `202` 后异步执行 Turn；若不将入站父上下文显式传入 `withInteractionSpan`，后台 Turn 会与请求 Span 断开。
   - Hosted Harness 回调内部控制面服务（`hosted-workspace-broker.ts` → Runtime Broker、`http-managed-session-store.ts` → Session Store）时未注入 `traceparent`。不能依赖全局 OTel propagator，因为 `outboundCorrelation.propagateTraceContext` 默认为 `false`（防止向第三方 LLM 厂商泄露 trace 上下文）。
   - 多条 Hosted Harness 专属路由（如 `/session/:id/lifecycle`、`/session/:id/managed-runtime/continue`、`/session/:id/actions/:requestId/resolve` 以及各类 `/*/operations`）尚未纳入 `packages/cli/src/serve/server/telemetry.ts` 的路由归类表。

## 2. 目标与范围边界

整体集成划分为互补的两部分：

- **Part A — 补齐与 `serve daemon` 对齐的 Trace**：打通 `调用方 → managed-agent-server → ma_harness_request → Hosted Harness → LLM / Tool / Hook / Subagent` 的 W3C 链路传播，补齐 Hosted Harness 缺失的核心 GenAI / Agent 执行层 Span，并支持日志 `traceId`/`spanId` 关联与 OTLP 导出。
- **Part B — Managed Agent 独有可观测性**：覆盖分布式控制面、持久化 Turn/Operation 调度、Pull Claim 排队、挂起/唤醒/接管恢复、Runtime Broker 供给与 Worker 执行、Session Store 提交、EventTransport（RocketMQ）、Tool Publication / OSS，以及 MA 编排扩展（Automation、Channels、Child Workspaces、Side Queries、Client Files Relay）。

### 非目标与约束

- **默认关闭**：`qwen.managed-agent.telemetry.enabled` 默认为 `false`。关闭状态下，或嵌入式宿主排除可选 OTel JAR 时，运行时行为、数据库存储字节和非 Servlet 嵌入模式保持完全不变。
- **严守 Maven 模块边界**：遵循 `ModuleArchitectureTest` 强制校验的模块依赖矩阵（`contracts`、`control-plane`、`runtime-*`、`persistence`、`adapters` 不引入 Spring 或 OTel SDK 编译依赖；不允许 split package）。
- **不新建 Trace 专用表**：复用现有业务调度表，就地编辑 `V1__managed_schema.sql`（正式发布前不新增 V2 迁移）。Trace 上下文绝不进入幂等摘要、canonical JSON 或 `ma_session_journal_tx` 哈希链。
- **保持产品无关**：DataWorks 等特定产品线的属性和集成保持在 `managed-agent-server` 之外（运维方通过 `resource-attributes` / `OTEL_RESOURCE_ATTRIBUTES` 注入自定义静态标签）。
- **严守 Worker 安全边界**：不在不可信/沙箱化的本地或 SSH Runtime Worker 进程中注入 OTLP Collector 凭证或嵌入重型 OTel SDK，保留 `LocalProcessRuntimeProvisioner.removeControlPlaneEnvironment` 隔离边界。
- **敏感内容默认不采集**：控制面 Span 绝不记录 prompt、工具入参/出参、Bearer Token、签名密钥或任何凭证；Hosted Harness 侧继续遵循 `telemetry.includeSensitiveSpanAttributes`（默认 `false`）。

## 3. 架构与关键设计决策

| 决策项                        | 方案选择                                                                                                                                                                                                                                                       | 理由                                                                                                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Java 侧 OTel 接入形态         | 内置可选 Spring Boot 3.5 集成（`server/pom.xml` 引入 `<optional>true</optional>` 的 `micrometer-tracing-bridge-otel` 与 `opentelemetry-exporter-otlp`；`micrometer-registry-otlp` 留待二期）                                                                   | 无需外部挂载 Java Agent，统一 Micrometer Observation 与 OTel 上下文（覆盖 MVC/Actuator/自定义 Span），一期聚焦 Traces 导出，同时不给嵌入式宿主强加依赖。                  |
| 跨模块埋点抽象                | 在 `contracts` 中提供零依赖 Tracing SPI（`com.alibaba.qwen.code.managedagent.contracts.telemetry`：`TraceContext`、`ManagedTracer`、`SpanScope`），默认实现为 `ManagedTracer.NOOP`                                                                             | 满足 `ModuleArchitectureTest`（`contracts` 与 `runtime-*` 禁止依赖 Spring，兄弟实现模块只依赖 `contracts`），关闭时零开销，单测易于替身验证。                             |
| 同步与异步链路串联模型        | 同步调用及 Turn 首次即时派发使用**父子 Span**；延迟唤醒、故障/接管恢复、幂等重试、子 Session、定时/渠道触发使用 **Span Link**                                                                                                                                  | 常规单次 Turn 在 Jaeger/ARMS 中呈现为一棵完整连续的瀑布树；同时避免跨小时的审批挂起、恢复或重试拉出畸形超长 Trace。                                                       |
| 持久化 Trace 存储             | `ma_harness_request` 零改表（复用 `headers_json`）；在现有异步单元表增加可空列 `traceparent VARCHAR(128)` 与 `tracestate VARCHAR(512)`（一期：`ma_turn`、`ma_operation`；二期：`ma_tool_execution`、`ma_delivery`、`ma_side_query`、`ma_schedule_occurrence`） | 自然跟随原表 retention / retirement 清理，无额外表和 GC 负担；不触碰热表和哈希链表（`ma_session_head`、`ma_public_event`、`ma_session_journal_tx`）；与幂等摘要彻底隔离。 |
| Hosted Harness 内部第一方传播 | 在内部 Broker（`hosted-workspace-broker.ts`）和 Session Store（`http-managed-session-store.ts`）请求上，只要 OTel SDK 已初始化就显式注入 `traceparent` / `tracestate`                                                                                          | 将内部控制面串联与 `outboundCorrelation.propagateTraceContext`（默认 `false`）解耦，既能打通内部链路，又不会向第三方 LLM 端点或用户 Shell 子进程泄露 trace 上下文。       |
| 高频噪音抑制                  | 从 HTTP 服务端 Span 中排除 `/actuator/health*`、空闲 `/internal/managed-harness-work/v1/poll` 与心跳路由；SSE/WebSocket 仅追踪握手与离散 RPC 帧而非长连接全生命周期                                                                                            | 避免 20 秒轮询与探活请求淹没 Trace 后端，同时保留有效派发/认领延迟在 Turn 和 exchange Span 上可见。                                                                       |
| 服务拓扑命名                  | Java 控制面默认 `service.name=qwen-managed-agent-server`；Hosted Harness 通过 `OTEL_SERVICE_NAME` 区分（建议 `qwen-hosted-harness`）                                                                                                                           | 在服务拓扑图上清晰区分控制面调度、Harness Agent 推理、Runtime Broker/Worker 执行与外部 LLM 服务。                                                                         |
| 指标基数控制                  | `session.id`、`managed_agent.turn_id`、`managed_agent.operation_id`、`managed_agent.tenant_id` 等高基数维度仅写在 Span 与日志上，不作为默认 Metric 标签                                                                                                        | 与 Qwen Code 的 `telemetry.metrics.includeSessionId=false` 策略一致，避免指标时序爆炸。                                                                                   |

## 4. 端到端链路拓扑

### 4.1 常规 Turn 执行（单棵完整 Trace 树）

```mermaid
flowchart TD
    C["调用方 / WebShell / ACP 客户端"] -->|"HTTP/ACP + traceparent"| API["Java: HTTP Server Span + managed_agent.turn.admit"]
    API -->|"traceparent 落库 ma_turn (返回 HTTP 202)"| DISP["Java: managed_agent.turn.dispatch (parent = ma_turn.traceparent)"]
    DISP --> CLAIM["Java: managed_agent.turn.claim_wait"]
    DISP --> EX["Java: managed_agent.harness.exchange (写入 ma_harness_request.headers_json)"]
    EX -->|"work-poll 下发 headers_json (traceparent)"| HREQ["Hosted Harness: qwen-code.daemon.request (POST /session/:id/prompt, 202)"]
    HREQ -->|"将 parentContext 交接给异步 Turn"| INT["Hosted Harness: qwen-code.interaction"]
    INT --> LLM["Hosted Harness: qwen-code.llm_request"]
    INT --> TOOL["Hosted Harness: qwen-code.tool"]
    TOOL --> BLK["Hosted Harness: qwen-code.tool.blocked_on_user"]
    TOOL --> EXEC["Hosted Harness: qwen-code.tool.execution"]
    TOOL --> HOOK["Hosted Harness: qwen-code.hook"]
    EXEC -->|"内部 fetch + traceparent"| BRK["Java Runtime Broker: managed_agent.runtime.tool_execute"]
    BRK --> PROV["Java Runtime Broker: managed_agent.runtime.provision / attest"]
    BRK -->|"HttpRuntimeTransport + traceparent"| WRK["Java: managed_agent.runtime.worker_call -> Runtime Worker"]
    INT -->|"内部 fetch + traceparent"| STORE["Java Session Store: managed_agent.session_store.commit"]
```

### 4.2 延迟唤醒、接管恢复与异步 Operation（Span Link 串联）

```mermaid
flowchart LR
    T0["原始 Turn 受理 (ma_turn.traceparent)"] -.->|"Span Link"| WK["Java: managed_agent.turn.wake / recover"]
    WK -->|"ma_harness_request 携带新 traceparent"| CONT["Hosted Harness: POST /session/:id/managed-runtime/continue"]
    CONT --> INT2["Hosted Harness: qwen-code.interaction (恢复执行)"]
    ACT["审批 HTTP 请求 (ma_operation.traceparent)"] -.->|"Span Link"| OP["Java: managed_agent.operation.execute (ACTION_RESPONSE)"]
    OP -.->|"Span Link 关联 ma_turn.traceparent"| T0
```

## 5. 详细设计

### 5.1 配置项（`qwen.managed-agent.telemetry.*`）

在 `ManagedAgentProperties` 中新增嵌套配置组 `Telemetry`（SDK 装配限定在 `server` 内，仅在确有跨模块读取需求时暴露 `ManagedAgentSettings.Telemetry` 只读视图），并同步更新 `packages/managed-agent-server/configuration-descriptions.json` 及通过 `scripts/generate-managed-agent-configuration-reference.mjs` 生成的 `docs/users/managed-agent-configuration-reference.md`：

| 配置键                                                | 环境变量（优先级：`QWEN_*` 高于 `OTEL_*`）                                                   | 默认值                      | 说明                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qwen.managed-agent.telemetry.enabled`                | `QWEN_MANAGED_AGENT_TELEMETRY_ENABLED`                                                       | `false`                     | 内置 OTel 追踪与导出的总开关。                                                                                                                                                                                                                                                                       |
| `qwen.managed-agent.telemetry.metrics-export-enabled` | `QWEN_MANAGED_AGENT_TELEMETRY_METRICS_EXPORT_ENABLED`                                        | `false`                     | 基于 `micrometer-registry-otlp` 的内置 OTLP/HTTP protobuf 指标导出独立开关。                                                                                                                                                                                                                         |
| `qwen.managed-agent.telemetry.service-name`           | `QWEN_MANAGED_AGENT_TELEMETRY_SERVICE_NAME` / `OTEL_SERVICE_NAME`                            | `qwen-managed-agent-server` | 导出为 OTel `service.name`。                                                                                                                                                                                                                                                                         |
| `qwen.managed-agent.telemetry.otlp-endpoint`          | `QWEN_MANAGED_AGENT_TELEMETRY_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT`                 | `http://127.0.0.1:4318`     | 基础 OTLP 端点（HTTP 协议下仅当末尾无 `/v1/*` 或 `/api/otlp/*` 等对应信号后缀时才自动拼接 `/v1/traces` 或 `/v1/metrics`）。                                                                                                                                                                          |
| `qwen.managed-agent.telemetry.otlp-protocol`          | `QWEN_MANAGED_AGENT_TELEMETRY_OTLP_PROTOCOL` / `OTEL_EXPORTER_OTLP_PROTOCOL`                 | `http/protobuf`             | Traces 传输协议：`http/protobuf`（默认，适配七层代理及阿里云 AgentLoop / ARMS）、`http`（别名归一映射为 `http/protobuf`）与 `grpc`；Metrics 导出固定使用 HTTP/protobuf（当 `otlp-protocol=grpc` 且开启 `metrics-export-enabled` 时需显式设置 `otlp-metrics-endpoint`），非法配置在启动阶段直接拒绝。 |
| `qwen.managed-agent.telemetry.otlp-traces-endpoint`   | `QWEN_MANAGED_AGENT_TELEMETRY_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`   | `""`                        | Traces 独立端点覆盖（原样使用不自动拼路径，适配阿里云 AgentLoop / ARMS 的 `/adapt_<token>/api/otlp/traces`、`/apm/trace/opentelemetry/v1/traces` 等非标准路径）。                                                                                                                                    |
| `qwen.managed-agent.telemetry.otlp-metrics-endpoint`  | `QWEN_MANAGED_AGENT_TELEMETRY_OTLP_METRICS_ENDPOINT` / `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | `""`                        | Metrics 独立 OTLP/HTTP 端点覆盖（原样使用不自动拼 `/v1/metrics`，适配阿里云 AgentLoop / ARMS 等非标准指标接入路径）。                                                                                                                                                                                |
| `qwen.managed-agent.telemetry.otlp-headers`           | `OTEL_EXPORTER_OTLP_HEADERS` / `OTEL_EXPORTER_OTLP_{TRACES,METRICS}_HEADERS`                 | `{}`                        | OTLP Traces 与 Metrics 共用的认证/路由请求头（如 `Authentication`、`x-arms-license-key`、`x-cms-workspace`）；禁止写入日志或 preflight 输出。                                                                                                                                                        |
| `qwen.managed-agent.telemetry.sampling-ratio`         | `QWEN_MANAGED_AGENT_TELEMETRY_SAMPLING_RATIO`                                                | `1.0`                       | 校验范围 `0.0..1.0`；采用 `ParentBased(TraceIdRatioBased)` 采样器。                                                                                                                                                                                                                                  |
| `qwen.managed-agent.telemetry.inbound-force-sampled`  | `QWEN_MANAGED_AGENT_TELEMETRY_INBOUND_FORCE_SAMPLED`                                         | `true`                      | 与 `qwen serve` 对齐：对合法入站 `traceparent` 强制采样；设为 `false` 时遵循上游 `sampled=0`。                                                                                                                                                                                                       |
| `qwen.managed-agent.telemetry.resource-attributes`    | `OTEL_RESOURCE_ATTRIBUTES`                                                                   | `{}`                        | Exported Span 与 Metric 共享的静态 Resource 属性，与 `OTEL_RESOURCE_ATTRIBUTES` 合并（键冲突时配置覆盖环境变量，与 `qwen-code` 一致）；保留 `service.version` 与 `session.id` 不可覆盖。                                                                                                             |

### 5.2 Java 模块边界与跨线程上下文传播

#### `contracts` 层零依赖 SPI（`packages/managed-agent-server/contracts`）

新增独立包 `com.alibaba.qwen.code.managedagent.contracts.telemetry`，仅依赖 JDK 21 标准库：

- **`TraceContext`**：不可变值对象 `(String traceparent, String tracestate)`，提供静态 `parse(String traceparent, String tracestate)`，校验规则与 `packages/core/src/telemetry/daemon-tracing.ts` 对齐（`00` 版本严格 55 字符且 `traceId` / `spanId` 非全零，允许 `01..fe` 未来版本，拒绝 `ff`；`tracestate` 去除首尾空白并按 W3C list-member 语法校验——最多 32 个列表成员、不重复的小写 `key=value` 条目、单值不超过 256 字符、按 W3C §3.3.1 容忍空或仅空白的列表成员，且总长不超过 512 字节可见 ASCII）。`traceparent` 缺失或非法时静默返回 `null`；`tracestate` 非法时仅丢弃该字段并保留合法的 `traceparent`；两者均不抛异常。
- **`ManagedTracer`**：精简接口，内置 `ManagedTracer.NOOP` 单例：
  - `Optional<TraceContext> currentContext()` 与 `Scope makeCurrent(TraceContext context)`
  - `TraceContext extract(Function<String, String> headerGetter)`
  - `void inject(BiConsumer<String, String> headerSetter)`（及 `inject(TraceContext, BiConsumer<String, String>)`）
  - `SpanBuilder spanBuilder(String name)`，支持 `.kind(SpanKind)`、`.parent(TraceContext)`、`.root()`、`.link(TraceContext)`、`.attribute(String, String|long|boolean)`，`.start()` 返回 `SpanScope`，`.startDetached()` 返回 `SpanHandle`，以及 `.call(Function<SpanHandle, T>)`。
  - `Runnable wrap(Runnable task)` / `<T> Callable<T> wrap(Callable<T> task)` / `<T> Supplier<T> wrap(Supplier<T> task)` / `Executor inCurrentContext()` / `ExecutorService wrap(ExecutorService executor)`，用于显式跨线程传播。
- **`SpanHandle` / `SpanScope`**：`SpanScope extends SpanHandle, AutoCloseable`，提供 `setAttribute(...)`、`recordError(Throwable)`、`setError(String errorType, String message)`、`Optional<TraceContext> traceContext()`、`Scope makeCurrent()`、`end()` 与 `close()`。
- **`ManagedMetrics`**：精简运维指标 SPI，内置 `ManagedMetrics.NOOP` 单例（`recordTurnClaimWait`、`recordHarnessExchangeQueueWait`、`recordHarnessExchangeExecution`、`recordDispatchRetry`、`recordRuntimeProvision`、`recordRecovery`），使 `adapters`、`control-plane` 与 `runtime-broker` 保持对 Micrometer 和 Spring 的零依赖。

#### `server` 层自动装配（`packages/managed-agent-server/server`）

- 在 `server/pom.xml` 中增加 `<optional>true</optional>` 依赖（版本全部由 `spring-boot-starter-parent:3.5.16` 托管）：
  - `io.micrometer:micrometer-tracing-bridge-otel`
  - `io.opentelemetry:opentelemetry-exporter-otlp`
  - `io.micrometer:micrometer-registry-otlp`
- 新增 `ManagedTelemetryConfiguration`：
  - 通过 `@ConditionalOnClass` 与 `@ConditionalOnProperty` 分层条件加载（`OtelTracing` 绑定 `enabled=true`，`OtelMetrics` 绑定 `metrics-export-enabled=true`，`MicrometerMetrics` 检测 `MeterRegistry`）。`application.yml` 显式关闭 `management.otlp.tracing.export.enabled` 与 `management.otlp.metrics.export.enabled`，防止 Spring Boot 默认自动导出。
  - 装配 `OpenTelemetry` SDK（`BatchSpanProcessor` 配置有界队列与导出超时，避免 Collector 故障阻塞业务线程）、W3C `W3CTraceContextPropagator`、Resource 属性与采样器，并桥接到 Spring Boot 的 Micrometer `ObservationRegistry` 与 `OtelTracer`，使 Spring MVC 服务端 Span 与 `ManagedTracer` 自定义 Span 共享同一条 OTel `Context`。
  - 开启 `metrics-export-enabled=true` 时注册 `OtlpConfig` 与 `OtlpMeterRegistry`（使用有界 10 s 连接/读取超时的 `HttpUrlConnectionSender`，复用相同的 Resource 属性与请求头优先级），将既有 `HarnessClaimDemandGauges`、Spring Boot HTTP/JDBC/JVM 指标与 `MicrometerManagedMetrics` 一并通过 OTLP/HTTP protobuf 上报。
  - 注册 `ObservationPredicate` 过滤噪音路由：`/actuator/health*`、`/internal/managed-harness-work/v1/poll` 及心跳端点。
  - 提供 `@ConditionalOnMissingBean(ManagedTracer.class)` 与 `@ConditionalOnMissingBean(ManagedMetrics.class)` 兜底 Bean 返回 `ManagedTracer.NOOP` / `ManagedMetrics.NOOP`，确保关闭状态与未引入可选 JAR 的嵌入宿主行为零变化。
- **MDC 与 `RequestIdFilter` 协同**：
  - `RequestIdFilter` 继续负责 `X-Request-Id` 与 MDC `requestId`。
  - 启用追踪时由 Micrometer Tracing 自动维护 MDC `traceId` 和 `spanId`；关闭或未采样但携带合法入站 `traceparent` 时，可在前置过滤器中提取 `traceId` 写入 MDC（对齐 `daemonInboundTraceIdCaptureMiddleware` 的日志关联能力）。
  - 更新 `server/src/main/resources/application.yml` 中的 `logging.pattern.correlation`，仅在非空时输出 `[%X{requestId}]` 与 `[%X{traceId},%X{spanId}]`。
- **虚拟线程与 `CompletableFuture` 上下文传播**：
  - `HarnessCoordinator`、`HarnessPoolConnector`、`RuntimeBrokerService` 和 `HttpRuntimeTransport` 广泛使用虚拟线程、独立线程池与 `CompletableFuture` 异步链。
  - 在 `ExecutionConfiguration` 中通过 `ManagedTracer.wrap(ExecutorService)` 包装托管执行器，并在跨异步边界或从 DB 恢复任务时显式传递 `TraceContext`，防止上下文在线程切换后丢失。

### 5.3 数据库表复用方案（`V1__managed_schema.sql`）

不新增任何 Trace 专用表，全部变更就地合入 `packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql`：

1. **零 DDL 复用 — `ma_harness_request`**：
   - 复用现有 `headers_json MEDIUMTEXT NOT NULL` 列承载 Pull 模式请求头。
   - 在 `HarnessRequestChannel.HEADERS` 白名单中增加 `"traceparent"` 和 `"tracestate"`（写入前经 `TraceContext.parse` 校验）。
   - `hosted-harness-work-poll.ts` 已自动将非 `LOCAL_HEADERS` 请求头透传给本地 Express 分发，因此无需升级工作轮询协议版本即可直达 `daemonTelemetryMiddleware`。

2. **一期新增可空列**：
   - **`ma_turn`**：
     ```sql
     traceparent VARCHAR(128) COMMENT 'Optional W3C traceparent captured at Turn admission; trace-only and excluded from payload_digest.',
     tracestate VARCHAR(512) COMMENT 'Optional W3C tracestate captured at Turn admission; trace-only and excluded from payload_digest.',
     ```
   - **`ma_operation`**：
     ```sql
     traceparent VARCHAR(128) COMMENT 'Optional W3C traceparent captured at operation admission; trace-only and excluded from request_digest.',
     tracestate VARCHAR(512) COMMENT 'Optional W3C tracestate captured at operation admission; trace-only and excluded from request_digest.',
     ```

3. **二期按需扩展的可空列**（同样两列，随对应子系统埋点落地）：
   - `ma_tool_execution`（关联后台工具执行与 `ma_runtime_stage` 观测拉取回原 Turn/Tool Span）。在执行受理时写入；观测拉取器找到每个后台运行时一并读回，供 `observation_pull` Link。
   - `ma_delivery`（关联 Channel 投递重试）。`SESSION_MESSAGE` 与 `CHILD_RESULT` 行的两列保持 `NULL`：它们由扫描线程写入，也没有 Span 读取。
   - `ma_side_query`（将异步 BTW/Recap 的准备与执行关联回受理请求）。
   - `ma_schedule_occurrence`（关联定时与手动 Automation 触发的重试）。

4. **持久化不变量**：
   - `traceparent` 与 `tracestate` 严禁参与 `payload_digest`、`request_digest`、`ma_session_journal_tx` 或任何 canonical 摘要计算。
   - 幂等重放（命中 `Idempotency-Key`）绝不覆盖首次受理存入的 `traceparent` / `tracestate`；本次重放请求自己的 HTTP Span 可通过 Span Link 指向原上下文。
   - 不改动热表和哈希链表（`ma_session_head`、`ma_public_event`、`ma_session_journal_tx`）；Wake 恢复时通过 `ma_turn`（`prompt_id` / `turn_id`）或 `ma_operation` 反查关联上下文。

### 5.4 Part A：Hosted Harness 与 `serve daemon` 对齐改造（TypeScript）

1. **补齐 Turn 根 Span（`qwen-code.interaction`）**：
   - 在 `packages/cli/src/serve/hosted-harness-session/turn.ts` 的 `admitPrompt` 返回 `202` 前，捕获当前活跃 OTel `Context`（已由 `daemonTelemetryMiddleware` 挂载入站 `traceparent`）。
   - 使用 `packages/core/src/telemetry/session-tracing.ts` 现有的 `withInteractionSpan(...)` 包裹异步 Turn 执行体（涵盖 `runHostedHarnessTextTurn`、`runHostedWorkflowTurn` 及模型前恢复的工具批次；将 `withInteractionSpan` 首参从 `Config` 放宽为仅需 `getSessionId()`、`getApprovalMode()` 与可选 `getTelemetryUserId()` 的窄接口，使 `turn.ts` 在 `hosted-harness-model.ts` 执行 `loadCliConfig` 之前即可开启 Span），传入捕获的父上下文并打标标准 GenAI 属性（`gen_ai.operation.name=invoke_agent`、`gen_ai.agent.name=qwen-code`、`gen_ai.conversation.id=sessionId`、`session.id`、`qwen-code.prompt_id`、`qwen-code.approval_mode`、`qwen-code.turn_status`）。
   - 在 `takeover-routes.ts`（`POST /session/:id/managed-runtime/continue`）中对恢复执行的 Turn 采用同样模式，使恢复后的 `qwen-code.interaction` 正确挂载在 Java 的 `managed_agent.turn.wake` / `recover` 下。
   - 由于 `LoggingContentGenerator` 会自动读取当前活跃上下文创建 `qwen-code.llm_request`，`hosted-harness-model.ts` 中的每次模型调用将自动成为 `qwen-code.interaction` 的子 Span。

2. **补齐工具、审批等待与子 Agent Span（`qwen-code.tool*`、`qwen-code.subagent`）**：
   - 在 `packages/cli/src/serve/hosted-workspace-tool-tracing.ts`（由 `hosted-workspace-tool-turn.ts` 调用）中直接复用 `session-tracing.ts` 提供的标准辅助函数：
     - `startToolSpan(...)` 覆盖单次工具调用全生命周期（`gen_ai.operation.name=execute_tool`、`gen_ai.tool.name`、`gen_ai.tool.call.id`、`tool.call_id`、`session.id`、`tool.failure_kind`）。
     - `startToolBlockedOnUserSpan(...)` 覆盖在线审批轮询、审批 Parking 及用户提问等待阶段（`decision`、`source`）。等待进入 Parking 时立即结束相关 Span：`decision=parked`，工具 Span 不带结果，交互 Span 记为 `ok`；恢复后的 Turn 会创建新的 Span。
     - `startToolExecutionSpan(...)` 覆盖实际工具执行阶段（Broker 派发 / Workspace 工具执行 / MCP 执行），并在 `runInToolSpanContext` 内运行，使发往 Broker 的请求自动成为 `qwen-code.tool.execution` 的子 Span。
   - 在 Hosted 子 Agent 启动路径（`agent` 工具的前台/后台子调用）复用 `startSubagentSpan(...)`（记录 `qwen-code.subagent.*` 属性，并将子 Session 创建请求挂在其下）。
   - 敏感属性采集继续由 `session-tracing.ts` 统一受控于 `telemetry.includeSensitiveSpanAttributes`（默认 `false`），不重复造脱敏逻辑。

3. **第一方内部控制面传播**：
   - 在 `packages/core/src/telemetry/trace-context.ts` 新增内部传播头构造辅助函数（如 `getInternalTracePropagationHeaders()`），只要 `isTelemetrySdkInitialized()` 为 `true`，即从当前活跃 Span 生成 `traceparent`（及可选 `tracestate`），**不依赖 `outboundCorrelation.propagateTraceContext`**。
   - 在 `packages/cli/src/serve/hosted-workspace-broker.ts`（约 1424 行）与 `packages/core/src/managed-runtime/http-managed-session-store.ts`（约 3081、4047 行）向第一方 Runtime Broker 和 Managed Session Store 发起 HTTP 请求时显式附加这些头。
   - 发往第三方 LLM 提供商的 `fetch` 请求仍严格受 `outboundCorrelation.propagateTraceContext`（默认 `false`）管控。

4. **Hosted Harness 专属路由归类**：
   - 更新 `packages/cli/src/serve/server/telemetry.ts`，将 Hosted Harness 专属路由（`/session/:id/lifecycle`、`/session/:id/managed-runtime/continue`、`/session/:id/managed-runtime/cancel`、`/session/:id/actions/:requestId/resolve`、`/session/:id/automations/operations`、`/session/:id/children/operations`、`/session/:id/messages/operations`、`/session/:id/channels/operations`、`/session/:id/hooks/operations`、`/session/:id/mcp/operations`、`/session/:id/events/push`、`/side-queries*`）纳入标准低基数 `http.route` 模板，避免漏归类。

5. **多租户用户标识约束**：
   - 不在多租户 Hosted Harness 进程上设置全局 `QWEN_TELEMETRY_USER_ID`（与 `docs/developers/development/telemetry.md` 警示一致）；后续如需要按 Actor 关联 `gen_ai.user.id`，应通过显式开启的 Session/Turn 级匿名化标识传入。

### 5.5 Part B：Managed Agent 独有 Span 与属性规范

MA 独有 Span 统一使用 `managed_agent.*` 命名空间，并按需附加低基数关联属性（`managed_agent.tenant_id`、`session.id`、`managed_agent.turn_id`、`managed_agent.operation_id`、`managed_agent.operation_kind`、`managed_agent.request_id`）：

| 层级                             | Span 名称                                                                                                                                                                                                      | Kind                    | 关键属性与串联方式                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public / WebShell / ACP HTTP     | 标准 `http.server.request`（属性增强）                                                                                                                                                                         | `SERVER`                | `managed_agent.surface`（`public`/`webshell`/`acp`/`internal`）、`managed_agent.tenant_id`、`session.id`、`managed_agent.request_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Turn 受理                        | `managed_agent.turn.admit`                                                                                                                                                                                     | `INTERNAL`              | `session.id`、`managed_agent.turn_id`、`managed_agent.prompt_id`、`managed_agent.replayed`（幂等重放时 Link 到原 `ma_turn.traceparent`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Turn 派发                        | `managed_agent.turn.dispatch`                                                                                                                                                                                  | `INTERNAL`              | 首次派发以 `ma_turn.traceparent` 为父 Span（重试/恢复使用 Span Link）；`managed_agent.attempt`、`managed_agent.turn_status`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Harness 认领等待                 | `managed_agent.turn.claim_wait`                                                                                                                                                                                | `INTERNAL`              | `turn.dispatch` 子 Span，记录等待 Pull Poller 认领并冷启动/加载 Session 的耗时；`managed_agent.claimed`、`managed_agent.placement_epoch`、`managed_agent.harness.instance_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Harness 轮询通道                 | `managed_agent.harness.exchange`                                                                                                                                                                               | `CLIENT`                | 包裹 `HarnessRequestChannel` 入队 → 轮询投递 → 应答全过程；将 `traceparent`/`tracestate` 注入 `ma_harness_request.headers_json`；属性含 `http.request.method`、`http.route`、`http.response.status_code`、`managed_agent.harness.instance_id`、`managed_agent.harness.boot_id`、`managed_agent.harness.turn_start`，以及单请求阶段耗时（`managed_agent.harness.exchange.enqueue_ms`、`queue_wait_ms`、`execution_ms`、`queue_outcome`、`execution_outcome`，见[阶段耗时设计](2026-12-14-managed-agent-trace-phase-timings.zh-CN.md)）                                                                                                                                                                                                                                                                     |
| Turn 唤醒 / 恢复                 | `managed_agent.turn.wake`、`managed_agent.turn.recover`                                                                                                                                                        | `INTERNAL`              | `wake` / `recover` 开启根 Span 并通过 Span Link 指向 `ma_turn.traceparent`；属性含 `managed_agent.recovery_kind`（`wake_recovery`/`runtime_recovery`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 持久化操作（`ma_operation`）     | `managed_agent.operation.execute`                                                                                                                                                                              | `INTERNAL`              | `managed_agent.operation_id`、`managed_agent.operation_kind`、`managed_agent.attempt`；`execute` Link 到 `ma_operation.traceparent`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Session Store                    | `managed_agent.session_store.commit`                                                                                                                                                                           | `INTERNAL`              | 从 Harness 请求头提取父上下文；`session.id`、`managed_agent.journal_revision`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Runtime Broker 生命周期          | `managed_agent.runtime.provision`、`attest`、`adopt`、`drain`、`mcp_reclaim`                                                                                                                                   | `INTERNAL`              | `managed_agent.runtime.provisioner`（`local-process`/`ssh-process`/`external`/`static`）、`managed_agent.runtime.binding_id`、`managed_agent.runtime.isolation_class`、`managed_agent.runtime.generation`；`mcp_reclaim` 为根 Span，额外记录 `session.id` 与 `managed_agent.runtime.reclaimed`（`true`/`false`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Runtime Broker 工具与观测        | `managed_agent.runtime.tool_execute`、`managed_agent.runtime.observation_pull`                                                                                                                                 | `SERVER` / `INTERNAL`   | `tool_execute`：从 Harness 请求头提取父上下文，仅用于受理或启动工具调用的请求（`POST /executions`、`/executions:prepare`、`/executions/{id}:start`）；其他 Broker 路由为 `managed_agent.runtime.broker_request`。`observation_pull`：后台运行中对有效 Worker 拉取（返回非空条目、非 `held` 终态或失败；0 条目的空闲 `held` 轮询不发 Span）开启根 Span，Link 到该运行的 `ma_tool_execution.traceparent`；`managed_agent.runtime.binding_id`、`managed_agent.runtime.generation`、`managed_agent.execution_call_id`、`managed_agent.observation.entry_count`                                                                                                                                                                                                                                                |
| Broker → Worker HTTP             | `managed_agent.runtime.worker_call`、`managed_agent.runtime.ssh.resolve_endpoint`                                                                                                                              | `CLIENT` / `INTERNAL`   | 位于 `HttpRuntimeTransport`（SSH 端点解析位于 `SshConnectionManager`）；向 Worker 请求注入 `traceparent`/`tracestate`；属性含 `http.request.method`、`http.route`、`http.response.status_code`、`managed_agent.runtime.lease_id`，以及已观测客户端阶段耗时（`managed_agent.runtime.worker_call.prepare_ms`、可选 `dns_ms`/`connect_ms`/`tls_ms`、`response_headers_ms`、`response_body_ms`、`outcome`；SSH 子 Span 记录 `route_kind`、`connection_ms`、`forward_reused`、`forward_ms`，见[阶段耗时设计](2026-12-14-managed-agent-trace-phase-timings.zh-CN.md)）                                                                                                                                                                                                                                          |
| Broker → External Runtime 提供方 | `managed_agent.runtime.provider_call`                                                                                                                                                                          | `CLIENT`                | 位于 `ExternalHttpRuntimeClient`；每次 `provision`、`observe` 或 `reattach` 交换一个 Span，使提供方耗时可与 Worker 证明区分；属性含 `http.request.method`、`http.route`（提供方路径）、`http.response.status_code`；提供方属第三方，不向其发送 `traceparent`/`tracestate`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| EventTransport（RocketMQ，二期） | `managed_agent.event_transport.publish`、`managed_agent.event_transport.consume`                                                                                                                               | `PRODUCER` / `CONSUMER` | `publish`（`PRODUCER`，跨 `sendAsync` 分离式 Span）：`messaging.system=rocketmq`、`messaging.destination.name`、`messaging.operation.type=send`、`managed_agent.event_transport.stream`（`authoritative_journal`/`public_event`）、`managed_agent.tenant_id`、`session.id`、`messaging.message.id`，将 `traceparent`/`tracestate` 注入 RocketMQ 消息 User Properties；`consume`（`CONSUMER`，从 User Properties 提取父上下文，缺失或非法时为根 Span）：`messaging.system=rocketmq`、`messaging.destination.name`、`messaging.operation.type=process`、`messaging.consumer.group.name`、`messaging.message.id`                                                                                                                                                                                             |
| 存储 / 产物 / 扩展包（二期）     | `managed_agent.publication.upload`、`managed_agent.publication.verify`、`managed_agent.artifact.read`、`managed_agent.package.prepare`                                                                         | `CLIENT` / `INTERNAL`   | `publication.upload`（`CLIENT`）：对象存储写入（`managed_agent.publication_id`、`managed_agent.byte_length`、`managed_agent.tenant_id`、`session.id`）；`publication.verify`（`INTERNAL`）：后台认领的异步校验为根 Span 并 Link 到 `ma_operation.traceparent`（`managed_agent.operation_id`、`managed_agent.publication_id`、`managed_agent.byte_length`），同步对象存储 admission 校验为子 Span；`artifact.read`（`INTERNAL`）：通过鉴权与并发许可后的制品读取（`managed_agent.artifact_id`、`managed_agent.publication_id`、`managed_agent.byte_length`）；`package.prepare`（`CLIENT`）：拉取模式 `prepare`/`inspect`/`preview`，向无定向交换头注入 `traceparent`/`tracestate`（`managed_agent.package.action`、`managed_agent.request_id`、`managed_agent.byte_length`、`http.response.status_code`） |
| 编排扩展（二期）                 | `managed_agent.automation.fire`、`managed_agent.channel.ingress`、`managed_agent.channel.deliver`、`managed_agent.side_query.execute`、`managed_agent.client_files.relay`、`managed_agent.child_workspace.git` | `INTERNAL`              | Link 到 `ma_schedule_occurrence` / `ma_delivery` / `ma_side_query` 中存储的上下文；`session.id`、`managed_agent.run_id`、`managed_agent.delivery_id`、`managed_agent.delivery_step`（`claim` / `receipt` / `resend` / `reconcile`）、`managed_agent.child_workspace_state`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### 5.6 Metrics 协同（二期，衔接现有 Micrometer 基础）

- `application.yml` 默认关闭 `management.otlp.metrics.export.enabled`，可选依赖 `io.micrometer:micrometer-registry-otlp` 受 `@ConditionalOnClass` 与 `qwen.managed-agent.telemetry.metrics-export-enabled=true`（默认 `false`）双门控。开启后，`OtlpMeterRegistry` 通过 OTLP/HTTP protobuf 导出既有 claim 需求 Gauge（`HarnessClaimDemandGauges` 的 `managed.harness.claim.demand`、`managed.harness.claim.oldest_age`）、Spring Boot 标准 HTTP/JDBC/JVM 指标以及下方低基数 Managed Agent 运维指标。
- 运维指标经由 `ManagedMetrics`（`contracts`）→ `MicrometerManagedMetrics`（`server`，绑定当前生效的 `MeterRegistry`，无 Micrometer 时回退 `ManagedMetrics.NOOP`）上报。所有延迟直方图均发布有界显式分桶 SLO 直方图，且任何指标均不携带高基数标识（`session.id`、`turn_id`、`tenant_id`、`operation_id`、`binding_id`）：

| 指标名                                | 类型      | 低基数标签                                                                                                                                                                                                                                                                                                              | 采集点                                                                                                                                                    |
| ------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `managed.turn.claim.wait`             | Histogram | `outcome`（`claimed`、`timed_out`、`interrupted`、`closed`）                                                                                                                                                                                                                                                            | `HarnessPoolConnector.awaitClaim`（计量至认领完成，不含通道协商耗时）                                                                                     |
| `managed.harness.exchange.queue.wait` | Histogram | `route`（`HarnessRequestChannel` 规范模板）、`outcome`（`delivered`、`negotiated`、`holder_changed`、`timed_out`、`expired`、`interrupted`）                                                                                                                                                                            | `HarnessRequestChannel`，基于 `ma_harness_request` 数据库时钟 `delivered_at - gmt_create`（未投递过期为 `gmt_modified - gmt_create`），并保留单调时钟兜底 |
| `managed.harness.exchange.execution`  | Histogram | `route`（`HarnessRequestChannel` 规范模板）、`outcome`（`ok`、`client_error`、`server_error`、`timed_out`、`expired`、`interrupted`）                                                                                                                                                                                   | `HarnessRequestChannel`，基于 `ma_harness_request` 数据库时钟 `gmt_modified - delivered_at`（零 DDL 变更），并保留单调时钟兜底                            |
| `managed.turn.dispatch.retries`       | Counter   | `reason`（`claim_wait`、`generation_changed`、`session_refused`、`await_action`、`pool_wait`、`recovery_in_progress`、`recovery_required`、`workspace_unavailable`、`http_conflict`、`http_server_error`、`http_error`、`runtime_broker`、`transport_error`、`harness_disabled`、`outage_deferred`、`transient_error`） | `HarnessCoordinator.transientFailure` 与 `deferOutage` 实际调度重试/延后时计数                                                                            |
| `managed.runtime.provision.duration`  | Histogram | `provisioner_kind`（`local-process`、`ssh-process`、`external`、`static`、`unknown`）、`outcome`（`ok`、`error`）                                                                                                                                                                                                       | `RuntimeProvisionTracing.trace`（覆盖异步制备开始到完成）                                                                                                 |
| `managed.turn.recovery`               | Counter   | `kind`（`wake`、`takeover`、`parked_runtime`）、`outcome`（`ok`、`blocked`、`deferred`、`error`）                                                                                                                                                                                                                       | `WakeRecovery.scan` 与 `HarnessCoordinator` 接管恢复 / `recoverParkedRuntime` 路径                                                                        |

## 6. 分期落地计划

### 一期（MVP — 对齐 `serve daemon` + 核心 Turn / Operation / Broker 全链路串联）

1. `contracts`：新增 `TraceContext`、`ManagedTracer`、`SpanScope`、`ManagedTracer.NOOP`。
2. `server`：引入可选 OTel/Micrometer Tracing 依赖、`ManagedTelemetryConfiguration`、`ManagedAgentProperties.Telemetry`、MDC 日志关联、噪音路由过滤、`ExecutionConfiguration` 执行器上下文包装以及配置文档同步。
3. `persistence`：在 `V1__managed_schema.sql` 中为 `ma_turn` 和 `ma_operation` 增加 `traceparent`/`tracestate` 可空列，打通读写并确保排除出全部摘要计算。
4. `adapters` / `control-plane` / `runtime-broker` / `runtime-http`：
   - `HarnessRequestChannel.HEADERS` 放行 `traceparent`/`tracestate`（复用 `ma_harness_request.headers_json`）+ `managed_agent.harness.exchange` Span。
   - Turn 编排 Span（`admit`、`claim_wait`、`dispatch`、`wake`/`recover` Span Link）与 `ma_operation` 通用执行 Span（`execute`）。
   - Session Store 提交 Span + Runtime Broker `tool_execute` / `provision` / `HttpRuntimeTransport`（`worker_call` 及 `traceparent` 注入）。
5. TypeScript（`packages/cli` + `packages/core`）：
   - `hosted-harness-session/turn.ts` 与 `takeover-routes.ts` 补齐 `withInteractionSpan`。
   - `hosted-workspace-tool-tracing.ts`（由 `hosted-workspace-tool-turn.ts` 调用）补齐 `startToolSpan` / `startToolBlockedOnUserSpan` / `startToolExecutionSpan` / `startSubagentSpan`。
   - `hosted-workspace-broker.ts` 与 `http-managed-session-store.ts` 显式注入第一方内部 `traceparent`/`tracestate`。
   - `packages/cli/src/serve/server/telemetry.ts` 补全 Hosted Harness 路由归类。

### 二期（MA 全子系统深度覆盖 + OTLP Metrics）

1. `V1__managed_schema.sql`：为 `ma_tool_execution`、`ma_delivery`、`ma_side_query`、`ma_schedule_occurrence` 增加 `traceparent`/`tracestate`。
2. Runtime Broker 深度 Span（`attest`、`adopt`、`drain`、`observation_pull`、`mcp_reclaim`）、EventTransport（RocketMQ）上下文传播、Tool Publication / OSS / Artifact / Package Preparation Span。
   - `observation_pull` 仅在有效拉取（返回非空分片或拉取失败）时开启根 Span 并 Link 到该运行的 `ma_tool_execution.traceparent`；空闲空轮询、空尾确认（final ack）以及 `attached`/`missing`/`superseded` 冷却轮询不再产出 Span，且 `JdbcRuntimeStageStore.findPullableRuns()` 排除 `terminal-attach:*:process` 终端占位，避免 Web Terminal / `!cmd` 触发无效轮询。有效 Span 记录 `session.id`、`managed_agent.tenant_id`、`managed_agent.runtime.binding_id`、`managed_agent.runtime.generation`、`managed_agent.execution_call_id`、`managed_agent.observation.status`、`managed_agent.observation.entry_count`、`managed_agent.observation.duration_ms` 与 `http.route`。
   - `tool_execute` 只用于受理或启动工具调用的请求。状态查询、批量读取、取消、确认以及不支持的 `:resolve` 都是 `broker_request`，被轮询的执行不再显示为多次执行。`/internal/runtime-broker/v1/**` 已从 Spring MVC `ServerHttpObservationFilter` 排除，由 `RuntimeBrokerHttpProtocol` 独占单条 `SERVER` Span，并富化 `managed_agent.surface`、`session.id`、`managed_agent.runtime.session_id`、`managed_agent.execution_call_id`、`tool.call_id`、`managed_agent.turn_id`、`managed_agent.request_id`、`gen_ai.tool.name`、`managed_agent.runtime.binding_id`、`managed_agent.runtime.generation` 与 `managed_agent.error_code`。
   - `attest` 覆盖 Broker 每一次 Worker 证明（`transport.attest` 及身份校验）：持久化制备期间挂在 `provision` 下，排空续跑制备期间挂在 `drain` 下，会话接管恢复绑定期间挂在 `adopt` 下，对账或扩展属主观测期间挂在对应 Broker 请求下。
   - `adopt` 覆盖将尚未驻留本 Broker 内存的持久化 `READY` 会话（及按需恢复其活跃绑定）接管进来的过程；已驻留内存的热路径不产生 `adopt` Span。
   - `drain` 覆盖认领并排空非 `RELEASED` 绑定的过程，将单次排空中的会话释放、停机回执、已退休存储清理及续跑制备证明统一归在同一 Span 下。
   - `mcp_reclaim` 为本 Broker 副本实际拥有的每次停放 MCP 回收开启根 Span，记录 `session.id` 与 `managed_agent.runtime.reclaimed`，并将清扫、`reclaimMcp` 与 `releaseMount` 调用挂在其下；非属主或旧 generation 跳过时不产生 Span。控制面、持久化、适配器与 Runtime Broker 的失败统一记录异常类型（`error.type`）、安全低基数领域错误码（`managed_agent.error_code`）与 `managed_agent.outcome`，不记录原始异常消息或堆栈。
   - `publication.upload` 包裹产物发布提交与对象存储 admission 准备期间的对象存储写入；≤ 64 KiB 内联写入、`seal`/`prefix` 扫描以及幂等提交重放不产生上传 Span（对象存储 `prepareAdmission` 重放仍会回检对象存储以防数据损坏，因此会照常产出上传/校验 Span）。新受理的发布操作将 `traceparent`/`tracestate` 写入 `ma_operation` 可空列，不参与 `request_digest` 且重放时不覆写。
   - `publication.verify` 仅在后台校验器实际认领到待校验任务后开启根 Span（空闲轮询与未认领跳过不产生 Span），Link 到 `ma_operation.traceparent`，并按分片、资源、终态、seal、prefix 记录校验字节数 `managed_agent.byte_length`；同步对象存储 admission 回读校验则作为子 Span 挂在当前请求下。
   - `artifact.read` 仅在会话与制品鉴权、revision/ETag/Range 校验及并发读取信号量全部通过后开启（拒绝、非法参数或限流请求不产生 Span），记录 `managed_agent.artifact_id`、`managed_agent.publication_id` 以及实际输出的 `managed_agent.byte_length`。
   - `package.prepare` 覆盖调用方截止时间未过期的拉取模式链接式 `prepare`、`inspect`、`preview` 请求，将 `traceparent`/`tracestate` 注入投递给 Hosted Harness 轮询器的无定向交换头，并记录暂存源文件 `managed_agent.byte_length` 与 `http.response.status_code`。上述 4 个存储/发布/制品/包准备 Span 失败时均仅记录异常类型。
   - `event_transport.publish` 与 `event_transport.consume` 覆盖 RocketMQ 的 `authoritative_journal` 与 `public_event` 通道（`PRODUCER` / `CONSUMER`）。`publish` 围绕 `sendAsync` 开启分离式 Span（并跨 `public_event` 后台队列透传提交线程上下文），将 `traceparent`/`tracestate` 注入 RocketMQ 消息 User Properties 且不改动规范信封字节，在收到回执或异步失败（解包 `CompletionException`）时结束；`consume` 从 User Properties 提取父上下文（缺失或格式非法时开启根 Span），并包装后台物化与唤醒加载执行器使下游调用保持在同一条 Trace 中。启动能力探针不产生 Span，两端失败均仅记录异常类型。
3. Automation、Channels、Child Workspace Git 操作、Side Queries、Client Files Relay Span：
   - 扫描驱动的工作（扫描器发起的 `automation.fire`、`channel.deliver` 的 reconcile、`child_workspace.git`）以及 `side_query.execute` 各自开启新 Trace。重试和后续步骤 Link 到已存储的上下文，而不是延长首个 Trace。
   - 手动触发的 Automation、Channel 与 Client Files 调用是对应 HTTP 请求的子 Span。
   - `child_workspace.git` 只覆盖拿到 Workspace 占用之后的 Git 工作，因此 Workspace 繁忙时不产生 Span。它没有 Link，靠父 Session 与 child run id 关联。
   - 失败只记录类型。异常消息可能引用载荷、Git 输出或 Provider 应答。occurrence key 绝不作为属性，因为其中可能含调用方的 `Idempotency-Key`。
4. OTLP 指标导出与低基数 MA 运维指标补齐：
   - `server/pom.xml` 引入 `<optional>true</optional>` 的 `io.micrometer:micrometer-registry-otlp`；`application.yml` 显式关闭 Spring Boot 默认的 `management.otlp.metrics.export.enabled`，在 `qwen.managed-agent.telemetry.metrics-export-enabled=true` 前保持零导出。
   - `otlp-metrics-endpoint`（`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`）原样直连不拼 `/v1/metrics`；缺省时由 `otlp-endpoint` 在无指标信号后缀时补全 `/v1/metrics`。当 `metrics-export-enabled=true` 且 `otlp-protocol=grpc` 且未显式配置 `otlp-metrics-endpoint` 时，启动校验直接拒绝。
   - `contracts` 暴露零依赖 `ManagedMetrics`（`ManagedMetrics.NOOP`），`server` 通过 `MicrometerManagedMetrics` 桥接到当前生效的 `MeterRegistry`（随 `HarnessClaimDemandGauges` 与 Spring Boot HTTP/JDBC/JVM 指标一并导出）。`JdbcHarnessRequestStore.find` 直接从现有 `ma_harness_request` 列（`gmt_create`、`delivered_at`、`gmt_modified`）计算数据库时钟下的 `queueWaitMillis` 与 `executionMillis`，无需改动表结构。

### 二点五期（审计加固与排障体验升级，2026-12-14）

1. **关闭态零开销与单 `BatchSpanProcessor`**：独立服务端 `ManagedAgentServerApplication` 默认排除 Spring Boot 的 `OpenTelemetryAutoConfiguration`、`OpenTelemetryTracingAutoConfiguration` 与 `MicrometerTracingAutoConfiguration`，仅在 `qwen.managed-agent.telemetry.enabled=true` 时通过条件配置桥接导入，彻底消除关闭态的后台 OTel 线程、10% 随机采样与 `MDC["traceId"]` 覆写问题。`ManagedTelemetryConfiguration` 将 `BatchSpanProcessor` 与 `ContextPropagators` 暴露为 Bean，避免开启态创建重复处理器。`OtelManagedTracer` 在 `context.makeCurrent()` 前读取旧 MDC、在 `Context.root()` 时清理残留 MDC，并在包装执行器中透传 `MDC["requestId"]`。
2. **断链、假绿与错误码修复**：
   - `LocalProcessRuntimeProvisioner` 实现 `configureTracer` 并包装 `submit()`；修复 `RuntimeBindingProvisioning.ensureBinding`、`RuntimeExecutionRecovery`、`RuntimeExecutionExternalShell`、`ExternalShellPublicationProducer`、`HttpRuntimeTransport.installExtensionPackage`/`.orTimeout` 与 `HarnessCoordinator` 丢租取消回调的异步上下文透传。
   - `ProducerRetryBuffer` 为缓冲消息捕获 `TraceContext` 以保持重试发送链路连续；`EventTransportConsumer` 在保持无条件 ACK 的前提下将解析/处理失败、结果状态与消息投递次数/延迟写入 `managed_agent.event_transport.consume`。
   - `HarnessCoordinator` 区分 `managed_agent.terminal` 与租约保持，在非抛异常的失败/延后/阻塞分支准确标记 `managed_agent.outcome` 与 `managed_agent.error_code`；`SessionLifecycleCoordinator`、`ActionResponseCoordinator`、`TaskCancelCoordinator`、`HarnessRequestChannel`、`HarnessPoolConnector.awaitClaim` 与 `ClientFilesRelayService` 补齐结果/错误码记录及关闭清理。
   - Hosted Harness 侧在 `telemetry.ts` 补齐 8 条 `/internal/hosted-harness/v1/managed-packages/*`（及 `/workspaces/:workspace/managed-packages/*`）路由，为 `wake-scheduler.ts` 与 `hosted-side-query.ts` 补齐 `withInteractionSpan`，在 `hosted-hook-session.ts` 补齐 `qwen-code.hook`，在 `managed-side-query-model.ts` 补齐 `qwen-code.llm_request`，在 `QueryStore.request` 注入内部 trace 头，并为 daemon/Harness 的 `writeStderrLineSafe` 自动附加 `[trace_id=... span_id=...]`。
3. **去噪、HTTP/Broker 富化、Druid 连接池指标与端到端关联**：
   - `ManagedTelemetryConfiguration` 改用 `PublicSurface.pathWithinApplication` 过滤 6 条 SSE 长连接、`/internal/runtime-broker/v1/**`、`/actuator/health*`、`/actuator/info`、`/internal/managed-harness-work/v1/poll`、`*/heartbeat`、`writers:renew`、`user-messages:claim`、`events:ingest`、`deliveries:claim`；新增 `ManagedServerRequestObservationConvention`（低基数 `managed_agent.surface`；高基数仅进 Span 的 `managed_agent.tenant_id`、`session.id`、`managed_agent.request_id`）；新增 Druid 连接池 `MeterBinder`（`jdbc.connections.active`/`idle`/`max`/`min`、`druid.connections.wait_threads`/`connect_error_count`）。
   - Node 侧 `UndiciInstrumentation` 忽略 `/internal/managed-harness-work/v1/poll`，`HttpInstrumentation` 忽略内存 `x-qwen-local-dispatch: 1` 重复 Span；`config.ts` 兼容读取 `OTEL_EXPORTER_OTLP_PROTOCOL` 并将 `http/protobuf` / `http/json` 归一为 `'http'`。
   - Runtime Worker 保持零 OTel SDK 边界，仅校验并轻量透传入站 `traceparent`/`tracestate` 至内部回调（`remote-shell-result-publication.ts` → Java 工具发布、`managed-shell-publisher.ts` → Hosted Harness shell-publisher）。
   - 新增 `TraceIdResponseFilter` 回传 `X-Trace-Id`、`ApiExceptionHandler` 错误体附带可选 `trace_id`；`managed-local-serve.ts` 放行 `QWEN_MANAGED_AGENT_TELEMETRY_*` 并区分 Harness `OTEL_SERVICE_NAME`；`managed-local-web.ts` 与 CORS 透传 `traceparent`/`tracestate`/`X-Request-Id`/`X-Trace-Id`；WebShell 在 HTTP 错误详情中展示 `traceId`。

### 三期（压测加固与运维生态）

1. 在高并发 Turn 压测下量化 CPU/GC/延迟开销（验证关闭态零损耗、开启态可控）。
2. 补齐 Docker / systemd / Helm / ARMS / Jaeger 协同配置参考文档。

## 7. 约束、风险与缓解措施

| 风险                                                           | 缓解措施                                                                                                                                                                                                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Collector 不可用或导出变慢阻塞控制面线程**                   | 使用有界队列与短超时的 `BatchSpanProcessor`，队列满时直接丢弃；任何遥测异常均在内部捕获，绝不影响业务与数据库事务。                                                                                                                              |
| **虚拟线程 / `CompletableFuture` 上下文丢失或串线**            | 通过 `ManagedTracer.wrap(ExecutorService)` 包装托管执行器；异步边界显式传递或从 DB 恢复 `TraceContext`；`SpanScope` 统一使用 `try-with-resources` 关闭。                                                                                         |
| **破坏幂等摘要或 journal 哈希链**                              | `traceparent`/`tracestate` 独立存放在可空列，完全不进入 `payload_digest`、`request_digest` 和 `ma_session_journal_tx`；单测验证携带不同 `traceparent` 时摘要与幂等重放行为完全一致。                                                             |
| **20s 轮询、健康检查或 50ms 定时扫描制造海量噪音 Span**        | 过滤 `/actuator/health*`、`/internal/managed-harness-work/v1/poll` 与心跳的 HTTP Server Span，只对真实业务交互（`managed_agent.harness.exchange`）和有效 claim/dispatch 打点。                                                                   |
| **向第三方 LLM 泄露 `traceparent` 或向 Worker 泄露 OTLP 凭证** | Hosted Harness 对第三方 LLM 的传播继续受 `outboundCorrelation.propagateTraceContext=false` 控制；仅在第一方 Broker/Session Store 客户端显式注头；保留 `LocalProcessRuntimeProvisioner.removeControlPlaneEnvironment`。                           |
| **滚动升级期间 Java 与 Hosted Harness 版本错配**               | 传播头纯增量且向后兼容：旧版 Harness 忽略或透传未知头，旧版 Java 允许 DB 列为 `NULL`，不会拒绝请求。同一条 pull 队列消息被重新拉取或重试投递时，会有意复用持久化在 `headers_json` 中的 `traceparent`，确保重试执行与原始派发 Span 保持因果关联。 |
| **嵌入式宿主未引入可选 OTel JAR 时启动失败**                   | 所有 OTel/Micrometer Tracing Bean 均受 `@ConditionalOnClass` 与 `@ConditionalOnProperty` 保护，缺省回退至 `ManagedTracer.NOOP`，并在 embedding-host 夹具中回归验证。                                                                             |

## 8. 验证计划与验收标准

### 自动化验证

- **架构与打包**：`ModuleArchitectureTest` 通过；`contracts`、`control-plane`、`runtime-*`、`persistence`、`adapters` 无 Spring/OTel/Micrometer 编译依赖回归；embedding-host 在无可选 OTel JAR 场景下启动通过；可执行 JAR 正常打包。
- **Java 单测与 H2/MySQL 验证**（在 `verification` 中使用内存 OTel `SpanExporter`）：
  - 关闭态（`enabled=false`）零 Span 输出，摘要与响应逐字节一致。
  - W3C `traceparent`/`tracestate` 非法值安全丢弃；`ma_turn` 与 `ma_operation` 幂等重试不改写原 `traceparent`、摘要一致且产生 Span Link。
  - 虚拟线程与 `CompletableFuture` 跨线程验证：`HarnessCoordinator` → `HarnessPoolConnector` → `HarnessRequestChannel` → `HttpRuntimeTransport` 父子关系完整。
  - 噪音过滤验证：`/actuator/health` 与空闲 `/internal/managed-harness-work/v1/poll` 不产生冗余服务端 Span。
  - 真实 MySQL 8.4 集成验证：`V1__managed_schema.sql` 初始化及 Turn/Operation 列持久化正常。
- **TypeScript 单测**（`packages/cli` 与 `packages/core`）：
  - Hosted Harness Turn 单测验证在入站 `traceparent` 下正确输出 `qwen-code.interaction`、`qwen-code.llm_request`、`qwen-code.tool`、`qwen-code.tool.execution`、`qwen-code.tool.blocked_on_user` 和 `qwen-code.subagent` 及标准 GenAI 属性。
  - `hosted-workspace-broker.ts` 与 `http-managed-session-store.ts` 单测验证在 `outboundCorrelation.propagateTraceContext=false` 时内部请求依然携带 `traceparent`，而第三方 LLM 请求不携带。
  - `packages/cli/src/serve/server/telemetry.test.ts` 验证 Hosted Harness 路由均命中规范低基数 `http.route`。
- **端到端 Hosted 集成测试**：
  - 真实 `managed-agent-server` + 真实 `qwen serve --profile hosted-harness` 对接本地 OTLP Stub Receiver：
    1. 携带入站 `traceparent` 提交 Turn → 验证同一 `traceId` 完整串联 Java HTTP → `turn.admit` → `turn.dispatch` → `harness.exchange` → Hosted Harness `daemon.request` → `qwen-code.interaction` → `qwen-code.llm_request` + `qwen-code.tool` → `qwen-code.tool.execution` → Runtime Broker `runtime.tool_execute` → `runtime.worker_call` → Session Store `session_store.commit`。
    2. 触发审批 Parking + 审批通过 + Wake 恢复 → 验证 `turn.wake` 与恢复执行的 `qwen-code.interaction` 通过 Span Link 正确关联到原 `ma_turn.traceparent`。
- **配置与构建检查**：`scripts/generate-managed-agent-configuration-reference.mjs` 校验通过；TS 侧 `npm run build && npm run typecheck` 通过；Java 侧 Checkstyle 与 SpotBugs 通过。

### 验收标准

1. `telemetry.enabled=false` 时，现有单测、MySQL、Hosted 及 embedding-host 套件全部无回归。
2. Java 与 Hosted Harness 同时开启 `telemetry.enabled=true` 时，单个 `traceId` 可在 OTLP 后端完整展示请求 → 调度 → Agent 推理 → 工具执行 → 存储提交全链路，且 Hosted Harness 产出与 `qwen serve` 对齐的核心 GenAI/Agent Span 体系。
3. 延迟 Wake/恢复与异步 `ma_operation` 通过 Span Link 准确回连原受理 Trace，且不影响任何幂等摘要或 journal 哈希链。
4. 不导出任何凭证、Token 或未显式开启的敏感 prompt/tool 内容。

## 9. 已确认范围决策

1. **Java 侧 OTLP 默认协议**：默认 `http/protobuf`（最适配阿里云 AgentLoop / ARMS HTTP 接入点与七层代理），兼容将别名 `http` 归一映射到 `http/protobuf`，并支持 `grpc`。`otlp-traces-endpoint` 原样直连不拼后缀。
2. **一期 Runtime Broker 范围**：包含 `tool_execute` + `provision` + `worker_call`（`HttpRuntimeTransport` 注入 `traceparent`），使冷启动供给与单次工具执行在一期即端到端可见。
3. **一期信号范围**：仅做 Traces 导出；OTLP Metrics 导出（`micrometer-registry-otlp`、`metrics-export-enabled`、`otlp-metrics-endpoint`）留在二期。
4. **Hosted Harness HTTP 编码后续备忘**：Node.js 侧 `qwen-code` 当前 `otlpProtocol="http"` 使用 OTLP/HTTP JSON，`otlpProtocol="grpc"` 使用 gRPC/protobuf。若特定 AgentLoop 网关要求 Node.js 侧也强制使用 HTTP/protobuf，后续可在 `packages/core/src/telemetry/sdk-exporters-http.ts` 评估补充 `@opentelemetry/exporter-trace-otlp-proto` 选项。
