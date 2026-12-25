# 带 Hook 或 MCP 的 Hosted Session 中断 Turn 的恢复与取消

[English](2026-12-24-hosted-hook-turn-recovery.md) | [简体中文](2026-12-24-hosted-hook-turn-recovery.zh-CN.md)

状态：2026-12-24。第 1 步（#22362、#22367）、§4.4（#22426）和第 4 步（§4.5）已实现。第 2、3 步为提案，下文标为"原型"的结果来自一个临时构建。本文扩展 [2026-10-09-hosted-g3-step3-recovery](2026-10-09-hosted-g3-step3-recovery.md) 和 [2026-12-22-hosted-first-model-start-recovery](2026-12-22-hosted-first-model-start-recovery.md)，这两份设计都不包含此类 Session。

## 1. 问题与现状

Harness 进程死亡，或停止流程到达时限时，会由另一个 Harness 接管 Session。没有 Hook 和 MCP server 的 Session 会继续被中断的 Turn。带 Hook 的 Session 多数情况下不能继续，而且之后整个 Session 都无法使用。

以下结果用真实进程测得：MySQL、Java、两个 Harness、一个 Worker、command Hook 和一个 stdio MCP server。每个 Session 停在指定位置时杀死第一个 Harness。当时正在运行的 Hook 或工具在 14 秒后于 Worker 中结束。

| Session | 崩溃位置                       | 现状                                       | 原型                 |
| ------- | ------------------------------ | ------------------------------------------ | -------------------- |
| 都没有  | 第一条回复，或工具之后的回复   | 完成                                       | 完成                 |
| Hook    | 第一条回复                     | 受阻                                       | 完成                 |
| Hook    | 工具之后的回复                 | 完成，但旧的不完整文字仍留在新回复前面     | 完成，旧文字已移除   |
| Hook    | Stop Hook 要求续写后的回复     | 受阻                                       | 完成                 |
| Hook    | `UserPromptSubmit` Hook 运行中 | 受阻                                       | 完成                 |
| Hook    | `PostToolUse` Hook 运行中      | 完成                                       | 完成                 |
| Hook    | `PreToolUse` Hook 运行中       | 受阻                                       | 受阻，可以取消       |
| Hook    | `Stop` Hook 运行中             | 受阻                                       | 受阻，可以取消       |
| Hook    | 工具运行中                     | 受阻                                       | 完成，工具只运行一次 |
| Hook    | 写文件的工具运行中             | 受阻，且没有 Harness 能加载该 Session      | 完成，工具只运行一次 |
| Hook    | 等待审批                       | 受阻                                       | 受阻，可以取消       |
| Hook    | Shell 命令运行中               | 受阻                                       | 完成，工具只运行一次 |
| MCP     | 第一条回复                     | 以不完整的回复结束，`harness_interruption` | 完成                 |
| MCP     | 工具之后的回复                 | 完成                                       | 完成                 |
| MCP     | 工具运行中                     | 完成，工具只运行一次                       | 完成，工具只运行一次 |

改动前后的所有测试中，没有任何 Hook 对同一事件运行两次。

同时带 Hook 和 MCP server 的 Session 现在与只带 Hook 的一致：第一条回复和运行中的 MCP 工具会受阻，MCP 工具之后的回复能够完成。

**在接管之前就自行结束的 Shell 命令，比仍在运行的更糟。** 接管大约在崩溃 8 秒后发生，因此这种情况很常见。Worker 把命令的输出写给 Harness 内的接收端；接收端丢失后，只有被取消的命令才会保留结果。其他情况下，它会丢弃退出码和输出，并回答"未知"。Broker 随后把该执行永久记为 `UNKNOWN`，取消也无法完成，因为它等待的是同一个答案。所有 Session 都存在这个问题，包括没有 Hook 和 MCP server 的 Session。

**受阻的 Turn 无法取消。** "受阻"指状态为 `RUNNING` 且错误码为 `hosted_harness_recovery_blocked`。公开的取消请求会被接受，但 105 秒后 Turn 仍是 `CANCELLING`。发送新消息和关闭 Session 都被 `turn_active` 拒绝。这里试过的公开调用都不能释放该 Session。加上 #22346（限制被拒绝的事件推送的重试次数）之后，结果相同。

