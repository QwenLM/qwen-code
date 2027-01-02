# Managed automation 分片调度

[English](managed-automation-sharded-scheduling.md) | [简体中文](managed-automation-sharded-scheduling.zh-CN.md)

- **状态：** T4 已合入 `main`（PR #23593）。T4.1 跟进补充了 P3 违反排空契约后的滞留说明与运维修复 SQL、`findArmed` 大冷集 MySQL 8.4 实测评估，以及 `deliveryBacklog` 无迁移优化 A/B 实测结论（无新增 Flyway 迁移，无生产代码改动）。
- **范围：** 固定间隔 Managed automation 的定时发现、firing 恢复和积压压力。不改变自定步调的 `/loop`、手动准入、公共 API 或 Harness 执行。

## 1. 问题

即使有 [V28 索引](managed-automation-next-fire-index.zh-CN.md)，每个副本仍可能发现同一页到期规则，统计全部 firing 记录。副本应把有界队列留给自己负责的规则，不引入独立调度器，也不在成员变化时搬移持久化任务。

## 2. 分片

V30 给 `ma_schedule` 和 `ma_schedule_occurrence` 增加 `shard_id`。`asch_` 后的前两位十六进制数决定 256 个分片中的一个。无法识别的前缀落在分片 0。迁移回填规则，再按租户和规则将分片复制到存量 Occurrence。只在新建投影时设置分片，编辑时不改变已存分片。新决策从持有租约的规则复制分片，包括手动运行。分片不作为公共字段暴露。

`qwen.managed-agent.automation.sharding-enabled` 默认 `false`。关闭时既不登记也不按分片过滤。开启后，每轮扫描按数据库时钟从 `ma_automation_scheduler` 读取未过期的其他节点，将本节点加入本地快照。只有成功完成候选发现后才写入心跳。每个分片以分片号为种子，按节点 ID 的 UTF-8 字节计算 Murmur3 x86-32 有符号分数，最高者胜出，同分时取较小的 ID。采用这种逐分片选主方式是因为心跳可能错峰：若 A 和 C 看到 A/B/C，B 只看到 B/C，按排名平分连续区间会漏掉分片 128–169。固定分数下，少看到竞争者不会让胜者失去该分片。各节点分片数不保证完全相等。未分到分片时跳过候选发现，仍发送心跳。单活跃副本沿用无分片过滤的查询。

到期页、初始化页、恢复和积压使用同一份成员快照。分片过滤在排序和截页前生效，游标回绕也不例外。分片归属变化时保留全局有序的到期游标，避免成员抖动导致反复扫描被拒的第一页。游标之后没有候选时，在当前分片集合内回绕。保留 V28 的键集分页顺序、初始化配额和最旧优先策略。背压按所持分片计算，不是集群级租户硬配额。统计仍需读取匹配的 firing 索引项。

恢复查询同时过滤规则及其 firing 记录。MySQL 可能从任意一侧开始查询；只过滤规则时，集群中每条已到重试时间的记录仍可能触发一次规则回查。恢复索引依次按结果、分片和重试时间筛选，并包含关联所需的租户和规则键。积压分组使用单独的较窄覆盖索引。这两条索引增加写入和存储开销，租户聚合耗时仍取决于记录数。

## 3. 接管与上线

副本的成员视图可能短暂不一致。新加入或刚恢复的扫描器在首次扫描成功并写入心跳前，可能与其他副本重复扫描。若每轮查询都失败，即使扫描器持续运行，最后一次心跳也会过期，健康副本随后接管。正常的队列背压不影响成员资格。属主过期时也可能仍有回调排队。正确性仍依靠规则租约、Fence、定义版本、Occurrence 唯一键和 Harness 操作幂等性。成员租约及尚未释放的规则租约过期后，存活节点在后续扫描中重试遗留任务。停用或退休规则不隐藏未解决的 Occurrence。读取成员失败时终止本轮扫描。

