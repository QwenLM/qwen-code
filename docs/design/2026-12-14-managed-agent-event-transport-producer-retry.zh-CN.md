# Managed Agent EventTransport 生产者有界重试缓冲（#14250）

[English](2026-12-14-managed-agent-event-transport-producer-retry.md) | [简体中文](2026-12-14-managed-agent-event-transport-producer-retry.zh-CN.md)

状态：已实现，2026-12-14（修复 [#14250](https://github.com/QwenLM/qwen-code/issues/14250)；基于 [唤醒引导通道分片](2026-12-14-managed-agent-event-transport-wake-sharding.zh-CN.md) 叠栈）。

## 1. 问题背景

此前，两条 EventTransport 发布链路（承载 `authoritative_journal` 的 `LiteTopicEventTransport` 与承载 `public_event` 的 `LiteTopicPublicEventTransport`）在将信封交给 `producer.sendAsync` 后，一旦 RocketMQ 客户端自带重试（默认约 3 次 × 3 秒）耗尽——或节点处于 `#14249` `DEGRADED_UNREACHABLE` 降级启动状态（`producer == null`）——仅记录一条 `WARN` 日志便永久丢弃该信封。

尽管 SQL 始终是持久化真相源（`#14116` 关闭后已有每 2 秒运行的 `WakeRecovery` 兜底待处理唤醒，`MessageMaterializer` 定时兜底公开事件物化），但在 broker 重启或超过 ~9 秒的网络抖动期间，存活节点或降级启动节点直接丢弃全部信封，仍未满足父设计 §8「生产者以有界缓冲重试」的要求，也会在 broker 恢复后造成不必要的唤醒与物化延迟。

## 2. 目标与非目标

### 目标

- 在 `RocketMqEventClients.Publisher` 内新增由 `authoritative_journal` 与 `public_event` 两条链路共享的非阻塞有界内存重试缓冲（`ProducerRetryBuffer`）。
- 保持健康热路径在提交线程上完全无锁（`producer != null` 且缓冲为空时不获取缓冲锁），确保不回退本地提交后 SSE 延迟界限。
- 在 `producer == null`（`#14249` 降级启动）以及 `sendAsync` 瞬态失败时将待发发送收入缓冲（同时路由到 Session LiteTopic 与唤醒引导分片的 `wake.requested` 信封占用 2 个条目）；达到容量上限（`queue.size() + inFlight <= capacity`）时丢弃最新发送，并通过 `droppedEnvelopes` 统计所有未送达即放弃的信封总数（含溢出、永久拒绝或构造失败、容量 `0` 丢弃及停机释放）。
- 故障持续期间以「单条探测 + 指数退避（1 秒 → 15 秒）」由独立的 1 秒重试刷新定时任务驱动异步排空（与 `owner-reconcile-interval` 解耦），避免重试风暴；一旦 `RocketMqEventClients.reconnectIfNeeded()` 转入 `CONNECTED` 或探测成功，立即异步批量排空积压。
- 对所有永久不可重试的 4xx `ClientException` 拒绝（`BadRequestException`、`UnsupportedException`、`UnauthorizedException`、`PaymentRequiredException`、`ForbiddenException`、`NotFoundException`、`PayloadTooLargeException`、`PayloadEmptyException`、`RequestHeaderFieldsTooLargeException`、`LiteTopicQuotaExceededException`、`LiteSubscriptionQuotaExceededException`）、`IllegalArgumentException` 与消息构造错误直接丢弃，防止毒丸阻塞队列。
- 在 Java 配置、`application.yml`、Helm Chart、配置参考文档及 Actuator `eventTransport` 健康详情（`bufferedEnvelopes`、`droppedEnvelopes`）中暴露 `qwen.managed-agent.event-transport.producer-retry-buffer-capacity`（`0..65536`，默认 `1024`，`0` 表示关闭缓冲）。

### 非目标

- 不新增持久化 SQL outbox 表，也不在每次提交路径上增加数据库写入：EventTransport 明确只是尽力而为的延迟加速器（[2026-10-04 设计](2026-10-04-managed-agent-event-transport.zh-CN.md) §8：「绝不把 MQ 重建为真相 outbox」），节点在故障期间崩溃丢内存的情形已由 `WakeRecovery`、Turn 分发器与 `MessageMaterializer` 从 SQL 恢复。
- 不在进程关闭时阻塞等待不可达 broker 刷盘：`close()` 立即释放剩余缓冲并记录丢弃条数。

## 3. 设计决策与依据

| 决策项                      | 选择                                                                                                                        | 依据                                                                                                                                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 有界内存缓冲 vs. SQL outbox | 有界内存缓冲（默认 `1024`）                                                                                                 | 直接落实 §8 语义，无需数据库 schema 变更、额外 Turn 写放大或新增轮询。`#14116` 关闭后 SQL `WakeRecovery` 与 `MessageMaterializer` 已兜底节点崩溃场景；内存缓冲精确覆盖存活节点与 `#14249` 降级启动节点的断连窗口。 |
| `Publisher` 单一共享缓冲    | journal 与 public 两条链路共用一个 `ProducerRetryBuffer`                                                                    | 避免重复实现重试状态机，对单个服务端 Pod 提供统一的内存上限，并与 `RocketMqEventClients.reconnectIfNeeded()` 及 `closePublisher()` 自然联动。                                                                      |
| 容量不变量                  | 入队时校验 `queue.size() + inFlight <= capacity`，满时丢弃最新信封                                                          | 遵循仓库既有有界缓冲纪律（`SessionEventHub`、`LiteTopicPublicEventTransport`），且保证在途探测瞬态失败时总能原位回插队头而不丢失已接纳信封、不突破内存上限。                                                       |
| 单条探测退避与迭代排空      | 失败退避期每轮仅发 1 条探测（1 秒 → 15 秒）；成功后以迭代 trampoline 批量排空（并发在途上限 32）                            | 避免对恢复中的 broker 造成重试风暴，并消除同步完成 future 下大积压递归触发 `StackOverflowError` 的风险。                                                                                                           |
| 永久错误分类                | 遇到所有永久 4xx `ClientException` 子类（除 `TooManyRequestsException` 外）、`IllegalArgumentException` 与构造失败直接丢弃  | 避免单条非法消息、超大载荷、ACL/配额拒绝或缺失主题把后续健康发送永久卡死在队头。                                                                                                                                   |
| 分轮次限流告警              | 每次故障周期前 5 条及之后每 50 条记录 `WARN`（覆盖缓冲、溢出、永久丢弃及 `capacity = 0`），缓冲清空或健康直发成功后重置计数 | 防止长故障期或系统性拒绝场景日志刷屏，同时确保每次新故障周期开始时都能明确观测到告警日志。                                                                                                                         |

## 4. 下游消费方与边界

- **`packages/managed-agent-server/contracts`**：`ManagedAgentSettings.EventTransport` 新增 `getProducerRetryBufferCapacity()`。
- **`packages/managed-agent-server/adapters`**：
  - `ProducerRetryBuffer`：有界非阻塞重试状态机（`MAX_CAPACITY = 65536`，默认值 `1024` 定义在 `ManagedAgentProperties`）。
  - `RocketMqMessages`：新增带 `onSuccess` 回调的 `publishAsync` 重载，并确保在触发回调前先结束 producer span。
  - `RocketMqEventClients`：校验 `producerRetryBufferCapacity`，在 `Publisher` 内持有共享 `ProducerRetryBuffer`，在 `CONNECTED` 转换时立即触发排空，暴露 `flushRetryBuffer()`，并在 `StatusSnapshot` 中上报 `bufferedEnvelopes` / `droppedEnvelopes`。
  - `LiteTopicEventTransport` 与 `LiteTopicPublicEventTransport`：统一委托给 `ProducerRetryBuffer` 发布（保留既有直接构造器默认 `capacity = 0`）。
- **`packages/managed-agent-server/server`**：`ManagedAgentProperties.EventTransport` 绑定 `producerRetryBufferCapacity`（默认 `1024`），`application.yml` 绑定 `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_PRODUCER_RETRY_BUFFER_CAPACITY`，`EventTransportConfiguration` 将 `eventTransportScheduler` 设为 `poolSize(2)` 并在对账任务之外独立调度 1 秒重试刷新任务，避免慢 broker RPC 阻塞重试刷新，同时在 `eventTransportHealthIndicator` 中暴露 `bufferedEnvelopes` / `droppedEnvelopes`。
- **`deploy/kubernetes/chart/`**：`values.yaml` 新增 `eventTransport.producerRetryBufferCapacity: 1024`，`_helpers.tpl` 校验 `0..65536` 整数，`deployment.yaml` 仅向 `server` 容器注入 `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_PRODUCER_RETRY_BUFFER_CAPACITY`。
- **配置参考文档**：更新 `configuration-descriptions.json` 并重新生成 `docs/users/managed-agent-configuration-reference{,.zh-CN}.md`。

## 5. 验证计划与验收标准

### 验证计划

- **单元测试**：`ProducerRetryBufferTest`（健康无锁热路径、降级缓冲与重连立即排空、瞬态失败单条探测指数退避与恢复排空、`queue.size() + inFlight <= capacity` 溢出界限、永久错误防毒丸、2,000 条同步排空无栈溢出、`capacity = 0` 关闭与停机清理、分轮次 `WARN` 重置）、`LiteTopicPublicEventTransportTest`、`RocketMqEventClientsTest`、`EventTransportConfigurationTest`、`ModuleArchitectureTest`、Checkstyle 与 SpotBugs。
- **Helm 与配置一致性检查**：`node scripts/generate-managed-agent-configuration-reference.mjs --check`、`helm lint`、`deploy/kubernetes/*.test.mjs`。
- **真实 broker 与多节点门禁（CI）**：`EventTransportMultiNodeGate.aLongBrokerOutageStartsDegradedAndReconnectsWithoutRestart` 验证两条路径：(1) 故障期间降级启动的节点缓冲信封并在恢复重连后将故障期唤醒补发至引导通道；(2) 已连接节点在断连超过客户端重试后缓冲失败发送，并在 proxy 恢复后将唤醒与公开事件通知补发至 broker，全程提交线程交接耗时 `< 250 ms`。

### 验收标准

- 故障期间提交路径交接始终非阻塞（`< 250 ms`），健康热路径无缓冲锁竞争。
- 存活节点或降级启动节点在 broker 断连期间提交的信封在 `producer-retry-buffer-capacity` 待发条目上限内被缓冲，并在 broker 恢复后异步补发；未送达即放弃的条目（溢出、永久拒绝/构造失败、`capacity = 0`、停机释放）统一计入 `droppedEnvelopes`。
- 非法容量（`< 0` 或 `> 65536`）在启动阶段与 Helm 渲染阶段均快速失败；设为 `0` 时干净关闭缓冲。