一次普通的滚动更新就足以触发：收到 SIGTERM 时，如果一条回复的输出时间超过停止时限，结果与崩溃相同。

## 2. 目标与范围

目标：

- 用户能够取消丢失的 Harness 留下的 Turn，并继续使用该 Session。
- 被切断的回复会重新请求，旧的不完整文字会移除，与没有 Hook 的 Session 一致。
- 从未到达模型的 Turn 会重新开始。
- 工具运行中被中断的 Turn 会在该工具之后继续：取得原来的结果，运行 `PostToolUse`，再请求模型。
- 可能已经运行过的 Hook、工具或 MCP 调用不会再次运行。
- 没有崩溃的 Turn 不增加数据库事务。不改 journal 格式和表结构。Java 只增加一个只读路由（§4.1）。

不在范围内：

- 继续那些在 `Stop` Hook 或 `PreToolUse` Hook 运行中被中断的 Turn。它们仍然受阻，但第 1 步让它们可以取消。见 §8。
- 把工具结果发布到对象存储的输出模式。Helm chart 关闭了它，第 4 步不改变它的行为。
- 在停止流程到达时限之前就交接 Turn。另有一项改动在处理。
- 结果始终无法得知的 Hook。它们与现在一样会受阻。#22354（尚未合并）消除了这类结果的一个成因，但不改变已受阻的 Turn，因此与本设计不重叠。
- workflow、wake 和 channel 的 Turn，以及子 Session。

## 3. 这些 Turn 现在为什么停住

**继续执行。** 有三个条件排除了 Hook，其中两个也排除了 MCP：

1. 带 Hook 的 Session 从不保存准备好的模型请求，因此没有可以重发的内容。带 MCP server 的 Session 会保存。
2. 只有当 Session 既没有 Hook 也没有 MCP server 时，接管加载才会查找已保存的请求、已提交的回复或未开始的 prompt。
3. 判断 prompt 是否未开始时，只接受一份封闭的 journal 事件清单，Hook 和 MCP 记录不在其中。

带 Hook 时，工具之后的回复确实会继续，因为另一条路径会从已保存的工具结果恢复。该路径不知道是哪条消息被切断，所以旧文字会留下。

**在运行中的工具之后继续。** 另有两处阻碍：

1. 崩溃后的第一次加载只是接入 Session。带 Hook 时，它把等待工具的 Turn 接入为受阻，事件推送随即上报。只要这个 Harness 持有该 Session，真正驱动恢复的加载就不会到来。#22375 会在该 Harness 消失后发送一次，但下一个 Harness 又会把 Turn 接入为受阻。
2. 遇到运行中的 Shell 命令，恢复流程会以 `shell_in_flight` 停止。该命令把输出写给丢失的 Harness 内部的接收端，新的 Harness 无法重建这个接收端。但命令并不依赖它：命令会继续运行，Worker 也保留着要交给模型的那部分输出。

**取消。** 控制面会向新的 Harness 发送取消加载。有五处问题：

1. 只有当 Session 没有 Hook 时，Harness 才会在该加载中结算被取消的 Turn。Hook 路径等待的是单个 Hook 的取消，那是另一种请求，用户从不会发送。停止运行中工具的路由同样拒绝带 Hook 的 Session。
2. 新的 Harness 在 Turn 仍受阻时就开始推送事件，并上报 `recovery_blocked`。控制面对 `CANCELLING` 的 Turn 拒绝该上报，而从 #19713 起，推送会就此永久停止。即使结算正确，结果也到不了控制面。
3. 如果写文件的工具正在执行，该 Turn 的文件历史仍未结算。接管加载可以忽略自己这个 Turn 的这一状态，但仅限没有 Hook 的 Session。带 Hook 的 Session 每次加载都会被 `file_history_unsettled` 拒绝。
4. 如果 Turn 正在等待审批，新的 Harness 不会接管这次等待，因为 Hook 的 Runtime 属于丢失的那次激活。审批一直未决，而被取消的 Turn 在等它。
5. 如果 Shell 命令正在运行，新的 Harness 无法知道它运行在哪个 Runtime Session 中。Shell 的 intent 没有记录这一点。没有 Hook 和 MCP server 时可以由 Turn 推出，有它们时则取决于丢失的那次激活。恢复流程拒绝猜测，因为猜错会把仍在运行的命令报告为已停止。

## 4. 设计

