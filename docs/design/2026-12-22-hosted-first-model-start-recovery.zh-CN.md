# 首次模型 attempt 之前的 Hosted Turn 恢复

[English](2026-12-22-hosted-first-model-start-recovery.md) | [简体中文](2026-12-22-hosted-first-model-start-recovery.zh-CN.md)

状态：已在当前分支实现，2026-12-22。基线：`main` 的 `bdc99c72a4`。覆盖 [2026-10-09-hosted-g3-step3-recovery](2026-10-09-hosted-g3-step3-recovery.zh-CN.md) §5.1 保持拒绝的那个窗口。第 1 节和第 3 节描述的是基线。

## 1. 问题与现状

Harness 提交 `input.accepted` 后，Turn 就算被接纳。首个 `model.attempt` 要晚一些才提交，时间点在发出首个模型请求之前。如果 Harness 进程在这两者之间死掉，接替的 Harness 会放弃这个 Turn，尽管此时还没有向模型发送任何内容，也没有运行任何工具。用户只能重新发送消息。

具体结果取决于 Session。Harness 的回答是在基线上用 `driveRuntimeRecovery: true` 复现的；最后一列来自阅读 Java 代码。

| Session                               | 接替 Harness 的回答                                                                                    | 后续                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| 无工具，任意 Turn                     | 409 `hosted_turn_recovery_declined`，原因 `model_start`                                                | Java 在 journal 中取消该输入，并以 `managed_runtime_recovery_blocked` 判 Turn 失败 |
| `hosted-workspace-files/1`，后续 Turn | 409 `hosted_turn_recovery_declined`，原因 `unresolved_after_settle`                                    | Java 用一次取消 load 把 Turn 以 `cancelled` 结束，再重放该结果                     |
| `hosted-workspace-files/1`，首个 Turn | 409 `hosted_turn_recovery_required`；这次 load 已经把 Turn 以 `cancelled`、`harness_interruption` 结束 | 下一次 load 回答 200，Java 重放该结果，尽管没有人取消过这个 Turn                   |

第三行来自 #13847 的 journal-only 结算。它针对的是工具调用只写了 journal 记录的 Turn，使这类崩溃不再卡住 Session。完全没有调用的 Turn 也会匹配到它。

有一种情况更糟。如果 Harness 在 Java 收到 admission 回复之前死掉，Java 就没有这个 Turn 的 event epoch，不能取消它。在没有 Workspace 的 Session 中，Turn 会失败，而它的输入在 journal 中一直没有结束，该 Session 之后的每条消息都会遇到同样的拒绝。这一点同样来自阅读代码；Harness 重复拒绝的行为已经复现。

这个窗口并不总是很短。在 2026-12-22 的压测中，prompt 约在第 6 秒到达 Harness，首次模型调用在第 15–17 秒才发生。处于这个状态的 Turn，只要 Harness 被杀，或者排空在 Turn 结束之前到期，就会丢失。

## 2. 目标与范围

目标：

- 接替的 Harness 以原来的 Turn、Prompt 和截止时间重新启动这样的 Turn，用户只看到一条消息和一个回答。
- 只有 journal 能证明 Turn 除了自己的输入记录之外没有走得更远时，才重新启动。
- 没有崩溃的 Turn 不增加提交、语句或往返。
- 不改 Java、线上协议、journal 格式和 schema。

不在范围内，以下情况都保持今天的回答：

- 带 Hook 或 MCP server 的 Session。它们的启动过程可能产生本文所检查的 journal 事件之外的效果。
- workflow 启动 Turn、唤醒 Turn 和渠道 Turn。
- 已经运行过所选 skill、压缩过历史，或者开始过模型 attempt 但没有保存请求的 Turn。
- 仍然挂在存活 Harness 上的 Session，其 Turn 因 Store 故障而不是崩溃停下。
- 在排空结束时移交正在运行的 Turn。
- #13847 的结算本身。它仍然适用于不符合本文条件的 Turn。

## 3. 首次 attempt 之前会发生什么

对没有 Hook 和 MCP server 的 Session，`input.accepted` 与首个 `model.attempt` 之间有这些步骤：

| 步骤                                    | journal 中的痕迹                                            | 再执行一次                                                                      |
| --------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Session 的首个检查点                    | `checkpoint.committed`，不指向任何 Turn                     | 不重复；沿用已有检查点                                                          |
| 认领排队消息                            | 无                                                          | 返回该 prompt 已经认领的消息；见 §4.2                                           |
| 用户记录                                | `message.committed`，role 为 `user`                         | 只写一次；见 §4.2                                                               |
| Runtime 预热；子 Session 还包括派发确认 | 无                                                          | 使用相同的 Runtime Session 身份，与恢复已保存请求时相同                         |
| 记忆召回                                | 无                                                          | 从回执重放。中途被打断的召回回答 `unavailable`，Turn 在没有这些记忆的情况下运行 |
| 历史压缩                                | 完成后有 `context.compacted`                                | 已完成：拒绝。被打断：重新发送摘要请求，只多花 token，没有其他影响              |
| 所选 skill                              | `message.committed`，role 为 `assistant`，在 skill 运行之前 | 拒绝                                                                            |
| 首个模型请求                            | `model.attempt`，在请求发出之前提交                         | 本文拒绝；由已保存请求的路径决定                                                |

