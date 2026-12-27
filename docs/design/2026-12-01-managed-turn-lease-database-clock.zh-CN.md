# Managed Turn 调度租约改用数据库时间

[English](2026-12-01-managed-turn-lease-database-clock.md) | [简体中文](2026-12-01-managed-turn-lease-database-clock.zh-CN.md)

状态：实现设计，2026-12-01。基线：`main` 的 `ab43967b27`。修复 #14248，是 #18945 跟踪的多副本缺口之一。

## 1. 问题与现状

`ma_turn.dispatch_lease_until` 和 `ma_turn.retry_after` 是 epoch 毫秒的 `BIGINT` 列。它们的每次写入和比较都使用 Java 实例的 `Clock` bean：

- `findDispatchable`、`findRuntimeRecoveryParked` 和 `findPullHeldCancels` 的 `now` 来自 `HarnessCoordinator.recoverExpiredTurns` 传入的 `clock.millis()`。
- `claimTurn`、`renewTurn` 以及 Harness 交接把租约写成 `clock.millis() + lease`，它们的条件也与 `clock.millis()` 比较。
- owner 守卫把 `dispatch_lease_until` 与 `clock.millis()` 比较。有的在 SQL 里（`markSubmissionAttempted`、`recordAdmission`、终态写入等），有的在加锁读出后于 Java 里（`bindHarness`、`recordRecoveryAdmission`、`retractContinuationOutput`、`parkTurnForAction` 等）。control-plane 还有两处同样的检查：`HarnessCoordinator.prepareRuntime` 的 Runtime 准备循环，以及 `HarnessEventIngest.requireOwned`。
- `HarnessCoordinator` 把 `retry_after` 算成 `clock.millis() + delay`，再把这个绝对值传给 `scheduleTurnRetry`、`deferTurnRetry` 和 `parkTurnForRuntimeRecovery`。存储层在 `markTurnRecoveryBlocked`、`requestRecoveryRecheck` 和 `paceHeldCancel` 里也这样计算。

Session writer 租约、`ma_operation` 认领、Harness pull 认领和 Runtime Broker 租约都已改用数据库时间。部署多个 Java 实例时，时钟快于 60 秒租约以上的实例会把有效认领读成已过期，进而接管 Turn。时钟偏慢的实例写下的租约一写下就已过期，并且在偏差时长内把其他实例已过期的认领当作仍然有效。#14248 记录了一次真实的双节点复现。

## 2. 目标与范围

目标：

- 对 `ma_turn.dispatch_lease_until` 和 `ma_turn.retry_after` 的每次写入、续约、扫描条件和 owner 守卫都使用数据库时间。
- 已经在写入或扫描这两列的语句，不增加数据库往返。
- 不改 schema。

不在范围内，留作后续：

- 其他仍由调用方传入 Java 时间的租约：Session 消息中继、子 Workspace、automation 台账、渠道投递认领和 Session worktree 认领。已在 [2026-12-22-managed-claim-database-clock](2026-12-22-managed-claim-database-clock.zh-CN.md) 中完成。
- pull 认领截止时间。它拿受理实例写下的 `ma_turn.gmt_create` 与派发实例的时钟比较。
- `wake_seal_parked_until`。它由 Harness 提供，`parkTurnForAction` 把它复制进 `retry_after`。
- `gmt_modified` 和事件时间戳。它们不是租约输入，保持现有来源。

## 3. 设计

### 3.1 SQL 语句

写入或比较这两列的语句改为内联 `ManagedSchemaTime.SQL_NOW`，不再绑定 Java 时间。`SQL_NOW` 是以 epoch 毫秒表示的数据库时间：

- 写租约：`dispatch_lease_until = SQL_NOW + ?`，绑定租约时长（毫秒）。
- 过期条件：`dispatch_lease_until < SQL_NOW`；有效守卫：`dispatch_lease_until >= SQL_NOW`。
- 重试：`retry_after = SQL_NOW + ?`，绑定延迟；到期条件为 `retry_after <= SQL_NOW`。

`idx_ma_turn_dispatch (status, dispatch_lease_until, gmt_modified)` 的 `status` 前缀仍把派发扫描限定在活动 Turn 上。租约条件能否进一步缩小扫描范围，由 MySQL 8.4 上的 `EXPLAIN` 确认（§6）。wake 扫描采用同样写法。`JdbcWorkspaceExecutionStore` 已经在拿 `ma_turn.dispatch_lease_until` 与 `SQL_NOW` 比较，此前这里混用了两种时钟。