共四步，每步一个 PR。先做第 1 步和第 4 步：取消是受阻 Turn 的唯一出路；而工具占 Turn 时间的很大一部分，崩溃最容易碰上耗时长的工具。然后是第 2、3 步。§4.4 修复导致取消永远无法完成的另一个原因，第 4 步建立在它之上。

### 4.1 第 1 步：取消能结束 Turn

对带 Hook 的 Session 收到取消加载时：

1. 停止每个未完成的 Hook（与取消正在运行的 Turn 时一致），并最多观察 5 秒。不会启动任何 Hook。丢失的 Harness 留下的 `Prompt` Hook 记为已取消：它在那个 Harness 内部运行，而那个 Harness 已无法保存结果。
2. 如果届时仍有 Hook 没有结束，按现在的方式回复。控制面会重复该加载，因此 Hook 结束后取消就会完成。Harness 持有该 Turn 时，5 秒后重复；控制面持有时，随下一次租约续期重复（默认每 20 秒）；两者都不持有时，随下一次派发重试重复，最多相隔 1 分钟。
3. 如果 Turn 正在等待审批，把该审批记为 `cancelled`，与现有的唤醒类 Turn 恢复一致。
4. 如果没有正在执行的工具，用没有 Hook 的 Session 所用的同一个函数把 Turn 结算为 `cancelled`，并解除受阻状态。
5. 如果有正在执行的工具，与其他 Session 一样上报它。控制面随后调用现有的取消路由，按原始 id 停止该工具。对带 Hook 的 Session，该路由只接受这次加载所指明的 Turn。
6. 如果该工具是 Shell 命令，向 Runtime Broker 查询它运行在哪个 Runtime Session 中。Broker 保存了每次执行的归属，并且只回答属于提问 Session 的执行。如果 Broker 不认识该执行，或版本较旧、没有这个路由，Turn 与现在一样保持受阻。

取消之后，路由会交还该 Runtime Session，除非该 Session 的 Hook 或 MCP server 还要使用同一个 Runtime Session。来自 extension 的 Hook 就是这种情况：它们的 Runtime Session 在每次加载时 id 都相同，而交还之后就无法再次获取。

取消加载可以忽略它所指明的 Turn 尚未结算的文件历史，与没有 Hook 的 Session 一致。其他加载仍然拒绝。

如果还没有 Harness 加载过该 Session，第一次取消加载只会接入它，下一次才结算 Turn。

控制面因 Turn 处于 `CANCELLING` 而拒绝 `recovery_blocked` 时，事件推送不再停止。它丢弃该上报并继续推送，使 `cancelled` 结果能够送达。它不会重发该上报，因此不会重现 #19713 修复的重试风暴。

### 4.2 第 2 步：重新请求被切断的回复

- 带 Hook 的 Session 与其他 Session 一样保存模型请求。它包含在现有的 `model.attempt` 事务中。
- 对带 Hook 或 MCP server 的 Session，接管加载也会查找已保存的请求和已提交的回复。找到后由现有的恢复代码处理：移除旧文字，把旧的尝试标为 `abandoned`，并重新发送请求。
- 对 Hook 增加一个条件：**这次尝试开始之后没有创建过 Hook 记录，也没有未完成的 Hook 记录。** 否则该回复可能已经交给 `Stop` 或 `MessageDisplay` Hook，Turn 保持受阻。

该条件只需要 journal 就能判断。创建 Hook 记录的事件只带记录 id，之后的修订会追加 `:<revision>`。

请求之前运行过的 Hook 不会再次运行，因为它们的效果已经包含在保存的请求中。`Stop` 和 `MessageDisplay` Hook 会针对新回复运行，它们从未见过旧回复。

### 4.3 第 3 步：开始从未到达模型的 Turn

- 封闭的 journal 事件清单增加 `hook_registration`、`hook_execution` 和 `mcp_configuration` 三个领域的 `domain.committed`。三个 host 的上限保持不变。
- Turn 从 prompt 开始，并以相同的 id 再次触发 `SessionStart` 和 `UserPromptSubmit`。已结束的 Hook 直接返回已保存的结果，仍在运行的则等待其结束。两者都不会启动第二次。
- `SessionStart` 需要一处修正。现在只要它完成过就会跳过，这对之后的 Turn 是对的，但在这里会缺少它补充的上下文。改为只有当它由更早的 Turn 完成时才跳过。原型在没有这处修正时丢失了该上下文，修正后保留了下来。

