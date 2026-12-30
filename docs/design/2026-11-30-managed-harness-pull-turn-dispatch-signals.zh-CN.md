# Managed Harness 拉取：Turn 派发与实时信号（P3）

[English](2026-11-30-managed-harness-pull-turn-dispatch-signals.md) | [简体中文](2026-11-30-managed-harness-pull-turn-dispatch-signals.zh-CN.md)

状态：设计提案，2026-11-30。尚未实现任何部分。现状描述已对照 `main` 的 `245d03863f`（已包含 #18708 和 #18720）核实。本文是 #18514 拉取调度提案中的 P3 阶段，基于 [Managed Harness 对已释放 Session 的拉取（P1）](2026-11-27-managed-harness-pull-released-sessions.zh-CN.md)和 [Harness 事件上报](2026-11-27-managed-harness-event-ingest.zh-CN.md)。每个切片现在都可以开始实现；§2 规定了 P3.2 何时可以合入、其开关何时可以打开。

## 1. 问题与现状

自 #18708 起，在开启 work pull 和事件上报的情况下，已释放 Session 由认领它的 Harness 放置；`holder-channel/1` poller 的认领会把 placement 标记为 pull-held。此后 Java 为 pull-held Session 发出的每一次调用，包括下一个 Turn 的提交、决定、relay 工作、取消和生命周期操作，都变成 `ma_harness_request` 中的一个请求项，由持有者在自己的 poll 中接收（P1 §7）；该 Session 的 Turn 通过上报投递事件（P1 §8）。Java 既不需要持有者的地址，也不需要为它配置成员。

要让 Harness 池随负载扩缩、而不再由 Java 挑选成员，还剩三个缺口。

1. **新 Session 仍由 Java 放置。** 在 `HarnessPoolConnector.select` 中，没有 placement 的 Session 会立即按轮询分配给一个接受新工作的成员（`placements.assign`），不论开关是否开启；P1 的闸门只覆盖对已释放或不可达的 pull-held placement 的接管。因此，新 Session 的第一个 Turn、子 Session 的第一个 Turn 以及其他首次调用，都需要一个已配置且可达的推送成员，而且 Java 在知道该成员是否有容量之前就选定了它。认领路径不能简单放宽：认领是对已有 placement 的 `takeover`，其内容是一次被动 load（`QwenHostedHarnessConnector.passiveWakeLoad`），而被动 load 需要 journal，从未创建过的 Session 并没有 journal。
2. **"满载"只意味着"有 8 个冷启动在进行"。** Harness 上报的 `freeSlots` 是 `HOSTED_COLD_OPEN_LIMIT`（8）减去进行中的冷启动，不接受新工作时为 0。没有任何东西统计常驻 Session，所以一个持有数百个 Session 的 Harness，只要当下没有冷启动在跑，就会继续认领。提案中 P3 的退出标准是"满载实例在其他实例还有容量时不再接收新 Session"，但"满载"没有可供测试的定义。
3. **每个信号都要付通道的轮询下限，等待认领的 Turn 还要再付一次重试退避。** 在推模式下，取消、决定或消息都是一次直接 HTTP 调用。经由通道，它是一个请求项：

   | 步骤             | 持有者的 poll 挂在调用方所在 Java 实例上 | 持有者的 poll 挂在另一个实例上    |
   | ---------------- | ---------------------------------------- | --------------------------------- |
   | 下发给持有者     | 立即：插入会唤醒本实例的 poll 等待者     | 由那个实例下一次 500 毫秒重查发现 |
   | 应答返回给调用方 | 调用方每 100 毫秒重查一次自己的请求项    | 相同                              |

   因此一次通道交换比直接调用最多多等约 600 毫秒，并耗费三次行写入。需要先等认领的 Turn 会得到等待码 `harness_placement_released`。目前这是已释放 Session 的下一个 Turn；P3 之后，新 Session 的第一个 Turn 也是如此。`HarnessCoordinator` 随后在 `qwen.managed-agent.dispatch.retry-initial-delay`（1 秒，逐次翻倍）之后重新调度该 Turn，即便 poller 在几毫秒内就完成了认领。这些都还没有和推模式做过对比测量；P1 §15.4 把它定为 P3 的退出测量。

不属于某一个 Session 的调用仍需要推送成员：side query（`prepareSideQuery` 按轮询挑一个接受新工作的成员，并让查询留在该成员上）、包准备（package preparation），以及没有存活持有者的 Session 上的生命周期操作（`assignForLifecycle`、`takeoverForLifecycle`）。

## 2. 目标、范围与前置条件

### 目标

- 没有 placement 的 Session 由有空闲容量并认领它的 Harness 放置，享有与已释放 Session 相同的单 writer 和预留保证（P1 §5）。
- 达到所配置常驻上限或正在 drain 的 Harness，在其他实例还有容量时不认领任何 Session，并继续接收发给它已持有 Session 的每一次调用。
- 等待认领的 Turn 在认领提交后立即继续，而不是等到下一次重试。
- 在相同负载下，把 pull-held Session 上取消、决定、消息和 Turn 启动的延迟与推模式对比测量，并在开启 P3 之前，使其保持在依据该基线商定的预算之内。
- 新开关关闭时，Session 的放置方式与 P1.2 一致。

