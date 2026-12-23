# Managed Agent 获取路径延迟：轮询节拍、JDBC Span 与重复查询

[English](2026-12-16-managed-agent-acquire-latency.md) | [简体中文](2026-12-16-managed-agent-acquire-latency.zh-CN.md)

状态：已在 `dev/managed-agent` 实现，待预发实测。

## 问题

DataAgent 会话的预发 Trace 显示，每次 Harness 请求和每次工具会话获取，都有约 100 ms 的 Java 侧开销不在任何远程调用里：

- 一次 Harness `/session/:id/load` 耗时 138.9 ms，Harness 自身只用了 0.69 ms。请求等待被拉取 78 ms，从 Harness 写回回执到 Java 调用方返回又隔了约 45 ms。
- 一次 `tool-sessions:acquire` 在 5 次 Worker 调用之外花了 95.5 ms。Broker 自己的 SQL 没有 Trace，这段时间无法归因到连接池等待、语句执行还是提交。
- 读代码推测，每次获取会多次读取外部存储登记（估算三次校验共 16 次查询）。

## 现状

- `HarnessWorkPoll` 把排队的请求交给 Harness 长轮询。请求如果排在持有该轮询的实例上，会立即唤醒（`onRequestQueued`）；排在其他实例上，只能靠持有实例的 tick 发现：采集这些 Trace 时 tick 为 50 ms，目前 `dev/managed-agent` 上为 250 ms。
- `HolderWaits` 唤醒等待回执或认领的 Java 调用方。回执如果记录在调用方所在实例上，会立即唤醒（`requestAnswered`）；记录在其他实例上，只能靠调用方实例每 50 ms 一次的 tick 发现。
- Harness 长轮询和回执经负载均衡到达 Java 实例。多副本时，大多数环节会跨实例，每跳最多多等一个 tick 加一次查询。
- Managed Agent 持久化通过名为 `managedAgentDataSource` 的 Druid 连接池使用 `JdbcTemplate` 和原生 JDBC。目前只有宿主的 MyBatis 调用有 Trace。

## 目标

- 在不引入跨副本消息的前提下，缩短请求和回执路径上的跨实例 tick 等待。
- 让 Managed Agent 的 SQL 出现在 Trace 里，先归因剩余的 Java 侧耗时（包括每轮约 200 ms 的 Hook 记录事务），再做优化。
- 用实测而不是估算来决定重复查询是否值得改。

不在范围内：调整事务边界、新增跨副本通知通道、DataAgent 侧改动。

## 设计

### 轮询节拍

- `HolderWaits` 的 tick 从 50 ms 改为 10 ms。没有调用方等待时，tick 不读数据库；一次批量主键查询服务所有等待中的调用方，所以新增的查询量只与调用方实际等待的时长相关。
- `HarnessWorkPoll` 的 tick 改为 10 ms。每个 tick 执行待处理请求查询（`findPendingBoots`，走 `idx_ma_harness_request_delivery` 索引）。认领需求计数和未寻址预备探测每 25 个 tick（250 ms）执行一次，保持现有间隔，因为认领远少于请求，且需求计数扫描的 `ma_session` 范围更大。当投递尝试抛错时，该 waiter 由 tick 触发的待处理重试会退避 250 ms，避免存储或凭证异常期间每 10 ms 重复执行 `deliver`/`undeliver` 写入与告警。
- 所有 work-poll 检查（包括轮询的首次检查、回执触发的预备刷新以及被跳过检查的重跑）都在 attempt 执行器上运行（基分支现已包含该调度）。tick 所在的单线程只执行 tick，因此某次检查阻塞在存储读取上时，既不会拖慢 tick，也不会拖慢其他轮询。
- 安全复查（5 s）、存活检查（500 ms）和所有进程内唤醒保持不变。

预期效果：每跳跨实例的平均等待降到约 5 ms；Trace 所测 50 ms tick 下约为 25 ms（按目前 250 ms 的 work-poll tick，请求投递约为 125 ms）。一次 Harness 请求有投递和回执两跳，两跳都跨实例时，相对 Trace 约节省 40 ms。

代价：只要有 Harness 轮询打开，每个 Java 实例每秒最多执行 100 次待处理请求查询（目前是 4 次，Trace 所测 50 ms tick 下为 20 次）。每次都是一次受轮询 boot 集合约束的索引查询。需求查询和预备查询仍是每秒 4 次。

### JDBC Span

一个 Druid filter（`ManagedJdbcTracingFilter`）为 Managed Agent 连接池记录 client span：

| Span                                            | 覆盖范围                 |
| ----------------------------------------------- | ------------------------ |
| `jdbc.connection.acquire`                       | 借出连接，包括连接池等待 |
| `<OPERATION> <table>`，例如 `SELECT ma_storage` | 一次语句执行             |
| `COMMIT` / `ROLLBACK`                           | 结束一个事务             |

