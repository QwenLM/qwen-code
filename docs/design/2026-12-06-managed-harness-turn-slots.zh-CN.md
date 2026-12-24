# Managed Harness Turn 槽位

[English](2026-12-06-managed-harness-turn-slots.md) | [简体中文](2026-12-06-managed-harness-turn-slots.zh-CN.md)

状态：已随本设计实现，2026-12-06。现状描述基于 `main` 的 `4ef193f064` 核对，此时 A0（#19250）、B1（#19233）、A2（#19251）、A1（#19270）以及 C1 的第一部分（#19274）均已合入。本文是 #19232 的 D 项。它修订 [pull-released Sessions](2026-11-27-managed-harness-pull-released-sessions.zh-CN.md) 的 work pull 协议（§4 的"请求"与"处理"）及其持有者通道（§7）。它依赖 [请求截止时间自投递起算](2026-12-05-managed-harness-request-delivery-deadline.zh-CN.md)（A1），后者让被扣住的 prompt 在队列中保持有效。

2026-12-06 根据 #19289 的审阅修订：新增一条索引，使默认下发查询保持按 `id` 顺序（§4.3）；等待驱动的恢复 Turn 计入 `running`（§4.1）；§4.5 按实现写明 `childWait` 的约定。

## 1. 问题与现状

pull 模式下，Java 把 Session 的交换作为请求项放进 Harness 的 work poll 交给它，Harness 收到一项就立即执行一项：

- `HarnessWorkPoll.deliver` 按从旧到新取出该 boot 的 `PENDING` 请求项，每次应答最多 100 项（测得下文数据时为 32 项）、16 MiB 请求体，不区分种类。poll 上报 `freeSlots`（供认领使用的冷打开名额）和 `preparationSlots`，不上报任何与 Turn 有关的数量。
- Harness 的 poll 循环对每个下发的请求项立即调用 `execute`。`POST /session/:id/prompt` 接纳一个 Turn、应答 202，然后在同一个事件循环上运行这个 Turn。没有任何东西限制同时运行的 Turn 数。

因此，当输入持续高于容量时，积压堆在 Harness 的事件循环上，而不是 Java 的队列里。C1 合入后的基准测试（#19232，评论 7454910779；单个 4 vCPU Harness，2,000 个常驻 Session，约 30 s 的模拟模型流）：

| 发压 | 提交/s | 完成/s | Harness 收到 → 模型收到 P95 | Java 中待下发 prompt 峰值 |
| ---- | -----: | -----: | --------------------------: | ------------------------: |
| 15/s |  14.99 |  15.03 |                      0.51 s |                         3 |
| 32/s |  22.82 |  18.05 |                     38.08 s |                       788 |

32/s 时，一个 Turn 从 Harness 收到到发起模型调用，在 Harness 内部等待的 P95 是 38 s。#19230 的 profile 显示 Harness 约 2% 空闲、13% GC；C 的 profile 显示 GC 为 21%–23%。同一个事件循环还承担着不能等待的工作：经 poll 到达的取消与 action 决定、event-ingest 推送、poll 本身，以及每个 Session 的 activation 与 writer 租约续期。以下两点是根据代码推断、未经测量的后果：决定或取消要排在已接纳的 Turn 后面；如果一次 poll 周期超过 `STALL_MS`（45 s），Harness 会停止续期它持有的每个 Session 的 writer 租约。

## 2. 目标与范围

### 目标

- 配置了 Turn 上限的 Harness 只按自己的空闲 Turn 槽位接收新 prompt。其余 prompt 作为 `PENDING` 请求项留在 Java 的队列中，在那里不占用 Harness 的任何资源。
- 其他交换（取消、action 决定、状态、生命周期、配置）照旧下发，且排在被扣住的 prompt 之前。
- 等待子 Session Turn 的 Turn 永远不会阻止那个子 Turn 启动。
- 不设置该项时，poll 与下发都不变。