### 非目标

- side query、包准备，以及没有存活持有者的 Session 上的生命周期操作。它们不需要 P3 的认领，随其余路由在 P5 迁移，这也是提案迁移表给它们的位置。这一条取代 P1 §15.9 中"side query 等到 P3"的说法。
- 从存活的、由推送放置的持有者手中接管 Session。推送放置的 placement 在 P6 之前保持其 owner 路由。
- 把 Turn 派发移出 Java。派发器继续认领 Turn 并运行 `runClaimed`；对 pull-held Session，它的调用已经经由通道传输（P1 §8）。
- poller 的逐实例身份。P3 沿用 P1 的共享主体信任模型，并把其覆盖范围扩展到新 Session（§15）。
- 消息队列提示和自动扩缩容指标。P3 让需求行覆盖首次放置，使将来的扩缩容信号能统计全部 Turn 工作，但 P3 不暴露任何指标。
- 比"最早需求优先"更细的租户公平性。

### 前置条件

本设计现在即可评审，每个切片现在也都可以开始实现。#18514 跟踪的 P1.2 事项约束的是合入和启用，而不是编写代码：

1. **P3.2 的合入门禁：P1.2 的 Hosted 门禁结果。** 池外用例 `anOutOfPoolPollerServesTheParkedQuestionAndACancelOnlyThroughItsPollOnMySql` 和两个 P1.1 拉取用例必须在 full 档上通过之后，P3.2 才能合入，因为 P3.2 复用了这些用例所覆盖的认领、重新提供、通道下发以及对迟到获取的 fence。撰写本设计时，#18708 head（`65a830f4a9`）上由审批触发的 full 档中，`Hosted process fault gates` 任务仍在运行；合并提交上的 push 运行使用的是 fast 档，会跳过该任务。该任务在 `main` 上已经因其他用例失败：2026-11-28 和 2026-11-29 的 nightly 在 `HostedPublicWorkspaceIT`、`HostedWorkspaceToolTurnIT` 和 `HostedAutomationFaultGatesIT` 中失败了同样的八个用例。因此这三个拉取用例需要单独判读。#18708 head 上的本地真实进程运行已通过全部三个用例，这是在结果出来之前就实现 P3.2 的依据。
2. **启用门禁：实测的窗口与商定的预算。** P3.2 把 `CLAIM_RESERVATION_MILLIS` 和 `CLAIM_FALLBACK_MILLIS`（均为 30 秒）作为首次放置的暂定值。在打开新开关之前，先依据 P3.0 商定 §7 的预算，并用实测的认领到获取 writer 的耗时重新校准这两个窗口：P3.0 测量已释放 Session 的耗时，P3.2 测量只占 placement 的认领的耗时，后者包括调用方的 create。

P3.0 和 P3.1 没有合入门禁：P3.0 只改测试；P3.1 只改 Harness，不设置 `QWEN_HOSTED_HARNESS_MAX_SESSIONS` 时不起任何作用。

## 3. 设计决策

| 决策               | 选择                                                                                                                                                                                                       | 理由                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 由谁放置新 Session | 新开关开启、且本 Java 实例在 60 秒内见过一个有空闲槽位的首次放置 poller 时，由认领它的 poller 放置。否则按现在的方式由推送立即分配                                                                         | 只有 Harness 知道自己的容量。没有存活的 poller 时，等待只会白白多出兜底时长 |
| 首次认领           | 对 `UNASSIGNED` placement 的 `claim`：即 `assign` 的准入检查，加上预留和 pull-held 标记，在同一事务中完成                                                                                                  | 与 P1 相同的预留和 fence；不引入第二套所有权协议                            |
| 认领内容           | 对没有 managed head 的 Session 的认领只占 placement（`load: null`）。调用方自己的 create 或 load 经通道送达认领者                                                                                          | 此时没有可 load 的内容，而调用方本来就会构造 create；无需第二份 create 实现 |
| 无 head 规则       | 在第一次获取 writer 之前，只靠预留保护认领。预留过期而仍未获取时，下一次认领依然只占 placement，并使用新的 epoch                                                                                           | 覆盖 #18514 和 #18561 推迟到 P3 的无 managed head 路径                      |
| 等待码             | 复用 `harness_placement_released`                                                                                                                                                                          | 所有调用方都已把它当作池等待处理（P1 §6）；新码需要重新做一遍同样的审计     |
| 认领等待           | 记录需求后，虚拟线程上的调用方（例如派发器）最长等待 2 秒，由唤醒 tick（§7）唤醒；一旦出现存活的 pull-held placement，立即改走通道。只有等待结束仍未认领，才返回等待码。调度线程上的扫描与现在一样立即返回 | 把 1 秒的重试退避从常见路径中去掉，同时不拖慢逐个 Session 调用的扫描        |
| 容量               | Harness 上报的 `freeSlots` 取空闲冷启动槽位与 `QWEN_HOSTED_HARNESS_MAX_SESSIONS`（若设置）剩余额度中的较小者。Java 已把存活的预留从 `freeSlots` 中扣除                                                     | 为认领定义"满载"；不设置时保持现在的计数                                    |
| 特性               | Harness 特性 `first-placement/1`。Java 只向声明了它的持有者通道 poller 提供只占 placement 的认领                                                                                                           | 旧版 Harness 会拒绝没有 `load` 的认领，连带拒绝整个 poll 应答               |
| 启用               | `qwen.managed-agent.harness-pull.first-placement.enabled`（默认 `false`），仅在 `harness-pull` 和 `event-ingest` 都开启时生效                                                                              | 按阶段回滚，符合提案要求                                                    |
| 信号延迟           | 先测量（P3.0）。只有通道未达到商定预算时，才加入共享唤醒 tick（§7）                                                                                                                                        | P1 承诺只在测量表明需要的地方加原生信号                                     |
| Turn 派发          | 留在 Java                                                                                                                                                                                                  | 通道已让它与传输方式无关；移出 Java 会让恢复逻辑在两种语言里各写一份        |