也就是说，每一步要么在生效之前留下事件，要么可以重复执行。正因为如此，journal 才足以作为证明。Step 3 的设计认为这个窗口需要另一个持久的 preparation plan；上表说明并不需要。Step 3 还会拒绝被打断的压缩。在这个窗口内这一点有变化：被打断的压缩不会在 journal 中留下任何内容，直接重做即可。

## 4. 设计

### 4.1 从 journal 得到证明

检查在冷接管 load 时进行，排在查找已提交回答和已保存请求之后，且两者都没有找到。它要求带 `driveRuntimeRecovery`、没有取消、没有 Hook、没有 MCP server。以下条件全部成立时，Turn 才符合条件：

1. 它的 `input.accepted` 来源是 `hosted-harness`，内容是普通 prompt，不是 workflow 启动。
2. 在该事件之后，journal 中只有 `wake.requested`、`activation.changed`、`checkpoint.committed`，以及至多一个 role 为 `user` 的 `message.committed`。
3. Session 还没有检查点，或者有一个可运行且不指向该 Turn 的检查点。
4. 自 Turn 被接纳以来，激活过该 Session 的宿主不超过三个，包括当前这个（§4.3）。

条件 2 是封闭列表。出现任何其他事件都拒绝，包括以后新增的种类。

不符合条件的 Turn 继续走现有代码，得到与今天相同的回答。如果检查点或输入读取失败，load 随之失败，由 Java 重试；读取失败从不算作“不符合条件”。

拉取模式的宿主会先用 `passiveManagedRuntimeRecovery` 加载它认领的 Session。这次 load 不做本检查。它像今天一样以可重试的方式被拒绝，也不结算任何内容；随后的 drive load 才启动 Turn。

此时写者租约已经在手，失联的 Harness 无法再提交 attempt。仍在运行但已失去租约的 Harness 也无法发出模型请求，因为 attempt 必须先提交。

### 4.2 启动 Turn

load 通过恢复已保存请求所用的同一个函数 `startHostedRecoveredTurn` 启动 Turn，并回答 200，不带 Runtime 恢复快照。Java 今天就能处理这种回答：它把 Turn 迁到新的 generation，并打开事件流。除非它从未得知该 Turn 的 event epoch（§4.4），否则不会再次提交 prompt。

Turn 本身像新 Turn 一样运行，但有以下不同：

- **输入。** 文本和附件从 `input.accepted.contentRef` 读取。不能以用户记录为来源，因为它会被暂存，以便与首个模型 attempt 共用一次提交，崩溃时可能丢失。
- **用户记录。** 如果 journal 中已有，就直接作为回答的父记录使用；否则写入，并照常暂存到首个 attempt。
- **排队消息。** 由排队消息启动的 Turn，会用该消息的 id 写用户记录，这同时把该消息标记为已消费。失联的宿主可能还为同一个 prompt 认领了后来的消息，而认领查询会把两种都返回。因此，只有认领到的内容与该 Turn 自己的输入相同时，才使用它的 id。否则，后来的消息保持已认领状态，照常在 Turn 运行期间并入。
- **历史。** 交给模型运行器的历史不包含该 Turn 自己的记录，因为 prompt 是单独传入的。不这样处理时，无工具 Session 的历史会包含它。
- **各项选择。** 模型、审批模式和计划模式来自 admission 记录。
- **截止时间。** `input.accepted.deadline` 仍然有效。截止时间已过的 Turn，按恢复已保存请求时的方式结束。
- **取消。** 不变。取消 load 仍以 `cancelled` 结束 Turn。

### 4.3 反复崩溃

今天，如果一个 Turn 在准备阶段把 Harness 弄崩（例如历史很长而耗尽内存），只会发生一次。改动之后，它会在一个又一个宿主上重新启动，而每个宿主还服务着其他 Session。Java 不会阻止这种情况：记录一次恢复会把连续失败次数清零，只有退避时间会增长。

journal 本身已经记录了宿主数量，因为每个宿主都会提交带有 `workerId` 的 `activation.changed` 事件，而 `workerId` 对每个进程唯一。在三个接替宿主之后，Turn 会像今天一样被拒绝。不能改为统计 activation id：拉取模式的宿主会激活两次，认领时一次，drive 时一次。激活 Session 之后 load 才失败的宿主也计算在内，这只会让拒绝来得更早。

### 4.4 丢失的 admission 回复

当 Java 没有该 Turn 的 event epoch 时（§1），它会在 load 之后再次提交同一个 prompt。此时 Turn 已经在运行，Harness 会回答 409 `hosted_turn_active`。Java 带退避重试十次，历时约五分钟，然后以 `hosted_harness_unavailable_after_admission` 判 Turn 失败，即使它仍在运行。