### 非目标

- 默认上限。它需要 §8 的基准扫描；在那之前上限默认不设置，与 `QWEN_HOSTED_HARNESS_MAX_SESSIONS` 相同。
- 限制 Harness 自己启动的 Turn（monitor、loop、cron 唤醒，消息输入，自动化），或 Java 恢复而非新启动的 Turn（`managed-runtime/continue`）。它们计入占用，但不会被扣住。
- 在 Turn 被取消时撤回被扣住的 prompt（A1 §10 已将其列为后续工作）。
- 把 Session 迁移到负载较低的 Harness，以及同一 Harness 上租户之间或 Session 之间的公平性。
- Harness CPU 优化（C）。

## 3. 设计决策

| 决策              | 选择                                                                                     | 理由                                                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 容量单位          | 有运行中 Turn 的 Session，加上已下发 prompt 但 Harness 尚未在本地应答的 Session          | Turn 的开销覆盖从接纳到清理的全过程。按 Session 取并集，可以让一个 prompt 在转为活动 Turn 的过程中只被计一次，因为一个 Session 最多只有一个 Turn。              |
| 配置              | `QWEN_HOSTED_HARNESS_MAX_TURNS`，正整数；不设置表示不限制                                | 与 `QWEN_HOSTED_HARNESS_MAX_SESSIONS` 形式相同。合适的值取决于负载与主机，所以暂不设默认值。                                                                    |
| 扣住什么          | 只有 `POST /session/{id}/prompt`                                                         | 它是 Java 发起新工作的唯一交换。取消与决定不能等待，其余交换要么很短，要么是在继续已接纳的工作。                                                                |
| 标记              | 新列 `ma_harness_request.is_turn_start`，入队时根据交换的方法与路径写入                  | 下发的 SQL 谓词与索引需要区分它。在 SQL 中匹配路径会很脆弱。                                                                                                    |
| 下发顺序          | 先下发非 Turn 启动的请求项，从旧到新；再下发 Turn 启动，从旧到新，至多为上报的槽位数     | 按 #19232 的要求让取消与决定优先。Turn 启动之间保持到达顺序。                                                                                                   |
| 上报              | 可选的 poll 字段 `turnSlots`（0–100），只在设置了上限且 Harness 接受新工作时发送         | 字段是否存在就是开关，因此不需要 feature 字符串：旧 Harness 从不发送，旧 Java 会忽略。100 与其他槽位字段以及一次应答最多携带的项数一致。                        |
| poll 期间槽位空出 | 上报 `turnSlots: 0` 期间，Harness 以 250 ms 而非 20 s 的等待时间 poll                    | Java 只能从下一次 poll 得知槽位空出。用新 poll 取代旧 poll 需要同时有两个 poll 在途；单独的通知需要到达持有该 poll 的 Java 实例，而多副本 Java 无法保证这一点。 |
| 唤醒              | 50 ms 的 tick 只在等待者的 poll 上报了空闲槽位或未设上限时，才因待下发的 Turn 启动唤醒它 | 否则每个 tick 都会唤醒已满 Harness 的 poll，却什么也下发不了。                                                                                                  |
| 子等待            | 等待前台子任务结果的 Turn 不计入占用                                                     | 否则等待子任务的父 Turn 可能占满所有槽位，而子任务的 prompt 在 Java 中等待槽位：形成死锁（§4.5）。                                                              |
| 排空              | 处于 quiescing 的 Harness 不发送 `turnSlots`                                             | 这样它的 prompt 会照旧被立即下发，并以 `hosted_harness_quiescing` 立即拒绝，而不是等待一个正在排空的 Harness 本不需要的槽位。                                   |

## 4. 设计

### 4.1 在 Harness 上计数槽位