### 3.2 加锁读出后的检查

有些方法先 `FOR UPDATE` 读出 Turn 行，再在 Java 里判断。这些方法改用 `AgentStoreRows.lifecycleDatabaseTime()` 与租约比较。它是一条不访问表的 `SELECT`，lifecycle 代码已在使用，并且在同一连接上执行。共用的辅助方法先检查 owner，owner 不是自己时不读时间。

### 3.3 接口变更

`TurnExecutionStore` 的变更如下：

| 方法                         | 之前                    | 之后                                |
| ---------------------------- | ----------------------- | ----------------------------------- |
| `findDispatchable`           | `(long now, int limit)` | `(int limit)`                       |
| `findRuntimeRecoveryParked`  | `(long now, int limit)` | `(int limit)`                       |
| `findPullHeldCancels`        | `(long now, int limit)` | `(int limit)`                       |
| `scheduleTurnRetry`          | 绝对时间 `retryAfter`   | `retryDelayMillis`                  |
| `deferTurnRetry`             | 绝对时间 `retryAfter`   | `retryDelayMillis`                  |
| `parkTurnForRuntimeRecovery` | 绝对时间 `retryAfter`   | `recheckDelayMillis`                |
| `databaseNow()`              | 无                      | 新增：以 epoch 毫秒表示的数据库时间 |

重试方法仍使用 `long` 参数，调用方直接传入已经算好的延迟。`databaseNow()` 沿用 `ChannelInstanceStore.databaseNow()` 的形式，只有 §1 中 control-plane 的两处检查使用它。

## 4. 设计决策

| 决策         | 选择                                     | 理由                                                                             |
| ------------ | ---------------------------------------- | -------------------------------------------------------------------------------- |
| 时间来源     | 数据库时间                               | 仓库惯用的租约模式，所有实例以同一来源为准                                       |
| 列类型       | 保持 epoch 毫秒 `BIGINT`                 | 不改 schema。`SQL_NOW` 给出相同单位，精度到毫秒                                  |
| 语句         | 内联 `SQL_NOW`                           | 不增加往返，扫描和认领的次数不变                                                 |
| Java 侧检查  | 检查 owner 后执行一次不访问表的 `SELECT` | 判断需要在 Java 里拿到时间值。开销只出现在 Turn 状态转换、准备轮询和 ingest 批次 |
| 重试参数     | 延迟毫秒数，仍为 `long`                  | 时间由存储层决定。调用方和 mock 的参数类型不变                                   |
| 时间戳       | `gmt_modified` 和事件不变                | 它们不是租约输入。改动会让同一 Turn 的事件混用两种时间来源                       |
| 时钟同步规则 | 不新增                                   | 改用数据库时间后，就不再依赖各实例时钟同步，无需另加约束                         |

## 5. 风险与约束

- **混合版本。** 滚动升级期间，旧实例仍使用 Java 时间。只要时钟一致，行为与现在相同。要依赖本修复，需先升级所有实例。
- **精度。** `SQL_NOW` 精确到毫秒，与存储值单位一致，已有数据仍然有效。
- **额外读取。** 每次加锁读出后的 Turn 状态转换、每次 Runtime 准备轮询和每个 ingest 批次，各多一次不访问表的 `SELECT`。这些路径在同一请求里本来就会读写数据行。

## 6. 验证与验收

- 在 H2 上把 Java 时钟相对数据库拨快和拨慢 10 分钟。扫描、认领、续约、owner 守卫、重试调度和 Java 侧检查都以数据库时间为准：
  - 时钟偏快的实例既不会扫到、也不会认领有效的认领；
  - 时钟偏慢的实例写下的租约保持有效；
  - 数据库时间越过租约后，过期租约才可被认领。
- 原先通过拨动 Java 时钟让租约过期的测试，改为用 SQL 修改数据行。
- MySQL 8.4：在 CI 中运行受影响的 `mysql-integration` 用例，并用 `EXPLAIN` 确认派发扫描在 `idx_ma_turn_dispatch` 上走范围扫描。
