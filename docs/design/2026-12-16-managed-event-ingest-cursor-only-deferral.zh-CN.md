# Hosted Harness 事件上报：延后只推进游标的推送

[English](2026-12-16-managed-event-ingest-cursor-only-deferral.md) | [简体中文](2026-12-16-managed-event-ingest-cursor-only-deferral.zh-CN.md)

**状态：** 已实现
**日期：** 2026-12-16
**跟踪：** `#20676` 的后续工作，以及 [Managed Harness 事件上报](2026-11-27-managed-harness-event-ingest.zh-CN.md) 风险 1（“请求速率”）的后续工作

## 1. 问题与现状

### 容量由连接持有时间决定

在 `main`（`e02a052b04`）上进行的 [100 QPS 云端补测](https://github.com/QwenLM/qwen-code/issues/20676#issuecomment-7760036982)测量了控制面 20 个连接的 Druid 连接池。两个 Harness 进程服务 3,200 个常驻 Session，每个 Turn 流式返回两段 mock 文本，不使用工具或 Hook。

- **连接池已满。** 平均有 19.64 / 20 个连接被占用，每个已验证 Turn 持有 313.92 ms，因此容量上限约为 20 ÷ 0.314 秒 ≈ 64 Turn/s，与实测的 61.7–67.4 Turn/s 吻合。每 Turn 每少持有 1 ms，约可多出 0.2 Turn/s。
- **事件上报持有最多。** `events:ingest` 是持有时间最多的单条路由：每 Turn 持有 74 ms、借用 19.3 次（每次 3.8 ms）。
- **RDS CPU 紧随其后。** 已达 81%–82%。减少语句对两项限制都有帮助；只合并借用而不减少语句，对两项都没有帮助。

### 每 Turn 推送次数随负载上升

`startHostedEventIngest`（`packages/cli/src/serve/hosted-harness-session/event-ingest.ts`）同一时刻只保留一个在途请求。它在以下三种情况下发送：

- **唤醒。** assistant 消息的首个文本或推理增量之后，以及 Turn 结算之后，会调用 `wake()`（见[即时唤醒](2026-12-11-managed-event-ingest-wake.zh-CN.md)）。
- **轮询。** 上一次推送结束 `250ms` 后的轮询发现了新的信封。
- **心跳或结束标记。** 距上次发送已过 `renewAfterMs`（20 秒），或有结束标记需要发送。

每次推送在控制面借三次连接，分别用于 writer fence 读取、Turn lease 读取和 `recordHarnessEvents` 事务。终态推送还要多一次读取。在同一版本和拓扑上进行的[逐次推送测量](https://github.com/QwenLM/qwen-code/issues/20676#issuecomment-7761038028)关联了 11,600 个已验证 Turn 的全部上报请求，其 mock 的两段文本相隔约五秒。

- **推送次数。** 每 Turn 5.83 次，P50 和 P95 均为 6 次。每次推送都带有信封并返回 HTTP 200，没有心跳，也没有被拒。
- **每次推送的开销。** 借用 3.17 次、持有 11.38 ms。其中 fence 读取持有 0.98 ms，Turn lease 读取 0.77 ms，写入事务 9.51 ms，占事件上报持有时间的 83.6%。
- **每 Turn。** 借用 18.48 次、持有 66.29 ms，按每个 Turn 的完整生命周期统计；上文的 74 ms 则按负载窗口折算。

多出来的推送来自轮询。算上 admission 本身的那次提交，每个实测 Turn 共进行五次 journal 提交；admission 之后，Harness 依次进行四次：

1. 用户消息；
2. 模型尝试开始；
3. 最终输出及其 assistant 消息；
4. 结算。

加上两段文本增量，共有六个触发点，测量中每 Turn 产生 8.0 个信封。有负载时，每次提交以及它们之间的每次控制面调用都要等连接池分配连接，这些触发点于是落在不同的轮询周期里。测量结果与此一致：84% 的 Turn 恰好推送六次，每次推送平均带 1.37 个信封。

### 这些推送大多不改变任何公开内容

`HarnessEventProjector` 只发布以下内容：

- Turn 终态；
- 文本与推理增量；
- 工具调用更新；
- Turn 中途的用户消息；
- assistant 文本补齐。

`HarnessEventRecorder` 还会处理撤回。其余 journal 记录一律由 Harness 以不带 `data.update`、也不带 `_meta` 的 `managed_journal_event` 信封发送，Java 不会为它们生成任何公开事件。

在实测的 Turn 中，只有两段增量和终态是公开的。用户消息、模型尝试开始和最终输出这三次推送只带这类信封。它们只推进 `harness_last_event_id` 并续租 Turn lease，代价却一分不少：一次 HTTP 请求，加上约 10 条语句，其中包括一次 `COMMIT`。

测量中的 `CURSOR_ONLY` 类别含义不同：它指不带信封、但仍推进游标的推送，测量中一次也没有出现。本设计要延后的推送带有信封，因此在测量中计为有事件推送。

## 2. 目标与非目标

### 目标

- **不提前发送只推进游标的推送。** 心跳到期之前，不发送全部由只推进游标的信封组成的推送。
- **公开事件不晚于现在。** 首个增量、后续增量、工具更新、撤回、Turn 中途的用户消息和终态，都按现在的触发条件发送。
- **续租与结束标记不变。** lease 续租、结束标记、`park()` 和 `flush()` 保持原样。
- **不增加正文读取。** 任何消息正文的读取次数都不多于现在。

### 非目标

- **不改控制面和协议。** Java 收到的请求变少，每个请求的处理方式不变。
- **不调节奏。** `DEFAULT_INTERVAL_MS`、`DELTA_WINDOW_MS` 和后续增量的推送节奏保持不变。长时间流式输出的 Turn 仍按轮询节奏推送；调整节奏需要贴近真实流式输出的负载，另行决定。
- **不精简每次推送的 SQL。** 去掉 Turn lease 预读、或在没有内容可追加时去掉 `ma_session` 更新，是控制面上另一项更小的后续工作。

## 3. 方案

所有生产代码改动都在 `event-ingest.ts` 中。

### 3.1 信封分类

信封同时满足以下三点时，即为**只推进游标**的信封：

- `type` 为 `managed_journal_event`；
- `data` 中没有 `update`；
- 没有 `_meta`。

其余信封都视为公开信封，包括以后新增的类型。这样做贴合 projector 的行为，又不必复制它的规则，因为 Harness 只为 Java 不发布的记录生成这种形态的信封。

### 3.2 有内容需要发送时才发送

现在，批次为空、没有结束标记要发、心跳也未到期时，`tick()` 会跳过发送。新规则在以下四点同时成立时跳过发送：

- 批次中没有公开信封；
- 批次中的信封少于 `MAX_EVENTS`（64）个；
- 没有需要发送的 `recovery_blocked` 标记；
- 距上次发送不到 `renewAfterMs`。

空批次中没有公开信封，只是这条规则的一种情况，心跳路径因此保持不变。`wake()` 执行的是同一个 tick，所以唤醒时如果只有只推进游标的信封，同样跳过。

被延后的信封留在游标之后，随下一次推送按顺序发出，无论那次推送由什么触发：公开信封、心跳、满批、结束标记、`flush()` 或 `park()`。推送成功、推进了 `cursor` 或 `deltaCursor` 且 `hasMore` 为 true 时，`tick()` 以 `0` 延迟调度下一次 tick，而不是等待 `intervalMs`（250 ms），这样一批满额的只推进游标信封不会把紧跟在后面的公开事件再拖一个轮询周期（同时未推进游标的 `cursor_mismatch` 不会在 `0` ms 下空转）。

### 3.3 复用已构建的信封

为 assistant、工具结果或 `umsg_` 用户消息构建信封，以及构建 `tool.intent` / `tool.receipt` 进度更新时，都会通过 `session.managed.resources.read` 读取已提交的正文。正文一旦提交，`HttpManagedSessionResourceStore.read` 就要向控制面读取，每次读取占用连接池一次借用。被延后的批次在每个 250 ms tick 都会重建，从头重建会重复这些读取。

- **缓存。** 推送协程用一个以 journal 序号为键的映射保存已构建的信封，删除序号不超过已确认游标的条目，并在 `cursor_mismatch` 和 `finish()` 时清空映射。
- **失效条件。** 对 assistant 的 `message.committed`，`eventEnvelope(..., true)` 还读取两项可变状态：`deltaBuffer()?.hasStreamedMessage(message.uuid)`（30 秒背压超时触发 `HostedPromptDeltaBuffer.abandon()` 时会将其清空，以便附带 `_meta.reconcileAssistantText`）以及 `stores.supportsEphemeralTextDeltas?.()`（随 `/writers:renew` 刷新）。缓存记录 `(deltaBuffer(), deltaBuffer()?.isAbandoned ?? false, stores.supportsEphemeralTextDeltas?.() === true)`，任一项变化即清空映射，确保背压放弃、缓存清除或能力降级后重新构建最新信封。
- **上限。** 由于满批 `MAX_EVENTS`（64）个即立即发送，且 `cursor_mismatch` 会清空映射，映射最多保存 64 个条目。`managed_journal_event` 仍携带 `data.record`（`ChatRecord`），分块消息可能超过 64 KiB；在确认后及时删除并在 `finish()` 清空可限制内存驻留时间。
- **结果不变。** journal 记录提交后不会改变，上述失效规则覆盖了 `eventEnvelope` 读取的可变输入，所以映射返回的就是现有代码会发送的那个信封。

## 4. 设计决策与理由

| 决策                                   | 理由                                                                                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 在 Harness 端判断，而不是在控制面判断  | 即使控制面可以忽略一次推送，fence 读取、Turn 读取、等待连接和一次 HTTP 往返的开销仍然存在。只有发送方能省掉这个请求。                                                                                  |
| 按信封形态分类，而不是按 journal 类型  | 信封已经体现了 projector 将看到的内容。维护一份 journal 类型清单会重复这层信息，而且可能与之脱节。无法识别的形态一律视为公开。                                                                         |
| 用心跳限定最长延后时间                 | 控制面已经这样对待空闲的 Turn：60 秒的 lease 每 20 秒续租一次。只有游标推进的 Turn 保持同样的 lease 余量（前提是首包校准 `renewAfterMs` 前，配置的 lease 大于默认的 `DEFAULT_RENEW_AFTER_MS` 20 秒）。 |
| 保留 250 ms 轮询                       | 后续增量和工具更新没有自己的唤醒，依赖这次轮询。拉长轮询会推迟公开事件。                                                                                                                               |
| 满批立即发送并在 `0` ms 排空 `hasMore` | 将信封映射上限固定在 64 条，避免满额的只推进游标批次让后面的公开事件在一次推送往返之外再多等一个 250 ms 轮询周期，同时仍能把较小只推进游标批次读正文期间新到的公开事件合并到同一次推送。               |

### 考虑过的其他方案

- **调大 `DEFAULT_INTERVAL_MS`。** 能减少推送，但会推迟后续增量和工具更新。不采用。
- **在控制面让只推进游标的推送变便宜。** 请求本身以及 fence 和 Turn 读取仍然存在。作为另一项后续工作保留（见非目标）。
- **每次提交都唤醒，再按时间窗合并。** 会增加公开事件的延迟，与即时唤醒设计的方向相反。不采用。

## 5. 故障与竞争语义

| 情形                                    | 行为                                                                                                                                                                                                                                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Harness 在持有被延后信封时退出          | 与现在最长 250 ms 的窗口相同，只是窗口更宽。Turn 在 lease 过期后恢复。恢复时从 `harness_last_event_id` 之后重放 journal 尾部，游标规则会丢弃已记录过的部分。                                                                                                                                           |
| Turn 长时间只有游标推进                 | `renewAfterMs`（20 秒）到期的心跳会带上被延后的信封并续租 lease，与现在空闲 Turn 获得的续租相同；前提是在首个回执校准 `renewAfterMs` 之前，配置的 `leaseDuration` 大于默认的 `DEFAULT_RENEW_AFTER_MS`（20 秒）。                                                                                       |
| 重试预算                                | `updateHarnessCursor` 记录新事件时会把 `consecutive_failures` 清零。延后之后，只推进游标的进展要等到后续某次推送带上它时才会清零。因此，一个总在首个公开事件之前失败的 Harness 不会再刷新预算。见开放问题 2。                                                                                          |
| 推送失败并退避                          | 不变。重试时从映射重建批次，并带上期间被延后的信封。                                                                                                                                                                                                                                                   |
| 退避期间临时增量 `abandon()` 或能力翻转 | 只要 `deltaBuffer()?.isAbandoned` 或 `supportsEphemeralTextDeltas()` 变化就会清空映射，重试 assistant 的 `message.committed` 时会重新构建 `_meta.reconcileAssistantText`（或在降级时构建为 `session_update`），不会重发过期的只推进游标信封。                                                          |
| `cursor_mismatch` 让游标回退            | 推送协程在 `cursor_mismatch` 时清空映射并从返回的游标重建，保证 64 条上限成立。如果一个超前的起始游标之后只有只推进游标的信封，游标不匹配会等到下一次推送（最晚心跳）才被发现。                                                                                                                        |
| 首个公开事件前 202 丢失                 | `HarnessEventIngest.requireOwned` 只在普通推送（`end == null`）时调用 `adoptIngestAdmission`，带结束标记会被拒为 `managed_event_ingest_not_ready`。若丢失 202 的 Turn 在首个公开事件或心跳前进入 `recoveryBlocked()`，首笔推送会带 `end: 'recovery_blocked'`，需改由 dispatcher 重放 `submit()` 补登。 |
| 结束标记、`flush()`、`park()`           | 不变。三者都会发出所有已提交的信封，包括被延后的信封。                                                                                                                                                                                                                                                 |

## 6. 预期效果

在实测的 Turn 中，约三次推送取代原来的六次：

1. 首个增量的推送带上用户消息和模型尝试开始；
2. 后续增量随一次轮询发出；
3. 结算唤醒的推送带上最终消息和终态。

每少一次推送，省三次借用和约 10 条语句，其中包括一次 `COMMIT`。按每 Turn 计，约省 9 次借用（从 18.48 次降到约 10 次）、30 条语句和 3 次提交。[A/B](https://github.com/QwenLM/qwen-code/issues/20676#issuecomment-7756716283) 中整个 schema 约为每 Turn 27 次提交，因此约减少 11%。

被省掉的推送要持有 fence 和 lease 两次读取（合计 1.75 ms），外加一个不追加公开事件的写入事务，所以持有时间低于实测均值 11.38 ms。按每次 8–11 ms 计算，每 Turn 约少持有 24–33 ms，占事件上报持有时间的 35%–50%。按容量模型折算，容量约提升 8%–12%。

公开事件也可能更早到达。一次推送的 HTTP 耗时平均 182 ms（P95 426 ms）。现在，首个增量或结算推送有时会遇到前一次只推进游标的推送仍在途中，只能等它结束；改动后没有在途推送，可以立即发出，因此首个公开文本和终态的延迟最多可缩短一次推送往返。

其他类型的 Turn 收益较小：

- **带工具的 Turn。** 工具更新是公开的；而只调用工具的 assistant 消息，以及没有进度更新的工具结果，都只推进游标。
- **长时间流式输出的 Turn。** 主要按轮询节奏推送，收益很小（见非目标）。

## 7. 受影响文件

- `packages/cli/src/serve/hosted-harness-session/event-ingest.ts`：信封分类、`tick()` 中的发送规则与 `hasMore` 立即排空，以及 `batch()` 中带失效条件的信封映射。
- `packages/cli/src/serve/hosted-harness-session/event-ingest.cursor-only.test.ts`（新增）：覆盖第 8 节的用例。现有的 `event-ingest.test.ts` 已接近 1,000 行。
- `packages/cli/src/serve/hosted-harness-session/observation-routes.test.ts`：调整 `/events/push` 的 `cursor_mismatch` 用例——该用例在 `afterSequence` 之后仅有一条只推进游标的 `managed_journal_event`，不再假设心跳到期前会立即发出。

不涉及 Java、协议或 schema 的改动。

## 8. 验证计划

**单元测试**（Vitest，使用假 store 和假定时器）：

- **延后。** 心跳到期之前，只推进游标的信封不会在 250 ms tick 或 `wake()` 时发送；心跳到期后发出这些信封并推进游标。
- **公开信封保持原触发条件。** 以下每种信封都按现在的触发条件，连同被延后的前缀一起发送：
  - 临时增量；
  - `session_update`；
  - 带 `data.update` 的 `managed_journal_event`；
  - 带 `_meta.reconcileAssistantText` 的 `managed_journal_event`；
  - `message_retracted`；
  - `user_message_consumed`；
  - `turn_complete`；
  - `turn_error`。
- **积压与立即排空。** 待发的只推进游标的信封恰好达到 64 个时立即发送；当 64 个只推进游标的信封排在被唤醒的公开事件前面（`hasMore === true`）时，第二批以 `0` ms 立即排空，不等待 250 ms 轮询。
- **结束标记。** 需要发送的 `recovery_blocked` 标记会连同被延后的信封一起发出，`flush()` 和 `park()` 会把它们全部发出。
- **正文读取与缓存失效。** 跨多个 tick 被延后的 assistant 信封只读取一次正文。如果 assistant 的 `message.committed` 已被缓存，随后在退避期间发生 `HostedPromptDeltaBuffer.abandon()` 或 `supportsEphemeralTextDeltas()` 翻转，下一次 tick 会清空缓存并重新构建信封（带 `_meta.reconcileAssistantText` 或降级为 `session_update`）。`cursor_mismatch` 和 `finish()` 也会清空缓存。
- **回归。** 现有的 `event-ingest*.test.ts`、调整后的 `observation-routes.test.ts` 和 Hosted Harness session 测试套件通过，`npm run build`、`npm run typecheck`、ESLint 和 Prettier 也全部通过。

**本地测量**（一次性 MySQL 8.4）：用首个 token 在 1 秒后才到达的 mock 模型运行 Hosted Turn，让轮询在两次提交之间触发。统计改动前后每 Turn 的 `events:ingest` 请求数和语句数。

**云端 A/B：** 沿用这次测量的拓扑和 fixture，以每秒 100 个请求开环施压，使用同一个逐次推送探针：每 Turn 推送次数、每次推送的信封数，以及各阶段的借用和持有。

## 9. 验收标准

- **单元测试。** 心跳到期之前不发送只推进游标的推送，公开事件的发送时间不晚于现在。
- **云端 A/B。**
  - 每个已验证 Turn 的 `events:ingest` 借用从实测的 18.48 次减少至少 6 次，即两次推送。
  - 每 Turn 总持有时间下降。
  - 已验证完成量不低于同一批次中基线运行的结果。
- **延迟。** 首个公开文本 P95，以及从结算到公开终态事件的时间，不出现超出轮次间噪声的恶化。

## 10. 风险与开放问题

1. **推送构成（已解决）。** 逐次推送测量取代了根据借用次数的估算：每 Turn 5.83 次推送，全部带有信封，没有心跳、被拒或失败的请求。
2. **重试预算。** 改动之后，只推进游标的进展不再立即把 `consecutive_failures` 清零。本方案接受这一点，因为客户端看不到的进展，不足以证明 Turn 在正常推进。如果评审希望保留原有行为，替代做法是在 Turn 的首个公开事件之前，继续发送只推进游标的批次，但这会放弃实测 Turn 中的大部分收益。
3. **projector 规则漂移。** 如果 projector 以后开始从不带 `data.update`、也不带 `_meta` 的 `managed_journal_event` 中发布内容，推送协程会把这类事件留到下一次推送。用一个 Java 测试固定“这种形态不生成公开事件”，可以让这类改动立即暴露出来。
