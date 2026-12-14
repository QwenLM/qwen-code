# Managed Harness 模型请求提交不再重复解析

[English](2026-12-05-managed-harness-model-request-declared-refs.md) | [简体中文](2026-12-05-managed-harness-model-request-declared-refs.zh-CN.md)

状态：已按本设计实现，2026-12-05。现状描述已在 A0（#19250）、B1（#19233）、A2（#19251）、A1（#19270）合入后的 `main`（`72f4dcc410`）上核对。本文是 #19232 的 C1 项，对应该 issue 上发布的 Hosted Harness CPU 与分配 profile（issuecomment-7450470966）中排第一的热点。它修改的是：当一个事务提交 `hosted-model-request/1` 资源时，HTTP Managed Session store 如何列出该事务的资源。`hosted-model-request/1` 是 [Hosted G3 Step 3](2026-10-09-hosted-g3-step3-recovery.zh-CN.md) 引入的每轮恢复快照。

2026-12-06 修订：补充同一请求的第二次提交，即 attempt 的终态事件（§4.4）。本设计的其余部分已由 #19274 合入。终态提交随本次修订实现，有关它的描述已在 `main`（`8935a1af20`）上核对。

## 1. 问题与现状

### 1.1 测量

profile 运行在 `017d698a7e` 加 #19270 的 `483e73e9d6` 上。环境为单个 4 vCPU / 8 GiB 的 Harness、2,000 个常驻 Session（每个初始 1,023 条 events）、模拟流式模型，每档正式窗口 180 s。每档采两组 V8 CPU 与分配样本，每次约 20 s。

- 目标 32 Turn/s 下，`commitResources` 子树占非空闲 CPU 采样时间的 11.2%–12.4%，占分配采样权重的 61.1%–63.4%。15/s 下占分配权重的 62.2%–64.4%。
- 热点栈为 `commitResources → collectNestedResourceRefs → parseHostedRecoveryResource → parseManagedSessionRecordJson → assertNoDuplicateJsonKeys`。32/s 下仅最后一个函数就占分配权重的 53.1%–56.1%。
- 32/s 晚段的自耗时：V8 GC 23.25%，`assertNoDuplicateJsonKeys` 4.37%，`parseManagedSessionRecordJson` 2.90%。函数自身分配权重：`assertNoDuplicateJsonKeys` 53.13%，`assertJsonValue` 7.11%，`Buffer.toString` 3.14%。
- 15/s 这轮的模型首块 P95（从 JMeter 发出 `POST /events` 到模拟模型发出第一段正文）为 10.69 s，#19230 中为 1.23 s。前 75 s 的 P95 仍为 1.03 s。167 个超过 10 s 的请求都在发压后第 148.5–161.0 s 提交，时间花在 Harness 收到投递之后、模型收到请求之前：这一段的 P95 从 0.74 s 升到 9.92 s。这个窗口与 CPU 采样和宿主机负载上升同时发生，本轮数据无法区分二者的影响。因此这轮只用来排热点顺序，延迟验收使用同一版本、关闭 profiler 的运行（§8）。

### 1.2 解析发生在哪里

Hosted Turn 的每一轮模型调用，在请求发出之前都要经过以下步骤：

1. `hosted-harness-session/turn.ts` 里的 `prepareModel` 用 `createHostedModelRequest` 构造 `HostedModelRequest`，然后 `publishHostedModelRequest`（`hosted-model-recovery.ts:70`）把 `JSON.stringify(request)` 作为 `hosted-model-request` 资源暂存。这个值包含完整的已准备模型请求（`prepared`），因此会随 Session 历史增长，上限为 `HOSTED_MODEL_REQUEST_BYTES`（32 MiB），并且在这个上限内都以内联方式存放（`managedSessionInlineResourceBytes`）。
2. chat 在发出请求前会等待本轮的 prepared-request 钩子（`llm-chat.ts:6514`）。这个钩子等待 `prepareModel`，并把返回的 `recoveryRef` 传给 `beginMainAttempt`（`hosted-harness-model.ts:1347-1357`）。`beginAttempt`（`managed-hook-activation.ts:180`）等待 `commit('started')`（L246），追加一条带有该 `recoveryRef` 的 `model.attempt` 事件。
3. HTTP journal 追加时构造提交体。`HttpManagedSessionResourceStore.commitResources`（`http-managed-session-store.ts:1010`）遍历事务的资源闭包，对每个暂存资源调用 `collectNestedResourceRefs(ref, staged.bytes)`（L1034）。对 Hosted 恢复类资源，这一步就是 `hostedRecoveryReferences(parseHostedRecoveryResource(bytes, undefined, kind))`：把字节解码成字符串、扫描重复 key、执行 `JSON.parse` 和 `assertJsonValue`，然后只读取几个顶层字段：`definitionRef`、`rootSnapshotRef`、`assistantRef`、`inputRef`、`continuationRef` 以及 `calls[].inputRef/definitionRef`。模型请求只设置了 `definitionRef` 和 `rootSnapshotRef`。
4. `assertNoDuplicateJsonKeys`（`managed-session-records.ts:2097`）用 `out += char` 逐字符解码每一个 JSON 字符串，值也不例外，尽管它只比较对象的 key。`prepared` 中的消息正文使这里成为最大的分配来源。