## 4. 由认领完成首次放置

### 闸门

在 `HarnessPoolConnector.select` 中，当 `mayAcquire` 为真、不是生命周期操作、work pull 与上报均开启、且新开关开启时，如果本 Java 实例在过去 60 秒内收到过某个持有者通道 poller 的 poll，且该 poller 声明了 `first-placement/1` 并上报了至少一个空闲槽位，那么没有 placement 的 Session 不再直接走 `assign`。本实例已经为每个持有者通道 poller 保留其能力文档 60 秒（`holderPollers`）；闸门读取同一个映射，该映射同时记录每个 poller 最近一次 poll 是否声明了 `first-placement/1` 并带有空闲槽位。闸门随后：

1. 在 Session 行上记录需求（`recordDemand`，不变），并唤醒本实例的 poll 等待者；
2. 只要需求存在时间短于 `CLAIM_FALLBACK_MILLIS`，就执行认领等待（§5），其结果是改走通道或返回 409 `harness_placement_released`；
3. 否则按现在的方式分配。`assign` 现在也会清除 `harness_claim_requested_at`，与 P1 兜底 takeover 的做法一致。

如果本实例没有见过这样的 poller，`select` 立即分配，不记录需求。因此，poller 已停止或上次上报时没有空闲槽位的部署，以及没有任何 poll 到达的 Java 实例，行为都与 P1.2 一致。在没有推送成员的部署中，这次分配返回 `harness_pool_unavailable`，它本来就是池等待。

### 认领

第二个候选查询 `findFirstPlacementCandidates` 在与 `findClaimCandidates` 相同的准入谓词下，还纳入带需求的 `UNASSIGNED` 行，并报告每个候选是否有 managed head。`HarnessWorkPoll` 只为声明了 `first-placement/1` 的持有者通道 poller 使用它，这样 poller 接不了的候选永远不会挤占它的批次；其他每个 poller 继续使用 `findClaimCandidates`，应答保持现在的形状。

对 `UNASSIGNED` 候选，`claim` 在 `lockEligible` 下执行，应用 `assign` 的 Session id 冲突检查（`harness_session_scope_ambiguous`），并要求该行仍是 `UNASSIGNED`；否则返回 `harness_placement_changed`，poll 会跳过它。它在一次更新中设置实例、boot、epoch 1、`ACTIVE`、`harness_claim_reserved_until = now + CLAIM_RESERVATION_MILLIS` 和 `is_harness_pull_held = TRUE`。与每一次认领一样，需求保留到获取 writer 为止。有 placement 但没有 managed head 的候选，是先前某个认领者预留过期后留下的，它走现有的 `takeover` CAS；该 CAS 的 head 检查找不到 head，于是它得到同样的预留和标记。

### 只占 placement 的认领

对没有 managed head 的 Session 的认领携带 `load: null`；只要该 Session 仍没有 managed head，每次重投也是如此。其余都遵循 P1 §4：epoch、预留截止时间，以及预留存活期间每次 poll 都重投。Java 不再先构造一份内容来检验该 Session；任何拒绝都由调用方的 create 报告，与推模式下一样。

记录需求的调用方，通常是派发器，在认领等待中看到认领，选中这个 pull-held placement，并经通道发出它原本要发给推送成员的调用；对新 Session 而言就是 create。placement 的 writer token 在下发时恢复（P1 §7）。create 获取 writer 时消费预留和需求。在 create 到达之前，这个认领除了 Java 为它计入的槽位之外，不占用认领者的任何资源。

