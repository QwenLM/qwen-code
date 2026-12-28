# FG11e：托管事件流中的 stream gap

[English](2026-10-20-automation-stream-gap.md) | [简体中文](2026-10-20-automation-stream-gap.zh-CN.md)

状态：所有可执行的 Hosted 门禁均已交付（issue #15750）。
`HostedAutomationFaultGatesIT` 中的五个用例现已完整门控 tracker 行的三个场景、
task 流的 `409 cursor_expired` 契约（公开与 WebShell 双路径）、全部三种
journal 缺口形态（经丢帧 SSE relay 的投递缺口、永久投影缺口自愈、以及认领
`wake_covered_sequence` 后的激活丢失），以及当前态与滞后态下的跨 floor 消息投影
回退（见[已交付](#已交付)）。仅 WebShell automation 路由仍受产品面边界制约
（主干尚未提供 WebShell automation 路由）。

Issue：#14446，FG11 tracker。`e` 行把事件流中的缺口记为审计点名的第二个洞，
生命周期门禁（FG11d）与发布门禁（FG11f）都没有覆盖它。

## 为什么

其余 FG11 切片故障的是 automation **做了什么**——丢应答、存储失败、崩溃、
发布。它们都假设客户端读到的事件 journal 是连续的。已有三道门禁覆盖其它流的
连续性——FG6e 的 `sse-gap` driver、FG8e 的断开续传用例、FG12f 的
`HostedMcpStreamGapIT`——因此 FG11e 是它们没有覆盖的 automation journal 切片。
它们都没有回答的是：这份 journal 不连续时会怎样——一个已处理到序号 `N` 的
消费者，下一次收到 `N + k`，中间的事件就丢了；而恢复路径恰恰是「重复的副作用」
与「重放」无法区分的地方。

这对 automation 尤其重要，因为它的工作由 journal 驱动。被悄悄抹平的缺口会丢掉
一次 `fire_run`；过于激进的重放会让同一个 occurrence 触发两次——正是 FG11a 与
FG11b 从相反方向钉住的失效形态。

## 这里的 gap 是什么

三种形态，只有第一种在链路可见：

- **投递缺口。** 客户端读到的流跳过了序号。代理、丢失的 SSE 帧、被杀掉的连接
  都会产生它。
- **投影缺口。** `ma_event_stream` 上的 `covered_sequence` 越过了从未投影进可读
  记录的事件。客户端看到的是一份自洽但缺历史的记录。
- **认领后激活丢失。** `wake_covered_sequence` 是去重水位，不是完成水位：
  `TransportWakeActivator.onWake` 先认领序号再提交 load，提交被拒时认领仍然
  保留，并把该 wake 留给 SQL wake recovery。因此延迟或乱序的 wake 是正常的；
  故障更窄——认领已提交而激活从未执行（进程退出、load 被丢弃）。性质是独立的
  SQL wake recovery 仍能找到已提交且未消费的输入，且认领水位绝不当作进度读。

## 来自 tracker 的范围

tracker 的 FG11e 行点名三个场景；前两个不被上面的 journal 形态覆盖，因此在此
定界而不是丢弃：

- **task 流续传。** 在 `fire` 与 `settle` 之间断开该 run 的 task 事件流，再续传，
  断言投递序列：断开前收到的前缀与续传后收到的后缀拼接起来，必须与 task 持久化
  的状态事件序列逐项、按序一致，无重复、无缺失。`ManagedTaskEventStore.read`
  按 task 自身的 sequence 严格续读，这正是该拼接可核对的前提。终态恰好一次是
  附加检查，而非契约：重放重复一条 running 迁移时，终态仍只交付一次。
- **列表游标稳定。** 在插入新 run 的同时翻页 Session 的 runs 列表，断言跨页边界
  没有条目被跳过或重复。
- **Session SSE 续传。** 用 `Last-Event-ID` 续传 Session 流；这首先需要确认
  automation 事件在该流上是否可观测，若不可观测，则把该场景记为延期，并把该
  检查写成前置条件。

## 已交付

`HostedAutomationFaultGatesIT` 中的五个用例，本地用 `-Phosted-automation-gates`
选择，CI 中由 `hosted-harness-mysql` 车道运行：

| 用例                                                     | 场景                                                              |
| -------------------------------------------------------- | ----------------------------------------------------------------- |
| `fg11eStreamsResumeAcrossTheSettleOnMySql`               | task 流续传、Session SSE 续传                                     |
| `fg11eRunListCursorHoldsAcrossAnInsertOnMySql`           | 跨插入的列表游标稳定                                              |
| `fg11eTaskStreamCursorExpiredOnMySql`                    | task 流 `409 cursor_expired`（公开与 WebShell）、floor 边界与空集 |
| `fg11eDeliveryGapAndProjectionFallbackOnMySql`           | 丢帧 SSE 投递缺口、当前/滞后态跨 floor 回退、永久投影缺口自愈     |
| `fg11eLostActivationAfterWakeClaimRecoversViaSqlOnMySql` | 认领 `wake_covered_sequence` 后激活丢失与独立 SQL wake recovery   |

**task 流续传。** 一次手动 run 的 wake Turn 被模型桩挂住，run 停在 fire 与
settle 之间。读者每页读一条该 run 的 task 事件，因此每个页边界都是一个续传点，
读到此处即断开。随后放行模型，run 结算为 `completed`，读者从最后一个游标续读。
当前主干上该 run 的 task journal 为 `pending → running → completed`，断点落在
`running` 之后。用例断言：

- 前缀与续读后缀逐项等于该 task 已提交的事件（游标、类型、时间、状态与
  Runtime 状态），序号为 `1..n`；
- 恰有一个终态，且位于最后；
- 从同一游标再次续读，得到相同后缀；
- 每一页都推进游标，因此交回自身位置的读取会立即失败，而不是一直翻页直到用例
  的超时上限。

**Session SSE 续传。** 可观测性检查在当前主干上已有答案：该 run 的 fire 与
settle 不向 Session 的公开 journal 写入任何事件。用例在等到公开 Turn 异步上报的
Runtime warm 结果之后，把这一点断言为该臂的前置条件。因此该臂门控的是跨越
fire 到 settle 窗口的续传，而不是 automation 内容。读取 Session 流的客户端在
run 被挂住时断开；settle 之后，一个公开 Turn 在没有客户端连接时追加一段尾部；
客户端带 `Last-Event-ID` 重连并读到尾部。拼接结果为 `1..n`，无缺失、无重复，
每一帧都对应其已提交的行。一旦某个投影开始把该 run 写入 Session 流，前置条件
这一行会报红，届时该臂的期望再扩展到 run 自身的帧。

**列表游标稳定。** 三次手动 run 结算后，以 `limit=2` 按从新到旧读取 run 列表。
随后插入第四次 run。用第一页的游标读取第二页，结果恰为最旧的 run：没有重复、
没有跳过，插入的 run 也不在其中。之后从头遍历，四个 run 各出现一次，从新到旧。

两个用例都另外核对每个 occurrence 只结算一次、只有一次模型 Turn，因此续传不能
靠把工作做两遍而通过。

**task 流 `409 cursor_expired`。** 一次已结算的手动 run 填充其 task journal
（`pending → running → completed`），并收集序号 `1..3` 的真实不透明游标。
调用 `ManagedTaskEventStore.expireThrough` 推进到序号 `2` 会删除过期前缀并在
`TASK` 流记录上钉住 `replay_floor_sequence = 2`。用例在公开路由
（`GET /v1/agents/sessions/{id}/tasks/{task}/events`）与 WebShell 路由
（`POST /api/agent/web-shell/v1/tasks/events/query`）上同时断言：严格低于
floor 的游标返回 `409 cursor_expired`（且因 task 游标不透明而不携带
`replay_floor_sequence` 与 `snapshot_through_sequence`），等于 floor 的游标返回
`[completed]`，不带 `after` 的恢复读取从 floor 起返回剩余后缀。继续推进到序号
`3` 清空保留行后，持久 floor 依然有效：更旧游标仍返回 `409 cursor_expired`，
等于 floor 或不带 `after` 均返回空页且 `next_cursor` 停在序号 `3`。

**投递缺口、跨 floor 投影回退与永久投影缺口。** 在一次已结算的 automation run
与已完成的公开 Turn 1（`1..T1`，物化至 `covered_sequence == T1`）之后，用例依次
验证三项机制：

- **投递缺口。** 仅用于测试的帧级丢帧 SSE relay 在保持其余帧 `id:` 与 `sequence`
  不变的前提下丢弃序号 `2` 一次。消费者检测到序号跳变（`3 != 2`），拒绝吸收帧
  `3`，以 `Last-Event-ID: 1` 重连并逐项恢复 `1..T1`，无缺失、无重复。
- **跨 floor 回退（当前态与滞后态投影）。** 由于持久化公开消息快照（`ma_snapshot`、
  `current_snapshot_id`、`snapshot_stale_since`）已移除并由 `ma_message` 投影与
  `ma_event_stream.covered_sequence` 替代，回退门禁分别覆盖当前态
  （`covered == last_sequence == T1`）与滞后态（挂住
  `messageMaterializerScheduler` 后提交 Turn 2，使
  `last_sequence == T2 > covered == T1 == floor`）。两种状态下 `after = 0` 在 JSON
  读均返回 `409 cursor_expired`，在 SSE 流均返回唯一一帧携带 `reload_snapshot`、
  不含重连 `id` / `sequence` 且无部分重放的 `agent.session.resync_required`。当前态
  下 `GET /items` 返回 `200` 与 `snapshot_through_sequence == T1`；滞后态下正向
  `GET /items` 以 `503 message_projection_pending` 失败关闭，同时从
  `snapshot_through_sequence`（`T1`）续读 SSE 可连续拿到 Turn 2 的完整后缀
  `(T1 + 1)..T2`。
- **永久投影缺口。** 在 `covered_sequence == T1` 且 Turn 2 已为 `COMPLETED` 时，
  从 `ma_public_event` 删除 Turn 2 的 `turn.completed` 行并提交真实 Turn 3
  （`T3`），在物化器前方制造永久序号空洞。放行 `messageMaterializerScheduler` 后，
  物化器越过缺口推进至 `covered_sequence == T3`，将 Turn 2 滞留在 `in_progress`
  的 assistant `ma_message` 行结算为 `failed`，并将 Turn 3 物化为 `completed`，
  此时 `GET /items` 返回 `200` 且 `snapshot_through_sequence == T3`。

**认领后激活丢失。** 一次手动 automation run 提交 revision `1`（intent）与
revision `2`（dispatch 及 `input.accepted`），store relay 在 MySQL 提交完成后
挂住 revision `2` 的应答。用例在任何模型 Turn 启动前 SIGKILL Harness，同时挂住
`managedAutomationScheduler` 与 `wakeRecoveryScheduler`，等待死写者 15 s 租约
过期。随后在真实 MySQL 上用 `JdbcTransportConsumerStore` 驱动已关闭 load 池的
`TransportWakeActivator` 处理 `authoritative_journal` / `wake.requested` 信封：
首次提交 `ma_event_stream.wake_covered_sequence = committedSequence` 并返回
`Outcome.DROPPED`，重投返回 `Outcome.DUPLICATE`。接着在两把调度锁仍挂起的情况下
启动替换 Harness（确认释放前零模型 Turn），随后仅放行 `wakeRecoveryScheduler`
（保持 automation scanner 挂起）：独立 SQL `WakeRecovery` 在
`wake_covered_sequence` 已提交的前提下加载 Session、执行一次模型 Turn 并结算
run 为 `completed` 一次，且 `wake_covered_sequence` 保持不低于已认领序号。最后
放行 automation scanner，确认 `ma_schedule_occurrence` 结算为 `fired` 且无重复
触发或模型调用。

### 变异见证

每个变异体都施加在所指的生产代码行上，对其用例运行后再还原：

| 变异体                                                                                            | 用例报红位置                                          |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `ManagedTaskEventStore.read` 读取 `sequence_id >= ?`                                              | 每一页都推进 task 游标                                |
| 忽略 task 事件游标（读取从 `0` 重新开始）                                                         | 每一页都推进 task 游标                                |
| task 事件读取跳过一行（`sequence_id > ? + 1`）                                                    | 断开前缀与续读后缀即 journal                          |
| 公开事件路由忽略 `Last-Event-ID`                                                                  | Session 视图：无缺失、无重复                          |
| run 列表边界变为包含（`occurrence_key <= ?`）                                                     | 游标从第一页之下继续                                  |
| run 列表忽略游标                                                                                  | 游标从第一页之下继续                                  |
| `ManagedTaskService.eventPage` 跳过 `position < floor`                                            | 公开 task 事件 `409 cursor_expired` 断言处返回 `200`  |
| `ManagedAgentService.replayableEvents` 跳过 floor 检查                                            | Session 事件 `409 cursor_expired` 断言处返回 `200`    |
| `AgentMessageProjection.materialize` 跳过永久缺口结算更新                                         | Turn 2 assistant 消息停在 `in_progress` 而非 `failed` |
| `JdbcTransportConsumerStore.claimWake` 移除水位线条件                                             | 重投 wake 返回 `DROPPED` 而非 `DUPLICATE`             |
| `JdbcWakeRecoveryStore.findPending` 跳过 `wake_covered_sequence >= committed_sequence` 的 Session | SQL wake recovery 永远无法完成认领后丢弃的 run        |

在加入游标推进检查之前，第一个变异体只会撞上用例 600 s 的上限：一页交回自身
游标就会一直翻页下去。

### 未交付

- WebShell automation 路由：当前主干仍无 WebShell automation 路由（仅有
  `/v1/agent-automations`），该格属于产品决策而非测试缺口。已存在的 WebShell
  task 事件查询路由（`POST /api/agent/web-shell/v1/tasks/events/query`）现已由
  `fg11eTaskStreamCursorExpiredOnMySql` 显式门控。

### 预算

既有两用例在 Linux x86_64 的 JDK 21 + MySQL 8.4.6 上分别测得 12.4–14.1 s 与
4.8–6.1 s（计 42 s）。新增的三个 FG11e 用例在 Linux x86_64 的 JDK 21 + MySQL
8.0.46 上分别测得 24.56–24.69 s（`fg11eTaskStreamCursorExpiredOnMySql`，首个
冷 schema 用例）、7.62–9.23 s（`fg11eDeliveryGapAndProjectionFallbackOnMySql`）
与 22.42–22.57 s（`fg11eLostActivationAfterWakeClaimRecoversViaSqlOnMySql`），
按较慢样本总和 56.5 s 的 2 倍增加 113 s。在当前 `main` 上，这将
`hostedForkHealthySeconds` 由 13325 s 调至 13438 s，`hosted-harness-mysql`
fork 超时由 14225 s 调至 14338 s，Verify 步骤上限由 248 分钟调至 249 分钟，
job setup 余量由 22 分钟调至 21 分钟，job 总上限保持 360 分钟不变。被断开的流
在服务端会一直保持打开，直到下一次写入失败；流用例与 FG9e 一样设置 2 s 心跳，
使 Spring 的优雅停机不必等满 30 s 窗口。

## 门禁会依赖的机制

- `ma_event_stream` 每个 Session 携带 `last_sequence`、`replay_floor_sequence`、
  `covered_sequence`、`wake_covered_sequence`（持久化公开消息快照表 `ma_snapshot`
  与 `current_snapshot_id`、`snapshot_stale_since` 列已移除，改为由 `ma_message`
  投影覆盖序号提供回退基准）。
- `TransportConsumerStore.claimWake(tenant, session, sequence)` 是对水位线的条件
  更新：每个高于上次认领的序号恰好返回一次 true。这就是门禁可读的去重证据。
- `TransportConsumerStore.materializedThrough(tenant, session)` 报告一个 PUBLIC
  且未退役 Session 的投影已到达的 `covered_sequence`。
- `ManagedSnapshotStore` 掌管快照回退：写入 `current_snapshot_id`，并在覆盖序号
  超过快照时置 `snapshot_stale_since`。

## 门禁必须钉住什么

1. **缺口被检测到，而不是被吸收。** 位于「从未收到过的序号」之下的消费者必须
   走重放或快照路径，绝不从 `last_sequence` 悄悄续读。
2. **没有重复副作用。** 无论恢复路径重投什么，occurrence 至多触发一次、run 恰好
   结算一次。这是 FG11a/b 从丢应答侧钉过的性质；缺口门禁要从缺事件侧再钉一遍。
3. **没有丢失的 occurrence。** 落在缺口内的事件所属 occurrence 仍须进入终态，
   或有证据地保持未决。沉默即失败。
4. **快照回退按证据选择。** 游标低于 `replay_floor_sequence` 即触发回退，与陈旧
   与否无关：`ManagedSnapshotStore` 只在 `covered_sequence` 越过快照时才置
   `snapshot_stale_since`，所以穿越 floor 的游标可能遇到仍然最新的快照。门禁
   必须检查快照自身的覆盖范围与之后的续读，并把「新快照」与「陈旧快照」分成
   两个用例。

## 夹具要求

- 一个能在保持序号编号不变的前提下丢掉流中单个事件的 relay；
  现有 `HostedLifecycleRelay` 丢的是应答而不是帧，因此这里需要帧级钩子。
- 真实 MySQL，因为上面每条性质都从 `ma_event_stream` 与 `ma_session_record` 读，
  不是从进程内存读。
- 上述断言集，加上现有的「一次 run、一个 Turn、一次执行」计数，使重放无法靠
  把工作做两遍而通过。

## 未解问题

- 「重放」还是「快照」的分支已经定位：游标低于 `replay_floor_sequence` 时
  `ManagedAgentService.replayableEvents` 抛 `ReplayCursorExpired`，
  `ManagedEventStreamService` 把它转成一帧 resync。哪些 automation 事件类型会
  进入 Session 流，在当前主干上已有答案：一个都没有（见[已交付](#已交付)）。仍
  未解的是同一序号下如何区分「投影缺口」与「投影较慢」。
- 客户端可见契约存在于 FG11 设计集之外，写在
  `docs/design/2026-09-27-managed-agent-event-replay.md`（含同版 `.zh-CN.md`）：
  JSON 读以 `409 cursor_expired` 返回 `replay_floor_sequence` 与
  `snapshot_through_sequence`，流则发送一帧携带 `reload_snapshot` 的
  `agent.session.resync_required`，且刻意不带 `id`，使重连不会跳过客户端缺失的
  事件。automation 消费者是否遵守 `reload_snapshot` 仍未解，且要等 automation
  事件进入 Session 流之后才可测。

## 限制

- 各臂描述的是 journal、投影与 wake 认领路径中的故障，不是客户端与服务端之间任意
  HTTP 响应体截断的传输代理故障。
- 本设计中全部可执行的 tracker 场景与 journal 缺口形态均已在
  `HostedAutomationFaultGatesIT` 中落地上真实 MySQL 门禁；仅 WebShell
  automation 表面仍受产品边界制约尚未存在。

## 验收

- 每臂在 JDK 21 + 真实 MySQL 8 上全绿，经 hosted automation profile 选择。
- 每个臂在移除其故障臂后于其所指位置报红。
- 双语气结构一致地交付。