模型调用要等这次追加完成后才开始。所以这次解析位于每一轮从 Harness 收到 prompt 到模型收到请求的路径上，而且运行在所有常驻 Session 共用的事件循环上。

attempt 结束时会第二次提交同一个 `recoveryRef`：`beginAttempt` 带着它提交 `output_committed` 或 `abandoned`（`managed-hook-activation.ts:308`），或者带着它提交最终输出（L365）。这次提交发生在下一轮的 prepared-request hook 中、该轮发布自己的快照之前（`hosted-harness-model.ts:1342-1346`），或者在 Turn 最后一轮结束时（L1650）。此时第一次追加已经释放了暂存条目（`http-managed-session-store.ts:2623`），所以遍历走已持久化资源的分支（L1062-1069）：它从 store 读回该资源（一次最大 32 MiB 的 HTTP GET），再把字节交给同一个 `collectNestedResourceRefs`。两个分支在 profile 中是同一条栈，profile 没有把它们分开。

### 1.3 谁负责校验资源

Harness 端的解析只用来找出事务必须列出哪些资源。Java store 在提交时会自己校验资源（`JournalCommit`）。对事务中的每个 Hosted 恢复资源，它会：

- 用相同的限制解析资源体：深度 64、严格的重复 key 检测、数值必须有限（`ManagedExtensionRecordStore.Codec`）；
- 检查封闭的字段集合（`ManagedHostedRecoveryRecords.validateBody`）；
- 遍历资源的引用，凡是不在事务资源清单中的引用都会被拒绝（400，"Hosted nested reference is absent from the transaction census."）。

共享的契约 fixture `managed-session-store-v1.fixtures.json` 钉住了 TypeScript 与 Java 的深度上限相同。`managed-session-store-contract.test.ts` 与 `ManagedSessionStoreContractFixtureTest` 分别校验各自一侧与它一致。

模型请求的字节是同一进程片刻之前构造的值经过 `JSON.stringify` 得到的。解析恢复出来的引用就是这个值的字段。

## 2. 目标与范围

### 目标

- 提交本进程构造的 `hosted-model-request` 时，Harness 不再解码或解析它的字节；attempt 的终态事件再次提交它时，也不再从 store 读回它。
- 事务的资源清单、提交体以及 store 校验的一切内容都与现在完全一致。

### 非目标

- 另外两种 Hosted 恢复资源：`hosted-approval-continuation` 和 `hosted-turn-cleanup`。它们上限为 64 KiB，每次审批或清理只写一次，而不是每轮模型调用一次。如果之后的 profile 显示它们是热点，新参数也允许它们使用。
- 让 `assertNoDuplicateJsonKeys` 变得更便宜。它仍然负责校验从 store、OSS 或其他写入方读到的字节。本改动之后，它不再出现在模型请求的提交路径上。读路径上更快的校验如果在 profile 中显现，另作一项。
- 快照的其他开销（#19232 的 C3 项）：`llm-chat.ts` 中用于大小检查的 `JSON.stringify` 和对 `prepared` 的 `structuredClone`，为计算 `requestDigest` 对 `prepared` 做的 `JSON.stringify` 以及随后对整个请求的序列化，`publish` 中的拷贝与摘要，以及提交体的 base64 编码。
- 同一路径上对 `managed-definition` 的读取（§10）。
- 本地资源 store 与本地 journal。被测的 Hosted Harness 通过 HTTP store 提交。
- 对 Java、store 协议或资源格式的任何改动。

## 3. 设计决策