只占 placement 的重投本身不会结束长轮询。在 P1 中，认领者正忙于 load，Java 每次 poll 都立即用重投作答。这里认领者在调用方的请求到达之前无事可做，所以 poll 继续等待；它会与该请求一起、与新的认领一起，或在等待时间耗尽时返回重投。认领应答丢失的认领者，会从第一个这样的应答中得知自己的认领。

### Harness 侧

- 与 `holder-channel/1` 一起声明 `first-placement/1`。
- 接受 `load` 为 `null` 的认领；它不启动任何 load。
- 只要上一个应答携带了只占 placement 的认领，即使没有空闲槽位也继续 poll，因为创建该 Session 的请求经由 poll 到达。
- 凡是收到过请求、且仍由本进程持有的 Session，都按 45 秒停滞规则（P1 §7）计为已持有。在 P1.2 中，每个已持有的 Session 都来自一次认领 load；只占 placement 的认领对应的 Session，则是通过一个请求成为常驻的。

### 无 head 预留规则

| 状态                                  | 同一 poller 再次 poll                    | 另一个 poller poll                   | 推送路径                             |
| ------------------------------------- | ---------------------------------------- | ------------------------------------ | ------------------------------------ |
| `UNASSIGNED`，已记录需求              | 认领（epoch 1）                          | 认领；先完成 CAS 者胜出              | 记录需求、等待，在兜底之前返回等待码 |
| `ACTIVE`，预留存活，无 managed head   | 同一个认领，只占 placement               | 无                                   | 经通道把调用送到认领者               |
| `ACTIVE`，预留已过期，无 managed head | 可再次认领，只占 placement，使用新 epoch | 可认领，只占 placement，使用新 epoch | 记录需求，因为持有者不可达（P1 §7）  |
| `ACTIVE`，已获取 writer               | 无；它持有该 Session                     | 无；适用 writer 租约规则             | 送到持有者（P1.2）                   |

来自更早 epoch 认领者的 create，会在获取 writer 时以 `harness_placement_changed` 被拒绝，与任何迟到的授权一样。兜底 `assign` 和认领会锁同一行。认领胜出时，`assign` 返回认领者的 placement，调用方的下一次选择经通道到达它。

## 5. 认领等待

对于虚拟线程上的调用方，两个闸门在返回等待码之前都会等待认领：P1 针对已释放或不可达 pull-held placement 的闸门，以及 §4 针对没有 placement 的 Session 的闸门。

- 只要需求存在时间短于兜底时长，调用方就最多等待 2 秒；每当唤醒 tick（§7）发现有存活的 pull 持有者持有该 Session，它就检查一次 `placements.holder`。
- 一旦发现存活的 pull-held placement，`select` 立即返回它的通道。
- 等待结束仍未发现时，按现在的方式返回等待码。需求存在时间已超过兜底时长时，不等待，立即分配。
- 平台线程上的调用方不等待。wake 恢复以及消息和子结果 relay 运行在调度线程上，逐个 Session 调用连接器，若在那里等待，每个在等认领的 Session 都会让一轮扫描最多多出 2 秒。它们与现在一样立即返回等待码，并在下一轮重试。

这个等待无需测量来证明其必要：选择结果为等待码的 Turn 至少要等 1 秒的重试延迟，单这一项就超过了 §7 提议的首个可见文本预算。发现认领的 wake 调用方会经通道发出它的被动 load，该 load 会汇合到认领时已加载的常驻实例上（P1 §6）。等待发生在任何连接器调用之前，也在调用方的事务之外：调用连接器的类都不会在调用外开启事务，带只读事务的服务只会为读取而到达 `select`，而读取从不记录需求。派发器的 `managedAgentExecutor` 在虚拟线程上运行每个任务，所以一批等待中的调用方不会占住平台线程。等待超时的调用方会留下已记录的需求；它之后的重试会找到认领，该认领保持预留 30 秒。

2 秒曾覆盖另一个 Java 实例上 poll 的四次 500 毫秒重查。有了唤醒 tick（§7），在任何实例上提交的认领约 50 毫秒内就能到达该等待；在退出测量表明可以缩短之前，上限保持 2 秒。

## 6. 容量与 drain

- **常驻上限。** `QWEN_HOSTED_HARNESS_MAX_SESSIONS` 是一个正整数，为认领限制常驻和正在打开的 Session 数。`freeSlots` 变为"空闲冷启动槽位"与"上限减去常驻及正在打开的 Session 数"中的较小者，下限为 0；Harness 不接受新工作时仍为 0。不设置时保持现在的值。该上限只约束认领：达到上限的推送成员仍会像现在一样接受推送的 create。
- **预留在两侧各计一次。** Java 把它重投的每一个存活预留从 `freeSlots` 中扣除（P1 §4），只占 placement 的认领也包括在内。Harness 自己的计数在认领的打开开始后才包含它，所以打开进行期间一个认领会被计两次，Harness 会少认领；这是安全的方向。
- **信号持续送达。** 达到上限或正在 drain 的 Harness 上报 0 个空闲槽位，只要还持有 Session 就继续 poll（P1.2），且请求不受容量限制。P3 不为此增加机制，只在负载下验证这一行为（§13）。
- **Drain。** Harness 停止认领、继续服务，并在每个 Session 空闲时释放它（#18404）。超时的 drain 退回崩溃恢复。

