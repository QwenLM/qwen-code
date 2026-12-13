# Managed Harness Ingest 认领 Admission

[English](2026-12-05-managed-harness-ingest-admission-adoption.md) | [简体中文](2026-12-05-managed-harness-ingest-admission-adoption.zh-CN.md)

状态：已在 #19233 中实现，2026-12-05。§1 的现状描述对应本改动之前 `main` 的 `8214ddb9b3`。§8 记录了哪些验证已经完成、哪些仍待执行。本文是 #19232 的 B1 项；#19232 是 #19230 测量之后的跟进。本文以 [event ingest](2026-11-27-managed-harness-event-ingest.zh-CN.md) 和 [pull Turn 派发](2026-11-30-managed-harness-pull-turn-dispatch-signals.zh-CN.md) 为基础。

## 1. 问题与现状

对通过 event ingest 投递事件的 Turn，Harness 对 prompt 提交返回的 202 是 Java 记录 admission 的唯一途径。这个应答一旦丢失，Harness 已经 settle 的 Turn 就会一直停在 `ACCEPTED`。#19230 的测试里有 1,225 个 Turn 是这样的结局。

### 当前的 admission 流程

下面描述的是一次全新的 ingest 提交。pull 模式下，每次 Java 到 Harness 的调用都是排在 `ma_harness_request` 里的一个 exchange，由持有方的 work poll 领取。

1. dispatcher claim Turn，把 Session 绑定到持有方的 boot（`bindHarness`），然后标记已尝试提交（`markSubmissionAttempted`），并带上 `eventDelivery: { "mode": "ingest", "turnId": ... }` 提交 prompt。
2. Harness 提交 `input.accepted`，返回 202 `{ promptId, lastEventId, eventEpoch }`，从 `lastEventId` 启动 pusher，并在后台继续执行 Turn（`hosted-harness-session/turn.ts`，202 在 L1787）。
3. 202 到达后执行 `recordAdmissionHandOff`。在同一个事务里：`recordAdmission` 把 Turn 置为 `RUNNING`，记录 `harness_event_epoch` 和 `harness_last_event_id`，同时重置失败计数，把 epoch 和游标同步到 Session，追加 `turn.started`，并结算该 Turn 待处理的命令；随后设置 `dispatch_owner = 'harness:' + bootId`，并给一个新租约。
4. pusher 调用 `events:ingest`，Java 记录事件；终态事件让 Turn settle。

### 202 迟到时

- **exchange 超时。** exchange 的超时默认为 30s，从入队时开始计时，并受 Turn 派发截止时间的限制（`HarnessRequestChannel`，L173–L196）。超时后 Java 把该项关闭为 `EXPIRED`，SDK 抛出 `MutationOutcomeUnknownException`。
- **dispatcher 放弃。** `transientFailure` 记一次 admission 之后的失败并调用 `scheduleTurnRetry`：清空 `dispatch_owner`，并按退避设置 `retry_after`（从 1s 起，最长 1min）。
- **202 被拒。** 它在截止时间之后才到达应答路由，得到 409 `harness_request_not_open`（`HarnessWorkPoll.reply`）。Harness 只打一行日志（`hosted-harness-work-poll.ts`，L382–L411）。但 Turn 仍会执行完，并在 journal 里 settle。
- **pusher 放弃。** 由于 `harness_event_epoch` 仍为空，每次推送都被 `managed_event_ingest_not_ready` 拒绝（`HarnessEventIngest.requireOwned`，L133–L136）。pusher 每 250ms 重试一次，60s 后停止（`event-ingest.ts`，L96–L111）。
- **只能靠重新派发恢复。** `retry_after` 到期后，dispatcher 重新 claim 并再次提交。Harness 从内存 admissions（最多 128 条）或 journal 重放 202，并启动一个替换的 pusher。这次往返要走同一个队列、受同样的 30s 截止约束，可能以同样的方式失败。
- **成功的 Turn 可能被判为 FAILED。** 计费失败达到 `max-post-admission-retries`（10）次后，即使 Harness 已经完成，Turn 也会以 `hosted_harness_unavailable_after_admission` 失败。