- `running` 是这样一组 Session：其 `active` Turn 已设置，且没有在等待前台子任务（§4.5）；再加上没有 `active` Turn、但有恢复的 Turn 等待驱动（`recoveredTurn`）的 Session，prompt 路由已经把这种 Session 当作忙碌而拒绝新 prompt。`delivering` 是这样一组 Session：存在已下发的 `POST /session/{id}/prompt` 请求项，且 Harness 尚未应答它。
- `turnSlots = min(100, max(0, maxTurns − |running ∪ delivering|))`，每次 poll 时计算。
- Harness 自己启动的 Turn 会出现在 `running` 中，所以 Harness 运行的 Turn 可能超过上限。此时它上报 0，直到足够多的 Turn 结束。不会为这些 Turn 扣住任何东西。
- Session 注册表提供 `freeTurnSlots(delivering)`；未设上限或实例不接受新工作时返回 `undefined`。`delivering` 由 work poll 维护，因为只有它能看到下发的请求项。

### 4.2 Poll

- 当 `freeTurnSlots` 返回数字时，poll 请求体带上 `turnSlots`。
- 上报 `turnSlots: 0` 期间，Harness 发送 `waitMillis: 250`；否则照旧为 20,000。因此空出的槽位会在约 250 ms 内让 Java 知道，而已满的 Harness 每秒最多多发四次 poll，除非有其他工作到达，Java 对这些 poll 都回以空应答。
- 方法为 `POST`、路径为不带查询串的 `/session/{id}/prompt` 的请求项是 Turn 启动。从收到起到 Harness 发出其应答为止（无论应答是 202，还是 `409 hosted_turn_active` 之类的拒绝），它的 Session 都在 `delivering` 中。
- 旧 Java 会忽略 `turnSlots`，可能下发多于上报数量的 prompt。Harness 照旧执行它们。

### 4.3 Java 中的标记与下发

- Schema：`ma_harness_request.is_turn_start TINYINT UNSIGNED NOT NULL DEFAULT 0`，并加一条检查约束限定为 0 或 1。`idx_ma_harness_request_delivery (holder_boot_id, state)` 保持不变，供不设上限的 poll 与无 Session 的请求使用，它们按 `id` 顺序取所有类型的请求项。新增第二条索引 `idx_ma_harness_request_turn_delivery (holder_boot_id, state, is_turn_start)`，供设了上限的 poll 的两次查询使用。这样三种查询都是按 `id` 顺序的索引范围扫描。若三者共用一条三列索引，默认查询就要读出该 boot 的全部积压再排序。
- `HarnessRequestStore.Exchange` 新增 `startsTurn()`：方法为 `POST` 且路径匹配 `^/session/[^/?]+/prompt$`。`enqueue` 写入它。通道及其调用方不变；无 Session 的请求项永远不是 Turn 启动。
- `HarnessRequestStore.deliver(bootId, limit, maxBodyBytes, turnSlots)`，`turnSlots` 可为 null：
  - `null`：对所有待下发请求项执行一次查询，从旧到新，与现在完全相同。
  - 数字：先取 `is_turn_start = 0` 的待下发请求项，从旧到新，至多 `limit` 项；再取 `is_turn_start = 1` 的，从旧到新，至多 `min(turnSlots, limit − 已取数)` 项。字节预算覆盖两部分。每个请求项仍由各自的比较并交换认领，同时重启其截止时间（A1）。
- `findPendingBoots` 接收那些打开的 poll 上报了 `turnSlots: 0` 的 boot，并在同一次查询中忽略它们待下发的 Turn 启动。
- `HarnessWorkPoll.Poll` 新增 `Integer turnSlots`；超出 0–100 的值会像其他槽位字段一样让 poll 被拒绝。`deliver` 把它传给存储层。

### 4.4 被扣住的 prompt