| 决策                  | 选择                                                                                                                   | 理由                                                                                                                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 引用从哪里来          | 由发布方传入它写进字节里的引用，作为 `ManagedSessionResourceStore.publish` 新增的第四个可选参数 `nestedRefs`           | 发布方手里就有这个值。profile 显示，`commitResources` 的大部分开销正是花在从它刚写出的、最大 32 MiB 的文本里把这些字段再解析出来。                                                                                         |
| 接口形式              | 末尾新增可选参数。不传时，store 从字节推导引用                                                                         | 现有的 `publish` 调用方、本地 store、只读快照 store 和测试替身都不需要改。忽略该参数的实现依然正确。                                                                                                                       |
| 哪些 store 使用它     | 只有 `HttpManagedSessionResourceStore`，且只用于它自己暂存过的条目：条目仍在暂存时，以及之后的事务再次提交它时（§4.4） | 只有本 store 暂存过的条目，其字节才是本进程产生的。其他已持久化的资源、读回的资源以及外部提供的资源仍然要解析。                                                                                                            |
| 提交后 store 保留什么 | 提交释放的最后一个带声明资源的声明引用，存于一个字段，下一个会替换它                                                   | 一个 Session 同一时间只有一个打开的模型 attempt：下一轮的 hook 会先结束上一个 attempt，再发布自己的快照。因此每个 Session store 保留一项就足以覆盖终态提交，内存有上限，也不需要淘汰规则。与它不匹配的资源照旧读取并解析。 |
| 哪个发布方传入它      | 只有 `publishHostedModelRequest`，传入 `hostedRecoveryReferences(request)`                                             | 这正是现在提交时作用在解析结果上的同一个函数，只是改为作用在 `JSON.stringify` 之前的值上。在被测路径上，模型请求是唯一一个每轮都写、最大 32 MiB 的资源。                                                                   |
| 形状检查              | store 用 `assertManagedSessionDurableRef` 检查每个声明的引用，并保存一份拷贝                                           | 检查很便宜。格式错误的声明会在 publish 时、靠近出错位置就失败，而不是在 journal 追加内部失败。                                                                                                                             |
| 正确性的最终把关      | 不变。由 Java store 在提交时校验资源及其闭包                                                                           | 漏掉引用的声明会让提交以拒绝告终，不会写入任何无效数据。                                                                                                                                                                   |

## 4. 设计

### 4.1 发布

接口变为 `ManagedSessionResourceStore.publish(kind, bytes, resourceId?, nestedRefs?)`。接口的文档注释写明约定：传入 `nestedRefs` 时，它必须恰好等于提交闭包会从 `bytes` 中读出的引用。资源暂存在内存期间，store 可以用它代替解析 `bytes`，也可以忽略它。

`HttpManagedSessionResourceStore.publish` 检查每个声明的引用，并把一份拷贝与暂存条目一起保存，条目变为 `{ ref, bytes, external?, nested? }`。用同一个 `resourceId` 再次发布会替换整个条目，包括其中声明的引用。

### 4.2 提交

在 `commitResources` 中，暂存分支改为 `const nested = staged.nested ?? collectNestedResourceRefs(ref, staged.bytes);`。之后的逻辑全部保持不变：

- `managed-checkpoint-history` 过滤，以及对旧版扩展的容忍逻辑；
- `requireSameRef` 和事务的资源数量上限；
- 已持久化资源的分支，它仍然会读取并解析 `managed-definition` 这类已持久化的引用容器，§4.4 保留的声明除外。

提交体不变，因此 store 看到的资源清单和字节都与以前相同。

### 4.3 模型请求的发布方

```ts
const bytes = Buffer.from(JSON.stringify(request));
if (bytes.length > HOSTED_MODEL_REQUEST_BYTES) return undefined;
return session.resources.publish(
  'hosted-model-request',
  bytes,
  undefined,
  hostedRecoveryReferences(request),
);
```

`request` 是普通的 JSON 值（`HostedModelRequest`），其中的引用字段是取自 Session 头的 durable ref。因此 `JSON.parse(JSON.stringify(request))` 具有相同的引用字段，`hostedRecoveryReferences` 对两者返回相同的列表。一个单元测试会针对发布出去的请求钉住这一相等关系（§8）。

### 4.4 终态提交

追加落地后，`releaseCommitted` 会对该事务的资源清单运行。在丢弃一个带声明引用的暂存条目之前，它保留该条目的 `{ ref, nested }`，替换之前保留的那一项。`clear()` 会与暂存 map 一起重置它。

