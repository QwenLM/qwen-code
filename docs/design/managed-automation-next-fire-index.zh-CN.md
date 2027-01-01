# Managed automation next-fire 索引

[English](managed-automation-next-fire-index.md) | [简体中文](managed-automation-next-fire-index.zh-CN.md)

- **状态：** T1 已实现并完成本地验证
- **范围：** 通过维护 nullable UTC `next_fire_at` hint，减少固定间隔 Managed automation schedule 的候选发现工作。
- **验证：** MySQL 8.4.6 / READ-COMMITTED、JDK 21；100,000 条 schedule 中 100 条到期，在四档规模测试中首页均返回全部 100 条到期规则，中位耗时 1.56–2.69 ms。
- **非范围：** `/loop` 自定步调唤醒、firing Occurrence 恢复、模型/runtime 容量、分片属主和公共 API 改动。

## 评审修正

覆盖位置和阻塞状态写入都校验持有租约时读到的定义版本。分别查询到期和未初始化定义，每十个候选穿插一个初始化位置，双方借用空余容量。跳过不匹配的 Cron 字段时不跨越时区转换，仍以 UTC 时间槽判定为准。在预填基准以外独立验证旧版本写入、满页、稀疏日期和夏令时边界。

## 1. 问题与证据

T0.1 在 MySQL 8.4.6 上构造了 100 条到期定义排在未到期定义之后的场景。当前 `findArmed` 首页查询中位耗时：100 条 schedule 为 3.01 ms，1,000 条为 7.21 ms，10,000 条为 48.98 ms，100,000 条为 674.84 ms。后三档首页均没有命中到期定义。当前查询按 `gmt_modified, schedule_id` 排序，没有到期时间谓词。

## 2. 设计

在 V28 schedule projection 中增加 nullable `next_fire_at BIGINT UNSIGNED`，并将其加入 schedule scan index。它表示 scanner 覆盖 watermark 之后的下一个 canonical UTC minute slot，不是业务状态。`NULL` 表示尚未初始化或需要重新计算。

索引先按 `state` 和 `is_enabled` 做等值匹配，随后依照到期页的 `(next_fire_at, schedule_id, tenant_id)` 顺序排列，最后放置 `lease_until`。续页查询逐列比较游标，即使大量规则在同一时间槽到期，MySQL 也能从游标位置开始读取。不同租户的规则 ID 相同时，由租户 ID 确定先后顺序。

两类规则都有候选时，每页有 2 到 9 个位置就为初始化留出 1 个。每页只有 1 个位置时，连续两轮扫描依次优先处理一类规则。任何一类都可以使用另一类空出的位置。

`findArmed(now, limit)` 在保留 live/enabled/unblocked/lease 条件的同时，只有在 hint 为 null 或不晚于 `now` 时才返回。`findFiringSchedules` 保持独立，确保带有未解决 firing Occurrence 的 disabled/retired 定义仍能恢复。

Scanner 使用现有 Java cron evaluator 及其 DST 语义计算 hint。不在 SQL 中计算，也不通过固定周期相加。当前窗口完成决策后，根据 watermark 的 coverage boundary，寻找严格晚于该边界的第一个 slot。尽可能通过 fenced 写入同时更新 watermark 和 hint；旧属主失去 Fence 后不能更新任一字段。

## 3. 生命周期规则

| 事件                                 | Hint 行为                                        | Watermark 行为 |
| ------------------------------------ | ------------------------------------------------ | -------------- |
| 新 projection                        | `NULL`，由第一次 scanner work 懒初始化           | 保留初始值     |
| cron/timezone 不变的 projection 更新 | 保留 hint                                        | 保留           |
| Cron/timezone 变化                   | `armed_at` 重置为 `now`，hint 置 `NULL`          | 不回退         |
| Disable                              | hint 置 `NULL`                                   | 保留           |
| Re-enable                            | `armed_at` 重置为 `now`，hint 置 `NULL`          | 保留           |
| Block                                | hint 置 `NULL`                                   | 保留           |
| Retire                               | hint 置 `NULL`                                   | 保留           |
| Gate/catch-up/goal 变化              | 保留 hint；若同时改变 cron/timezone 则按上行处理 | 保留           |

