# Managed Harness 请求截止时间自投递起算

[English](2026-12-05-managed-harness-request-delivery-deadline.md) | [简体中文](2026-12-05-managed-harness-request-delivery-deadline.zh-CN.md)

状态：已随本设计实现，2026-12-05。现状描述基于 `main` 的 `dce687714a` 核对，此时 A0（#19250）、B1（#19233）与 A2（#19251）均已合入。本文是 #19232 的 A1 项，即 #19230 测量的后续。它修订 [pull-released Sessions](2026-11-27-managed-harness-pull-released-sessions.zh-CN.md) 的请求通道（§7 的"请求项"、"下发"与"等待"）。

2026-12-06 修订：Session 的持有者不再存活后，续期即停止（§4.2 第 3 步、§6）。否则，排给已被杀掉的 Harness 的 prompt 要一直等到别的调用记录认领需求。

2026-12-07 修订：调用方看到请求项已下发后，等到存储的截止时间为止，不再从这次读取起重新等满一个超时（§4.2 第 2 步、§6）。被杀掉的 Harness 的长轮询在 Java 侧最多还会打开 20 s，期间仍会取走请求项。调用方最多晚 5 s 才发现这次下发，又从那时起等 30 s，所以重试在 35 s 后才开始，而不是 30 s。本设计合入后，`HostedExtensionsIT` 的 Harness 替换用例因此在 full tier 中超过 40 s 上限；2026-12-06 的修订只覆盖未下发的请求项，没有改变这一点。

## 1. 问题与现状

pull 模式下，Session 的每一次 Java 到 Harness 的交换都是 `ma_harness_request` 中的一行：持有者在自己的 work poll 中收到它，再通过 reply 路由应答。整个交换只有一个截止时间：

- `HarnessRequestChannel.exchange` 取 SDK 请求的超时（`qwen.managed-agent.harness.request-timeout`，默认 30 s），用它入队，并从入队那一刻起在本地等待同样长的时间。
- `JdbcHarnessRequestStore.enqueue` 以数据库时间写入 `deadline = now + timeout`。`deliver` 只在 `deadline > now` 时把请求项从 `PENDING` 改为 `DELIVERED`，且不改动截止时间。`reply` 只在 `deadline > now` 时被接受，否则 Harness 收到 `409 harness_request_not_open` 并丢弃应答。
- A2 之后，Harness 还会在开始执行前跳过 `deadline` 已过的已下发 Session 请求项。

因此，请求项在队列中等待的时间被算进了持有者的应答时间，#19232 中的两类故障由此而来：

1. **下发过晚，没有时间应答。** 入队 29 s 后才下发的请求项只给持有者留下 1 s。它的应答在截止时间之后到达并被拒绝，调用方看到的是未知结果。对 `POST /session/:id/prompt` 而言，这正是 #19230 中全部 1,316 个已结算却停在 `ACCEPTED` 的 Turn 所走的"202 丢失"路径。B1 现在会通过 ingest 认领这类 admission，但发出 prompt 的那次派发仍以未知结果结束。负载下 A2 的跳过规则还会加重这一点：剩余时间很少的请求项，等 Harness 处理到它时可能已经过了截止时间。
2. **队列过长，请求项在下发前过期。** 等待超过超时时间的请求项会在未下发的状态下过期。调用方关闭它并报告未知结果，SDK 保留该 prompt 的 `activePrompts` 条目，派发器稍后重试，在队尾放入一个新的请求项。#19230 中，入队到首次下发的 P95 为 71.36 s（含重新入队），32/s 时待下发 prompt 队列峰值为 622。

## 2. 目标与范围

### 目标

- poll 下发请求项之后，持有者总有完整的超时时间来应答。
- 只要派发器仍持有 Turn 的派发租约，Turn 的 prompt 就不会在队列中过期。
- 等待中的调用方绝不会在请求项存储的截止时间之前放弃它。

### 非目标

- 在 Harness 报告空闲 Turn 槽位之前扣住 prompt 的背压（D）。它依赖本改动，因为被扣住的 prompt 不能过期。
- Harness CPU 优化（C），以及把未下发的过期报告为"确定未下发"而不是未知结果。
- 包准备（无 Session 的请求项），它们自己限定认领与应答两个阶段。
- 任何协议改动：`RequestItem.deadline` 已经存在，变的只是它的值。

## 3. 设计决策