- 属性：`db.system.name`（连接池的数据库类型）、`db.operation.name`、`db.collection.name`（由 Druid SQL 解析器从语句 AST 提取，正确处理 `EXTRACT`/`TRIM`/`SUBSTRING` 等函数内 `FROM`、CTE、前导注释与带库名前缀或引号的表名；解析失败或混合操作批量语句时失败关闭为 `jdbc.statement`，不附带操作与表名属性）。从不记录 SQL 文本及其参数。
- 只在存在活动 span 时才创建 span。后台 tick、已按噪声过滤的 work-poll 路由以及其他未被追踪的工作在一次上下文检查后即返回，不执行 SQL 解析也不分配属性表。数量由现有采样器控制。
- 仅当 `qwen.managed-agent.telemetry.enabled=true` 时安装：由一个 `BeanPostProcessor` 在名为 `managedAgentDataSource` 的 bean 初始化之前解包并添加 filter（若连接池已初始化则主动调用 `filter.init`）。这覆盖了独立服务、`managed-local`，以及以同名直接或包装提供 Druid 连接池的嵌入宿主。
- 宿主连接池如果不是 Druid，或在工厂方法内已预先建立物理连接或缓存 Druid filter 链，已有连接与缓存链的 span 覆盖会不完整或缺失（包括 acquire、statement、commit 和 rollback span）。完整覆盖要求在连接池初始化并创建 filter 链之前已挂载 filter。

### 重复的存储登记查询

用实测代替估算：用计数 registry 对 `ExternalWorkspaceProvisionerTest` 中的重启后获取用例跑了一次（未提交），测得一次 `verifyAcquisition` 读取登记 2 次（一次用于重建已保存的 boot 文档，一次用于存储证据校验），而不是 5 次。#20699 已经让 Hook 的首次获取固定到预热绑定，一次获取执行两次校验，共 4 次索引查询。

去掉重复读取每次获取只能省约 2 次索引查询。要做到这一点，需要把登记结果穿过基类 provisioner 的 boot 校验，而所有外部放置路径都共用这段逻辑。为几毫秒改动它不划算，因此推迟到 JDBC span 证明这些查询确实显著时再做。

provider `observe()` 中 3 次读取 Worker 实例发生在 DataAgent provider（`ManagedRuntimeClient`）里，不在本仓库，在那边跟进。

## 风险

- 更快的 tick 会提高 `ma_harness_request` 的常态查询量。查询有索引且结果小，但 Java 副本较多的部署上线后应观察数据库 CPU。
- 语句 span 会增加被采样请求的 Trace 体积。Hook 记录提交这类提交密集的路由，每个请求可能多出几十个 span。

## 验证

- `ManagedJdbcTracingFilterTest`：连接池等待、insert、update、select、commit、rollback 的 span 都是活动 span 的子 span，属性符合预期且不含 SQL 文本；Druid AST 解析正确处理 `EXTRACT`/`TRIM`/`SUBSTRING` 函数内 `FROM`、CTE、前导注释以及带库名前缀或反引号的表名，并对无法解析的 SQL 或混合操作批量语句失败关闭为 `jdbc.statement`；失败的语句标记为错误；没有活动 span 时不记录任何 span；未被追踪的批量语句不会拼接批量 SQL，被追踪的批量语句照常记录；`ManagedTelemetryConfiguration` 仅在开启 telemetry 时将 filter 挂载到 `managedAgentDataSource`，跳过其他 Druid bean，支持解包包装型数据源，并为预初始化连接池初始化 filter。
- `HarnessWorkPollCadenceTest`：轮询保持打开期间，待处理请求查询每个 tick 都执行，需求查询和预备查询每二十个 tick 最多执行一次；投递持续失败时退避 tick 驱动重试且待处理查询不降频，存储恢复后正常送达；轮询的首次检查阻塞在存储读取上时，tick 仍持续运行。
- 现有 `HarnessWorkPoll*Test`、`HarnessPoolConnectorTest`、`ManagedTelemetryIntegrationTest` 在新的 tick 和 filter 下通过。
- 预发：在两个及以上副本下，对比改动前后 `/load` 和 prompt 的「入队 → 投递」与「回执 → 返回」间隔，并确认 SQL span 出现在 `tool-sessions:acquire` 和 `transactions:commit` 之下。

## 验收标准

- 跨实例时，Harness 回执到 Java 调用方返回的中位间隔不超过 15 ms（原约 45 ms）。
- 排除 Harness 重新发起轮询的时间后，请求入队到 Harness 收到的中位间隔不超过 15 ms。
- 被采样的 `tool-sessions:acquire` Trace 中，每条 Managed Agent SQL 语句、连接池等待和提交都显示为子 span。

## 待定问题

- Hook 记录提交的耗时（服务端每次约 22 ms）是锁等待、语句执行还是提交本身。JDBC span 的目的就是在修改协议之前回答这个问题。
