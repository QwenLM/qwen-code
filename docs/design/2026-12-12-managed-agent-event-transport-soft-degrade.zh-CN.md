# EventTransport 软降级启动与后台重连

[English](2026-12-12-managed-agent-event-transport-soft-degrade.md) | [简体中文](2026-12-12-managed-agent-event-transport-soft-degrade.zh-CN.md)

状态：已实现（修复 [#14249](https://github.com/QwenLM/qwen-code/issues/14249)，MQ3 发现 3），2026-12-12。

## 1. 问题与现状

开启 `qwen.managed-agent.event-transport.enabled=true` 后，EventTransport 的所有运行时路径都是尽力而为的：SQL 提交从不等待 broker，消费者以 SQL 为准对账，已运行节点在 RocketMQ 故障期间照常服务 Turn。但启动期只要 broker 不可达，Spring 应用上下文就会直接启动失败：

1. `RocketMqEventClients.producer()` 在返回 bean 前会同步执行 `verifyLiteTopicCapability()`、构建 RocketMQ `Producer` 并执行 `verifyTopicAcceptsLiteMessages()`。
2. `RocketMqEventClients.owner()` 和 `RocketMqEventClients.wake()` 会同步构建 `LitePushConsumer`（其 `startAsync().awaitRunning()` 会同步拉取 topic 路由）并订阅 `wakeBootstrapLiteTopic`。
3. `verifyLiteTopicCapability()`、`verifyTopicAcceptsLiteMessages()` 与 `wake()` 捕获宽泛异常，把传输超时（`DEADLINE_EXCEEDED`、`UNAVAILABLE`）包装成与配置错误（缺少 LITE 组或 NORMAL topic）相同的 `IllegalStateException` 报错。

结果是：在 RocketMQ 故障期间，任何控制面节点崩溃重启、扩容或滚动发布都会拒绝启动，直到运维手动关闭该特性开关。

## 2. 目标与非目标

### 目标

- 区分**不可达**（gRPC/网络层无任何应答）与**不具备能力/被拒绝**（broker 有应答但拒绝 LiteTopic、LITE 主题类型或必需的 LITE 消费组）。
- 启动时若 broker 不可达，允许控制面节点以 `DEGRADED_UNREACHABLE` 状态正常启动：生产者按运行时尽力而为语义带警告丢弃信封，消费者空转，后台重连循环按指数退避（1s 至 15s）重试。
- 保留 `#13200` 对不具备能力或配置错误 broker 的启动快速失败契约（含 TLS/协议不匹配与不确定异常的 fail-closed 失败）。
- 后台重连在激活生产者与消费者通道前必须完整重跑两项能力探针（`verifyLiteTopicCapability` 与 `verifyTopicAcceptsLiteMessages`），确保故障恢复后若 broker 配置错误绝不静默承载流量；此时转为 `DEGRADED_MISCONFIGURED` 并输出 `ERROR` 日志与健康详情而不崩溃运行中节点，待 broker 配置修复后自动恢复。
- 提供可选的 Actuator `eventTransport` `HealthIndicator`（已连接为 `UP`，降级时使用映射为 HTTP 200 的自定义 `DEGRADED` 状态），且不将其加入 Kubernetes `readiness` 探针组。
- 反转 `EventTransportMultiNodeGate` 的长时故障行，验证 proxy 冻结期间开开关重启的节点可软降级启动并服务 Turn，proxy 恢复后无需再次重启即自动重连并承载唤醒。

### 非目标

- 新增生产者重试缓冲（`#14250`）或对共享唤醒 bootstrap LiteTopic 分片（`#14251`）。
- 新增面向运维的 RocketMQ ACL/TLS/namespace 配置项或 Helm Chart `eventTransport` 接入（由后续 PR 跟进）。
- 改变开关关闭（`enabled=false`）时的行为：关闭时不注册任何 EventTransport bean、定时任务或 `HealthIndicator`。

## 3. 设计决策

| 决策                                             | 选择                                                                                                                                                                                                                                                                                                                                                                                                                        | 理由                                                                                                                                                                                     |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 失败分类（`RocketMqEventClients.isUnreachable`） | 仅当异常链中不存在具体的 RocketMQ `ClientException` 子类（由 `StatusChecker` 抛出）且不存在 `SSLException`，同时包含 shaded gRPC 的 `StatusRuntimeException` / `StatusException`（状态码为 `DEADLINE_EXCEEDED` 或 `UNAVAILABLE`）或 JDK 网络/超时异常（`ConnectException`、`UnknownHostException`、`NoRouteToHostException`、`SocketTimeoutException`、`TimeoutException`）时返回 `true`。其余一律 fail-closed（`false`）。 | 明确区分瞬态连通性故障与持久性 broker 拒绝、非 gRPC/TLS 协议不匹配，避免配置错误的部署静默降级（`#13200`）。                                                                             |
| 生命周期协调                                     | 由 `RocketMqEventClients` 统一持有延迟委托的 `Publisher`（`Supplier<Producer>`）和 `EventSubscriptions` 句柄。启动期的五个 broker 触点任意一处命中不可达时，均分离并关闭已创建的 RocketMQ 客户端，统一进入 `DEGRADED_UNREACHABLE`。                                                                                                                                                                                         | 避免半连接状态，防止启动中途失败或关闭竞争时泄漏 RocketMQ 通道，并让 `EventTransportConfiguration`、`LiteTopicEventTransport` 和 `LiteTopicPublicEventTransport` 保持简洁。              |
| 后台重连与重跑探针                               | 在 `eventTransportScheduler` 现有的 `eventTransportOwnerReconcileTask` 中驱动 `provider.reconnectIfNeeded()`，采用指数退避（初始 `1s`，上限 `15s`）。在锁外用局部变量完成探针和全部客户端构建，仅在未关闭时原子挂载，并在转为 `CONNECTED` 后立即执行一次 `owners.reconcile()`。                                                                                                                                             | 复用独立的 EventTransport 调度线程，已连接时为 `volatile` 快路径零开销；保证恢复流量前重跑两项能力探针，并在恢复瞬间补齐本节点持有 Session 的订阅。                                      |
| 健康检查与就绪隔离                               | 注册可选的 `eventTransportHealthIndicator`（按 Actuator `HealthIndicator` 类条件装配），按状态上报 `UP`（`CONNECTED`）、`Status("DEGRADED")`（`DEGRADED_UNREACHABLE` / `DEGRADED_MISCONFIGURED`）或 `UNKNOWN`（`IDLE` / `CLOSED`），附带 `state`、`endpoints`、`topic`、`reconnectAttempts` 和 `lastError`；不加入 `MANAGEMENT_ENDPOINT_HEALTH_GROUP_READINESS_INCLUDE`。                                                   | Spring Boot 默认 `SimpleHttpCodeStatusMapper` 将自定义 `DEGRADED` 映射为 HTTP 200，保证 broker 故障期间 `/actuator/health` 聚合状态与 readiness 探针不受影响，同时对外暴露完整诊断信息。 |

## 4. 下游消费者与边界

- `adapters`（`RocketMqEventClients`、`LiteTopicEventTransport`、`LiteTopicPublicEventTransport`）：承担全部 RocketMQ/shaded gRPC 异常分类、延迟委托和重连状态流转，严格遵守 `ModuleArchitectureTest`（`server` 不得 import `org.apache.rocketmq.*`）。
- `server`（`EventTransportConfiguration`）：在两个消费者通道注册完毕后将 `provider.reconnectIfNeeded()` 接入 `eventTransportOwnerReconcileTask`，并添加可选的 `TransportHealth` 指示器。
- `verification`：
  - `RocketMqEventClientsTest`：覆盖 `isUnreachable` 分类、指数退避、重连时完整重跑能力探针、启动中途不可达清理、恢复后配置错误降级及修复自愈、以及并发关闭竞态。
  - `EventTransportConfigurationTest`：覆盖开关关闭零 bean 隔离（含 `HealthIndicator`）、TLS 不匹配快速失败、不可达软降级启动与 `DEGRADED` 健康状态、以及后台重连恢复。
  - `EventTransportMultiNodeGate`：反转长时故障行，验证 proxy 冻结期间开开关软降级启动，恢复后无需重启即可发布和消费唤醒。
  - `EventTransportBrokerGate`：`aMisconfiguredBrokerFailsStartup` 保持不变，继续对 NORMAL topic 和缺失的 LITE 组快速失败。
- 配置文档（`packages/managed-agent-server/configuration-descriptions.json` 及自动生成的 `docs/users/managed-agent-configuration-reference{,.zh-CN}.md`）与既有 EventTransport 设计文档（`2026-10-04-managed-agent-event-transport{,.zh-CN}.md`、`2026-10-14-managed-agent-event-transport-mq3{,.zh-CN}.md`）：双语同步更新。

## 5. 风险与运维说明

- **`endpoints` 拼写错误指向不可达端口**：由于 TCP 连接被拒与 DNS 解析失败归类为 `DEGRADED_UNREACHABLE`，指向无效主机/端口的拼写错误会进入降级状态而非直接退出进程。运维可通过启动 `WARN`（`event-transport broker unreachable at <endpoints>`）与 `components.eventTransport`（`status: DEGRADED`）即时识别。
- **经典 4.x broker 静默断开 TCP 连接**：若非 gRPC 对端返回非 TLS 字节或 HTTP/2 协议错误（`SSLException`、`INTERNAL`、`UNIMPLEMENTED`），启动会立即 fail-closed 失败；若对端未回任何字节即直接重置 TCP，客户端会收到 `UNAVAILABLE` 并停留在降级空转状态，绝不静默承载损坏流量。

## 6. 验证计划与验收标准

### 验证计划

- `packages/managed-agent-server` 聚焦单元测试 + Checkstyle + SpotBugs：
  `RocketMqEventClientsTest`、`EventTransportConfigurationTest`、`LiteTopicEventTransportTest`、`LiteTopicPublicEventTransportTest`、`EventTransportTraceTest`、`ModuleArchitectureTest`。
- 配置参考漂移校验：`node scripts/generate-managed-agent-configuration-reference.mjs --check`。
- CI 元测试校验：`npx vitest run scripts/tests/event-transport-multi-node-ci.test.js`。
- 真实 broker 与多节点门禁（SDK Java CI 工作流中的 `event-transport-broker` 与 `event-transport-multi-node`：`EventTransportBrokerGate` 和 `EventTransportMultiNodeGate`）。

### 验收标准

- 在 RocketMQ 不可达期间以 `qwen.managed-agent.event-transport.enabled=true` 启动的节点能够正常启动、以有界提交交接耗时服务 Turn、输出 `event-transport broker unreachable at <endpoints>` 警告，并在 `eventTransportHealthIndicator` 上报告 `DEGRADED`（`DEGRADED_UNREACHABLE`）。
- RocketMQ 恢复正常后，节点在后台重跑两项能力探针、挂载生产者与两条消费者通道、补订持有中的 Session、转为 `UP`（`CONNECTED`），无需重启即可正常发布并消费唤醒。
- 故障恢复后若 RocketMQ 处于错误配置状态，节点拒绝承载流量、转为 `DEGRADED`（`DEGRADED_MISCONFIGURED`）并输出可执行 `ERROR` 日志，不崩溃运行中进程，且在配置修复后自动激活。
- 启动时若 broker 有应答但拒绝 LiteTopic、LITE 主题类型或唤醒引导 LITE 消费组，仍以既有明确报错快速失败。