Harness 超过容量后，丢应答会自我放大：每丢一个应答，就要再走一次已经饱和的队列；失败的 pusher 也会额外增加负载。

## 2. 目标与范围

### 目标

- 202 已丢失、但 Harness 仍在推送的 Turn，能从这些推送里记录 admission，然后恰好 settle 一次，产生的公开事件与 stream 或 ingest 路径相同。
- 恢复不再需要通过请求队列做额外的往返。
- 今天因其他原因被判为 not ready 的推送，仍得到同样的拒绝。

### 非目标

- 修改 exchange 截止时间（#19232 A1）、Harness 的应答处理，或 pusher 的重试策略（#19232 A2）。
- 认领 `CANCELLING` 的 Turn、经恢复或 continuation 获得 admission 的 Turn，或带恢复错误码而停泊的 Turn。它们保留各自现有的处理通道。
- 收敛已经耗尽重试预算而失败的 Turn。
- 对 Harness、协议、schema 或配置的任何改动。

## 3. 设计决策

| 决策   | 选择                                                                                                   | 理由                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| 位置   | `HarnessEventIngest.requireOwned` 的 `not_ready` 分支，且只在 Turn 的 `harness_event_epoch` 为空时生效 | 这些 Turn 正是卡在这个拒绝上；其他分支不变。                                                                                      |
| 证据   | 推送本身：一个有效的 Session writer，在为这个 `turnId` 和 `promptId` 推送，且不带结束标记              | 在尚无 epoch 记录时，pusher 只会因为 Harness 对这个 Turn 返回了带 `eventDelivery` 的 202 而存在（§4）。                           |
| 水位   | 用推送里的 `eventEpoch` 和 `afterSequence` 作为 admission 记录                                         | pusher 从 202 的 `lastEventId` 开始，只在推送被确认后才前进，所以这两个值就是丢失的应答本来携带的值。                             |
| 所有权 | 仅在没有 dispatcher 持有有效租约时认领                                                                 | 持有租约的 dispatcher 可能仍会收到 202，或正在重新提交，所以它优先。认领和 `claimTurn` 都是同一 Turn 行上的 CAS，只有一方能成功。 |
| 写入   | 在一个事务里先为 `harness:` + writer 拿到租约，再执行现有的 `recordAdmission`                          | 完全复用 admission 的写入（状态、游标、计数、Session epoch、`turn.started`），结果与 `recordAdmissionHandOff` 相同。              |
| 开关   | 不加                                                                                                   | 认领只替换一个“今天的结果就是 Turn 卡死”的拒绝。旧实例继续拒绝，所以滚动发布是安全的；回滚就是回滚二进制。                        |

## 4. 认领规则

### 为什么推送本身就足以作为证据

Harness 在三个地方为 `(promptId, turnId)` 启动 pusher：

- 全新 admission，在提交 `input.accepted` 之后；
- 重放的 admission，来自 `session.admissions` 或 journal；
- `POST /session/:id/events/push`。dispatcher 只在 `handOffToHolder` 中调用它，且调用前 `recordStreamHandOff` 已经匹配了 Turn 已记录的 `harness_event_epoch`。

因此第三种 pusher 只存在于 epoch 已记录的 Turn 上，被前置条件 2 排除。前两种都从各自 202 携带的 `lastEventId` 开始，并使用该 202 的 `eventEpoch`（`turn.ts` 的 `pushEvents`）。重放应答携带的是原始 admission 的水位，而同一 prompt 的新 pusher 会停掉旧的（`event-ingest.ts`，L212）。pusher 用 `afterSequence` 初始化 `cursor`，之后只在推送被确认或收到 `cursor_mismatch` 应答时才修改它（`event-ingest.ts`，L46、L81、L93）。而在 admission 记录之前，Java 永远不会返回 `cursor_mismatch`。因此，在 Java 确认任何一次推送之前，每次推送携带的都恰好是启动它的那个 202 的水位。

