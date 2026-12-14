# Managed Agent Worker 与 Harness 链路阶段耗时设计

[English](2026-12-14-managed-agent-trace-phase-timings.md) | [简体中文](2026-12-14-managed-agent-trace-phase-timings.zh-CN.md)

状态：已针对 [issue #20537](https://github.com/QwenLM/qwen-code/issues/20537) 完成实现并完成本地聚焦验证（[Managed Agent OpenTelemetry 集成设计](2026-12-08-managed-agent-otel-integration.zh-CN.md)的后续工作）；完整 CI 验收待通过。

## 1. 问题背景

当前保留的 Managed Agent Turn OpenTelemetry 链路中，`managed_agent.harness.exchange` 与 `managed_agent.runtime.worker_call` 仅暴露总耗时，无法在单次请求维度拆分内部阶段耗时：

- **Harness 拉取交换（`managed_agent.harness.exchange`）**：在一次实测 Turn 中，客户端交换 Span 耗时约 151 ms，而 Hosted Harness Prompt 处理器仅耗时约 37 ms。`JdbcHarnessRequestStore.find()` 已通过数据库时钟计算出 `queueWaitMillis`（`delivered_at - gmt_create`）与 `executionMillis`（`gmt_modified - delivered_at`），`HarnessRequestChannel` 也已将它们送入 Micrometer 聚合直方图（`managed.harness.exchange.queue.wait`、`managed.harness.exchange.execution`）；但 `ma_harness_request` 行会在 deadline 保留期到期和 Session 退役时被清理，事后排查单条链路时这些数据库耗时已经消失，只能通过 Span 持久化携带。
- **Worker HTTP 调用（`managed_agent.runtime.worker_call`）**：在同一次 Turn 中，Worker 认证客户端 Span 耗时约 218 ms，而网关服务端 Span 仅覆盖约 42 ms。`HttpRuntimeTransport.post()` 当前在开启 Span 之前解析 `endpoint(lease)`，且未记录任何区分请求准备、等待响应头、消费响应体以及适配器层传输/端点准备的阶段属性。

## 2. 目标与非目标

### 目标

1. 为 `managed_agent.harness.exchange` 附加单请求阶段耗时与有界结果标签（`enqueue_ms`、`queue_wait_ms`、`execution_ms`、`queue_outcome`、`execution_outcome`），同时保持既有 Micrometer 聚合指标不变且与 Span 数值口径一致。
2. 为 `managed_agent.runtime.worker_call` 附加已观测到的客户端阶段耗时与有界结果标签（`prepare_ms`、`response_headers_ms`、`response_body_ms`、适配器可选上报的 `dns_ms` / `connect_ms` / `tls_ms` 与 `outcome`），并将 `endpoint(lease)` 移入 Span 内执行，使准备阶段覆盖端点解析。
3. 在 `runtime-http` 中引入零新增依赖的窄 HTTP 适配器接缝（`WorkerHttpAdapter` + `PhaseObserver`），默认由 `java.net.http.HttpClient` 实现；自定义或嵌入宿主的 HTTP 适配器可在同一条链路上报 DNS、TCP 连接与 TLS 耗时，不可用阶段（及连接复用时的建连阶段）保持缺失。
4. 在适配器边界保持适配器专属准备阶段的可观测性：在 `runtime-ssh` 中将 `SshConnectionManager.resolveEndpoint()` 追踪为 `managed_agent.runtime.worker_call` 下的子 Span（`managed_agent.runtime.ssh.resolve_endpoint`），不让 `runtime-http` 耦合 SSH 细节。

### 非目标

- 不替换 `java.net.http.HttpClient`，也不向 `runtime-http` 或 `server` 引入第三方 HTTP 客户端依赖（如 OkHttp、Apache HttpClient 5、Reactor Netty）。
- 不扩展 `ManagedTracer` SPI 属性类型（全部新增耗时均通过既有 `setAttribute(String, long)` 以 `long` 毫秒上报）。
- 不引入数据库 DDL 变更、OpenAPI 变更或高基数标签（禁止上报 payload、凭据、主机名、socket 路径或逐请求 URL）。
- 不改变遗留 v2 非 managed-context `attest()` 的 Span 结构（该路径刻意直接注入调用方 Span）。

## 3. 方案设计

所有新增耗时属性统一放在 `managed_agent.*` 命名空间下，采用 `long` 毫秒（单调时钟使用 `TimeUnit.NANOSECONDS.toMillis(Math.max(0L, nanos))`，数据库时间戳差值使用 `Math.max(0L, millis)`）。不可用或未观测到的阶段直接省略，不写入 `-1` 或伪造的 `0`。

### 3.1 Harness 交换（`managed_agent.harness.exchange`）

位置：`packages/managed-agent-server/adapters/src/main/java/com/alibaba/qwen/code/managedagent/harness/HarnessRequestChannel.java`。

| 属性                                               | 类型     | 优先级与数据来源                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `managed_agent.harness.exchange.enqueue_ms`        | `long`   | 使用进程单调时钟（`System.nanoTime()`）测量 `requests.enqueue(...)` 耗时，并在 `finally` 中记录（即便 `enqueue()` 抛异常）。由于 `gmt_create` 在 SQL 事务返回前写入，该区间可与 `queue_wait_ms` 重叠。                                                                                                                                                                                                 |
| `managed_agent.harness.exchange.queue_wait_ms`     | `long`   | 沿用 `recordExchangeDurations()` 优先级：优先取数据库 `outcome.queueWaitMillis()`（`delivered_at - gmt_create`，未投递过期时为 `gmt_modified - gmt_create`）；否则在观测到投递时回退单调时钟 `observedDeliveredAt - enqueueStartedAt`；否则在未投递终态（`negotiated`、`holder_changed`、`timed_out`、`expired`、`interrupted`）回退 `finishedAt - enqueueStartedAt`。数据库值与单调边界均缺失时省略。 |
| `managed_agent.harness.exchange.execution_ms`      | `long`   | 对已投递请求沿用 `recordExchangeDurations()` 数据库优先口径：优先取数据库 `outcome.executionMillis()`（`gmt_modified - delivered_at`，`ANSWERED` 为投递到持久应答耗时，已投递 `EXPIRED` 为投递到过期耗时）；否则在观测到投递时回退单调时钟 `finishedAt - observedDeliveredAt`。未投递（`executionOutcome == null`）或未观测到投递边界（如观测投递前即 `GONE`）时省略。                                 |
| `managed_agent.harness.exchange.queue_outcome`     | `String` | 有界标签：`delivered`、`negotiated`、`holder_changed`、`timed_out`、`expired`、`interrupted`。                                                                                                                                                                                                                                                                                                         |
| `managed_agent.harness.exchange.execution_outcome` | `String` | 有界标签（仅已投递/存在执行阶段时上报）：`ok`、`client_error`、`server_error`、`timed_out`、`expired`、`interrupted`。                                                                                                                                                                                                                                                                                 |

既有 `ManagedMetrics` 调用（`recordHarnessExchangeQueueWait`、`recordHarnessExchangeExecution`）保持原有标签、优先级与纳秒值不变。在 `JdbcHarnessRequestStore` 路径下，Span 上的 `queue_wait_ms` / `execution_ms` 与 `Outcome.queueWaitMillis()` / `Outcome.executionMillis()` 以及 Micrometer 直方图完全一致。

### 3.2 Worker HTTP 传输（`managed_agent.runtime.worker_call`）

位置：

- `packages/managed-agent-server/runtime-http/src/main/java/com/alibaba/qwen/code/runtimebroker/adapter/WorkerHttpAdapter.java`
- `packages/managed-agent-server/runtime-http/src/main/java/com/alibaba/qwen/code/runtimebroker/adapter/HttpRuntimeTransport.java`

#### 可插拔 HTTP 适配器接缝

在 `runtime-http` 中新增紧凑的函数式接口 `WorkerHttpAdapter`：

- `CompletableFuture<HttpResponse<HttpRuntimeTransport.BoundedBody>> sendAsync(HttpRequest request, int responseLimit, PhaseObserver phases)`
- `default boolean followsRedirects()`，默认返回 `false`
- `PhaseObserver` 回调接口：`recordDns(long durationNanos)`、`recordConnect(long durationNanos)`、`recordTls(long durationNanos)`、`recordResponseHeaders(long durationNanos)`、`recordResponseBody(long durationNanos)`，并提供 `PhaseObserver.NOOP`
- 静态工厂 `WorkerHttpAdapter.fromHttpClient(HttpClient)`（供 `HttpRuntimeTransport` 所有既有构造函数作为默认适配器）及 `WorkerHttpAdapter.response(...)`（便于自定义适配器构造 `HttpResponse<BoundedBody>`）

`HttpRuntimeTransport` 保留全部既有公有/包级构造函数不变，并新增接受 `WorkerHttpAdapter`（及可选 `endpointResolver`）的构造函数。默认 JDK `HttpClient` 适配器上报：

- `response_headers`：在 `HttpResponse.BodyHandler.apply(ResponseInfo)` 触发时记录（`System.nanoTime() - sendStartedAt`），准确对应响应状态行与响应头到达时刻。
- `response_body`：在 `BoundedBodySubscriber` 的 `onComplete()` 及 `onNext()` 触发上限溢出完成时、在 `body.complete(...)` 之前记录（`System.nanoTime() - headersReceivedAt`）；在 `onError(...)` 中不记录。
- `dns`、`connect`、`tls` 保持缺失，因为 `java.net.http.HttpClient` 未公开暴露这些钩子。

#### `HttpRuntimeTransport.post()` 的请求准备与结束生命周期

1. 在启动分离式 `managed_agent.runtime.worker_call`（`CLIENT`）Span 之前捕获 `inCaller = tracer.inCurrentContext()` 与 `prepareStartedAt = System.nanoTime()`。
2. 在 `span.makeCurrent()` 作用域内执行 `endpoint(lease).resolve(path)`、构建 `HttpRequest`、注入 `traceparent`/`tracestate`、记录 `prepare_ms` 并调用 `adapter.sendAsync(httpRequest, responseLimit, timings)`。这样端点解析适配器及同步适配器准备阶段都归属在 `managed_agent.runtime.worker_call` 之下，而下游 `exchange.whenCompleteAsync(..., inCaller)` 仍恢复到调用方 Span 上下文。
3. 严格在 `span.end()` 之前，通过既有单次门控 `spanEnded` 原子标志（或同步准备/发送失败时的 `catch` 分支）一次性写入已观测到的阶段属性与有界结果标签。

| 属性                                                    | 类型     | 产出预期             | 含义                                                                                                                       |
| ------------------------------------------------------- | -------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `managed_agent.runtime.worker_call.prepare_ms`          | `long`   | 必然产出（始终存在） | 端点解析 + `HttpRequest` 构建 + 链路头注入（截至 `sendAsync`，或截至准备失败）。                                           |
| `managed_agent.runtime.worker_call.dns_ms`              | `long`   | 机会性（适配器上报） | DNS 解析耗时；JDK `HttpClient` 与连接复用时缺失。                                                                          |
| `managed_agent.runtime.worker_call.connect_ms`          | `long`   | 机会性（适配器上报） | TCP 建连耗时；JDK `HttpClient` 与连接复用时缺失。                                                                          |
| `managed_agent.runtime.worker_call.tls_ms`              | `long`   | 机会性（适配器上报） | TLS 握手耗时；JDK `HttpClient`、明文 HTTP 与连接复用时缺失。                                                               |
| `managed_agent.runtime.worker_call.response_headers_ms` | `long`   | 收到响应头时产出     | 从 `sendAsync` 到响应头到达（`BodyHandler.apply`）的耗时；在响应头到达前失败/超时/取消时缺失。                             |
| `managed_agent.runtime.worker_call.response_body_ms`    | `long`   | 响应体消费完成时产出 | 从响应头到达至 `BoundedBodySubscriber` 消费完成（含溢出截断完成）的耗时；否则缺失。                                        |
| `managed_agent.runtime.worker_call.outcome`             | `String` | 必然产出（始终存在） | 有界标签：`ok`、`http_error`、`overflow`、`protocol_error`、`prepare_error`、`timed_out`、`cancelled`、`transport_error`。 |

### 3.3 适配器专属准备边界（`runtime-ssh`）

位置：

- `packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/runtimebroker/spi/SshConnections.java`
- `packages/managed-agent-server/runtime-ssh/src/main/java/com/alibaba/qwen/code/runtimebroker/provisioning/ssh/SshConnectionManager.java`
- `packages/managed-agent-server/runtime-ssh/src/main/java/com/alibaba/qwen/code/runtimebroker/provisioning/ssh/SshRuntimeProvisioner.java`
- `packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/config/runtime/EmbeddedRuntimeBroker.java`

`SshConnections` 增加向后兼容的默认方法 `default void configureTracer(ManagedTracer tracer) {}`，由 `SshRuntimeProvisioner.configureTracer(...)` 与 `EmbeddedRuntimeBroker.configureTracer(...)` 透传 `ManagedTracer`，保持 `ManagedAgentConfiguration.managedSshConnections(ManagedAgentProperties)` 签名不变。

`SshConnectionManager.resolveEndpoint(RuntimeLease)` 开启 `INTERNAL` Span `managed_agent.runtime.ssh.resolve_endpoint`（在 `post()` 期间自动挂在 `managed_agent.runtime.worker_call` 之下）。异常时仅记录异常简单类名（`setError(type, null)`），保留原异常且不泄漏路径或主机信息。

| 属性                                       | 类型      | 含义                                                                                 |
| ------------------------------------------ | --------- | ------------------------------------------------------------------------------------ |
| `managed_agent.runtime.ssh.route_kind`     | `String`  | 有界标签：`direct` 或 `forwarded`（未知 lease 冲突导致路由前失败时省略）。           |
| `managed_agent.runtime.ssh.connection_ms`  | `long`    | `connection(route.node())` 检查/建立 ControlMaster 的耗时；仅 `forwarded` 路由存在。 |
| `managed_agent.runtime.ssh.forward_reused` | `boolean` | 复用既有就绪 `-L` 转发时为 `true`，否则为 `false`；仅 `forwarded` 路由存在。         |
| `managed_agent.runtime.ssh.forward_ms`     | `long`    | 建立 `-L` 端口转发的耗时；仅 `forward_reused == false` 时存在，复用转发时保持缺失。  |

## 4. 设计决策与约束

- **零新增依赖**：`runtime-http` 维持仅依赖 JDK 21 + `contracts` + `fastjson2`。`ModuleArchitectureTest` 强制的模块依赖矩阵完全保留（`contracts` 不依赖 `java.net.http`；`runtime-http` 不依赖 `runtime-ssh` 或 Spring）。
- **整型毫秒（`long` `*_ms`）**：与 `ManagedTracer`、`HarnessRequestStore.Outcome`（`Long` 毫秒）及仓库既有 `*_ms` 约定一致，无需扩充 `ManagedTracer` 接口。
- **`span.end()` 前单次提交属性**：`WorkerCallTimings` 以 `AtomicLong`（`-1L` 表示未设置）保存已观测纳秒耗时，仅在 `spanEnded.compareAndSet(false, true)` 门控内（或同步 `catch` 中）写入 Span，杜绝超时/取消路径上的竞态写入。
- **不记录敏感或无界数据**：新增 Span 与属性不包含 payload、bearer token、lease 密钥、SSH 主机名、socket 路径或逐请求 URL。

## 5. 验证计划与验收标准

### 验收标准

1. **Harness 交换**：
   - 成功的拉取式 Prompt 链路（`POST /session/:id/prompt`）记录 `managed_agent.harness.exchange.enqueue_ms`、`queue_wait_ms`、`execution_ms`、`queue_outcome=delivered` 与 `execution_outcome=ok`。
   - `queue_wait_ms` 与 `execution_ms` 与 `HarnessRequestStore.Outcome`（`delivered_at - gmt_create`、`gmt_modified - delivered_at`）一致，且在 `ma_harness_request` 清理/删除后仍在 Span 上可见。
   - 失败、过期、holder 切换、能力协商、中断及入队失败路径仅上报已观测阶段和有界结果标签，既有 Micrometer 直方图行为保持不变。
2. **Worker 调用**：
   - 在默认 JDK `HttpClient` 适配器下，成功的 managed-context Worker `attest` 链路记录 `prepare_ms`、`response_headers_ms`、`response_body_ms` 与 `outcome=ok`，`dns_ms`、`connect_ms`、`tls_ms` 保持缺失。
   - 使用提供 DNS/connect/TLS 的自定义 `WorkerHttpAdapter` 时，新建连接的 Span 记录对应阶段，复用连接的 Span 省略建连阶段。
   - 失败、超时（响应头前与响应体中）、取消、HTTP 非 200、响应溢出与准备失败均保留既有错误/异常结果，且仅上报失败前已观测到的阶段。
   - 既有链路上下文传播（`traceparent`/`tracestate` 注入与异步续接恢复调用方 Span）保持不变。
3. **SSH 适配器边界**：
   - `SshConnectionManager.resolveEndpoint()` 作为 `managed_agent.runtime.worker_call` 的子 Span 产出 `managed_agent.runtime.ssh.resolve_endpoint`，首次建立转发时记录 `connection_ms` 与 `forward_ms`（`forward_reused=false`），复用转发时省略 `forward_ms`（`forward_reused=true`）。
4. **模块边界与代码质量**：
   - `ModuleArchitectureTest`、双套 Checkstyle（`qwen-code-checks.xml` + `checkstyle.xml`）及 SpotBugs 在变更模块全部通过。

### 验证状态

本地验证记录（macOS aarch64、JDK 21.0.8、Maven 3.9.12、隔离 `-Dmaven.repo.local`，同仓 `qwencode-sdk` 已重新安装）：

- **聚焦单元 / H2 测试套件（全部通过）**：
  - `HarnessRequestChannelTraceTest`（5/5）、`HarnessExchangeMetricsTest`（3/3）、`HarnessRequestChannelTest`（21/21）
  - `HttpRuntimeTransportPhaseTimingTest`（3/3）、`HttpRuntimeTransportTest`（86 运行、0 失败、1 既有跳过）、`ManagedTracePropagationTest`（3/3）
  - `SshConnectionManagerTest`（17/17）、`SshRuntimeProvisionerTest`（11/11）、`SshRuntimeWiringTest`（4/4）
  - `ExternalWorkspaceProvisionerTest`（52/52）、`ModuleArchitectureTest`（1/1）
- **静态检查**：全部 14 个模块双套 Checkstyle（`qwen-code-checks.xml` + `checkstyle.xml`）均为 0 违规；全部 12 个生产模块 SpotBugs 均为 0 告警。
- **待 CI 门禁**：完整未过滤 Java reactor、MySQL 集成 profile 与 Hosted 集成/故障 profile 仍由 CI 负责；最终验收待对应 CI 运行通过。