在 `commitResources` 的已持久化资源分支中，`resourceId` 与保留项相同的引用容器会先用 `requireSameRef` 核对（与暂存分支核对暂存条目的方式相同），其子引用就是保留的引用。之后这些子引用同样经过旧版扩展的容忍逻辑和同一次遍历。其他已持久化的容器仍然读取并解析。

因此 attempt 的终态提交列出的资源清单与以前相同，提交体也不变：该资源已不在暂存中，所以两种情况下提交体都不携带它的字节。Java store 在这次提交时同样会检查该资源存在，并连同其闭包一起校验它。

## 5. 改动

| 范围                                                             | 改动                                                                                                                                            |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `ManagedSessionResourceStore`（`managed-session-storage.ts`）    | `publish` 新增可选参数 `nestedRefs`，并在文档注释中写明约定                                                                                     |
| `HttpManagedSessionResourceStore`                                | `publish` 检查并暂存声明的引用；`commitResources` 对暂存条目以及 §4.4 保留的声明使用这些引用，该声明由 `releaseCommitted` 设置、由 `clear` 重置 |
| `publishHostedModelRequest`（cli 的 `hosted-model-recovery.ts`） | 传入 `hostedRecoveryReferences(request)`                                                                                                        |
| 本地 store、快照 store、authority、Java、协议、schema            | 无                                                                                                                                              |

## 6. 失败语义

| 情形                                               | 结果                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 声明的引用与解析结果相同（发布方只会产生这种情况） | 资源清单、提交体和 store 校验都与现在相同。                                                                                                                                                                                                                                             |
| 漏声明了某个引用（发布方的 bug）                   | 该引用不在资源清单中，store 拒绝提交（400）。这次追加按任何被拒追加的方式失败，authority 锁定该 Session 的写入失败状态。                                                                                                                                                                |
| 多声明了某个引用                                   | 它会加入资源清单，并且和其他条目一样必须存在。不存在的引用会使提交失败（409，资源缺失）。                                                                                                                                                                                               |
| 声明的引用格式错误                                 | `publish` 在暂存前抛错。这一轮模型调用在请求发出前失败，与现在 publish 失败时的表现相同。                                                                                                                                                                                               |
| 请求的 JSON 深度超过 64 层                         | 现在由 Harness 端的解析在 journal 追加内部拒绝。改动后，store 按同一上限拒绝同一次提交（409 `managed_hosted_recovery_record_rejected`）。两种情况下追加都会失败，authority 都会锁定该 Session 的写入失败状态（`managed-session-authority.ts:4147`）。这一边界情况现在就存在，结果不变。 |
| 请求超过 32 MiB                                    | 不变。`publishHostedModelRequest` 返回 `undefined`，这一轮在没有恢复快照的情况下运行。                                                                                                                                                                                                  |
| 某个 store 或包装层忽略 `nestedRefs`               | 回退到解析。结果正确，只是更慢。                                                                                                                                                                                                                                                        |
| attempt 的终态提交引用了保留的请求                 | 资源清单和提交体与现在相同，且不再取回该请求。store 仍会检查该请求存在，并连同其闭包一起校验它。                                                                                                                                                                                        |
| 在该终态提交之前，另一个带声明的资源被释放         | 保留项改为指向另一个资源，所以终态提交照旧读取并解析该请求。结果正确，只是更慢。§1.2 的 hook 顺序不会产生这种情况。                                                                                                                                                                     |
| 保留项与遍历到的引用 `resourceId` 相同但内容不同   | `requireSameRef` 抛错，与暂存分支对暂存条目所做的检查相同。                                                                                                                                                                                                                             |
| 恢复时读回该请求                                   | 不变。`readHostedModelRequest` 会解析并校验存储的字节。                                                                                                                                                                                                                                 |

## 7. 兼容性与发布

- 协议、schema、资源格式和 Java 都不变。对同一个事务，store 收到的提交体与以前逐字节相同。
- 改动前后的 Harness 可以互相恢复对方写下的模型请求，因为存储的资源没有变化。
- 不加配置开关。回退路径就是当前的代码路径，所有其他资源类型继续走这条路径。

## 8. 验证计划

- Store（`http-managed-session-store.test.ts`）：
  - `publish` 拒绝格式错误的声明引用；
  - 一个字节不是 JSON（解析就会抛错）的暂存 `hosted-model-request`，带着声明引用提交。它的资源清单恰好等于该 attempt 的直接引用加上声明的引用，这说明提交使用了声明，没有解析这些字节；
  - 第一次追加释放该请求后，attempt 的 `output_committed` 事件再次提交同一请求：资源清单相同，不携带它的字节，也从未向 store 请求它。fake store 会返回那些无法解析的字节，所以只要读取并解析，这次提交就会失败。