| 决策            | 选择                                                                                                                  | 理由                                                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 存储超时        | 新增可空列 `ma_harness_request.timeout_millis`，由 `enqueue` 为 Session 请求项写入                                    | 下发与续期都需要调用方的超时；一旦截止时间被移动，`deadline - gmt_create` 就不再等于超时。                                             |
| 应答窗口        | `deliver` 在把请求项改为 `DELIVERED` 的同一次比较并交换中设置 `deadline = now + timeout_millis`                       | 持有者的应答时间从它收到请求项时开始。下发出去的请求项，以及 poll 的 `RequestItem.deadline` 和 A2 的跳过规则，都带着重启后的截止时间。 |
| 等待的调用方    | 维护一个永不早于存储值的本地截止时间，并在看到请求项已下发时改用存储值                                                | 调用方每次唤醒（至少每 5 s）本来就会读取请求项，只有看到下发时才多一次查询。截止时间之后不可能有应答落地，多等只会推迟重试。           |
| 排队上限        | 除 Turn 提交外，所有交换保持不变（`enqueue + timeout`）                                                               | `TaskCancelCoordinator` 等调用方按固定次数的交换做预算；排队中的交换不应活得比调用方的需要更久。                                       |
| Turn 提交       | 当 `dispatchLeased` 成立时，调用方在剩余不足一半时把待下发请求项的排队上限按超时重启                                  | 持有租约的派发器是唯一会派发该 Turn 的一方；过期只会把 prompt 挪到队尾。租约失去后续期即停止。                                         |
| 租约传递        | `HarnessConnector.submit` 的 ingest 重载新增 `BooleanSupplier dispatchLeased`；`HarnessCoordinator` 传入 `!leaseLost` | 租约在协调器里，队列在连接池的通道里。ingest 重载只有一个真正的实现，即连接池。                                                        |
| 硬截止时间      | 事件推送交接（`beforeDeadline`）仍在 Turn 的派发截止时间结束                                                          | 交接给持有者的是固定时长的租约；重启后的应答窗口不能越过它。                                                                           |
| 无 Session 工作 | `timeout_millis` 保持 NULL，截止时间停在入队时的值                                                                    | `LinkedPackagePreparation` 已自行限定认领与应答等待，并且该截止时间还限定了其签名链接的有效期。                                        |

## 4. 设计

### 4.1 请求项的截止时间

| 阶段                        | `deadline`（数据库时间）              | 由谁设置                       |
| --------------------------- | ------------------------------------- | ------------------------------ |
| 排队中                      | `enqueue + timeout_millis`            | `enqueue`（不变）              |
| 排队中，Turn 提交，持有租约 | `续期时刻 + timeout_millis`，按需续期 | 等待的调用方（`extendQueued`） |
| 已下发                      | `delivered_at + timeout_millis`       | `deliver`                      |
| 被 `undeliver` 退回队列     | 保留下发时设置的值                    | （语句不变）                   |

- `deliver` 对每个请求项执行一条语句：`SET state = 'DELIVERED', delivered_at = now, deadline = now + timeout_millis WHERE id = ? AND state = 'PENDING' AND deadline > now`。两个时间戳来自同一条语句，所以 `deadline - delivered_at` 恰好等于 `timeout_millis`。
- `extendQueued(tenant, requestId)` 执行 `SET deadline = now + timeout_millis WHERE tenant_id = ? AND request_id = ? AND state = 'PENDING' AND deadline > now`。它无法复活已过期或已关闭的请求项，也碰不到已下发请求项的应答窗口。和 `close` 一样，它只锁这一个请求项，因此保持存储层的加锁顺序。
- `reply`、takeover 过期、Session 退役和清扫都不变。清扫仍在截止时间之后保留请求项 10 分钟，只是现在以重启后的截止时间为准。
- `undeliver` 退回的是 poll 在应答发出前就结束了的请求项。它以下发时设置的截止时间回到 `PENDING`，因此其排队上限至多延长到那次下发为止的时间。

### 4.2 等待的调用方

`HarnessRequestChannel.await` 维护一个本地截止时间，并在每次唤醒时读取请求项：tick 发现它已关闭时、应答落在本实例时，以及至少每 5 s 一次。

1. 插入返回后，本地截止时间为 `now + timeout`，不早于存储的 `enqueue + timeout`。
2. 当某次读取看到的下发状态与上一次不同，调用方读取距存储的截止时间还剩多久（`remainingMillis`，按数据库时间），再加上这次读取之后取的本地 `now`。下发在读取之时或之前重启了存储的截止时间，退回队列的请求项保留该截止时间，所以本地截止时间仍不早于存储值。
3. 对于请求项仍待下发的 Turn 提交，调用方在本地剩余不足一半超时时续期。续期前先读取 Session 的持有者：若它的写入租约或认领预留已过期、不再存活，调用方立即关闭该请求项，不再续期（第 5 步）。否则，`extendQueued` 成功后，本地截止时间设为更新之后读取的 `now + timeout`。被拒绝则说明 poll 已下发该请求项（之后可能又把它退回了队列），或它已过期，调用方重新读取：若已下发，按第 2 步重启截止时间；若仍待下发，再次续期。仍待下发时第二次被拒绝，说明它已过期，调用方将其关闭。
4. 事件推送交接仍然在其派发截止时间停止，与现在相同。
5. 本地截止时间到达后，调用方关闭请求项，与现在相同。被 takeover 过期、且未下发的请求项返回 `harness_placement_changed`；其他结束方式都是未知结果。