最后这一步依赖 ingest 路由的两个不变量，实现时要在维持它们的代码旁写明：

- 在 `HarnessEventIngest.ingest` 中，带 epoch 拒绝的 `requireOwned` 先于游标检查执行。
- admission 记录之前，Java 发出的任何应答都不携带 `cursor`。

202 和推送来自同一个 boot，只是凭据不同。202 由持有方的 poll token 认证。推送由 Session 的 writer token 认证，而 writer token 属于持有方的 boot：Session 的 writer id 就是 boot id，Harness 在打开 Session 时强制校验（`session-open.ts`，L730），Java 在释放所有权时也强制校验（`JournalWriterLifecycle`，L519）。所以 `'harness:' + writerId` 正是 `recordAdmissionHandOff` 写入的 owner 字符串，认领对 Harness 的信任程度不超过接受它的 202。

### 前置条件

认领只在今天 epoch 不匹配的拒绝分支内尝试，所以它之前的检查仍然生效：Turn 不存在或不处于活跃状态，或者 prompt 不匹配，都会在到达认领之前返回 `not_owner`，与今天相同。

推送还必须不带 `end` 标记。`authenticateEventIngest` 接受来自已 seal 的 incarnation、而非有效 writer 的 `end: parked` 推送；`end: recovery_blocked` 推送则表示 Harness 已无法继续执行该 Turn。两者都不能证明存在一个正在运行的 admission。action park 在 seal writer 之前仍会用普通推送 flush 该 Turn 的事件，这些推送可以触发认领。

之后，先锁 Session 行、再锁 Turn 行（所有写入方都已遵循这个顺序），并且下列条件必须全部满足：

1. Turn 的 `prompt_id` 等于 `promptId`，且 `status` 为 `ACCEPTED`。
2. `is_submission_attempted` 为 true，且 `harness_event_epoch` 为空。
3. `error_code` 不是 `WORKFLOW_RECOVERY_BLOCKED`、`RUNTIME_RECOVERY_BLOCKED` 或 `HARNESS_RECOVERY_BLOCKED`。
4. Session 的 `harness_boot_id` 等于 `writerId`。它由提交之前的 `bindHarness` 写入，说明这个 Turn 就是提交给这个 boot 的。
5. `dispatch_owner` 为空，或者按数据库时间 `dispatch_lease_until` 已过期。

如果推送带 `end` 标记，或任何一条不满足，就按今天的方式返回 `managed_event_ingest_not_ready`。

### 写入（同一个事务）

1. `UPDATE ma_turn SET dispatch_owner = 'harness:' + writerId, dispatch_lease_until = NOW + lease`，以上述条件为 CAS 谓词。此时 Session 行已被锁住，所以事务保持先 Session、后 Turn 的顺序。
2. `recordAdmission(..., owner = 'harness:' + writerId, eventEpoch, afterSequence)`：置为 `RUNNING`，记录 epoch 和游标，重置 `consecutive_failures` 和 `budget_exempt_failures`，更新 Session 的 epoch 和游标，在缺失时追加 `turn.started`，并结算该 Turn 待处理的命令。
3. 打一行 INFO 日志：tenant、Session、Turn 和 writer。

随后 `requireOwned` 重新读取 Turn，请求按今天的流程继续：`afterSequence` 等于已记录的游标，所以游标检查通过；批次被记录，其中的终态事件让 Turn settle。

`retry_after` 保持不变，与 `recordAdmissionHandOff` 一致。Harness 续约期间，扫描不会选中这个 Turn；租约过期后，按今天的恢复路径处理。

## 5. 改动

只改控制面：