迁移前先停止旧版写入进程。V30 不标记为兼容迁移。根据账本规模为回填和建索引预留维护窗口。违反排空（drain）契约的后果不只是准入不均：V30 前的旧写入进程插入记录时省略 `shard_id`，MySQL 会填入 `DEFAULT 0`。该旧进程新建的规则会连同其 Occurrence 一起落在分片 0（造成分片 0 准入倾斜）；更严重的是，它为存量非 0 分片规则写入的 `firing` Occurrence 会落为 `o.shard_id = 0`，而所属规则是 `s.shard_id <> 0`。由于 `findFiringSchedules` 在半连接两侧同时过滤 `o.shard_id` 和 `s.shard_id`，且后续没有任何代码路径会回写 `ma_schedule_occurrence.shard_id`，快照中只持有这两个分片之一的副本无法同时匹配两侧。当多副本快照把分片 0 与 `s.shard_id` 分到不同副本时，该条 `firing` Occurrence 对快照内所有分片扫描器均不可见；由于没有自动回写路径，它会一直滞留，直到关闭分片、扫描器退回单活跃无过滤发现、成员变化使同一副本同时持有分片 0 与 `s.shard_id`，或由运维显式修复。迁移后统一开启所有扫描器的分片。停用分片时在所有新版副本关闭配置，不降级数据库。同时开启自动化和分片时，启动校验要求 `lease` 大于 `scan-delay`。租约应覆盖多个扫描周期，给查询留出时间，避免不必要的成员波动。

若运维在开启分片前遗漏了排空步骤，应先确认所有 V30 前的旧写入进程已完全停止，再执行一次性 MySQL 修复 `UPDATE`，将 Occurrence 的 `shard_id` 对齐到所属规则。若需最小化扫描范围、立即解除滞留 `firing` 记录：

```sql
UPDATE ma_schedule_occurrence o
JOIN ma_schedule s
  ON s.tenant_id = o.tenant_id
 AND s.schedule_id = o.schedule_id
SET o.shard_id = s.shard_id
WHERE o.outcome = 'firing'
  AND o.shard_id = 0
  AND s.shard_id <> 0;
```

若需对齐剩余全部错配 Occurrence（含已终态的历史记录；大表可按 `o.id` 区间分批执行以控制锁持有时间）：

```sql
UPDATE ma_schedule_occurrence o
JOIN ma_schedule s
  ON s.tenant_id = o.tenant_id
 AND s.schedule_id = o.schedule_id
SET o.shard_id = s.shard_id
WHERE o.shard_id <> s.shard_id;
```

若旧写入进程在迁移后还新建了默认落为 `ma_schedule.shard_id = 0` 的规则且希望消除分片 0 倾斜，须先按 V30 公式回填 `ma_schedule.shard_id`，再紧接着运行上面的全量 Occurrence 对齐 `UPDATE`，以保证规则与 Occurrence 的分片保持一致。

## 4. 验证与验收

- 分别在 H2 和 MySQL 8.4 上升级有数据的 V28 数据库。保留水位、提示、Fence 和 Occurrence 键，验证规则与 Occurrence 的分片一致以及新表契约。覆盖从 V29 升级以及 V29 程序拒绝 V30 数据库的场景。V1 到 V29 保持不变。
- 相同快照下验证分配结果确定、无遗漏和重叠，包括超过 256 个节点的情况。不同快照下允许重叠，但要求存活扫描器间完整覆盖。测试关闭分片和单节点行为、分区的到期与冷启动候选、局部压力、恢复、游标回绕及成员变动时越过被拒页继续处理。
- 让一个扫描器在成员租约过期前后持续查询积压失败。验证另一节点只触发一次，故障节点恢复后重新加入。
- 在同一个数据库上运行两个扫描器，阻塞一次投递，让属主过期，再执行迟到回调。要求仅一次逻辑投递，且无遗留 firing 决策。使用模拟 Harness 的数据库测试与真实 Hosted 进程测试分开记录。
- 在 MySQL 8.4 上验证分片 0 与规则所属非 0 分片分属不同副本时，错配的 `firing` Occurrence（`o.shard_id = 0`）在全部四个分片属主下均不可见（合计 0 行），而无过滤恢复可见（1 行）；同时验证当某一副本同时持有分片 0 与该规则分片时可见，以及执行定向 `firing` 修复 `UPDATE` 后立即被所属分片副本发现。
- 真实租户倾斜和节点变动下，分片能减少多少读取仍需测量。不能从功能测试推断多机吞吐。

## 5. 本地查询实测

### 5.1 T4 到期、积压与恢复基线