## 7. 信号延迟

### 预算

提案要求在开启 P3 之前，依据推模式基线商定预算。本设计提出以下数值供评审：

| 信号                   | 测量起止（公开可观测）                                            | 提议预算（p95，拉模式减推模式） |
| ---------------------- | ----------------------------------------------------------------- | ------------------------------- |
| 可运行到开始           | Turn 被接受 → 该 Turn 的第一个公开事件                            | ≤ 500 毫秒                      |
| 首个可见文本（已持有） | 已持有 Session 上的 Turn 被接受 → 第一个 `item.output_text.delta` | ≤ 500 毫秒                      |
| 首个可见文本（新建）   | 新 Session 的第一个 Turn 被接受 → 第一个 `item.output_text.delta` | ≤ 500 毫秒                      |
| 取消                   | 取消被接受 → `turn.cancelled`                                     | ≤ 250 毫秒                      |
| 审批                   | 决定被接受 → 恢复后 Turn 的下一个公开事件                         | ≤ 250 毫秒                      |
| 发给运行中 Turn 的消息 | 消息被接受 → 它的 `item.input.added`                              | ≤ 250 毫秒                      |

每个信号都在同一台主机、同一负载下以三种模式测量：带事件流的推模式、带上报的推模式（P4）和拉模式。每种模式都记录 MySQL 查询速率和行锁等待时间。它们没有固定预算，但开启 P3 之前必须解释任何上升。

按 §1 中的结构性下限，单是一次跨实例的通道交换就可能超过 250 毫秒，因此预计取消和审批预算需要唤醒 tick。P3.0 在编写任何生产代码之前证实或否定这一点。

### 唤醒 tick

P3.0 中拉模式的每项预算都未达标，holder 日志把开销定位在通道的重查上：已被持有的 Session 上的一个 Turn 以两次连续交换到达 Harness，而当 holder poll 的是另一个 Java 实例时，每次交换都要等那个 poll 的下一次 500 毫秒重查（#18514）。通道两侧各一个 tick，取代逐等待者的重查：

- **Work poll。** 当本实例有打开的 poll 时，每 50 毫秒执行一次查询，找出这些 poll 的 boot 中有哪些存在截止时间未到的 `PENDING` 请求项（`idx_ma_harness_request_delivery`）；再执行一次查询，读取未被存活预留覆盖的认领需求的标记：有多少个 Session 带有这种需求，以及最新一条的记录时间（`idx_ma_harness_claim_demand`）。待投递的请求项唤醒其 boot 的 poll；标记发生变化时唤醒所有打开的 poll，因为其中任何一个都可能认领。起决定作用的是标记，而不是需求是否存在：否则暂时没有 poller 能认领的需求（例如处在存活 writer lease 之下的需求）会在每个 tick 唤醒每个 poll。预留过期会让其需求不再被覆盖，因此也会改变标记。
- **调用方。** 当本实例有调用方在等待时，每 50 毫秒执行一次查询，按 `(tenant_id, request_id)` 找出所等待的请求项中哪些已不再是 `PENDING` 或 `DELIVERED`；再执行一次查询，按 `(tenant_id, session_id)` 找出认领等待所关注的 Session 中哪些已由存活的 pull 持有者持有。只有这些调用方被唤醒。落在调用方所在实例上的应答会立即唤醒它，这回答了 P1 §7 中的未决问题。
- **安全网。** 被唤醒的等待者执行其现有检查。每个等待者仍每 5 秒自行检查一次，以覆盖 tick 失败以及 tick 读不到的情况，例如已记录需求之下的 writer lease 过期；那种 takeover 本来就要等 lease 过期。自 2026-12-18 起，500 ms 的批量所有权检查也会读取 writer lease；只要它一直发现请求项仍打开、持有者仍存活，等待 Session 项的等待者就跳过自查（[请求截止时间修订](2026-12-05-managed-harness-request-delivery-deadline.zh-CN.md)）。能力协商保留 100 毫秒的重查，因为能应答它的 poll 文档保存在内存中。认领等待保持 2 秒上限。
- **漏掉的唤醒。** 同一进程的 poll 检查从不重叠。一次检查运行期间到来的唤醒，原本会丢失到 5 秒重查时才补上，因此它会被记下，正在运行的检查结束后会再看一次。
- **开销。** 每个实例每个 tick 最多四次查询，即每秒 80 次，没有等待者时一次也不执行，与 poller 和调用方的数量无关。P3.3 之前，每个打开的 poll 每 500 毫秒用三次查询重查一次，每个等待中的调用方每 100 毫秒重查一次。

