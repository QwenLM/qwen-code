# 合并相邻的 Hosted 日志提交

[English](2026-12-21-hosted-journal-commit-batching.md) | [简体中文](2026-12-21-hosted-journal-commit-batching.zh-CN.md)

状态：已实现，2026-12-21，随加入本文的改动一起提交：Store 路由及其能力声明，以及 Harness 暂存和发送提交。同日测量的原型达到了 §6 的门槛（§5）。Hosted fault gate 和实验环境 W3 复测尚未进行。现状已对照 `main` 的 `b1ea86a653` 核对。提交序列和单次提交开销来自本地排队切换探针，基于 `main` 的 `a4ec243455`（[#21254，评论 7901051547](https://github.com/QwenLM/qwen-code/issues/21254#issuecomment-7901051547)）。连接持有占比来自基于 `b1ea86a653` 的 100 QPS 云上复测（[#20962，评论 7904003533](https://github.com/QwenLM/qwen-code/issues/20962#issuecomment-7904003533)）。本文是 #21254 的下一步第 2 项。第 1 项"减少每次提交的语句"已随 #21693 合并。

## 1. 问题与现状

### 一次排队输入切换提交了什么

排队消息并入正在运行的 Turn 时，Harness 用只含一个事件的事务写日志。若下一段回复调用一个工具，从上一段回复结束到下一段回复首字，步骤如下：

| #   | 提交                                   | 发起方                                | 到下一次提交之前                                                                  |
| --- | -------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------- |
| 0   | `hostedModelAttempt`，上一段回复的输出 | model scope，`completeAttempt`        | Stop 与 MessageDisplay Hook（若已配置）；回复结束时的 claim                       |
| 1   | `commitMessage`，上一段回复的助手消息  | `commitAssistant`                     | UserPromptSubmit Hook（若已配置）；memory 召回                                    |
| 2   | `commitMessage`，排队的用户消息        | `drainUserMessages`                   | 工具声明；刷新提示词                                                              |
| 3   | `hostedModelAttempt`，开始，含请求     | `beginMainAttempt`，在 prepare 回调中 | **模型请求**                                                                      |
| 4   | `hostedModelAttempt`，输出             | `completeAttempt`                     | 工具准入；Turn 中第一个需要 Runtime 的工具还会获取 Runtime 并注册 shell publisher |
| 5   | `commitMessage`，带工具调用的助手消息  | tool turn                             | 批次资源                                                                          |
| 6   | `hostedBatchPlan`                      | tool turn                             | **工具执行**                                                                      |
| 7   | `commitMessage`，工具响应              | tool turn，在整个批次完成后           | 循环顶部的 claim；若领到消息，再执行 #1–#2 中的 Hook、召回和消息提交              |
| 8   | `hostedModelAttempt`，开始             | `beginMainAttempt`                    | **模型请求**                                                                      |

#21254 测的是 #1–#8，即从回复结束时的 claim 到首字。#0 紧挨在这次 claim 之前，属于同一条链。上一轮运行过 Runtime 工具时，#0 之后还有一次标记其结果已消费的 checkpoint 提交。走 final-output 路径时，尝试输出和助手消息本来就是同一个事务；探针里的这次切换中它们是两个。

每次提交都是一次发往 Session Store 的 HTTP 请求和一个数据库事务。其中只有三次必须在 Harness 之外发生某件事之前持久化：#3 和 #8 在模型请求之前，#6 在工具执行之前。两次提交之间的其余步骤都属于以下几类：

- 本地计算。
- 服务端处理时不读日志状态的 Store 请求：claim 和 memory 查询。
- 自己会先写一次日志提交的步骤。已配置的 Hook 在派发前先提交 `hook_execution` 的 intent 记录。
- 结果要等它自己后面的提交才持久化的步骤，例如上下文压缩的模型请求。
- Turn 中第一个需要 Runtime 的工具发出的 Runtime Broker 请求：获取 Runtime、注册 shell publisher。

### 一次提交的时间花在哪里

逐个运行时，一次提交在服务端约 28 ms：其中约 15–19 ms 是约 20 条语句的 SQL，8–12 ms 是语句之外的 Java。Harness 侧观测到的中位数约 34 ms，所以每次提交约有 6 ms 是往返和客户端处理。

每次提交都有一部分准入工作与提交内容无关。在 `JournalCommit.doCommit` 中，它们是：

- 锁 Session root（`ma_session … FOR UPDATE`）并检查 placement；
- 检查 Workspace 的物理存储已打开（`ma_workspace`）；
- 读 Session head（`ma_session_head`）；
- Session 有活动诊断时，检查活动统计已就绪（`ma_session_record`）；
- 检查没有生命周期 claim，并读取数据库时钟；
- 对照刚读到的 head 检查写者租约；
- COMMIT。

探针中，这五条语句加 COMMIT 每次提交的 SQL 时间中位数为 4–6 ms。此外还有请求的 HTTP 处理、认证和 JSON 解析。提交的其余部分取决于内容：command 查找、资源写入与加锁、投影、`ma_session_journal_tx` 行以及 head 更新。

#21693 去掉了单次提交内的冗余语句：带工具的一次切换从 179 条降到 154 条，但提交次数没有变。#21693 之后的 100 QPS 复测（无工具、无 Hook）中，日志提交仍占累计连接持有时间的 40.1%，RDS CPU 接近 90%。

### 日志格式带来的约束

每个日志事务恰好带一个 operation 和一个 command id。`ma_session_journal_tx` 把它们存在 `command_ref` 中，并加了唯一键。以下机制都按事务工作：

- replay：重复的 command 返回已存的回执；
- Harness 内存中的 command 映射及其淘汰；
- `lookupTransaction`；
- 历史分页、压缩、快照和恢复镜像。

一个事务本来就可以带同一个 command 的多个事件：final output 用 `${attemptId}:output_committed` 把尝试和助手消息一起提交。

#20072 评估过跨 Session 合并写者续租，结论是否决，因为一个数据库事务会持有许多 Session 的锁，挡住它们的 Turn 提交。本设计只在单个 Session 内合并，用的是这些提交本来就依次获取的同一把 root 锁。

## 2. 目标与范围

### 目标

- 对调用一个工具的排队输入切换，把 #0–#8 从九个 Store 请求和九个数据库事务变成三个：{#0, #1, #2, #3}、{#4, #5, #6} 和 {#7, #8}。使用 Runtime 工具的轮次需要更多（§4.3）。
- 存下的内容与逐个提交完全相同。每个日志事务保留自己的行、marker、command id、摘要链和回执。
- 保留模型请求、工具执行和 Hook 派发之前的每个持久化点。
- 崩溃后留下的日志状态都是现有恢复逻辑已经处理的状态。
- 不支持此功能的服务端或 Harness 行为与现在相同。

### 非目标

- 把不同 command 的事件放进同一个日志事务。
- 跨 Session 合并。
- Turn 结束时的提交（未决问题 1）。
- 进一步减少单个事务内的语句。
- 本地 JSONL 日志以及其他 `ManagedSessionJournal` 实现。

## 3. 备选方案

| 方案                                                                                | 效果                                                                                                  | 结论                         |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------- |
| A. 每组一个日志事务，带多个 command                                                 | 改变提交 marker、唯一 command 索引以及所有读取已存事务的代码                                          | 否决：改变存储格式和恢复逻辑 |
| B. 在同一组件拥有两次写入的地方，像 final output 那样合并到一个 command 下          | 不跨模块移动写入的前提下，最多只有 #0 + #1（final-output 路径）和 #5 + #6（都在 tool turn 中）：9 → 7 | 不作为主方案；可与 D 并存    |
| C. 发送提交但不等回执                                                               | Harness 等得少了，但服务端工作量不变，Session 锁仍然串行化；实验环境受数据库限制                      | 否决                         |
| D. Harness 暂存选定的提交，随下一次提交一起发送；服务端在一个数据库事务内按顺序应用 | 9 → 3，存储格式不变                                                                                   | 采用                         |

## 4. 设计

### 4.1 Harness 中暂存的提交

- 提交可以标记为 `batchWithNext`。authority 照常校验、编码，并把它应用到内存中的日志，然后把标记传给 `appendTransaction`。
- 写者授权声明了 `commitBatches` 时，HTTP store 暂存带标记的事务：它按暂存事务落库后将形成的 head（期望 revision、已提交序号和上一个提交摘要）生成提交请求体，保存后直接返回。没有该能力时，以及在其他所有日志实现中，忽略该标记，照常发送。
- store 的授权（grant）始终描述已持久化的 head。批次落库后，store 逐个核对回执，并按顺序逐事务应用 revision 锚点、恢复镜像和资源释放。
- authority 把暂存的事务报告为已提交。需要在 Harness 之外的动作之前先持久化的代码，不能在有暂存提交时运行。§4.3 列出在哪里检查这一点。

### 4.2 暂存的提交何时发出

- 下一次不带标记的提交，若其类型可合并（§4.4），就把暂存事务和它自己一起通过一次 `POST /transactions:commit-batch` 发出。其他类型的提交先发出暂存事务，再单独发送自己。
- 发出任何 Runtime Broker 请求之前，tool turn 先发出暂存事务。
- 本 Session 的其他任何 Store 请求之前，都先发出暂存事务；即使只有一个，也走批量路由。三个请求例外，因为它们的服务端处理不读日志状态：
  - `memory:query` 检查写者 id 和 generation（`authorizeOrdinary`），并对照 `ma_user_message` 或 `ma_turn` 检查输入。
  - `user-messages:claim` 读写 `ma_user_message`、`ma_turn` 和 `ma_session.context_revision`。若某个暂存事务提交的是排队用户消息，它仍先发出暂存事务，因为正是这次日志提交把该消息标记为已消费。
  - `writers:renew` 延长租约并返回 head。普通租约续期保留 Harness 已有的 head。激活续租会把返回的 head 与已持久化的 grant 比较：暂存事务不会改变这个 grant，但正在发送的批次会。因此激活续租先等正在发送的批次完成，并在它返回之前不发出新批次。若某个在 authority 之外发出的批次结果未知，先结算它（#21802）。
- 正在发送的批次不会被超车。新提交以及每个会发出暂存事务的请求，都先等它完成。原型第一次运行就因为缺少这一点而失败：一个请求发出了暂存事务，同时有一次提交正以它们为基础构建，于是那次提交延伸的是 Store 还没有的 head。
- 若之前某次追加的结果未知，暂存事务先等它结算（§4.5）。某次提交等待一个正在发送的批次、而该批次以结果未知结束时，这次提交也一样：先结算该批次，再构建或发送自己，而不是延伸一个 Store 可能还没有的 head。
- 一个批次最多 8 个事务，且不超过现有请求大小上限。会超出任一上限的提交先发出暂存事务。

### 4.3 暂存哪些提交

| 组  | 暂存       | 随谁发出 | 从第一个暂存提交到发出之间                                                                                                                                                                                                                                                                                                     |
| --- | ---------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| G1  | #0, #1, #2 | #3       | 上一轮用过 Runtime 工具时，标记其结果已消费的 checkpoint 提交，该提交不可合并，会先单独发出 #0；Stop、MessageDisplay 和 UserPromptSubmit Hook，各自先提交 intent 记录，该提交不可合并，会发出暂存事务（无 Hook 时不执行）；回复结束时的 claim（此时尚未暂存排队用户消息）；memory 召回；工具声明；若触发，上下文压缩的模型请求 |
| G2  | #4, #5     | #6       | 工具准入和批次资源。Turn 中第一个需要 Runtime 的工具在发 Runtime Broker 请求前先发出 #4，所以那一轮分为 {#4} 和 {#5, #6}                                                                                                                                                                                                       |
| G3  | #7         | #8       | 循环顶部的 claim；若领到消息，再执行它们的 Hook、召回和消息提交，该消息提交像 #2 一样暂存                                                                                                                                                                                                                                      |

Turn 开始处另有一组（#21907）：暂存本 Turn 自己的输入记录，随下一次提交发出，通常是第一次模型尝试。两者之间会运行循环顶部的 claim、memory 召回、工具声明，以及触发时上下文压缩的模型请求，与 G1 相同。输入本身已经持久化，因为 `submitInput` 在 prompt 被接纳之前就已提交。只有一种情况不暂存该记录：workflow Turn 会在下一次提交之前运行工作流。带 Hook 的 Session 会把该记录随第一个首字前 Hook 提交一并发出；若之前先有 Store 或 Broker 请求，则会单独发出。

暂存点的规则：

- 只在成功路径上暂存，即同一条代码路径会在任何模型请求、工具执行或 Hook 派发之前到达下一次提交。失败路径照常提交。
- 只暂存 tool turn 逐个运行的最后一个调用的结果，此时批次中其他调用都已结束，且下一次提交就是随后的模型尝试（#7）。其他调用仍在运行时提交的结果，以及紧接着还要提交不可合并 checkpoint 或文件历史记录的调用（Runtime Broker 工具、前台子任务、会话命令以及带有文件备份的批次），一律不暂存。配置了 Hook 的 Session 也不暂存：PostToolUse 派发会先读 Store，这会把该结果单独发出。
- 若助手消息未提交，#6 拒绝写入批次计划。合并后这一点依然成立：#5 和 #6 在同一个数据库事务中按顺序落库。
- 带标记的调用点有：hosted 模型尝试的输出（`managed-hook-activation.ts`，#0 和 #4）；`commitAssistant` 和排队消息的提交（`hosted-harness-session/turn.ts`，#1 和 #2）；Turn 的输入记录（同一文件）；tool turn 的助手消息及其最后一个逐个运行的工具结果（`hosted-workspace-tool-turn.ts`，#5 和 #7）。
- Runtime Broker 客户端在每次请求前运行一个钩子，tool turn 把它设为发出本 Session 的暂存事务（§4.2）。

### 4.4 服务端：`POST /transactions:commit-batch`

- 请求体：`{ "transactions": [CommitTransactionRequest, …] }`，1–8 项。每项与 `/transactions:commit-v2` 接受的内容完全相同，写者 token 头也相同。响应按顺序列出各项回执。
- 可合并集合：不带生命周期权限、operation 为 `commitMessage`、`hostedModelAttempt` 或 `hostedBatchPlan` 的普通提交。路由拒绝其他任何项，也拒绝带 `hosted.cleanup` 记录（它们要先锁 placement）或改变 activation 的项。publication 回执仍走自己的路由。Harness 从不把这些放进批次（§4.2）。
- 路由在现有写者事务超时内，以 READ COMMITTED 运行一个数据库事务：
  1. 检查作用域、写者凭据和生命周期写者；锁 Session root 并检查 placement。
  2. 查找第一个事务的 command。若已存在，批次中每个事务都必须以相同的记录摘要存在，路由按单次 replay 所做的检查，把它们的回执作为 replay 返回。其他任何混合情况都返回 `managed_session_idempotency_conflict`。
  3. 只做一次：检查存储已打开；读 head；检查活动统计就绪；检查没有生命周期 claim 并读取时钟；检查写者。
  4. 按顺序对每个事务：执行 `doCommit` 在上述检查之后的每一步（command 查找、`validateHead`、资源、记录校验、投影、`ma_session_journal_tx` 行和 head 更新），所对照的 head 是上一个事务写下、保存在内存中的 head。
  5. 数据库提交之后：按顺序把每条已提交记录发布到事件传输。
- 任一事务失败都会回滚整个批次。被选为死锁牺牲者时整体重试，与单次提交相同。
- 写者授权声明 `commitBatches: true`。
- 现有的提交 span 记录批次大小。

一个批次持有 Session root 锁的时间比单次提交长，但比它所含的各次提交依次持有的总时间短。不涉及其他 Session 的锁。

### 4.5 Harness 看到的失败

- **结果未知**（超时或连接中断）：客户端像对单次提交一样，间隔 250 ms 把相同字节重试两次。之后，现有的结算机制（[2026-11-16 设计](2026-11-16-hosted-journal-append-settlement.zh-CN.md)）覆盖整个批次，store 保留批次的原始字节。head 未变则批次未落库，重新提交相同字节；head 前进了批次大小且已存记录摘要一致，则批次已落库；其他情况一律视为被 fence，与现在相同。结果未知后重试相同字节，会得到 replay 应答（§4.4 第 2 步）。在一个不能并入批次的提交之前发出的暂存事务，或者在构建某次提交期间由 Store 请求发出的暂存事务，都不包含那次提交：它从未发出。因此结算这样的批次时，无论批次结果如何，那次提交都按未落库回答，authority 在暂存事务之后重新提交它。authority 绝不会把批次已落库当作它自己的提交已落库。
- **明确拒绝**一个带有暂存事务的批次：authority 已经应用了这些事务，所以它停止写入（`ManagedSessionWritesStoppedError`），Session 从持久化日志恢复。它的已提交序号退回到最后保存的位置，因此事件读取和事件推送不再返回被拒绝的事务，而恢复判断仍能在内存中看到它们。如果 Session 没有未结算的 Turn，下一条 prompt 会把它从内存中移除，控制面随后用新的写入者重新加载它。对单次提交可回滚的拒绝（例如 `workspace_lifecycle_claim_fenced`）对批次是致命的。所有暂存点都是运行中 Turn 内的消息或尝试提交，出现这类拒绝时，这个 Turn 本来就正在被停止。报告这次拒绝时不做单次提交会做的 head 探测：那次探测是一个 Store 请求，而 Store 请求会等待被拒绝的这个批次本身。

### 4.6 崩溃后的结果

崩溃会丢掉暂存的事务。持久化日志随之停在第一个暂存提交之前的位置。现有恢复逻辑已经处理这种状态，因为现在崩溃也可能落在那里：

- **G1：**上一段回复的模型尝试已开始但没有输出。恢复时放弃这次尝试、撤回已流式输出的文本，并重新发出保存的请求。代价是崩溃落在这个窗口时多一次模型请求；这个窗口现在还包含 claim 和召回。已领取的消息保持已领取状态，会被再次领取。召回回执会 replay。
- **G2：**与模型流式输出期间崩溃的状态相同。暂存 #4 期间不发 Runtime Broker 请求。
- **G3：**批次计划和每个工具的持久化结果已存在，工具响应消息不存在：与现在工具刚完成时崩溃的状态相同。恢复时从它们重建响应，不重新运行工具。
- **Turn 开始：**输入已被接纳，但输入记录和模型尝试都未存下：与现在在 `submitInput` 和输入记录之间崩溃的状态相同。

暂存的提交不会在恢复无法重复的动作之后丢失。主模型请求和工具执行都在一次发出之后（#3、#6、#8）。Hook 在派发前先提交 intent 记录，Runtime Broker 请求也在一次发出之后。暂存期间可能运行的步骤（claim、召回、工具声明和压缩的模型请求），现在崩溃后同样会重做。

## 5. 开销

以下是根据探针中单次提交的开销拆分得出的估计；原型的实测结果见其后。

- 每合并掉一次提交，省下五条准入语句和它的 COMMIT（SQL 时间中位数 4–6 ms）、8–12 ms Java 中的一部分，以及一次 HTTP 往返（Harness 侧约 6 ms）。
- 在 #21254 的窗口内（claim 到首字，八次提交），合并掉五次：#1、#2、#4、#5 和 #7。这个窗口经 #21693 后为 154 条语句，本设计约再去掉 25 条语句和五次 COMMIT，八次串行的 Store 提交变为三次。#0 是窗口前紧邻的第六次被合并的提交。
- 逐个运行时，约为该窗口内 Harness 花在提交上的约 270 ms 中的 55–80 ms。
- 负载下，每少一个请求也就少一次等待连接池；100 QPS 复测中平均借连接等待为 20–54 ms。
- 代价是多一条路由，以及每个暂存提交在发出前在 Harness 内存中保留一份请求体。

### 原型实测

2026-12-21，在同一台机器上每组各跑一次本地探针：A 为 `main` 的 `b1ea86a653`，B 为 A 加上本设计的原型。两组都跑了逐个、错峰和 16 个同时的轮次，下一段回复分为带工具和不带工具两种。每组 72 次切换全部并入。下表的窗口从 claim 前 1.5 s 开始，因此两组都计入 #0。

| 带工具的切换             |      A |           B |
| ------------------------ | -----: | ----------: |
| 提交请求                 |      9 |           3 |
| 提交请求中的语句         |    171 | 129（−25%） |
| COMMIT                   |     13 |           7 |
| 服务端提交耗时，逐个运行 | 223 ms |      148 ms |
| 服务端提交耗时，错峰     | 297 ms |      201 ms |

不带工具时，提交语句从 68 降到 47，COMMIT 从 6 降到 3。

| claim 到首字，中位数 |       A |               B |
| -------------------- | ------: | --------------: |
| 带工具，逐个运行     |  294 ms |  250 ms（−15%） |
| 带工具，错峰         |  658 ms |  386 ms（−41%） |
| 带工具，16 个同时    | 2700 ms | 2118 ms（−22%） |
| 不带工具，16 个同时  |  908 ms |  632 ms（−30%） |

- 每次切换的 Store 请求从 13 个降到 7 个。
- 错峰的 p90 从 726 ms 升到 826 ms。最慢的两次切换分别在等一次慢的批量提交（339 ms）和一次慢的 claim（406 ms）。每组只跑一次，无法判断这是不是回退。
- 整库每轮的语句数没有变化：其中大部分来自后台轮询，切换只占 2–4%。实验环境中的占比不同，那里提交占连接持有时间的 40.1%。
- 原型只对 memory 工具暂存 #7，也没有能力声明和批量提交结果未知时的结算。

## 6. 兼容性与上线

- 服务端只有在提供该路由时才声明 `commitBatches`。旧服务端从不声明，旧 Harness 从不调用该路由。
- 已存的行不变，所以读取方、压缩、快照以及旧 Harness 接管都不受影响。
- 顺序：
  1. 在本地探针上做原型。门槛是窗口的提交语句至少减少 20%，且逐个运行时的停顿有可测下降；已达到（§5）。
  2. 服务端和 Harness 放在同一个改动中。任何一方都不会单独生效：只有授权声明了该能力，Harness 才会暂存。
  3. 用实现版本复测探针，然后做实验环境 W3 复测。

## 7. 验证计划

- **原型：**在探针上测每次切换的语句数、COMMIT 数和 Store 请求数；逐个运行与错峰时的停顿；每条排队消息恰好并入一次。已完成（§5）。
- **Java，在 H2 和 MySQL 8.4 上：**
  - 一个批次写出的 `ma_session_journal_tx`、`ma_session_head`、资源和投影行，与相同事务逐个提交时相同。
  - 已落库的批次可以 replay；部分 replay 被拒绝。
  - 最后一个事务被拒绝时，第一个事务也回滚。
  - 路由拒绝可合并集合之外的事务。
  - 死锁重试覆盖整个批次。
  - 加锁顺序不变：先锁 root。
- **Harness 单元测试：**
  - 暂存的提交按顺序发出。
  - 除提交、memory 查询和 claim 之外的每个 Store 请求都先发出暂存提交。
  - 有暂存提交带排队用户消息时，claim 会先发出它们。
  - 丢失回执的批次被结算为未落库、已落库或被 fence。
  - 被拒绝的批次使写入停止。
  - 没有该能力时不暂存任何提交。
- **真实进程：**在每组内部注入 kill 的 Hosted fault gate。Session 能恢复，G3 批次中的工具不重新运行，有暂存提交时不发 Runtime Broker 请求，每条排队消息只被回答一次。
- **契约：**`SurfaceRegistry` 以及所有 Session Store 路由文档列出新路由。

## 8. 涉及的文件

- Java：
  - `ManagedSessionStoreController`；
  - `JournalCommit`，拆成准入步骤和逐事务步骤（遵守 `ClassSizeRatchetTest`）；
  - `JdbcManagedSessionStore`；
  - `ManagedSessionStoreModels`（批次请求和 `WriterGrant` 能力）；
  - `SurfaceRegistry`、采集生成的 `managed-surface.txt`，以及 §7 中的测试（`JournalCommitBatchTest`、`JournalCommitBatchMySqlIT`、`ManagedSessionStoreControllerTest`、`SessionExternalMessageOssTest`、`ManagedSessionStoreCredentialTest`、`ManagedStoreDecompositionTest`）。
- TypeScript，core：
  - `managed-session-storage.ts`（append 选项）；
  - `managed-session-authority.ts` 和 `managed-session-message-projection.ts`（传递标记）；
  - `http-managed-session-store.ts`、`http-managed-session-store-commit-batch.ts` 和 `http-managed-session-store-wire.ts`（暂存、发出、发出时机、结算和能力声明），以及 `http-managed-session-store.commit-batch.test.ts`；
  - `managed-session-record-sink.ts` 和 `managed-hook-activation.ts`（暂存选项，#0 和 #4）。
- TypeScript，CLI：
  - `hosted-harness-session/turn.ts`（`commitAssistant` 和排队消息提交，#1 和 #2）；
  - `hosted-workspace-tool-turn.ts`（#5、#7）和 `hosted-workspace-broker.ts`（每次 Broker 请求前的钩子）。

## 9. 验收标准与未决问题

### 验收标准

- 在探针上，带工具切换的 claim 到首字窗口发出三次 Store 提交请求，而不是八次；语句数下降至少达到 §5 的估计；没有排队消息丢失或被回答两次。
- 在 H2 和 MySQL 上，存下的日志行与逐个提交时相同。
- 在每组内部注入 kill 时，fault gate 通过。
- 实验环境 W3 复测中，同步和抖动负载下的 p99 都没有回退，并报告改进幅度及其置信度。

### 未决问题

1. **Turn 结束。**Turn 以 final output 之后接 `turn_result` 结束。`settleTurn` 不可合并，且带有 checkpoint，因此要为它暂存 final output，需要修改服务端并新增独立的能力声明。Turn 开始的问题已在 #21907 解决（§4.3）。
2. **服务端开关。**一个停止声明 `commitBatches` 的设置，可以不发布 Harness 就关闭合并。本设计没有加：回滚靠 revert。若运维需要再加。
3. **每个批次只更新一次 head。**在批次末尾只写一次 head、而不是每个事务后都写，可以让每次被合并的提交再省一条语句。前提是没有任何逐事务步骤从数据库读取 `ma_session_head`。

## 10. 附录：冷/热 Turn 首字前（pre-model）状态转移合并（#22879）

冷/热 Managed Agent Turn 的生产 trace 显示，当配置了 Hook、MCP Server 或扩展时，在 Turn 开始前与 Turn 进行中会出现 25–40 次串行 `transactions:commit` HTTP 往返。在不改变落盘日志格式、不削弱任何崩溃恢复持久化边界的前提下，将上述批处理机制扩展到 pre-model 链路：

### 扩展可合并操作与能力协商

- `JournalCommit.BATCHABLE` 扩展支持 `commitHookRecord`、`commitMcpRecord`、`applyExtensions.apply.prepared` 和 `applyExtensions.apply.committed`，且限定 `domain.committed` 仅允许 `hook_registration`、`hook_execution`、`mcp_configuration`、`mcp_operation`、`config_install` 域（`activation.changed`、`input.accepted`、`wake.requested` 与 `hosted.cleanup` 仍被拒绝）。这些提交都不持有 Session 根锁之外的任何锁。
- `WriterGrant` 独立声明 `extendedCommitBatches: true`（与 `commitBatches: true` 解耦），确保新 Harness 连接旧 Store 时对扩展操作自动回退到单次提交，不会发送旧版拒绝的批次。
- `CommitBatcher.beforeRequest` 同步豁免首字前的只读 Store 查询（`/approval:query`、`/skill-grants:query`、`/model-config:query`），避免首字前元数据查询过早冲刷已暂存提交。三者都不会解析出被已暂存首字前提交改变过的日志记录：审批选择与模型配置读取各自的表行，而 skill grant 查询只沿已提交的 `config_install` 链回溯到最后一条 `active` 记录，且 Harness 唯一会暂存的 `config_install` 记录是 `apply.prepared`。
- `HostedHookSession`、`HostedMcpSession` 与 `HostedExtensionSession` 在发出各自首字前 prepare、activate、configure 与 dispatch 调用的 broker 上，将 `broker.beforeRequest` 接入 `authority.sendHeldCommits()`，使这些请求先发送 §4.2 的暂存提交。该 hook 为可选且默认无操作：在其他位置构造的 broker（Turn 清理、lifecycle 与 configuration 路由、runtime 恢复、会话挂起、automation gate）不会冲刷，因此不得在有暂存提交时运行。

### 首字前（pre-model）分组

只有首字前的分发流程会启用 Hook 执行记录的批量提交。执行工具时，分发写入被拒后必须保留子 Hook 的执行意图，计划完成记录写入被拒后必须保留子 Hook 的执行结果。当工具需要读取实时审批设置时，Harness 会先提交助手消息，确保工具参数写入失败时这条消息仍然存在。

| 分组                            | 暂存的提交                                                                                                                                                                                                                                                | 随哪次提交一起发出                                                                                                                                      | 保持的持久化边界                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| G0（冷启动引导）                | `applyExtensions.apply.prepared`；`hook_registration` 的 `admitted` 与 `running`；`mcp_configuration` 的 `admitted`/`intent`                                                                                                                              | `applyExtensions.apply.committed`；`hook_registration` 的 `settled`；`mcp_configuration` 的 `running`/`dispatch_started`（或 Broker `beforeRequest`）   | 每次 Broker prepare/activate/configure 调用前，前置日志状态均已持久化                                           |
| G0b（带 Hook 的 Turn 启动）     | Turn 输入记录（`commitMessage`）、首字前 `hook_execution` `__plan__`（`admitted`、`running`，以及非阻断的 `SessionStart` / `InstructionsLoaded` / `UserPromptSubmit` 的 `settled`）、单个 Hook 的 `admitted`/`intent`，以及单 Hook/串行 Hook 的 `settled` | 首个 Command/HTTP/Function Hook 的 `running`/`dispatch_started`、Prompt Hook 的 `hostedModelAttempt` `started`，或主循环的 `beginMainAttempt` `started` | 每次 Hook 分发与模型请求前均已落盘；携带 `RuntimeLifecycleAuthority` 的生命周期 Hook 永不合并                   |
| G0c（Turn 内 Prompt Hook 完成） | Prompt Hook 的 `hostedModelAttempt` `output_committed`（`runTurn` 成功路径）                                                                                                                                                                              | `hook_execution` `settled` -> `__plan__` `settled` -> 下一个 Hook 分发或 `beginMainAttempt`                                                             | Prompt Hook 的 `started` 仍在 `evaluate()` 前立即持久化，确保执行中崩溃（FG13c）不会重放该 Prompt Hook 模型请求 |