单机 MySQL 8.4.6、READ-COMMITTED、JDK 21。构造 100,000 条规则（100 条到期，其余一分钟后到期），每条规则一条 firing 记录，每个租户十条规则，隔一条记录允许重试。对两张表执行 `ANALYZE TABLE`。按生产分配算法为 `node-a` 到 `node-d` 分片，依次读取各组。四组分别持有 64、63、56、73 个分片，共返回 100 条互不重复的到期规则，积压和可重试总量分别是 100,000 和 50,000。这是四个逻辑属主，不是四台并发压测机器。

| 查询（预热一次，取七次 JDBC 调用中位数） | 全部 256 个分片 | `node-a` 的 64 个分片 |
| ---------------------------------------- | --------------: | --------------------: |
| 到期发现，页上限 100                     |         4.44 ms |               4.40 ms |
| 积压分组统计                             |        76.31 ms |              62.53 ms |
| 恢复，页上限 100                         |       812.16 ms |             190.56 ms |

`EXPLAIN ANALYZE` 显示，恢复查询回查规则的次数从全量的 50,000 降为 `node-a` 的 12,402。积压查询扫描的索引项从 100,000 降为 24,711，但仍需用临时表聚合 9,398 个租户。两次到期查询都使用 V28 索引并检查 100 个候选，该节点返回其中 18 个。这组实测不衡量集群吞吐、接管耗时或迁移耗时。

### 5.2 T4.1 大冷集下的冷启动分支实测

同机 MySQL 8.4.6、`READ-COMMITTED`、JDK 21、`DruidDataSource` 连接池，每组工作负载前执行 `ANALYZE TABLE ma_schedule`，四个逻辑属主 `node-a`–`node-d`（64/63/56/73 个分片；`node-a` 持有含分片 0 在内的 64 个分片）。每次均做 1 次预热并取 7 次 JDBC 调用中位数，实测端到端 `findArmed(limit=100, initializeFirst=true)` 与冷启动分支 SQL（`next_fire_at IS NULL ORDER BY gmt_modified, schedule_id, tenant_id LIMIT ?`）在 `LIMIT 10`（满到期页的 10% 初始化预留槽）与 `LIMIT 100`（全冷集整页）下的耗时，并与强制走 `idx_ma_schedule_scan_shard` 的诊断计划对照。

| `ma_schedule` 工作负载                                          | `findArmed(100)` 全量 / `node-a` | 冷分支 `LIMIT 10` 全量 / `node-a`（强制 `scan_shard`） | 冷分支 `LIMIT 100` 全量 / `node-a`（强制 `scan_shard`） | `node-a` 默认执行计划（`EXPLAIN ANALYZE` 扫描行数）        |
| --------------------------------------------------------------- | -------------------------------: | -----------------------------------------------------: | ------------------------------------------------------: | ---------------------------------------------------------- |
| 2A：50k 全冷，`gmt_modified` 均匀分布                           |             9.01 ms / `12.45 ms` |                     1.59 ms / `2.52 ms`（`125.86 ms`） |                      3.68 ms / `7.64 ms`（`123.28 ms`） | `idx_ma_schedule_scan_init` 有序早停（42 / 396 行）        |
| 2B：100k 全冷，`gmt_modified` 均匀分布                          |              4.66 ms / `9.06 ms` |                     1.46 ms / `2.66 ms`（`245.23 ms`） |                      2.71 ms / `6.16 ms`（`266.36 ms`） | `idx_ma_schedule_scan_init` 有序早停（42 / 396 行）        |
| 2C：100k 混合（50k 冷 + 50k 未来），`gmt_modified` 均匀分布     |              3.74 ms / `8.05 ms` |                     1.23 ms / `2.92 ms`（`171.52 ms`） |                      3.23 ms / `5.12 ms`（`154.21 ms`） | `idx_ma_schedule_scan_init` 有序早停（36 / 374 行）        |
| 2D：100k 全冷，最坏倾斜（`node-a` 25k 最晚，排在 75k 他片之后） |            4.67 ms / `574.58 ms` |                   1.09 ms / `673.36 ms`（`260.36 ms`） |                    2.37 ms / `544.73 ms`（`288.47 ms`） | `idx_ma_schedule_scan_init` 跳过扫描（75,009 / 75,099 行） |
| 2E：100k 混合（100 到期 + 1k 冷 + 98.9k 未来），均匀分布        |             5.86 ms / `11.02 ms` |                       1.21 ms / `6.24 ms`（`6.18 ms`） |                        2.83 ms / `6.97 ms`（`6.25 ms`） | `idx_ma_schedule_scan_shard` + Top-N 排序（均为 248 行）   |