RocketMQ 提示不纳入 P3：完整流程必须在禁用 broker 的情况下通过，而 tick 服务于没有 broker 的部署。

## 8. pull-held Session 上的 Turn 与信号

P3 不改变 P1.2 通道的任何路由。它为 P1.2 已经路由的每一种调用补充验收覆盖和延迟测量：

- **下一个 Turn。** 派发器的提交经通道传输，Harness 通过上报接手该 Turn（P1 §8）。
- **取消。** `HarnessCoordinator.cancel` 立即下发 `cancelOriginalTurn`；1 秒一次的扫描和 5 秒的节奏会重发它，直到终态事件被上报。
- **决定。** 决定受理时经 `ActionResponseCoordinator.dispatch` 立即下发；1 秒一次的恢复扫描兜住遗漏。
- **消息与 relay 工作。** Turn 运行期间排队的消息，由 Harness 在两次模型调用之间自己从 Session Store 读取，各模式都一样；Session 空闲时排队的消息会成为它的下一个 Turn。relay 调用连接器，连接器经通道路由。
- **满载或正在 drain 的持有者**会收到以上全部调用，因为请求不受容量限制。

## 9. 切片

1. **P3.0 — 基线测量（只改测试）。** `HostedPublicWorkspaceIT.measuresTurnAndSignalLatencyUnderTheSameLoadOnMySql` 在该夹具的两个 Java 副本和两个 Harness 进程上，以三种模式运行相同负载：带事件流的推模式、带上报的推模式，以及拉模式。它复用池外用例的拓扑，所以拉模式的 Session 按该用例的方式变为 pull-held：先在推送成员 A 上停靠一个问题，再由池外 poller B 认领已释放的 Session。`HostedProcessCrashIT` 的测量夹具只起一个 Harness，没有 pool、work poll 和池外 poller，因此不承担 P3.0。四个 Session 各跑十轮，每轮依次是一个文本 Turn、一个被取消的 Turn、一个经审批的 Turn，以及一个收到排队消息的 Turn，使每个信号有 40 个样本，p95 不只是十几个样本中的最大值。第四种模式开启首次放置，运行 40 个新 Session：新 Session 第一个 Turn 的延迟在这一模式和推模式下测量，并为 P3.2 记录只占 placement 的认领的认领到获取耗时，其中包含调用方的 create（§2）。拉模式记录已释放 Session 的需求到认领与认领到获取耗时，最后对 P1 的 poll 停滞规则测一个样本（§13）。该用例需显式开启（`-Dqwen.p3.measure=true`），每种模式输出一行 `P3_LATENCY`。依据结果商定 §7 的预算。
2. **P3.1 — 常驻上限（只改 Harness）。** 见 §6。不设置该变量时行为不变。
3. **P3.2 — 首次放置与认领等待。** 见 §4 和 §5，包括特性、开关和 poller 存活条件。认领等待也作用于 P1 的闸门；它改变的是等待中的调用方何时继续，而不是其调用去向何处。记录只占 placement 的认领的认领到获取耗时。P3.2 在拿到 Hosted 门禁结果后合入（§2）。
4. **P3.3 — 唤醒 tick。** 见 §7。P3.0 中拉模式的每项预算都未达标，开销来自通道的重查。

P3.0、P3.1 和 P3.2 并行推进。当 §14 在 P3.0 商定的预算下成立时，P3 退出。

## 10. 兼容性与上线

| 控制面                 | Harness                                                            | 行为                                                            |
| ---------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------- |
| 新开关关闭             | 任意                                                               | P1.2：没有 placement 的 Session 立即由推送分配                  |
| 新开关开启             | 60 秒内未见过有空闲槽位的 `first-placement/1` poller               | 在该 Java 实例上与 P1.2 一致                                    |
| 新开关开启             | 有 `first-placement/1` poller                                      | 首次放置由认领完成；30 秒后推送兜底                             |
| 新开关开启，无推送成员 | 有 `first-placement/1` poller                                      | 每个 Session 都由认领放置；没有认领时，调用方作为池等待持续等待 |
| 任意                   | 有 `first-placement/1` 但未设置 `QWEN_HOSTED_HARNESS_MAX_SESSIONS` | 认领只受冷启动槽位约束，与现在一致                              |

- **启用。** 先上线带 P3.2 的控制面，再上线带 `first-placement/1` 的 Harness，在 §2 的启用门禁满足后最后打开开关。poller 存活条件让顺序可以宽松：在带该特性的 poll 到达某个 Java 实例之前，该实例一直由推送分配。
- **关闭。** 新 Session 立即由推送分配。只占 placement 的预留在 30 秒内过期。已经通过认领创建的 Session 保持 pull-held，直到它们被释放或其持有者死亡，与 P1.2 一致。
- **Harness 回滚。** 没有该特性的 Harness 不会收到只占 placement 的认领。

## 11. 故障与竞争语义