- 派发器按 A1 的方式在提交中等待：请求项保持 `PENDING`，派发器持有 Turn 租约期间，每当剩余不足请求超时的一半就续期请求项的排队期限。按默认值，一个被扣住的 prompt 的开销是每 15 s 一次单行更新，加上每 20 s 一次 Turn 租约续期，运行在虚拟线程上。
- 槽位空出后，Harness 的下一次 poll 会上报它，Java 下发最旧的被扣住的 Turn 启动。下发会重启它的截止时间，所以 Harness 拥有完整的超时时间来应答。
- 租约丢失或 Java 实例停止会终止续期，请求项在一个超时时间内过期，与 A1 相同。
- 如果 Turn 在其 prompt 被扣住期间被取消，要等 prompt 被下发并接纳之后，才会被每 5 s 一次的持有者取消重试取消。在 D 之前，这段等待受队列自身长度限制；现在它会持续到槽位空出。

### 4.5 父 Turn 与子 Turn

前台子任务启动（`run_in_background: false` 的 `agent` 工具，或前台的 `workflow` 启动）会创建一个子 Session，并在父 Turn 内等待其结果。Java 创建子 Session，并把它的第一个 Turn 作为普通 prompt 派发给子 Session 的持有者，而持有者可能就是同一个 Harness。如果等待中的父 Turn 计入占用，父 Turn 可能占满所有槽位，而它们的子任务 prompt 在 Java 中等待槽位；每个父 Turn 都要等到自己的 Turn 截止时间。

所以，Turn 在等待子任务期间不计入占用。`HostedWorkspaceToolTurn.awaitChildToolResult` 是实时启动、workflow 启动与恢复后的等待（`resumeAgentWaitRuns`）共用的唯一等待点。它从 tool turn 的子 agent 选项中接收可选的 `childWait: () => () => void` 回调：进入时调用它，使 Session 的 `active` Turn 上的计数器加一；在 `finally` 中调用它返回的函数，使计数器减一。构造 tool turn 的两处（`executeHostedTurn` 与 takeover 的继续执行）都传入这个回调。计数器为 0 时，该 Turn 属于 `running`。计数器挂在 `active` 上，所以 Turn 结束时它也随之消失。

等待中的父 Turn 让出的槽位会给最旧的被扣住的 prompt，不一定是它的子任务。这已经足够：此时槽位只被不在等待子任务的 Turn 占用，而这些 Turn 都会在各自的截止时间之前结束，所以被扣住的 prompt 会持续向前推进。子 Session 永远不会获得 `agent` 或 `workflow` 工具，workflow 子任务在进程内运行它的 agent，所以调用链只有一层。

其他等待仍然计入占用：等待人工处理的审批或提问、Runtime 工具调用、模型流。它们各自受自身的过期时间或 Turn 截止时间约束，因此可能推迟被扣住的 prompt，但不会永远阻塞它们。

## 5. 改动

| 范围                      | 改动                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------- |
| Schema（V1，原地修改）    | `ma_harness_request.is_turn_start` 及其检查约束；新增索引 `idx_ma_harness_request_turn_delivery`        |
| `HarnessRequestStore`     | `Exchange.startsTurn()`；带可空 `turnSlots` 的 `deliver`；`findPendingBoots` 忽略已满 boot 的 Turn 启动 |
| `JdbcHarnessRequestStore` | `enqueue` 写入标记；两步下发；扩展后的待下发 boot 查询                                                  |
| `HarnessWorkPoll`         | `Poll.turnSlots` 及其校验；下发时传入它；tick 的唤醒规则                                                |
| Harness profile           | `QWEN_HOSTED_HARNESS_MAX_TURNS`，解析方式与 Session 上限相同                                            |
| Harness Session 注册表    | `freeTurnSlots(delivering)`；`active` Turn 的子等待计数器                                               |
| Harness work poll         | 维护 `delivering`；发送 `turnSlots`；上报 0 期间使用 250 ms 等待                                        |
| `HostedWorkspaceToolTurn` | 围绕 `awaitChildToolResult` 的 `childWait` 回调；两处构造都传入它                                       |
| 协议                      | 一个可选的 poll 字段。应答、请求项与 feature 都不变                                                     |