核心发现与结论：

- **均匀大冷集（2A–2C）：** MySQL 8.4 自动选择 V28 `idx_ma_schedule_scan_init`，按 `gmt_modified, schedule_id, tenant_id` 顺序扫描、回表过滤 `shard_id`，凑足 10 条或 100 条即早停（`LIMIT 10` 仅读 36–42 行、`node-a` 服务端耗时 `0.33–0.45 ms`；`LIMIT 100` 仅读 374–396 行、服务端耗时 `3.6–4.1 ms`）。相反，强走 V30 `idx_ma_schedule_scan_shard` 必须扫完所属全部 12,500–25,001 条冷规则并做 Top-N filesort，延迟暴涨 16–92 倍（`123–266 ms`）。
- **小冷集（2E，日常新建/改 cron 场景）：** 当冷规则仅 1,000 条时，优化器自动切到 `idx_ma_schedule_scan_shard`（`EXPLAIN` 证实 248 条本属主行在服务端约 `2.3 ms` 完成排序，JDBC 中位 `6.24–6.97 ms`）。
- **最坏倾斜尾场景（2D）：** 当存在数万条冷规则且所有最旧的 `gmt_modified` 都落在其他副本分片时，`idx_ma_schedule_scan_init` 仍被优化器选中，须回表跳过 75,009–75,099 条他片行（JDBC 中位 `545–673 ms`；即便强走 `idx_ma_schedule_scan_shard` 扫 25,001 行并 Top-N 排序也需 `260–288 ms`）。在线运行中，其他副本会并发初始化这些最旧的冷规则并将其移出 `next_fire_at IS NULL`，因此持续 2D 退化需要同时出现大规模 hint 重置和长期的对端落后。
- **决策：** 保持现有冷启动分支 SQL 不变，不新增迁移索引，也不添加索引提示（提示走 `idx_ma_schedule_scan_shard` 会严重劣化均匀大冷集）。在一次性诊断中，为 2D 场景新增 `(state, is_enabled, shard_id, next_fire_at, gmt_modified, schedule_id, tenant_id)` 索引后，MySQL 8.4 优化器仍未选择该索引（继续走 `idx_ma_schedule_scan_init`，`node-a` 约 `569–596 ms`），说明仅加该索引而不解决计划选择无法消除倾斜退化。仅当线上未来确实出现大规模 hint 重置且伴随严重分片级 `gmt_modified` 倾斜的持续性能需求时，再由独立变更评估显式按分片冷扫描策略或优化器感知的迁移方案，并权衡其对规则更新的写入、存储及均匀负载成本。

### 5.3 T4.1 `deliveryBacklog` 无迁移优化 A/B 实测评估

同机 MySQL 8.4.6、`READ-COMMITTED`、JDK 21、`DruidDataSource` 连接池，每组数据集前执行 `ANALYZE TABLE ma_schedule_occurrence`，四个逻辑属主（`node-a` 持有 64 个分片）。所有语义等价候选方案均在全部六组工作负载及空表情形下、于 `capacity=104` 与 `capacity=2` 时逐字段校验与现状 `DeliveryBacklog`（`pending`、`oldestCreatedAt`、`readyPressure`、`byTenant`）完全一致，每方案 1 次预热 + 7 次 JDBC 端到端调用取中位数，并在 V0/V1c/V0-big/V3 上追加反序复测以排除缓存顺序偏差：

- **V0（现状）：** 基于 `idx_ma_occurrence_shard_backlog` 的 `GROUP BY tenant_id`（`Covering index range scan` + MySQL `Aggregate using temporary table`）。
- **V1 / V1c：** `GROUP BY shard_id, tenant_id`（沿 `idx_ma_occurrence_shard_backlog` 做流式 `Group aggregate` 消除 MySQL 临时表）+ Java 端按租户归并计数与封顶 ready 压力（`V1` 用两个 `HashMap<String, Long>`，`V1c` 用单个 `HashMap<String, long[]>`）。
- **V0-big（MySQL 专有诊断对照）：** `SELECT SQL_BIG_RESULT ... GROUP BY tenant_id`（强制 filesort + 流式聚合替代 TempTable；不兼容 H2）。
- **V2：** 派生表两阶段分组（内层 `GROUP BY shard_id, tenant_id` 物化，外层再 `GROUP BY tenant_id`）。
- **V3：** 无 SQL 分组，覆盖索引直扫 `SELECT tenant_id, gmt_create, next_retry_at` 并在 Java 端全量聚合。
- **V5：** 将连续 `shard_id` 合并为 `BETWEEN`/`=` 谓词并配合 `GROUP BY shard_id, tenant_id`。
- **V4-diag（非等价瓶颈分解对照）：** 在 V0 外层再聚成单行摘要，用于分离 MySQL 临时表开销与 JDBC 结果集传输开销。