| 窗口                                                          | 要求的结果                                                                                |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 只占 placement 的认领应答丢失                                 | 重投与调用方的 create 一起到达，或随下一个应答到达；预留过期之前其他 poller 拿不到        |
| 认领者在 create 到达之前死亡                                  | 预留过期而需求保留；另一个 poller 以新 epoch 认领，只占 placement；调用方的 create 送达它 |
| create 已下发，认领者在获取 writer 之前死亡                   | 调用方看到未知结果并重试；预留如上过期；死去认领者的迟到获取被 fence 拒绝                 |
| 不同 Java 实例上的两个 poller 认领同一个 `UNASSIGNED` Session | 行锁只放行一个；另一个跳过该 Session                                                      |
| 兜底 `assign` 与认领竞争                                      | 只存在一个 placement；推送路径的下一次选择送达其 owner                                    |
| 调用方的认领等待恰在认领之前超时                              | 它的重试在 30 秒预留期内找到该认领                                                        |
| 调用方再也不重试                                              | 预留过期，Session 重新可被认领；反复过期作为 churn 计量                                   |
| poller 上报空闲槽位后又变满                                   | 需求存在时间达到兜底后由推送分配；没有推送成员时，调用方持续等待                          |
| 本 Java 实例没有见过有空闲槽位的 poller                       | 立即由推送分配                                                                            |
| 旧版 Harness poll                                             | 它不会收到只占 placement 的认领                                                           |
| 达到上限的持有者收到取消                                      | 经其 poll 送达；该 Turn 以一个终态事件结束                                                |

## 12. 受影响的文件

### 控制面

- `adapters/.../harness/HarnessPoolConnector.java`：首次放置闸门、两个闸门共用的认领等待、从 `holderPollers` 读取的 poller 存活条件、每个 poller 最近一次 poll 能否接首次放置，以及对没有 managed head 的 Session 不再构造认领 load。
- `persistence/.../JdbcHarnessPlacementStore.java`：对 `UNASSIGNED` placement 的 `claim`，纳入 `UNASSIGNED` 需求并报告 managed head 的候选查询和重投查询，以及 `assign` 中的需求清除。
- `contracts/.../repository/HarnessPlacementStore.java` 和 `contracts/.../harness/HarnessConnector.java`：对应的签名。
- `control-plane/.../session/HarnessWorkPoll.java`：只向 `first-placement/1` 持有者通道 poller 提供只占 placement 的认领，以及本身不结束 poll 的只占 placement 重投。
- `server/src/main/resources/application.yml` 和 `configuration-descriptions.json`：`qwen.managed-agent.harness-pull.first-placement.enabled`。
- P3.3：`HarnessWorkPoll.java` 中 work poll 的 tick；新增的 `adapters/.../harness/HolderWaits.java` 中调用方的 tick 与本地应答唤醒，`HarnessRequestChannel.java` 和 `HarnessPoolConnector.java` 在其上等待；`persistence/.../JdbcHarnessRequestStore.java` 和 `JdbcHarnessPlacementStore.java` 中的批量读取；以及 `HarnessConnector` 上的应答钩子。

### Harness

- `packages/cli/src/serve/hosted-harness-contract.ts` 及其契约测试：`first-placement/1`。
- `packages/cli/src/serve/hosted-harness-work-poll.ts`：没有 `load` 的认领、有待处理认领时继续 poll，以及通过请求持有的 Session。
- `packages/cli/src/serve/hosted-harness-session.ts` 和 `hosted-harness-session/session-open.ts`：把 `QWEN_HOSTED_HARNESS_MAX_SESSIONS` 计入空闲槽位。

### 测试

- Java、H2 与 MySQL 8.4（`HarnessPlacementStoreTest`、`HarnessPlacementMySqlIT`、`HarnessWorkPollTest`、`HarnessPoolConnectorTest`）：§4 的无 head 矩阵、`UNASSIGNED` 认领 CAS、冲突拒绝、兜底竞争、认领等待、存活条件，以及不向没有该特性的 poller 提供认领。
- TypeScript（`hosted-harness-work-poll.test.ts`）：只占 placement 的认领、有待处理认领时继续 poll、通过请求创建的 Session 的停滞规则，以及常驻上限。
- 真实进程（`HostedPublicWorkspaceIT`）：见 §13。

## 13. 验证计划

