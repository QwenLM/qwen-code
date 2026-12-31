# Managed Agent EventTransport 唤醒引导通道分片（#14251）

[English](2026-12-14-managed-agent-event-transport-wake-sharding.md) | [简体中文](2026-12-14-managed-agent-event-transport-wake-sharding.zh-CN.md)

状态：已实现，2026-12-14（修复 [#14251](https://github.com/QwenLM/qwen-code/issues/14251)）。

## 1. 问题背景

在 RocketMQ 5.5+ LiteTopic EventTransport 拓扑（[2026-10-04 设计](2026-10-04-managed-agent-event-transport.zh-CN.md) §11、MQ2c）中，单 Session 的业务事件彼此隔离在各自的 LiteTopic 上，而 `wake.requested` 信封还会额外发往共享的唤醒引导 LiteTopic（`qwen-wake-bootstrap`），以便任意存活的控制面节点发现并激活无主的冷 Session。

由于 RocketMQ LiteTopic 对每条 LiteTopic 按消费组严格单队列 FIFO 派发（同一时刻仅由组内一个成员消费），全集群共用单条唤醒引导 LiteTopic 会在节点崩溃时造成全集群队头阻塞：若持有未确认唤醒消息的控制面节点在 ACK 前崩溃（`SIGKILL`、OOM 或 `Runtime.halt`），broker 必须等待死客户端过期（约 2 分钟，`removeCompleteSubscription`）才重投该 LiteTopic，期间全集群所有冷 Session 的引导唤醒都会排在其后被堵死。

## 2. 目标与非目标

### 目标

- 将共享唤醒引导通道按可配置的固定分片数拆分（`qwen.managed-agent.event-transport.wake-bootstrap-shards`，范围 `1..256`，默认 `16`）。
- 按 `sessionId` 将每条 `wake.requested` 确定性路由到对应分片（`N > 1` 时为 `<base>-0` .. `<base>-(N-1)`；`N == 1` 时保持直接使用 `<base>` 以兼容旧单通道命名）。
- 每个控制面节点的共享 `wake-bootstrap` 消费者在启动和 `#14249` 后台重连时订阅全部配置分片，无需运维额外创建新的 RocketMQ Topic 或消费组。
- 对越界分片数（`< 1` 或 `> 256`）、空白 `wake-bootstrap-lite-topic` 以及最长派生分片名超过 RocketMQ 64 字符上限（1 分片时为 `<base>`，多分片时为 `<base>-(N-1)`）的配置，在应用启动与 Helm 渲染阶段均执行 fail-closed 校验。
- 在 `EventTransportMultiNodeGate` 中验证：当崩溃节点持有的分片等待 broker 死客户端过期期间，位于其他分片的无关 Session 可立即在存活节点上激活。

### 非目标

- 不修改 broker 侧死客户端过期配置（`channelExpiredTimeout` 默认 2 分钟，已在 `deploy/kubernetes/README.zh-CN.md` 中说明运维调优建议），也不引入额外的 RocketMQ 普通（NORMAL）Topic。
- 不消除崩溃节点所持单个分片自身约 2 分钟的 broker 重投窗口（待处理唤醒输入仍由 SQL `WakeRecovery` 独立兜底）。
- 不在本变更中实现生产者重试缓冲（由 `#14250` 单独跟踪）。

## 3. 设计决策与依据

| 决策项               | 选择                                                                                                     | 依据                                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 默认分片数           | `16`（可配置 `1..256`）                                                                                  | 将单节点未确认崩溃的爆炸半径缩小为 `1/16`（6.25%），同时每节点仅占用 16 个 LiteTopic 订阅（不到常见 2,000 单客户端配额的 1%），启动订阅耗时可忽略。                        |
| 单分片向后兼容       | `shards == 1` 直接使用 `<wake-bootstrap-lite-topic>`；`shards > 1` 使用 `<base>-0` .. `<base>-(N-1)`     | 对显式选择单通道（`1`）的部署或测试保持字节级兼容命名，同时在分片模式下保持一致命名。                                                                                      |
| 确定性哈希函数       | `Math.floorMod(h ^ (h >>> 16), shards)`，其中 `h = sessionId.hashCode()`                                 | `String.hashCode()` 由 JLS 规范定义，在所有 JVM 上一致；高位异或扩散保证 2 的幂分片数分布均匀；`Math.floorMod` 安全处理 `Integer.MIN_VALUE` 避免溢出。                     |
| 零额外 broker 资源   | 所有分片均位于既有 LITE 父主题与既有 `wake-bootstrap` LITE 消费组之下                                    | 运维无需执行新的 `mqadmin updateTopic` 或 `mqadmin updateSubGroup` 命令；LiteTopic 在首次发送/订阅时自动创建。                                                             |
| 部分订阅失败处理     | 关闭已部分订阅的 `LitePushConsumer`，并在报错中指明具体失败的分片名                                      | 避免残留消费订阅，并保留 `#14249` 对不可达与 broker 拒绝的准确分类。                                                                                                       |
| 滚动升级与分片数变更 | 跨不同分片数滚动期间，新旧节点暂时分别读写新旧分片；SQL `WakeRecovery`（2 秒扫描）兜底期间任何遗留冷唤醒 | 消费者已对照 SQL `wake_covered_sequence` 去重，跨通道重复消息天然无害（`DUPLICATE`）。希望零临时分流的运维可在升级期间先固定 `wake-bootstrap-shards=1`，全量升级后再调大。 |

## 4. 下游消费方与边界

- **`packages/managed-agent-server/contracts`**：`ManagedAgentSettings.EventTransport` 新增 `getWakeBootstrapShards()`。
- **`packages/managed-agent-server/adapters`**：
  - `WakeBootstrapLanes`：统一负责分片参数校验、分片列表生成与按 Session id 的确定性路由。
  - `LiteTopicEventTransport`：通过 `WakeBootstrapLanes.liteTopicFor(...)` 路由 `wake.requested`（保留既有 4 参数构造器默认 `1` 分片以向后兼容）。
  - `RocketMqEventClients`：在 `clientConfiguration(...)` 中校验 `wakeBootstrapLiteTopic` 与 `wakeBootstrapShards`，向 `LiteTopicEventTransport` 传入分片数，并在 `buildAndSubscribeWakeConsumer(...)` 启动与后台重连时订阅全部分片。
- **`packages/managed-agent-server/server`**：`ManagedAgentProperties.EventTransport` 绑定 `wakeBootstrapShards`（默认 `16`）；`application.yml` 绑定 `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_SHARDS`。
- **`deploy/kubernetes/chart/`**：`values.yaml` 新增 `eventTransport.wakeBootstrapShards: 16`，`_helpers.tpl` 校验 `1..256` 整数（兼容 Helm 3.18+ `json.Number` 与 Helm 4.x 数值类型）并校验最长派生分片名不超过 64 个字符，`deployment.yaml` 仅向 `server` 容器注入 `QWEN_MANAGED_AGENT_EVENT_TRANSPORT_WAKE_BOOTSTRAP_SHARDS`。
- **配置参考文档**：更新 `configuration-descriptions.json` 并重新生成 `docs/users/managed-agent-configuration-reference{,.zh-CN}.md`。

## 5. 验证计划与验收标准

### 验证计划

- **单元测试**：`LiteTopicEventTransportTest`（分片命名、确定性、`Integer.MIN_VALUE` 哈希安全、多 UUID 分布、非法分片校验）、`RocketMqEventClientsTest`（单分片与 16 分片订阅、中途订阅失败清理与分片名报错、重连重订全部分片、快速失败校验）、`EventTransportConfigurationTest`（默认 16 分片 Spring 绑定、`shards=1` 与 `shards=4` 覆盖、越界快速失败）、`ModuleArchitectureTest`、Checkstyle 与 SpotBugs。
- **Helm 与配置一致性检查**：`node scripts/generate-managed-agent-configuration-reference.mjs --check`、`helm lint`、`deploy/kubernetes/*.test.mjs`（含 `application.yml` ↔ Helm 环境变量一一对应及非法 `wakeBootstrapShards` 拦截）。
- **真实 broker 与多节点门禁（CI）**：`EventTransportBrokerGate` 与 `EventTransportMultiNodeGate`（`aWakeWhoseReceiverCrashesBeforeProcessingActivatesOnTheOtherNode` 验证崩溃节点分片等待死客户端过期期间，另一分片上的无关 Session 在 `DELIVERY` 内立即于存活节点激活）。

### 验收标准

- 启用默认配置时，节点订阅全部 16 个分片（`qwen-wake-bootstrap-0` .. `qwen-wake-bootstrap-15`），并按 `sessionId` 确定性路由每条 `wake.requested`。
- `wake-bootstrap-shards=1` 时直接使用不带后缀的 `wake-bootstrap-lite-topic`；超出 `1..256` 或最长派生分片名超过 64 字符的配置在启动阶段与 Helm 渲染阶段均快速失败。
- 在 `EventTransportMultiNodeGate` 中，持未确认唤醒的节点崩溃仅延迟对应分片，不同分片上的无关 Session 无需等待死客户端过期即可立即在存活节点激活。