| 工作负载（`node-a` 64 分片，约 25k 行，3F 除外）  | 全量 V0 (256) | **V0 现状**（正 / 反序） |     **V1 / V1c 正 / V1c 反** | **V0-big**（正 / 反序） |   **V2** | **V3**（正 / 反序） |   **V5** | V4-diag（1 行） | `node-a` 行数 → V0 组数 / V1 组数 |
| ------------------------------------------------- | ------------: | -----------------------: | ---------------------------: | ----------------------: | -------: | ------------------: | -------: | --------------: | --------------------------------: |
| 3A：100k firing，10k 租户（10/租户，T4 主基准）   |      75.95 ms |     `58.51` / `54.65 ms` | 60.64 / `56.11` / `57.61 ms` |      85.63 / `55.89 ms` | 84.77 ms |  40.06 / `38.08 ms` | 75.50 ms |        53.39 ms |       25,015 → `9,571` / `25,015` |
| 3B：100k firing，1k 租户（100/租户）              |      70.17 ms |     `44.93` / `56.43 ms` | 58.88 / `60.43` / `56.36 ms` |      59.84 / `46.97 ms` | 72.33 ms |  50.13 / `44.95 ms` | 78.77 ms |        43.17 ms |       25,012 → `1,000` / `25,012` |
| 3C：100k firing，100 租户（1k/租户）              |      70.20 ms |     `51.82` / `44.03 ms` | 43.27 / `33.93` / `38.91 ms` |      48.76 / `50.76 ms` | 38.12 ms |  40.67 / `42.50 ms` | 74.10 ms |        45.52 ms |          24,994 → `100` / `6,400` |
| 3D：100k firing，1 租户（100k/租户极端热点）      |      84.60 ms |     `54.91` / `61.20 ms` | 24.48 / `25.68` / `23.31 ms` |      68.42 / `42.48 ms` | 23.72 ms |  36.60 / `35.45 ms` | 42.26 ms |        37.41 ms |               25,004 → `1` / `64` |
| 3E：100k firing 倾斜（1 热点 50k + 5k 租户 × 10） |      76.70 ms |     `65.07` / `78.61 ms` | 49.59 / `44.14` / `46.64 ms` |      55.45 / `50.22 ms` | 58.30 ms |  41.81 / `44.66 ms` | 81.39 ms |        45.71 ms |       25,007 → `4,787` / `12,571` |
| 3F：1k firing，200 租户（日常轻载）               |       2.35 ms |       `2.49` / `2.08 ms` |    3.21 / `3.32` / `2.10 ms` |        3.16 / `2.80 ms` |  3.38 ms |    1.75 / `1.88 ms` |  3.59 ms |         2.18 ms |               254 → `158` / `254` |

根因与 A/B 分析：