### 4.3 派发租约下的 Turn 提交

`HarnessCoordinator` 以 60 s 的租约认领 Turn，并在另一个线程上每 20 s 续期一次。续期失败会置位 `leaseLost`，派发器在 `submit` 返回后检查它（`requireLease`）。

1. 对 ingest Turn，协调器调用 `harness.submit(tenant, session, prompt, input, digest, turnId, () -> !leaseLost.get())`。`SdkHarnessBoundary` 原样转发。
2. `HarnessPoolConnector` 选出该 Session 的通道，并在 `HarnessRequestChannel.whileLeased(dispatchLeased, ...)` 内执行叶子连接器的提交。这次提交的每一个交换都在覆盖范围内：attach、仍会运行时的 A0 兜底状态探测，以及 prompt 本身。
3. 只要请求项仍待下发且 `dispatchLeased` 成立，调用方就续期它（§4.2 第 3 步）。按默认配置，每个待下发的提交每 15 s 执行一次持有者读取和一次单行更新。
4. 租约失去后续期停止。请求项在一个超时之内过期，派发按现有方式结束。
5. Java 实例停止时，没有人续期，请求项在最后一次续期后的一个超时之内过期。其他实例只有在租约过期后才能认领该 Turn，这至少是最后一次续期之后的租约时长减去续期间隔。当超时不超过这个值时（如默认配置的 30 s 对 40 s），请求项先过期。否则，第二个实例可能再次把同一个 prompt 入队，而 Harness 会按重复的 prompt ID 从回放中应答。

固定的更长上限行不通：D 会把 prompt 留在队列中，直到 Harness 报告有空闲 Turn 槽位，这可能比任何固定上限都长；而租约已经准确说明了是否还有人在等这个 prompt。

## 5. 改动

| 范围                      | 改动                                                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Schema（V1，原地修改）    | `ma_harness_request.timeout_millis BIGINT UNSIGNED`（可空），位于 `deadline` 之后                                                |
| `HarnessRequestStore`     | 说明各阶段的截止时间；新增 `extendQueued(tenant, requestId)` 与 `remainingMillis(tenant, requestId)`                             |
| `JdbcHarnessRequestStore` | `enqueue` 写入 `timeout_millis`；`deliver` 重启截止时间；`extendQueued`                                                          |
| `HarnessRequestChannel`   | `whileLeased(BooleanSupplier, Supplier)`；`await` 跟随截止时间（§4.2），并仍在派发截止时间停止事件推送                           |
| `HarnessConnector`        | ingest `submit` 重载新增 `BooleanSupplier dispatchLeased`                                                                        |
| 连接器                    | `SdkHarnessBoundary` 转发它；`HarnessPoolConnector` 在 `whileLeased` 下执行提交；`QwenHostedHarnessConnector` 接收该参数但不使用 |
| `HarnessCoordinator`      | ingest 提交时传入 `() -> !leaseLost.get()`                                                                                       |
| Harness、协议、SDK        | 无                                                                                                                               |

## 6. 故障与竞态语义

| 情形                                 | 结果                                                                                                                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 请求项在排队耗掉大部分超时后才被下发 | 持有者仍有完整的超时时间，其应答能够落地。                                                                                                                       |
| 下发与续期竞争                       | 两者都是对 `PENDING` 的比较并交换，只有一方成功。续期在先，随后下发自己会再重启；下发在先，续期被拒绝。                                                          |
| 下发与调用方关闭竞争                 | 不变：`close` 在两种状态下都会使请求项过期，并报告是否有 poll 收到过它。                                                                                         |
| Takeover                             | 不变：旧 epoch 的所有请求项无论截止时间如何都过期；未下发的返回 `harness_placement_changed`，已下发的为未知。                                                    |
| poll 在应答发出前结束（`undeliver`） | 请求项以下发时的截止时间回到 `PENDING`；持有租约的调用方继续续期它，下一次 poll 下发它，并再次重启截止时间。                                                     |
| 应答晚于重启后的截止时间             | 与现在相同，以 `409 harness_request_not_open` 拒绝；调用方报告未知结果。                                                                                         |
| prompt 排队期间持有者死亡            | 持有者的写入租约过期后的第一次续期时，调用方关闭这个未下发的请求项，结果为未知，与本设计之前相同。派发器重试时再次选择该 Session，从而记录继任者认领所需的需求。 |
| 已死持有者仍打开的 poll 取走请求项   | 请求项算作已下发，不再续期。调用方在存储的截止时间结束，即这次下发后一个超时，结果为未知；派发器重试时再次选择该 Session。                                       |
| prompt 排队期间租约失去              | 续期停止，请求项在一个超时之内过期，`requireLease` 结束派发。                                                                                                    |
| prompt 排队期间 Java 实例停止        | 请求项在最后一次续期后的一个超时之内过期。若其他实例先认领了该 Turn（这需要超时长于租约减去续期间隔），它可能再次把同一个 prompt 入队；Harness 从回放中应答。    |
| 时钟                                 | 存储的截止时间使用数据库时间。调用方使用自己的单调时钟，且从不早于存储值。A2 跳过规则的时钟偏差与现在相同。                                                      |