Cron/timezone 变化时重置 `armed_at`，避免新定义重放旧定义已经覆盖的 slot，同时保持 watermark 单调和 Fence 语义。

搜索覆盖完整的 400 年公历周期，并多留一天以容纳 UTC 偏移变化。对 2 月 29 日再限定星期时，相邻两次触发可能相隔 28 年，例如 `0 0 29 2 */7` 在 2032 年和 2060 年的触发。扫描器跳过未选中的月份，仍检查每个时区偏移切换点。完整搜索仍找不到时间槽时，扫描器将提示保留为空，并持久化阻塞原因。

## 4. 正确性不变量

1. `next_fire_at` 是优化 hint。null 或过期 hint 只能增加工作，不能抑制原有 watermark/window 语义本应产生的 Occurrence。
2. `findFiringSchedules` 永远不增加 `next_fire_at` 过滤。
3. Watermark coverage、lookback、catch-up、overlap、Occurrence 唯一性、lease 和 Fence 语义保持不变。
4. Next slot 是 whole-minute UTC epoch 值，并通过 `CronSlots.isSlot` 查找，保留 timezone、DST gap 和 DST fold 语义。
5. 已有 watermark 但 hint 为 null 的行仍可参与懒初始化。
6. 旧属主失去 Fence 后，watermark 和 hint 都不能被其更新。
7. Retire 不删除 Occurrence，也不阻止已有 firing Occurrence 被重新驱动。

## 5. 文件与测试

生产改动仅限 V28 schema、schema projection、ledger contract/row mapper/query/store、`CronSlots` 和 `AutomationScanner`。公共 automation model 和 route 不暴露该内部 hint。

增加以下定向测试：

- Next-slot 计算，包括 DST gap/fold；
- Future hint 排除、null 懒初始化和混合分页公平性（两类都充足时每页 90 条已到期、10 条未初始化）；
- Watermark + hint 的 fenced 更新及旧属主拒绝；
- Cron/timezone reset、disable/re-enable、block 和 retire；
- Catch-up 在 coverage boundary 之后推进 hint；
- Hint 为 null 或未来值时 firing recovery 仍可见；
- T0.1 MySQL 候选发现证明 hint 初始化后到期行出现在首页。

在本地 MySQL 8.4.13 上，10 万条已启用、无租约的有效规则在同一分钟到期时，`EXPLAIN ANALYZE` 显示原查询取前 100 条需要全表扫描和排序。只调整索引、保留行值比较时，查询 `schedule-90000` 之后的一页仍读取 90,101 行。改为逐列比较后，首页和续页都通过到期索引读取 100 行，无需排序。只有 100 条规则到期时，首页也读取了 100 行。这些数字仅描述该数据集上的到期查询。过滤有租约或已阻塞的规则时可能需要读取更多行。

在同一环境下，将 10 万条规则的提示全部置空后，初始化查询原先要读取并排序全部候选才能返回最早修改的 10 条。新增的初始化索引在空提示范围内依次按 `gmt_modified`、`schedule_id` 和 `tenant_id` 排列。查询只读 10 行，无需排序，仍然优先处理最久未修改的规则。代价是租约写入更新修改时间时也要维护该索引。

对 1 万个租户的 10 万条 `firing` 记录，按 `(outcome, tenant_id, gmt_create, next_retry_at)` 排列的覆盖索引让 MySQL 按租户顺序聚合，无需临时表。统计总数和可重试数量仍需读取所有匹配的索引项。

## 6. Schema 策略

启用新扫描器前执行增量迁移 V28。V1 及其摘要保持冻结。存量记录的提示初始为空，由扫描器逐步初始化。启用新扫描器前应先停止旧版写入进程，因为旧版在修改定义时不会清除已计算的提示。

## 7. 验收标准

- 现有 automation 定向测试通过，用户可见语义不变。
- 真实 MySQL 证明 future-hint schedule 不返回，null-hint schedule 会返回一次用于初始化。
- hint 初始化后，100,000 条 schedule、100 条到期定义的数据集在首页返回到期页，且通过 `EXPLAIN` 验证没有把未到期行带入首页。
- 现有 firing recovery 与 Fence/crash 测试保持通过。
- 不新增公共 API 字段、外部依赖或独立 scheduler。