- 发布方（`hosted-recovery.test.ts`）：对 `createHostedModelRequest` 构造的请求，传给 `publish` 的引用就是 Session 头的 `definitionRef` 与 `rootSnapshotRef`，并且等于对发布字节执行 `collectNestedResourceRefs(ref, bytes)` 的结果。结合未改动的回退路径，这保证了有无声明时资源清单相同。
- 会提交或恢复模型请求的现有测试套件：core 中的 HTTP store 测试（definition 闭包相关用例仍通过解析回退路径提交模型请求）与 hosted recovery record 测试，以及 cli 中的 hosted recovery 测试。同时运行 core 与 cli 的 typecheck。
- CI：Hosted process fault 与 failover gate。它们会针对真实的 Java store 提交模型请求，因此能端到端地发现资源清单不一致。
- 基准测试。使用 #19230 的环境并关闭 profiler，对同一版本分别不带和带本设计运行（先 #19274 之前的 `main`（`72f4dcc410`），再包含 §4.4 的版本），15/s 与 32/s 各跑 180 s 窗口。对比：
  - 从 Harness 收到投递到模型收到请求的 P95；
  - 从 `POST /events` 起算的模型首块 P95；
  - 每秒公开成功终态数；
  - prompt 队列峰值；
  - 排空时完成的 Turn 数。
- 另外在本改动上于 32/s 单独采一次分配样本，只用来确认热点栈已消失，不计入延迟结论。

本改动已在本地运行：core 的 `http-managed-session-store.test.ts`、`http-managed-session-store-history.test.ts` 与 `hosted-recovery-records.test.ts`（275 个用例）；当提交忽略声明时，新增的 store 用例会以 "record is not valid JSON." 失败。cli 的 `hosted-recovery.test.ts`（46 个用例）、`npm run typecheck`，以及对改动文件运行的 ESLint、oxlint 与 Prettier。Hosted fault 与 failover gate 以及基准测试仍待运行。

§4.4 修订已在本地运行：同样的三个 core 测试套件（275 个用例），当已持久化资源的分支忽略保留的声明时，扩展后的 store 用例会以 "record is not valid JSON." 失败；core 的 typecheck；以及对改动文件运行的 ESLint 与 Prettier。本次修订没有改动 cli 代码，cli 测试套件留给 CI。

## 9. 验收标准

- 在本改动上以 32/s 运行时，分配 profile 中 `commitResources` 下不再出现 `parseHostedRecoveryResource`。这需要 §4.4：只有 #19274 时，终态提交仍会在已持久化资源的分支中读取并解析该请求。
- 关闭 profiler、使用同一版本对照时，15/s 与 32/s 下从投递到模型收到请求的 P95 以及模型首块 P95 都不上升，32/s 下每秒公开成功终态数不下降。两档下所有提交的 Turn 都在排空时完成。
- 提交的资源清单不变：上述 store 测试通过，Hosted fault 与 failover gate 也通过。

## 10. 风险、待定问题与后续

- **对声明的信任。** 未来的发布方可能传入与字节不一致的引用。漏掉的引用会让提交在 store 端以拒绝告终。多出的引用要么把一个已存在的资源加入清单，要么使提交失败。接口约定和发布方的相等性测试覆盖了本改动新增的唯一一个发布方。§4.4 的保留项只把同一份声明复用于同一资源的第二次提交，不用于其他资源。
- **同一路径上的 `managed-definition` 读取。** 闭包遍历在每一轮模型调用中仍会通过 HTTP 从 store 取回 Session 的 `managed-definition`（一个已持久化的引用容器）并解析它（`http-managed-session-store.ts:1049-1056`），attempt 的两次提交各一次。这是从代码中观察到的；profile 没有把它归到这里，因为异步读取的开销出现在 Undici 下，而不在 `commitResources` 下。决定之前先在基准测试中统计每轮模型调用的 `GET /resources/` 次数。为已持久化、已校验摘要的资源记住其引用，应另作一项。
- **下一个热点。** 32/s 下 Undici 的 `Pool` 与 `PoolBase` 合计约占 11% 的自耗时，需要单独排查。本改动合入后重新 profile，再选定 C2。