## 7. 兼容性与发布

- 按本模块发布前的策略，schema 基线原地修改；开发库需要重建。目录校验精确比较列集合，因此两个版本的 Java 实例永远不会共用一个库。
- Harness 与 poll 协议不变。带 A2 的 Harness 按重启后的截止时间判断；更早的 Harness 忽略 `deadline`。
- 非 Turn 提交的交换现在最多可能耗时两倍超时：排队上限加上完整的应答窗口。没有排队时仍是一个超时。按一系列交换设定上限的调用方（`TaskCancelCoordinator` 的尝试截止时间）保留它们自己的外层限制。

## 8. 验证计划

- 存储层（H2，以及继承这些用例的 MySQL `HarnessRequestStoreMySqlIT`）：下发设置 `deadline = delivered_at + timeout_millis`；晚于排队截止时间、但仍在应答窗口内的应答被接受；`extendQueued` 只续期仍在截止时间内的待下发请求项，拒绝已下发、已关闭与已过期的请求项；无 Session 请求项的下发保持其截止时间。
- 通道：晚于排队截止时间落地的应答能到达调用方；持有租约的待下发请求项活过其超时，随后被下发并得到应答；在一次续期期间被 poll 下发又退回队列的请求项会继续续期；租约失去后它过期，调用方超时；不持有租约的待下发请求项仍在超时到达时过期；下发给始终不应答的持有者的请求项，无论调用方多晚看到下发，都在存储的截止时间结束；事件推送仍在其派发截止时间停止。
- 连接池：ingest 提交在持有者通道上的交换，在 supplier 成立时被续期，不成立时在超时到达时过期。
- 协调器：ingest 提交传入的 supplier 在持有租约时为真，续期失败后变为假。
- CI：完整的 Managed Agent 档位，包括 SpotBugs 以及 Hosted 故障与故障转移门，因为该通道承载所有 pull-held 交换。
- 基准：重跑 #19230 的 15/s 对照与 32/s 负载，按 prompt ID 统计在下发前过期并被重新入队的请求项，以及 `harness_request_not_open` 拒绝的次数。

本改动已在本地运行：存储、通道、协调器、事件 ingest、连接池、work poll、placement、清扫、包准备、配置、SDK 边界以及 schema 时间契约等类的 H2 用例（212 个）；MySQL 8.4.2 上的 `HarnessRequestStoreMySqlIT`（18 个；CI 使用 8.4.6）；Checkstyle。CI 档位与基准重跑尚待完成。

## 9. 验收标准

- poll 下发请求项之后，持有者有完整的超时时间来应答。
- 只要派发器持有 Turn 的租约，Turn 的 prompt 就绝不会在未下发时过期。
- Turn 提交以外的交换保持其排队上限。
- 基准重跑中，没有 prompt 因其请求项在下发前过期而被重新入队，迟到被拒的应答接近于零。

## 10. 风险与未决问题

- 持续过载时，排队中的 prompt 现在会等待，而不是过期后重新入队，因此队列中每个 Turn 只出现一次，但队列仍可能增长。在 Harness 有空闲 Turn 槽位之前把 prompt 扣在 Java 侧，是 D 的工作。
- 未下发的过期仍报告为未知结果，因此会保留该 prompt 的 SDK 账本条目。本改动之后，这只会在租约失去后，或在非 Turn 提交的交换上发生；把它报告为"确定未下发"留待以后。
- prompt 仍在排队时被取消的 Turn，要等该 prompt 下发并被 admission 之后才会被取消，因为派发器在提交中一直等到那时。改动之前，这一等待在一个超时后结束，由恢复流程接手。没有排队时行为不变；在取消时撤回排队中的 prompt 留待以后。