## 6. 故障与竞态语义

| 情形                                                             | 结果                                                                                                                                          |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 零槽位 poll 等待期间有槽位空出                                   | 该 poll 在 250 ms 内结束；下一次 poll 上报这个槽位并收到最旧的被扣住的 prompt。                                                               |
| Harness 自己启动的 Turn 超过上限                                 | 它上报 0，直到足够多的 Turn 结束。被扣住的 prompt 继续等待；取消与决定照常流转。                                                              |
| poll 在其尝试下发期间结束                                        | 与现在相同，`undeliver` 把请求项（包括 Turn 启动）退回 `PENDING`，保留其下发时设置的截止时间。                                                |
| prompt 在本地被拒绝（`hosted_turn_active`、quiescing、需要恢复） | 拒绝发出后，它的 Session 离开 `delivering`，槽位留给下一次 poll。                                                                             |
| 已接纳 Turn 的重放 prompt                                        | 它虽然不启动任何东西，也会像其他 prompt 一样被扣住。A1 与 B1 之后 202 丢失已很少见，因此接受这一点。                                          |
| 排空                                                             | 不发送 `turnSlots`，prompt 照旧被立即下发并拒绝。                                                                                             |
| Harness 重启                                                     | 与现在相同，takeover 使旧 boot 的请求项（包括被扣住的）过期。未下发的请求项应答 `harness_placement_changed`，其派发等待新的持有者后重新提交。 |
| 多个 Java 实例                                                   | 一个 Harness 同一时间只有一个打开的 poll，落在某一个实例上。每个请求项由各自的比较并交换下发，所以 `turnSlots` 限定了这个 poll 能取走的数量。 |
| 旧 Java，新 Harness                                              | `turnSlots` 被忽略，prompt 不会被扣住。已满的 Harness 每 250 ms poll 一次。                                                                   |
| 新 Java，旧 Harness                                              | 没有 `turnSlots`：下发不变。                                                                                                                  |

## 7. 兼容性与发布

- 按本模块发布前的策略，原地修改 schema 基线；开发环境的 catalog 需要重建。
- 协议改动只做加法。如 §6 所列，Java 与 Harness 以任一顺序升级都能工作。
- 在运维人员设置 `QWEN_HOSTED_HARNESS_MAX_TURNS` 之前，一切不变。在有人设置它之前，§8 的基准应为所测的 Harness 规格给出推荐值。

## 8. 验证计划

- Harness 单元测试：`freeTurnSlots` 计算 `running` 与 `delivering` 的并集，排除等待子任务的 Turn，未设上限和排空时返回 `undefined`。poll 只在此时发送 `turnSlots`，并在其为 0 时等待 250 ms。已下发的 prompt 在其应答发出之前一直计入（包括被拒绝的情况）。等待因结果、中止或错误结束时，子等待计数器都回到 0。
- 存储测试（H2，以及通过 `HarnessRequestStoreMySqlIT` 在 MySQL 上）：`enqueue` 只标记 `POST /session/{id}/prompt`。以 `null` 下发保持原有顺序。以 0 下发时，即使有更早的 Turn 启动在等待，也会交出非 Turn 启动的请求项。以 `n` 下发时，先交出其他请求项，再交出最多 `n` 个 Turn 启动，从旧到新，并受字节预算约束。`findPendingBoots` 只对被标为已满的 boot 忽略 Turn 启动。
- Work poll 测试：超出 0–100 的 `turnSlots` 被拒绝；上报 0 的等待者不会被待下发的 Turn 启动唤醒，但会被取消唤醒；被扣住的 prompt 在下一次上报了槽位的 poll 中下发。
- 死锁回归：设置 `QWEN_HOSTED_HARNESS_MAX_TURNS=1` 时，在同一个 Harness 上启动前台子任务的父 Turn 能够完成。
- CI：完整的 Managed Agent 档位，包括 SpotBugs 以及 Hosted fault 与 failover gate。
- 基准：#19230 的负载，关闭 profiler，在 15/s 与 32/s 下，分别不设上限，以及在 15/s 对照组并发量附近（约 15 Turn/s × 31 s ≈ 470）取三个上限值。记录 Harness 收到 → 模型收到 P95、模型首块 P95、每秒完成数、Java 中待下发 prompt 峰值、GC 占比、排空时完成的 Turn 数，以及取消与 action 决定到达 Harness 所需的时间。