- `contracts/.../session/TurnExecutionStore.java`：新增 `adoptIngestAdmission(tenantId, sessionId, turnId, promptId, writerId, eventEpoch, lastEventId, leaseDuration)`，返回是否认领成功。
- `persistence/.../ManagedAgentStore.java`：一个 `@Transactional` 委托方法。为了不超出该类的大小棘轮上限，它的两个 Session worktree 读委托移到 `ManagedAgentReadEntries`。
- `persistence/.../AgentTurnHandOff.java`：实现 §4 的规则，复用 `AgentTurnExecution.recordAdmission`。
- `control-plane/.../session/HarnessEventIngest.java`：在 `requireOwned` 中，Turn 的 epoch 为空时尝试认领；成功则重新读取 Turn，否则返回 `not_ready`。

不变：Harness、ingest 请求与应答、dispatcher、各类扫描、schema。

## 6. 失败与竞争语义

| 场景                                    | 结果                                                                                                                                      |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| dispatcher 还在等 202 时推送到达        | 租约有效，推送得到 `not_ready`，与今天相同。等 dispatcher 记录交接，或放弃并清空租约后，后续推送会成功或被认领。                          |
| dispatcher 先放弃，推送随后到达         | 推送被认领。之后的 `claimTurn` 看到有效的 Harness 租约，什么也 claim 不到。                                                               |
| 重新派发先于任何推送 claim 了 Turn      | 它持有租约期间，推送都得到 `not_ready`。它的重新提交会得到重放的 202 和替换的 pusher，接着走正常交接；如果这个 202 也迟到，就由认领接手。 |
| 认领与 `claimTurn` 竞争                 | 两者都是 Turn 行上的 CAS，只有一个成功。                                                                                                  |
| dispatcher 仍在运行，但租约已过期       | 认领可能拿到 Turn。dispatcher 下一次带 owner 条件的写入会以 “lease was lost” 失败，与今天任何租约丢失的情况一样。                         |
| Turn 先变成 `CANCELLING`                | 不认领，走今天需要 journal 证明的取消通道。                                                                                               |
| takeover 之后的过期 Harness             | 在尝试认领之前，`authenticateEventIngest` 的 writer fence 就会拒绝它。                                                                    |
| 带 `end` 标记的推送到达该分支           | 不认领，返回 `not_ready`，与今天相同。恢复依赖重新提交得到的重放 202，与今天相同。                                                        |
| pusher 连续 60s 收到 `not_ready` 后停止 | 这个 pusher 不会被认领，恢复依赖重新提交得到的重放 202，与今天相同。                                                                      |
| Turn 已因重试预算耗尽而失败             | 不再处于活跃状态，返回 `not_owner`，与今天相同。                                                                                          |

## 7. 兼容与发布

- **控制面混合版本。** 旧实例返回 `not_ready`，新实例执行认领。Harness 会在不同实例之间重试，所以滚动发布不需要特定顺序。
- **回滚。** 已被认领的 Turn 就是普通的 Harness 持有的 Turn，行数据形态与 `recordAdmissionHandOff` 之后完全相同。
- **Harness 版本。** 所有具备 `event-ingest/1` 的 Harness 已经满足 §4 的要求。
- **stream 投递。** 不带 `eventDelivery` 提交的 Turn 没有 pusher，直到 dispatcher 通过 `events/push` 把它交给持有方，而这只发生在 epoch 已记录之后。这类 Turn 永远不会进入认领。

## 8. 验证

在 #19233 中，下列 H2 测试与 MySQL 8.4.2 上的 `HarnessEventIngestMySqlIT` 已在本地通过。`AgentLockContractMySqlIT` 和完整 profile 由 CI 运行。真实进程验证和基准测试尚未执行。

- **H2 单元测试**（`HarnessEventIngestTest`）：
  - 正常路径：认领一次后，状态为 `RUNNING`，epoch 和游标已记录，owner 为 Harness，只有一个 `turn.started`，批次已记录，终态事件让 Turn 恰好 settle 一次。
  - §4 中每个未被上游 `not_owner` 检查覆盖的编号前置条件各一个拒绝用例，再加一个带 `end` 标记的推送用例，都返回 `not_ready` 且不发生写入。prompt 不匹配和 Turn 不活跃的情况保留今天的 `not_owner` 用例。
  - 已有 epoch 的 Turn 行为不变。