- **为何不改结构或契约很难击败临时表：** 因为 `shard_id` 按 `schedule_id` 派生而非按 `tenant_id` 派生（有意将单个大租户打散到全部副本），同一租户的规则分散在多个分片中。在 3A（每租户 10 条）下，`node-a` 虽只扫 25% 的行（25,015 / 100,000），却覆盖了 95.7% 的租户（9,571 / 10,000，理论期望 `1 - 0.75^10 = 94.37%`）。3A 的 `EXPLAIN ANALYZE`（覆盖范围扫描 `15.4 ms`、过滤后 `19.3 ms`、经 TempTable 聚合及扫描共 `42.1–43.4 ms`）、`V4-diag`（仅返 1 行仍需 `53.39 ms`）以及 3C（仅返 100 行仍需 `44.03–51.82 ms`）共同证实，瓶颈主要在于 MySQL 服务端的索引扫描与临时表聚合，而非传输分组结果行。
- **为何 `V1`/`V1c`（`GROUP BY shard_id, tenant_id`）在 10k 租户主热点上未胜出：** 虽然 `EXPLAIN ANALYZE` 证实 V1 彻底消除了临时表并转为流式 `Group aggregate`（3A 服务端聚合 `28.2 ms`），但在 3A 与 3B 中 `(shard_id, tenant_id)` 几乎零压缩（3A 输出 25,015 行而非 9,571 行；3B 输出 25,012 行而非 1,000 行，JDBC 行数膨胀 2.6–25 倍）。在单机回环上，3A 的 V1/V1c 与 V0 大致持平（`56.1–60.6 ms` 对比 `54.7–58.5 ms`）却传输 2.6 倍行数，跨真实网络会成为性能回退风险；它仅在低租户基数场景（3C/3D/3E，分组输出从约 25k 原始行压缩到 6,400 / 64 / 12,571 组）有收益。
- **为何否决 `V3`（覆盖索引无分组直扫）：** 在单机回环上，V3 在某些运行中反而更快（如 3A `38.1–40.1 ms` 对比 V0 `54.7–58.5 ms`，3D `35.5–36.6 ms` 对比 `54.9–61.2 ms`，3E `41.8–44.7 ms` 对比 `65.1–78.6 ms`），因为它跳过了服务端聚合；但仍被否决，因为 SQL 侧完全不压缩，把每一条原始 `firing` 行都拉回 JVM（3A 传输 25,015 行而非 9,571 行；3D 传输 25,004 行而非 1 行；3C 传输 24,994 行而非 100 行）。在真实跨网络场景下，这些原始行传输与 JVM 侧聚合随积压规模线性增长，形成无界的网络与内存风险。
- **为何否决 `V2`、`V0-big` 与 `V5`：** V2 在内层无法压缩时触发两次物化，使 3A 退化到 `84.77 ms`、3B 退化到 `72.33 ms`（仅在低基数 3C/3D 占优）；`V0-big` 是 MySQL 专有语法且在 3A 正反序为 `55.89–85.63 ms`（对比 V0 `54.65–58.51 ms`），没有稳定收益；合并区间（`V5`）在多数场景退化（3A/3B/3E `75.50–81.39 ms`，3C `74.10 ms`，轻载 3F `3.59 ms`），因为 MySQL range optimizer 原生即可从 `IN (...)` 生成有序范围数组。

决策与后续架构建议：

- **当前决策（T4.1）：** **保持 `AutomationScheduleQueries.deliveryBacklog` 生产代码不变。** 没有任何零迁移 SQL 改写能在保证 H2/MySQL 语义 100% 一致与有界结果集传输的前提下，在真实 MySQL 8.4 上稳定提速。日常轻载（3F：1,000 条 firing）下现有查询仅需 `2.1–2.5 ms`；即便在 100k 极端积压下，`node-a` 每轮 `55–59 ms`（全量 256 分片 `76 ms`）仍远小于默认 10 秒的 `scan-delay`，也低于 T4 基线 `190.56 ms` 的恢复查询。
- **后续架构演进方向（仅当线上长期存在数万级 `firing` 积压并证实 `deliveryBacklog` 成为真实瓶颈时考虑）：**
  1. **物化分片/租户积压计数表（需新 Flyway 迁移）：** 在 Occurrence 准入与结算事务内原子维护按 `(shard_id, tenant_id)` 的挂起计数，使积压读取复杂度随活跃租户数而非原始 `firing` 行数增长。权衡：会给高频热点租户引入额外写放大与同行锁竞争，且依赖动态时钟 `next_retry_at <= now` 的 `readyPressure` 无法仅靠静态计数器精确表达，仍需配合重试分桶或回退读取。
  2. **准入压力判定与可观测指标解耦（契约演进）：** 当所持分片的 `readyPressure` 已达到 `2 * capacity` 时，`AutomationScanner` 本身不会调用 `findArmed()`。后续如允许更改 `DeliveryBacklog` 契约，可将有界饱和判定（例如基于 `idx_ma_occurrence_shard_ready` 的有界探测）与低频全量 `pending`/`oldestCreatedAt` 指标采集解耦，但这会改变扫描器可观测语义，需独立设计评审。
  3. **明确不推荐的方向：** 将索引列序重排为 `(outcome, tenant_id, shard_id, ...)` 虽能消除临时表，但会丧失分片前缀裁剪、退回全扫 100k 索引项（约 76 ms，慢于当前 64 分片 V0）；将分片键从 `schedule_id` 改为 `tenant_id` 会把单热点大租户（如 3D）全部压到单一副本，违背 T4 分散单租户热点的目标。