- **先测基线（P3.0）。** 带事件流的推模式、带上报的推模式，以及在 pull-held Session 上的拉模式；两个 Java 实例、两个 Harness 进程、MySQL 8.4、禁用 RocketMQ；每种模式负载相同；每种模式、每个信号至少 40 次操作。推模式下两个 Harness 进程都是池成员，Session 分布在两者之间；拉模式下全部由 B 持有。报告 §7 中每个信号的 p50 和 p95、需求到认领与认领到获取的耗时，以及 MySQL 查询速率和行锁等待。对 P1 的 poll 停滞规则（P1 §7，P1 §15.4 将其测量推迟到 P3）测一个样本：B 进程仍然存活，但它的 poll 到不了 Java。恢复时间为 45 秒停滞窗口，加上 writer 租约的剩余时长（默认 60 秒），再加上接管本身。该样本报告从 B 最后一次收到 poll 应答，到 Session 可被接管的时间，以及到此时提交的 Turn 出现首个文本的时间。该夹具没有第二个池外 poller，所以由 A 通过 30 秒推送兜底接管，而不是由认领接管；这一段是兜底窗口，认领接管所需的时间是需求到认领加认领到获取。
- **无 head 矩阵**，在 H2 和 MySQL 8.4 上：扣住 A 的只占 placement 认领应答，让 B 在截止时间之前和之后各 poll 一次，然后延迟送达 A 的 create，它必须被 fence 拒绝。再让 A 在截止时间之前通过调用方的 create 获取 writer；此后 B 拿不到任何认领。
- **闸门。** 新开关关闭：未放置的 Session 立即分配。开关开启但没见过 poller：立即分配。开关开启且见过 poller：记录需求、发生认领、没有 Java 到 Harness 的 HTTP 调用、事件经由上报。poller 上报有空闲槽位却从不认领：30 秒后推送兜底。poller 上报没有空闲槽位：立即分配。没有推送成员：Turn 通过认领完成。
- **认领等待。** 在等待期内提交的认领不改变 Turn 的重试次数，也不增加重试延迟。
- **容量。** 两个拉模式 Harness 进程，其中一个达到常驻上限：新 Session 只去另一个。满载的那个仍会收到其已持有 Session 的取消、审批和下一个 Turn，且每一项只结束一次。然后在负载下 drain 一个 Harness：它的活跃 Turn 完成，它不再认领，它的 Session 在空闲时释放。
- **兼容性。** 没有 `first-placement/1` 的 Harness poll 同一个 Java 时，始终收到合法应答，且只认领已释放的 Session。
- **退出测量。** 在 P3.2（以及若已落地的 P3.3）之上重复基线测量，并包括新 Session 的第一个 Turn。

## 14. 验收标准

- 新开关关闭时，行为与 P1.2 一致。开关开启时，如果某个 Java 实例没有见过有空闲槽位的首次放置 poller，该实例立即分配未放置的 Session。
- 开关开启且有 poller 运行时，新 Session 的第一个 Turn 由一个不在 Java 配置中的认领 poller 放置，Java 不向它发出任何 HTTP 调用，该 Turn 的事件经由上报到达。
- 丢失的只占 placement 认领应答绝不会在预留期内导致第二次认领，来自更早 epoch 的 create 绝不会获取到 writer。
- 达到常驻上限的 Harness 在其他实例还有容量时不认领任何 Session，并仍会收到其已持有 Session 的取消、决定、消息和 Turn。
- 在禁用 RocketMQ 的情况下，§7 中的每个信号都满足 P3.0 商定的预算。
- 不改变任何公开路由或投影。不改变数据库 schema。

## 15. 风险与未决问题

1. **信任。** P3 会把全新 Session 的 writer token 交给任何持有共享 Harness token 的进程，把 P1 §15.3 的范围从已释放 Session 扩大到所有 Session。因此 P3 只在一个相互信任的边界内的共享主体模式下运行，混合信任部署仍被禁止。把 poll、writer 授权和应答都绑定到实例的逐实例身份，是 #18514 评审者为跨越该边界设定的条件。它是 P5 独立调度的前置条件，不属于 P3。
2. **预算数值。** §7 中的数值只是提议。P3.0 可能表明，在单台主机上推模式基线本身的波动就超出这些预算。
3. **新 Session 的兜底。** 存活条件覆盖已停止的 poller，以及上次 poll 时全部满载的 poller。但一个在上次 poll 之后才变满的 poller，仍会让新 Session 等满 30 秒才由推送分配，这对第一个 Turn 造成的延迟比 P1 对已释放 Session 的更长。30 秒是暂定值；在打开开关之前依据 P3.0 和 P3.2 重新校准（§2）。
4. **create 的预留时长。** 只占 placement 的认领从认领到获取 writer 的时间，包括调用方注意到认领、create 的下发和启动。在 P3.2 测量之前，30 秒只是暂定值（§2）。
5. **不及时重试的调用方。** 重试间隔超过预留时长的 relay，会让每一个只占 placement 的认领都过期。需要计量这种 churn。
6. **纯拉模式部署**在 P5 之前，仍需要推送成员来处理 side query、包准备，以及没有存活持有者的 Session 上的生命周期操作。
7. **认领等待与锁。** 等待期间绝不能持有事务或行锁（§5）。
8. **唤醒 tick 的开销。** tick 查询在生产规模下的索引使用情况尚未测量，与 #18431 对其事件尾部查询的说明相同。
9. **公平性。** "最早需求优先"无法阻止某个租户用新 Session 占满所有空闲槽位。