- **与 coordinator 的交互**（`HarnessEventIngestTest`，使用真实 store 和 `HarnessCoordinator`）：
  - 提交超时之后来一次推送，触发认领；下一次扫描什么也 claim 不到。
  - 重新派发先 claim 的情况下，在重放的 202 之后走正常交接。
- **MySQL 8.4**（`HarnessEventIngestMySqlIT`，运行上面所有用例）：
  - 认领与 `claimTurn` 并发时只有一方胜出，且不发生死锁。
- **加锁顺序**（`AgentLockContractTest`，MySQL 上为 `AgentLockContractMySqlIT`）：无论是否认领成功，认领都在同一个事务里先锁 Session 行、再锁 Turn 行。
- **真实进程**，一个 pull Harness 加 Java，使用 MySQL。运行 Java 时把 `qwen.managed-agent.dispatch.retry-initial-delay` 设为 1min。按默认的 1s 退避，重新派发会在 exchange 截止约 1s 后 claim 这个 Turn，并在 `SIGCONT` 之前排入第二次提交，测试验证的就成了重新派发通道而不是认领。
  1. 在 Harness 的 work poll 处于打开且空闲状态时，对 Harness 发 `SIGSTOP`，然后提交一个 prompt。Java 会把请求投递进这个打开的 poll 并把请求行标记为 `DELIVERED`，但被暂停的 Harness 无法应答。
  2. 等到 exchange 截止时间过去。暂停时长要短于 60s 的 writer lease，它限定了被暂停的 Harness 能保持 Session 有效 writer 身份的时长。
  3. 发 `SIGCONT`。Harness 这时才读到 poll 的应答并执行 prompt。
  4. 期望：迟到的 202 被拒绝，出现该 Turn 的认领日志，只有一个 `turn.completed`，Turn 为 `COMPLETED`，且没有第二次提交。
- **基准：** 重跑 #19230 的负载。统计 drain 截止时已在 journal 中 settle、但仍为 `ACCEPTED` 的 Turn 数，并比较 Java 确认速率与 journal 速率。

## 9. 验收标准

- 202 因迟到被拒、但 pusher 仍在运行的 Turn 恰好 settle 一次：公开事件与 journal 一致，只有一个 `turn.started` 和一个终态事件，且没有被第二次提交。
- 带 `end` 标记或不满足任一前置条件的推送得到与今天相同的拒绝，不发生写入；已记录 admission 的 Turn 行为不变。
- 一个 Turn 不会同时有 dispatcher 和 Harness 两个 owner，认领与 claim 的竞争只有一方胜出。
- 在 #19230 的负载下，pusher 运行期间已在 journal 中成功 settle 的 Turn，到 drain 截止时都不再停留在 `ACCEPTED`。
- 不引入 Harness、协议、schema 或配置的改动。

## 10. 风险与待定问题

1. **pusher 放弃窗口。** 队列饱和时，如果重新派发持有租约超过 60s，就会比 pusher 活得更久，恢复只能等它的重新提交。#19232 A1 会缩短这个持有时间。A2 可以让 pusher 在 Turn 尚未获得 admission 时保持存活，这留给 A2 处理。
2. **预算耗尽。** 在任何推送被认领之前，就已经以 `hosted_harness_unavailable_after_admission` 失败的 Turn，会保持失败。认领会在第一次被认领的推送时重置计数，所以这种情况会更少，但仍可能发生。
3. **已取消的 Turn。** 202 丢失的 `CANCELLING` Turn 不会被认领。取消通道是否也应该采用这个水位，不在本文范围内。
4. **可观测性。** 本设计只增加一行 INFO 日志。是否在 `HarnessClaimDemandGauges` 旁边为基准增加一个计数器，待定。
