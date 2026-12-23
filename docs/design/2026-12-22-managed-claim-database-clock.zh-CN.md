# Managed 中继、Workspace、Automation 与渠道认领改用数据库时间

[English](2026-12-22-managed-claim-database-clock.md) | [简体中文](2026-12-22-managed-claim-database-clock.zh-CN.md)

状态：实现设计，2026-12-22。基线：`main` 的 `a0e6306219`。完成 [2026-12-01-managed-turn-lease-database-clock](2026-12-01-managed-turn-lease-database-clock.zh-CN.md) 列在范围外的后续工作。

## 1. 问题与现状

有六个后台 worker 用租约认领共享表里的行，它们都用所在 Java 实例的时钟判断租约：

| Worker                | 租约列                                      | 重试列                      |
| --------------------- | ------------------------------------------- | --------------------------- |
| 子会话结果中继        | `ma_operation.claim_until`                  | `ma_operation.available_at` |
| Session 消息中继      | `ma_delivery.claim_until`                   | `ma_delivery.available_at`  |
| 子 Workspace 步骤     | `ma_operation.claim_until`                  | `ma_operation.available_at` |
| Session worktree 步骤 | `ma_operation.claim_until`                  | `ma_operation.available_at` |
| Automation 扫描器     | `ma_schedule.lease_until`                   | 不改（见 §2）               |
| 渠道投递对账          | `ma_delivery.claimed_at` 加上配置的租约时长 | 无                          |

部署多个 Java 实例时，时钟快出一个租约以上的实例会接管仍然有效的认领。时钟偏慢的实例写下的租约一写下就已过期，并且在偏差时长内看不到已过期的认领。渠道对账还混用两种时钟：`claimed_at` 写的是数据库时间，是否过期却按 Java 时间计算。

## 2. 目标与范围

目标：

- 对上述租约列的每次写入、续约、扫描条件和守卫都使用数据库时间；两个中继和两个 Workspace worker 的重试列也一样。
- 不增加语句，也不增加数据库往返。
- 不改 schema。

不在范围内：

- `ma_schedule_occurrence.next_retry_at` 和 automation 扫描器的触发窗口。它们属于本次 tick 自己的时间，由它决定哪些时间点该触发；重试重放的是幂等操作。
- 子会话结果中继对未读消息的 30 分钟等待。它拿 Java 时间与 journal 时间戳比较，不是租约。
- `gmt_create`、`gmt_modified` 和 `completed_at` 保持现有来源。
- 中继在步骤执行期间续租，以及并行处理中继的行。
- 其他使用 Java 时钟、但不属于这些 worker 认领的时间比较，例如 journal pack 的构建租约。

## 3. 设计

### 3.1 SQL 语句

与 Turn 租约相同，语句直接内联 `ManagedSchemaTime.SQL_NOW`：

- 写租约：`claim_until = SQL_NOW + ?`，绑定租约时长。
- 过期条件：仍是 `claim_until <= SQL_NOW` 或 `claim_until < SQL_NOW`。
- 重试：`available_at = SQL_NOW + ?`，绑定延迟；到期条件 `available_at <= SQL_NOW`。
- 渠道过期：`claimed_at < SQL_NOW - ?`，绑定配置的租约时长。

子 Workspace 存储在加锁检查认领时，把 `claim_until > SQL_NOW` 作为它本来就要锁定的那一行的一列读出。

### 3.2 重试检查

- **两个中继。** 以前 worker 先认领，再在重试时间未到时放弃这一行。现在认领语句带上 `available_at <= SQL_NOW`，这样的行根本不会被认领。
- **子 Workspace。** worker 在认领之前先看这一行。现在行查询会返回该行是否到期，由数据库算出，worker 读取这个标志。
- **子 Workspace 准入。** 新行的 `available_at` 写成 `SQL_NOW`。如果用 Java 时间，时钟只要稍快一点，准入的行就还没到期，发起准入的调用也就无法推进它。

### 3.3 中继写回

两个中继的写回（`advance`、`scheduleRetry`、`defer`、`classify`、`retainCloseDebt`）以前要求 `claim_until > now`，其中 `now` 是步骤开始的时间。认领时 `claim_until` 正是用同一个 `now` 加 30 秒写入的，所以这个检查总是通过。换成数据库时间后，任何超过租约时长的步骤都会检查失败，整步重做。

因此去掉这个检查，保留 owner 和 `claim_generation` 条件。其他 worker 认领会增加代次，所以行被接管后，迟到的写回仍然不会改动任何内容。如果没有人接管，结果会保留，与现在一致。

### 3.4 契约变更

存储方法改为接收毫秒单位的租约时长和重试延迟，不再接收绝对时间；`now` 只用于给行打时间戳。`findPendingChildren`、`findPendingMessages`、`findDue` 和 `findArmed` 不再接收时间。`findExpiredClaims` 接收租约时长。`ChildWorkspaceStore.Row` 新增 `due`。

## 4. 设计决策

| 决策              | 选择                               | 理由                                                     |
| ----------------- | ---------------------------------- | -------------------------------------------------------- |
| 时间来源          | 数据库时间                         | 本仓的租约惯例；所有实例共用一个权威                     |
| 中继写回检查      | 只校验 owner 和代次                | 保持现有行为。真正生效的过期检查会让已完成的步骤重做     |
| 子 Workspace 重试 | 行上的标志，不放进认领语句         | 被搁置的行不会产生认领事务，与以前一致                   |
| 重试延迟的起点    | 写入延迟的时刻，而不是步骤开始时刻 | 由数据库计算。慢步骤的重试会相应推迟它所花的时间         |
| 参数              | `long` 毫秒                        | 与 Turn 租约的改动一致；参数名说明它们是时长，不是时间点 |

## 5. 风险与约束

- **混合版本。** 滚动升级期间，旧实例仍用 Java 时间。只要时钟一致，行为与现在相同。依赖此修复之前，应先升级所有实例。
- **参数含义。** 多个 `long` 参数从时间点变成了时长，编译器查不出来。所有调用方都在同一个变更里改完。
- **已有数据。** 已存的值单位不变，仍然有效。

## 6. 验证与验收

- H2：时钟分别快、慢十分钟的两个调用方共用一个数据库，覆盖两个中继、子 Workspace 存储和 automation 台账。有效认领不会被接管，过期认领会；被搁置的行按数据库时间到期。超过租约时长的中继步骤仍能写回，行已被接管的则不能。
- 以前靠推进 Java 时间让租约过期的测试，改为在 SQL 里调老这一行。
- MySQL 8.4：中继、automation、worktree 和查询规模相关的 `mysql-integration` 用例。对待触发定义、过期渠道认领、子 Workspace 和 worktree 四处扫描做 `EXPLAIN`，使用 `SQL_NOW` 与使用字面量时，索引、key 长度和行数估计都相同。