### 4.4 失去输出接收端后结束的 Shell 命令

对已经结束的前台 Shell 命令，Worker 会保留其结果，包括真实的状态、退出码和交给模型的输出，并把完整输出标为不可用（`producer_lost`）。分两种情况：

- 命令自行结束或到达自身时限，并且两条输出管道都已关闭。完整的 capture 依据的是同样的证据。遗留的子进程如果仍占用管道，就可能还在写入 Workspace，因此结果与之前一样保持"未知"。到达时限的命令，还必须证明其进程组不再存在。
- 命令被取消，并且已证明其进程组不再存在。这本来就是现有规则。

新的归属方会为这样的结果写入回执，并保留其真实状态。此前只有被取消的命令才会写入。没有回执，控制面就无法核实输出的去向，也就永远不会关闭该 Session。回执写明完整输出缺失，因此它绝不会被算作完整。

仅凭这一点，Turn 不会继续。带 Hook 时由第 4 步负责继续；没有 Hook 时，恢复流程以 `cancelled` 结束该 Turn。准确的规则见 [managed-restart-cancellation-recovery](managed-restart-cancellation-recovery.zh-CN.md)。

### 4.5 第 4 步：在运行中的工具之后继续

这一步适用于带 Hook 的 Session。Session 等待工具结束，然后继续。

1. 崩溃后的第一次加载以现有的可重试回复拒绝，与没有 Hook 的 Session 一致，不再把 Session 接入为受阻。控制面随后会发送驱动恢复的加载。
2. 该加载接入 Session 并立即返回。等待在加载之外进行，因此不受 120 秒加载时限和长命令的影响，用户随时可以取消。
3. 新的 Harness 按原始 id 等待原来的执行，因此已经启动的工具不会再次启动。已预留但尚未启动的工具会在此时启动一次，与没有 Hook 的 Session 一致：它的审批和 `PreToolUse` 都已完成。处于该状态的 Shell 命令不会启动，并会告知模型。
4. 每个工具最多等待 630 秒，这是正常运行的 Harness 给 MCP 工具的时限。如果 Broker 失去了对运行中工具的跟踪，Harness 会在时限内继续查询，这也是正常运行的 Harness 对 MCP 工具的做法。如果完全无法连接 Broker，例如它与丢失的 Harness 一同重启，Harness 会在同一时限内重试。
5. 当这一轮的工具都有了结果，由现有代码从已保存的结果继续：运行 `PostToolUse`、`PostToolUseFailure` 和 `PostToolBatch`，再请求模型。
6. 取消会停止该工具，取得它最后的结果，并以 `cancelled` 结束 Turn。不响应取消的工具会让取消保持未完成，直到工具结束。Turn 自身的截止时间会以同样的方式停止工具，Turn 随后以到达截止时间为由结束。
7. 等待期间停止的 Harness 会让工具继续运行，并且不上报受阻。下一个 Harness 开始同样的等待。失去 Session 归属的 Harness 也是如此：只有取消或截止时间才能停止工具。
8. 如果结果无法证明，或等待到达时限，Turn 与现在一样受阻。用户可以通过第 1 步取消它，除非无法确定相关工作是否已经结束（§6）。

以这种方式接管的 Shell 结果，会在 Turn 继续之前写入 §4.4 中的回执，因此之后可以关闭 Session。

**`PostToolUse` 与已保存结果的先后关系。** 正常运行的 Turn 先保存结果，再在 journal 中记录所有结果已就绪，然后才运行 Hook。恢复流程按同样的顺序写入同样的两条记录。在它们之前崩溃，会重新等待；在它们之后崩溃，就是现有的"`PostToolUse` Hook 运行中"，本来就能完成。该 Hook 使用由工具调用推出的 id，因此不会运行两次。

## 5. 设计决策