因此，`startHostedRecoveredTurn` 在启动 Turn 之前先记下原来的 admission（digest 和 sequence），重复的 prompt 就会得到正常的幂等 202。已保存请求的路径有同样的缺陷，也得到同样的修复，因为两者都使用这个函数。

## 5. 设计决策

| 决策             | 选择                      | 理由                                                                                         |
| ---------------- | ------------------------- | -------------------------------------------------------------------------------------------- |
| 证据             | journal 事件的封闭列表    | 保存 preparation plan 会让每个 Turn 多一次提交，而每 Turn 的提交数已经是数据库的主要开销之一 |
| 由谁启动 Turn    | Harness，在接管 load 期间 | 由 Java 重新提交，需要第二个 Turn，或者为 prompt 幂等开一个例外                              |
| 未知事件         | 拒绝                      | 新的事件种类保持拒绝，直到有人确认它是安全的                                                 |
| 已完成的压缩     | 拒绝                      | 这时用户记录排在摘要之前，需要单独的规则；而且只影响长 Session                               |
| 上限             | 三个宿主，写成常量        | 允许滚动重启两次碰到同一个 Turn，同时限制会弄崩宿主的 Turn                                   |
| 仍挂载的 Session | 不覆盖                    | 宿主还活着而 Store 写入失败，暂存的提交可能仍未发出，需要另外分析                            |

## 6. 风险与约束

- **首次 attempt 之前出现新的效果。** 以后的改动可能加入一个不先写事件就生效的步骤。§3 的步骤表成为契约的一部分，检查代码处的注释会指向这里。
- **token 成本。** 被打断的压缩会付费两次。首个模型请求不会，因为它的 attempt 先提交。
- **混合版本。** 旧 Harness 像今天一样拒绝。失联的宿主是旧 Harness 时也安全，因为 `model.attempt` 原本就在请求发出之前提交。
- **回滚。** 不存储任何新内容，回滚只会让拒绝重新出现。

## 7. 验证与验收

复现：`hosted-harness-session.first-model-start.test.ts` 接纳一个 Turn，让它的 Harness 在首次 attempt 之前消失，再在第二个 Harness 上加载该 Session。覆盖带文件工具和不带工具的 Session，以及首个 Turn 和后续 Turn。四种情况在基线上当时全部失败。

单元测试验收：

- 上述四种情况以 `completed` 结束，只有一条用户记录和一次模型运行。
- 崩溃丢失了暂存的用户记录时，以及 prompt 带附件时，结果相同。
- 交给模型运行器的历史不包含该 Turn 自己的消息。
- 原截止时间有效；已经过期时，Turn 结束且不发出模型请求。
- 取消 load 仍以 `cancelled` 结束。
- 以下每种情况仍然不会重新启动：没有保存请求的 attempt、assistant 记录、tool intent、已完成的压缩、workflow 启动、Hook、MCP server，以及列表之外的事件种类。
- 第四个接替宿主不会启动该 Turn。
- 在重新启动的 Turn 运行期间重复提交 prompt 得到 202；在恢复已保存请求期间重复提交也一样。
- 只有启动该 Turn 的那条已认领消息，才会把自己的 id 用于用户记录。
- 认领时的 passive load 被拒绝且不结算 Turn，随后的 drive load 启动该 Turn。

有两个现有测试针对现在符合条件的 journal，断言的是旧的回答，已随之修改：

- `hosted-harness-session.turn-start-batch.test.ts`：drive 情况从 `model_start` 拒绝改为以 `completed` 结束。
- `hosted-harness-session.takeover-load.test.ts` 中 #13847 的"没有无法回答的内容"用例：给它的 Turn 加上一个已提交的模型 attempt，使它继续覆盖该结算。

端到端：`npm run test:e2e:managed-harness-restart-before-first-attempt` 用打包后的 Harness 和 Broker，在真实 Java 控制面与 MySQL 上运行。它在第二个 Turn 的 `input.accepted` 之后、首个 `model.attempt` 之前杀掉接替的 Harness，并要求第三个 Harness 完成该 Turn：只有一个 Turn、一次 admission 和一次模型请求，且请求中只含一份 prompt。该分支在 Hosted failover E2E CI 任务中运行。

结果，2026-12-22，本地：

- 该分支通过。在同一个 bundle 中禁用新检查后，它以 `turn.failed`、原因 `model_start` 结束。
- 该分支的一次性变体：崩溃三次后 Turn 仍能完成，第四次崩溃后被拒绝。在使用 `hosted-workspace-files/1`、绑定 Workspace 的 Session 中也能完成。
- 该分支暴露出拉取模式的宿主会激活两次。检查的第一版统计 activation id，到第二个接替宿主就会拒绝。
- 三个相邻的分支仍然通过：`--session-failover --harness-only`、`--model-round-failover --harness-only`，以及 `finished-before-commit` 故障。

未验证：云上环境的运行，以及丢失 admission 回复（§4.4）的端到端过程。后者只在 Harness 一侧有测试覆盖。