本改动在本地运行的检查：

- Java（H2）：`HarnessRequestStoreTest`、`HarnessWorkPollTest`、`HarnessRequestChannelTest` 与 `HarnessPlacementStoreTest`，共 108 个用例，全部通过。所有生产模块的 Checkstyle 通过。
- Java（MySQL 8.4.2，CI 使用 8.4.6）：`HarnessRequestStoreMySqlIT`，22/22，包括新增的标记、下发顺序与待下发 boot 用例。
- Harness：work poll、profile、空闲挂起（注册表的槽位测试在其中）与子任务 tool turn 测试集，182 个用例中 181 个通过。唯一的失败 `refuses a launch past the spent launch budget, replaying the refusal` 在本机约 17 s 超时（上限 15 s），在不含本改动的 `main` 上同样失败。`npm run typecheck`、ESLint 与 Prettier 通过。
- 未在本地运行：SpotBugs、真实进程的死锁回归，以及基准测试。死锁场景目前只有单元测试覆盖：前台等待会标记并结束子等待，注册表会排除被标记的 Turn。

## 9. 验收标准

- 设置上限后，Java 下发的 prompt 永远不会让 Harness 超过上限。唯一的超出来自 Harness 自己启动的 Turn 和等待子任务的 Turn。
- 32/s 下使用选定上限时，Harness 收到 → 模型收到 P95 接近 15/s 对照组（0.51 s），每秒完成数不低于不设上限时，排空时每个 Turn 都完成，且派发器持有租约期间没有被扣住的 prompt 过期。
- 无论有多少 prompt 被扣住，取消与 action 决定都在下一次 poll 中下发。
- 上限为 1 时，同一 Harness 上的前台父 Turn 与其子任务都能完成。
- 不设置该项时，poll 请求体与下发顺序都不变。

## 10. 风险与待定问题

- **D 不会让持续过载变快。** 它把等待从 Harness 的事件循环挪到 Java 的队列。输入超过容量期间，端到端首内容延迟仍会无限增长。收益是 Harness 保持响应，并且如果饱和本身拖累吞吐，完成数会提高。
- **没有默认上限。** chart 是否应像 `harness.maxSessions` 一样提供 `harness.maxTurns`，以及取什么值，留待基准结果决定。
- **等待人工处理的 Turn 占用槽位。** 如果每个槽位上都是等待审批或提问的 Turn，在其中一个结束或过期之前，Harness 不会接纳任何 prompt。让这类等待也让出槽位可以复用子等待机制；留待有负载表明需要时再做。
- **被扣住的 prompt 留在自己的持有者上。** 即使其他 Harness 空闲，一个 Session 的 prompt 也要等自己所在 Harness 的槽位。迁移繁忙的 Session 属于放置层面的工作。
- Harness 已满期间，**每个空出的槽位最多空闲 250 ms**。
- **Java 为每个被扣住的 prompt 付出的开销**是每 15 s 一次续期和每 20 s 一次租约续期，因此随积压增长。在本改动之前，32/s 时积压已经达到 788。
- **被取消的 Turn 的被扣住的 prompt 在下发后仍会短暂运行**（§4.4）。在取消时把它从队列中撤回是 A1 的后续工作。
