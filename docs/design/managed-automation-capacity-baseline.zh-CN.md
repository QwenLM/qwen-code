# Managed automation 容量基线

[English](managed-automation-capacity-baseline.md) | [简体中文](managed-automation-capacity-baseline.zh-CN.md)

- **状态：** T0.1 已在本地 MySQL 8.4.6（READ-COMMITTED）、JDK 21 上实测。
- **范围：** Managed 固定间隔 `/loop` 和由扫描器处理的 schedule 定义，不测路由延迟。
- **采样：** 单会话、共享 Druid 连接池（本轮上限 32）。每种规模预热一次后测五次查询。四线程预热一轮后，每种配置测三批；竞争时每个扫描器四线程。计时排除建库、造数和校验。`firesByScanner` 显示各扫描器分工；`firesPerSecond` 是含线程池关闭的批内速率，不是包含调度间隔的持续吞吐。
- **复现：** 在 `packages/managed-agent-server` 配置任务专用 MySQL 参数后运行 `mvn -Pmysql-integration -Dqwen.ci.mysql-integration-only=true -Dit.test=ManagedAutomationCapacityMySqlIT -Dmanaged.automation.capacity.enabled=true verify`。每次运行用 `managed.automation.capacity.output` 指定新文件名。
- **非范围：** 生产调度器改造、`/loop` 自定步调唤醒、模型执行容量和外部渠道调度器。

## 1. 问题

Managed Agent 已经覆盖 automation 认领、Fence、Harness 答复丢失、进程崩溃和多 Scanner 竞争等正确性场景，但还没有一个可重复的真实 MySQL 测量，能够给出 Scanner 发现成本、row pool 吞吐，或多个 Scanner 同时观察相同定义时的竞争开销。

没有这份基线，就无法用当前行为评估 `next_fire_at`、Scanner 解耦或分片所有权等改造。合成 SQL 基准也不够，因为 `AutomationScanner.tick()` 还会执行行认领、Occurrence 写入、Harness 调用和结算。

## 2. 当前行为的测量对象

- `AutomationScanner.scan()` 使用固定延迟的 Spring scheduler；默认延迟为 10 秒。
- `AutomationScanner.tick(now)` 每次查询最多读取 `SCAN_LIMIT = 100` 个 armed definition，以及最多 100 个 firing definition。
- 每个候选项提交给有界 row executor，tick 会等待所有已提交任务返回后才结束。
- `AutomationScheduleQueries.findArmed(...)` 筛选 live、启用、未阻塞且租约空闲或过期的 definition，再按 `gmt_modified, schedule_id` 排序。
- 持久化 ledger 和 Occurrence 唯一性仍是正确性权威；本测试中的 fake Harness 只提供确定性的 settled 答复，不测量模型执行。

## 3. T0 目标

1. 在 MySQL 8.4 上用明确的数据规模测量 armed-definition 发现成本。
2. 在 row pool 大小 1、4、8 下，用确定性的 Harness 答复测量一次 Scanner tick。
3. 测量多个 Scanner 竞争同一批到期 definition，并证明基线仍为每个逻辑时间槽产生一个终态 Occurrence。
4. 输出机器可读报告，记录环境、测试配置、耗时、fired 数、Connector 最大并发和重复/终态计数。
5. 先建立基线；在拿到代表性的 CI 和类生产结果之前，不设置性能通过/失败阈值。

## 4. 测试设计

新增 `packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/automation/ManagedAutomationCapacityMySqlIT.java`。

常规 MySQL 集成测试会验证到期规则足够填满一页时，100 个位置中仍有 10 个留给待初始化规则。常规测试还会验证整页投递被拒绝后下一页仍可取得进展，以及一个租户的积压达到上限时其他租户仍能投递。只有容量压测需要设置 `managed.automation.capacity.enabled=true`。每次压测通过 `IsolatedManagedSchemaMySqlTestDatabase` 创建一个专用 schema，切换数据集时重置测试租户的规则和触发记录，结束时先关闭连接池再删除库。每完成一轮并发测试或一档查询，就向 `<filename>.jsonl` 追加一份累计快照。只有最终 JSON 表示运行完成。两个文件均不覆盖。

### 4.0 本地观测

使用 `-Dmanaged.automation.capacity.schedule-sizes=100,1000,10000,100000` 和 JDBC `rewriteBatchedStatements=true`。最近修改的 100 条规则每分钟到期，其余规则每天 UTC 正午到期。在 UTC 10:01:01，四档首页读取耗时中位数分别为 3.01、7.21、48.98、674.84 ms。`dueTotal=100`，`dueInPage` 分别为 100、0、0、0。这是刻意构造的不利排序，测的是候选选择，不代表最终丢失。重复查询不翻页。