| 决策                        | 选择                     | 理由                                                                                              |
| --------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------- |
| 顺序                        | 先做取消                 | 只有这种情况用户毫无办法，而且它也覆盖了几乎所有仍会受阻的情况                                    |
| 证明没有 Hook 见过该回复    | 尝试开始之后创建的记录   | 不需要新的事件，也不需要额外写入                                                                  |
| 取消时仍在运行的 Hook       | 停止它                   | 取消正在运行的 Turn 时也会停止它                                                                  |
| 被拒绝的 `recovery_blocked` | 继续推送，但不重复该上报 | 重复上报造成了 #19713 的重试风暴；停止推送则会丢失结果                                            |
| 第 3 步接受的 Hook 记录     | 三个指定的领域           | 第一次请求之前出现 MCP 操作或其他领域时，仍然拒绝                                                 |
| 运行中 Shell 的归属         | 向 Broker 查询           | 它有准确的答案，对已经卡住的 Turn 也有效。在 intent 中新增字段会让旧版 Harness 无法读取该 Session |
| 崩溃后的 Shell 输出         | 让命令运行到结束         | 停止它会丢失已完成的工作，而且模型往往会重新运行它。模型得到的输出与正常运行时相同                |
| 在哪里等待工具              | 在已接入的 Session 旁    | 在加载中等待会挡住取消，并受加载时限限制                                                          |
| 等待时限                    | 每个工具 630 秒          | MCP 工具的现有时限。Shell 命令自身的时限最长为 600 秒                                             |
| Java                        | 增加一个只读路由         | 它已经会重复取消加载，也已经能处理两种回复                                                        |

## 6. 开销与风险

- **存储。** 第 2 步让带 Hook 的 Session 每轮模型请求多保存约 16 KB（用一组较少的工具测得）。它不随历史增长，因为 #22264 保存的是对已提交消息的引用。事务数没有变化：第一条回复为 15 和 15，工具之后的回复为 37 和 37。
- **Token。** 被切断的回复会付费两次，与其他 Session 现在的情况相同。
- **Prompt Hook。** 它们在 Harness 内运行，因此崩溃后结果无法得知，Turn 会保持受阻。用户取消该 Turn 时，第 1 步把这样的 Hook 记为已取消。带有这种记录的 Session 也因此可以关闭。
- **只带 MCP server 的 Session 中的 Shell 命令。** 恢复流程现在也能找到它们的归属，因此处理方式与没有 MCP server 的 Session 一致：仍在运行的命令会被停止，Turn 无需用户请求即以 `cancelled` 结束；已经结束的命令则让 Turn 继续执行。此前两种情况都会受阻。
- **完整的 Shell 输出。** 崩溃后，模型得到的输出与平时相同，但很长的结果事后无法再查看完整输出。它会被标明，并且绝不会算作完整。
- **一条旧规则会改变。** [hosted-shell-output-fault-gates](hosted-shell-output-fault-gates.zh-CN.md) 和 [public-hosted-shell-admission](public-hosted-shell-admission.zh-CN.md) 原来规定，Shell 命令的接收端丢失后 Turn 不再继续，理由是不完整的输出不能当作完整的。第 4 步保留这一理由，但对带 Hook 的 Session 取消其余限制。
- **等待变长。** 新的 Harness 等待期间，Turn 显示为 `RUNNING`，每个工具最多 630 秒，而不是几秒后就受阻。这段时间它会占用该 Harness 的一个运行中 Turn 名额。结果永远无法得知时也是如此，例如 Shell 命令遗留的子进程仍占用其输出。
- **无法证明已结束的工作。** 如果 Worker 无法确定某个工具或 command Hook 是否已经结束，取消会保持未完成，控制面会继续重复它，与没有 Hook 的 Session 一致。
- **混合版本。** 旧版 Harness 的行为与现在相同。新版 Harness 搭配旧版 Java 服务端时，无法查询 Shell 命令的归属。如果 Session 带有 Hook、MCP server 或创建后修改过的配置，停在 Shell 命令上的 Turn 会保持受阻。新版 Harness 保存的请求会被旧版忽略。
- **回滚。** 表结构和格式都没有变化，因此回滚只会恢复现在的行为。

## 7. 验证与验收

每一步的验收都包括单元测试和一个使用真实进程的集成测试：