100 条全部到期、模拟投递 5 ms 时，1、4、8 线程的批内触发速率中位数分别为 19.3、72.3、129.6 次/秒。同一 JVM 中两个四线程扫描器合计 117.2 次/秒。12 个实测批次均有 100 条互不重复且一一匹配的投递与 fired 记录。每组仅三个样本，不能据此判断尾延迟或跨主机扩展性。

### 4.1 发现成本场景

在固定时间戳写入 ACTIVE Session 和 armed schedule。对于每个配置的数据规模，用有界 limit 调用 `JdbcAutomationLedgerStore.findArmed(now, limit)`，记录耗时、返回行数和行总数。这只测量当前候选查询，不执行认领，也不表示一次 tick 会处理超过 100 个候选项。

### 4.2 Row pool 场景

写入 100 个到期 schedule，按配置的 pool 大小创建一个 Scanner，并使用一个在返回 `{state: settled}` 前可选固定休眠的确定性 Connector。记录 tick 耗时、fired 数、Connector 调用数和观测到的最大 Connector 并发。测试断言 100 个 Occurrence 全部为终态，并且每个逻辑 Occurrence 至多 fired 一次。

### 4.3 Scanner 竞争场景

写入一批到期 schedule，同时启动两个或更多 Scanner 访问同一个 MySQL schema。每个 Scanner 都可以读到同一候选页；ledger 的 claim/Fence 守卫负责决定胜者。记录 tick 总数、耗时、fired 数、Connector 调用数、终态 Occurrence 数和重复 Occurrence 数。测试断言每个 seeded schedule 恰好有一个终态 Occurrence。

## 5. 报告契约

报告写入 `packages/managed-agent-server/verification/target`，并拒绝覆盖已有文件。文件名由 `managed.automation.capacity.output` 提供，且必须是简单的 `.json` 文件名。

顶层报告包括：

- `scope`：明确这是 MySQL Scanner 容量基线，不是端到端模型容量；
- `serverVersion`；
- `datasetSizes`、`poolSizes`、`scannerCount`、`harnessDelayMs`；
- `discovery`、`rowPool` 和 `scannerRace` 数组；
- 每个 case 的 `createdAt` 和 `durationMs`；
- 适用时的 `fired`、`connectorCalls`、`terminalOccurrences`、`duplicateOccurrences` 和 `maxConnectorConcurrency`。

## 6. 约束与风险

- H2 不被接受为该基线的证据。若本机没有 MySQL 8.4 或所需凭据，测试保持 pending，不能把结果描述为容量结论。
- Fake Connector 去除了 provider/model 变量，测量的是 Scanner 和 ledger 行为，不是模型延迟、Harness 网络延迟或 Runtime Worker 容量。
- 当前 Scanner 保持不变。第一份报告可能显示 100 行分页和 tick 等待整批是主要延迟来源；这是 T1/T2 的发现，不是测试失败。
- 测试采用显式启用，以保留普通验证预算，不让普通单测依赖 MySQL。

## 7. 验证

使用 `mysql-integration` profile、任务专用 MySQL 数据库 URL 运行 Java 定向测试。还要运行现有 automation unit 和 MySQL 并发测试，确保新的测量 Harness 不取代正确性证据。

本增量要求的本地检查是：MySQL 可用时运行新 IT、Java 格式化/编译检查以及 diff 审计。完整 Hosted fault gate 仍由 CI 提供证据，不在本基线中重复。

## 8. 验收标准

1. 新 IT 只有显式启用时才运行。
2. 只创建和删除任务拥有的 MySQL schema。
3. 报告包含 discovery、row-pool 和 Scanner-race 测量，并明确记录配置。
4. Pool 和 race 场景都证明每个 seeded 逻辑时间槽只有一个终态 Occurrence。
5. 不覆盖已有报告，也不把 fake-Harness 测量标记为模型或端到端容量。
6. T0 不修改生产调度器、schema、路由或依赖。

## 9. T1+ 待决问题

- `next_fire_at` 能否在不削弱 watermark、catch-up、gate 和 revision 语义的情况下替代当前宽泛的 armed 扫描。
- Scanner tick 是否应停止等待整批 row task，而改为持续补充的有界 dispatcher。
- 在取得代表性的多节点结果后，是否需要逻辑分片和 shard lease，而不是提前引入。V30 分片与节点心跳方案见 [T4 设计](managed-automation-sharded-scheduling.zh-CN.md)。