- **第 1 步。** 对 §1 中每个受阻的行，取消后 Turn 以 `cancelled` 结束，并且下一条消息能够完成。在取消时 Hook 仍在运行的情况下实测，用时不超过 0.5 秒；在 Shell 命令仍在运行的情况下，用时不超过约 2 秒，之后该命令已不再运行。无法中断的工具会让取消保持未完成，直到工具结束，随后的下一次重复会完成取消，最多再等约一分钟（§4.1）。没有 Hook 或工具再次运行。重复取消得到相同的回复。被拒绝的上报只发送一次。
- **第 2 步。** Hook 的两行回复场景、Stop 续写，以及带 MCP 的第一条回复，都以一条回复完成，且没有旧文字。`Stop` 或 `MessageDisplay` Hook 已经开始的 Turn 不会重新请求。
- **第 3 步。** `UserPromptSubmit` Hook 运行中的 Turn 能够完成，每个 Hook 只运行一次，并且请求中包含 `SessionStart` 和 `UserPromptSubmit` 的上下文。
- **§4.4。** 对于在崩溃之后、接管之前结束的 Shell 命令，取消能够结束 Turn，下一条消息能够完成，Session 能够关闭。没有 Hook 时，Turn 会自行以 `cancelled` 结束。如果命令遗留的子进程仍占用输出，结果保持"未知"。
- **第 4 步。** 工具运行中的各行都能完成，包括只带 Hook 和同时带 Hook 与 MCP server 的 Session。每个工具只运行一次，`PreToolUse`、`PostToolUse` 和 `Stop` 也各运行一次。以下结果使用真实进程测得，时间从崩溃时算起：

  | 场景                                        | main                                        | 第 4 步                               |
  | ------------------------------------------- | ------------------------------------------- | ------------------------------------- |
  | 接管之前就结束的 Shell 命令                 | 受阻；在 §4.4 之前，取消在 100 秒后仍未完成 | 9–12 秒后完成                         |
  | Shell 命令、写文件或 MCP 工具仍在运行       | 受阻                                        | 工具结束 1–2 秒后完成                 |
  | 运行超过 135 秒的 Shell 命令或写文件        | 受阻                                        | 完成                                  |
  | Shell 命令在崩溃后到达自身时限              | 未测                                        | 完成，并告知模型命令超时              |
  | 接管期间或等待期间，Broker 有 6 秒无法连接  | 未测                                        | 完成                                  |
  | 不是崩溃，而是停止流程到达时限              | 受阻                                        | 完成                                  |
  | 第二个 Harness 在等待期间被杀死或停止       | 未测                                        | 由第三个 Harness 完成                 |
  | 等待期间取消，Shell 命令正在运行            | 见第 1 步                                   | 不到 1 秒完成取消，下一条消息完成     |
  | 等待期间到达 Turn 的截止时间                | 未测                                        | 工具停止，Turn 以到达截止时间为由失败 |
  | 恢复之后，在另一个 Harness 上发送下一条消息 | 未测                                        | 完成                                  |
  | 恢复或取消之后关闭 Session                  | 未测                                        | 已关闭                                |
  | 遗留的子进程占用 Shell 命令的输出           | 受阻，取消无法完成                          | 等待 630 秒，之后相同                 |

- **所有步骤。** 现在能完成的行在 SIGKILL 之后，以及在停止流程到达时限之后，仍然能完成。每个 Turn 的事务数不变。

每个条件都有一个测试，移除该条件时测试会失败。

## 8. 待定问题

1. **没有 Hook 的 Session 中的 Shell 命令。** 崩溃后，运行中的命令会被停止，Turn 以 `cancelled` 结束。第 4 步的做法同样可以让这些 Turn 继续。为了控制改动范围，本设计不改变它们。
2. **`Stop` Hook 运行中。** 该 Hook 保存的输入包含回复的文字，但不包含思考部分。据此结束 Turn 可以省去一次模型调用，但会丢失思考内容。
3. **`PreToolUse` Hook 运行中。** 如果 journal 中没有该工具的 intent，说明工具从未启动，可以把这一点告诉模型。
4. **在预留与 journal 之间崩溃。** Harness 先在 Broker 预留一次执行，再把 intent 写入 journal。实测每次工具调用的这段间隔为 14–52 毫秒。在此期间丢失进程的后果取决于 Session：
   - 只带 Hook 时，没有任何机制结束这次预留。Turn 可以取消，但下一条消息会被拒绝，因为 Runtime Session 一直处于忙碌状态。
   - 没有 Hook 和 MCP server，或两者都有时，新的 Harness 会沿用这次预留，并运行已批准的命令。在命令结束之前，取消不起作用。

   这需要单独修复。
