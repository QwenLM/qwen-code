# Managed Harness 文本增量合并提交

[English](2026-12-06-managed-harness-text-delta-coalescing.md) | [简体中文](2026-12-06-managed-harness-text-delta-coalescing.zh-CN.md)

状态：已按本设计实现，2026-12-06；后期窗口（§4.4）于 2026-12-22 为 #21907 新增。现状描述对应本改动之前的 `main`（`4a8f0abbf8`）。§8 的压测已运行，结果记录在 #19232。本文对应 #19232 中 C 项的文本增量部分，并替换 [Hosted Turn 故障接管](2026-09-30-hosted-turn-failover-e2e.zh-CN.md)中的一项决策：“每个模型 chunk 立即提交”。

## 1. 问题与现状

### 1.1 每个模型文本块一次 journal 事务

Hosted Turn 流式输出答案时，模型循环对每个 content 事件都会等待 `textDeltas.delta(text)`（`hosted-harness-model.ts:1441` 与 `:1542`）。`HostedTextDeltaStream.delta` 立即把这段文本提交为一条 `message.delta` 事件。每次提交都是一个独立的 journal 事务：校验、摘要、JSON 与 base64 编码、一次到 Java store 的 HTTP 请求，以及 MySQL 中的若干行。没有任何环节合并文本块，只会在 3 KiB 处拆分。

因此，一个 Turn 的开销随 provider 发来的块数增长。在 [Session authority 内存](2026-12-02-managed-session-authority-memory.zh-CN.md)测量的 delta 密集型 Session 中，1,021 条事件里有 990 条是 `message.delta`，平均每个 Turn 约 165 条。

### 1.2 开销估算

微基准把网络换成进程内 fake，测得一次 32 字节 append 的 CPU 在 `main` 上为 242.5 µs，加上 #19305 后为 208.3 µs。对一个 30 s 的流：

| provider 块速率 | 当前 append 次数 | 当前 CPU | 本设计 append 次数 | 本设计 CPU |
| --------------- | ---------------: | -------: | -----------------: | ---------: |
| 3/s             |               90 |    22 ms |                 90 |      22 ms |
| 20/s            |              600 |   146 ms |             约 150 |      36 ms |
| 50/s            |            1,500 |   364 ms |             约 150 |      36 ms |

CPU 按每次 append 242.5 µs 计算。对 §4.1 的定时器模拟中，三种速率在 6 s 内分别提交 18、31、31 次。这些是估算，不是压测结果，也不含真实的 HTTP 开销和垃圾回收。作为参照，#19232 的基准中一个完整的 Turn 约占用 50 ms 事件循环时间。它的模拟流看起来只发送很少的块，所以该基准体现不出这项开销。

### 1.3 立即提交保护的是什么

- **已发布的文本是持久的。** 客户端只有在助手文本进入 journal 之后才能看到它：事件流和 ingest 推送读取的都是已提交的事件。尚未提交的文本没有展示给任何人。
- **最终消息不会重复这些文本。** 一条消息只要有任何已提交的 delta，它的 `message.committed` 记录在投影时就不带文本（`hasMessageDeltaBefore`，`observation-routes.ts`）。如果流的最后一段始终没有提交，跟随该流的客户端就永远看不到它。这是引入缓冲的主要风险。
- **接管不需要最后一块。** 接替的 Harness 会撤回已死 attempt 的 delta，并重新发起模型请求。旧进程收到但未提交的文本本来就会被丢弃。

ingest 推送本来就在对客户端可见的内容做批处理：它每 250 ms 发送一次已提交的事件（`DEFAULT_INTERVAL_MS`，`event-ingest.ts`）。Harness 的 SSE 路由也以同样的间隔轮询。

## 2. 目标与范围

### 目标

- 每条模型消息的首段文本立即提交，与现在相同。
- 此后无论到达多少块，一个流在前两秒最多约每 200 ms 提交一次，之后最多约每 500 ms 提交一次，除非提前攒满 3 KiB。
- 比这更慢的流仍然每块立即提交，与现在相同。
- Harness 收到的每个字符都按顺序提交，且早于所属消息的记录；流失败或被取消时，早于模型 attempt 结束。

### 非目标

- ingest 推送的 250 ms 间隔（§9）。
- 单次 append 的开销（#19305 及后续 C 项）。
- 配置开关。目前没有部署需要不同的窗口。
- 带有 `Stop` 或 `MessageDisplay` hook 的 Session。它们不流式发布 delta。
- 对 journal 格式、store 协议、Java 或公开 API 的任何改动。

## 3. 决策

| 决策             | 选择                                                   | 理由                                                                                                                                                  |
| ---------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 何时提交         | 距上次提交已过窗口，且没有更早的提交在进行时，立即提交 | 普通缓冲会延迟慢速流的每一块。按这条规则，只有块的到达快于窗口、或快于 store 的提交速度时，文本才会延迟。                                             |
| “首块”的含义     | 每条模型消息的首段文本，而不只是 Turn 的首段           | 每个工具轮次都会开始一条新消息，重试的答案也会重新开始。它们的首段文本正是用户在等的内容。                                                            |
| 窗口             | 200 ms，常量                                           | 小于推送的 250 ms 间隔，所以屏幕更新的节奏大致不变。100 ms 只能把 20 块/s 的流的提交次数减半。两秒后放宽到 500 ms（§4.4）。                           |
| 模型循环何时等待 | 只在消息的首段文本和缓冲已满时等待                     | 较早的草案在窗口已过时也会等待。在单次提交 500 ms 的模拟中，每次提交返回时窗口都已经过去，于是每一块又变成单独提交，而且恰好发生在 store 变慢的时候。 |
| 大小上限         | 沿用现有的 3 KiB                                       | 缓冲满时不等窗口直接提交，模型循环会等待这次提交。这限制了内存中保留的文本量。                                                                        |
| 谁来提交静默尾部 | 定时器                                                 | 模型可能长时间不再发送文本，例如正在生成工具参数。如果等下一个事件，文本就会被隐藏同样长的时间。                                                      |
| 消息结束         | `takeMessageId` 先提交缓冲，再返回 ID                  | 写入消息记录的两处代码都必须调用它才能拿到 ID，因此记录不可能先于文本写入。                                                                           |
| 失败与取消       | 提交缓冲，而不是丢弃                                   | 保持现有规则：所有收到的文本都会发布，而且只需要一个方法而不是两个。代价最多是多排空一次缓冲，而那里本来就要写 attempt 记录。                         |
| 撤回             | 丢弃缓冲                                               | 这些文本从未发布，没有需要撤回的内容。                                                                                                                |

## 4. 设计

### 4.1 `HostedTextDeltaStream` 中的缓冲

```ts
const DELTA_WINDOW_MS = 200;

private pending = '';
private nextCommitAt = 0;
private timer: NodeJS.Timeout | undefined;
private committing: Promise<void> = Promise.resolve();
private failed = false;

async delta(text: string): Promise<void> {
  if (!text) return;
  this.messageId ??= randomUUID();
  this.pending += text;
  if (
    this.failed ||
    this.firstSequence === undefined ||
    Buffer.byteLength(this.pending, 'utf8') >= DELTA_MAX_BYTES
  )
    return this.flush();
  // Not awaited: text that arrives during a slow commit joins the next one.
  this.timer ??= setTimeout(
    () =>
      void this.flush().catch(() => {
        this.failed = true;
      }),
    Math.max(0, this.nextCommitAt - performance.now()),
  );
}

flush(): Promise<void> {
  clearTimeout(this.timer);
  this.timer = undefined;
  this.committing = this.committing.then(async () => {
    const text = this.pending;
    if (!text) return;
    this.pending = '';
    this.nextCommitAt = performance.now() + DELTA_WINDOW_MS;
    await this.commitText(text); // today's 3 KiB split loop
  });
  return this.committing;
}
```

- **首段文本。** 在消息有已提交的 delta 之前，`firstSequence` 一直未设置；消息被取走、撤回或绑定时，它本来就会被清空。不需要新的状态来标记首块。
- **顺序。** 所有提交都经过同一条 promise 链。提交期间到达的文本进入下一次提交，所以 store 变慢时，提交次数更少、每次更大。
- **背压。** 缓冲达到 3 KiB 时，`delta` 会等待提交，所以跟不上的 store 仍会减慢对模型流的读取。
- **失败。** 一次提交失败后，promise 链保持 rejected。定时器提交失败后，下一次 `delta` 直接进入 `flush()` 并抛出原始错误。
- **时钟。** `performance.now()` 是单调的，系统时间变化不会让文本滞留。

### 4.2 结束一条消息

- `takeMessageId()` 改为异步。它先等待 `flush()`，再像现在一样返回 ID 并清空状态。它的两个调用方，即 `turn.ts` 与 `takeover-routes.ts` 中的 `commit` 闭包，本来就在异步函数中。
- `retract()` 清除定时器和缓冲，等待 `committing`，然后像现在一样把撤回写入 journal。
- `bindMessageId()` 不变。它在 `firstSequence` 已设置时拒绝重新绑定，这个检查同样覆盖缓冲中的文本，因为只有首次提交之后才会缓冲文本。

### 4.3 结束一个流

`HostedHarnessTextDeltas` 新增 `flush()`。模型循环在结束模型 attempt 的 `finally` 块中、`completeAttempt` 之前调用它：

```ts
} finally {
  // takeMessageId reports a failed commit; do not hide the stream's own error.
  await textDeltas?.flush().catch(() => undefined);
  if (!finalOutputHandled) await completeAttempt?.(finished, usage);
}
```

这覆盖了成功、模型错误和取消。最后一段文本在 journal 中仍位于 attempt 的终态记录之前，与现在相同，也没有定时器会比流活得更久。如果最后一次提交失败，`takeMessageId` 会抛出同一个错误，Turn 会失败，而不是丢失文本。

被截断的答案在新请求中续写时，消息及其缓冲直接延续。该请求不会绑定新的消息 ID。

### 4.4 后期窗口

启用[临时 delta](2026-12-11-managed-ephemeral-text-deltas.zh-CN.md) 后，私有 journal 不再随流增长，但每个窗口仍会唤醒一次事件 ingest 请求。每次请求对应一个数据库事务、一行公开事件和约 12 条 SQL。在 `05244949fd` 上的本地 profile 中，短 Turn 有 17 次 COMMIT，10 s 的流有 71 次，30 s 的流有 181 次。这项开销取决于流式时长，与 provider 的块频率和答案大小无关。

因此，文本流式输出满两秒后，窗口从 200 ms 放宽到 500 ms。在同一 profile 中，10 s 的流降到 47 次 COMMIT，30 s 的流降到 96 次：

```ts
if (isFirstOfKind) this.startedAt = performance.now();

const now = performance.now();
this.nextCommitAt =
  now +
  (now - this.startedAt < DELTA_LATE_AFTER_MS
    ? DELTA_WINDOW_MS
    : DELTA_LATE_WINDOW_MS);
```

- **从每条消息的首段文本开始计时。** 新的工具轮次或重试的答案各有自己的两秒。
- **思考内容和可见文本在每条消息中各计时一次。** 所以长时间思考之后的答案仍从短窗口开始。
- **其他行为不变。** 首段文本、缓冲已满和消息结束时仍立即提交。
- **没有采用固定 500 ms 窗口。** 它节省得略多，但会拖慢读者正在等待的最初几秒，也会拖慢短答案，而短答案几乎省不下开销。

## 5. 改动

| 范围                                                    | 改动                                                                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `hosted-text-deltas.ts`                                 | 缓冲、窗口、定时器与 `flush()`；`takeMessageId()` 改为异步；`retract()` 丢弃缓冲 |
| `hosted-harness-model.ts`                               | 接口新增 `flush()`，并在 attempt 结束前调用一次                                  |
| `hosted-harness-session/turn.ts`、`takeover-routes.ts`  | 等待 `takeMessageId()`                                                           |
| `2026-09-30-hosted-turn-failover-e2e.md` 与 `.zh-CN.md` | 把“每个模型 chunk 立即提交”一句指向本设计                                        |
| Core、Java、协议、schema、公开 API                      | 无                                                                               |

## 6. 失败语义

| 情况                                   | 结果                                                                                                                                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 流正常结束                             | 缓冲先于 attempt 的终态记录和消息记录提交。                                                                                                                                                      |
| 模型失败，或 Turn 被取消               | 先提交缓冲，再像现在一样结束 attempt。如果这次提交失败，报告的仍是原始错误。                                                                                                                     |
| attempt 重新开始，或模型回退           | 丢弃缓冲。已提交的 delta 像现在一样撤回。新答案的首段文本立即提交。                                                                                                                              |
| 定时器提交失败                         | 下一次 `delta`、撤回或 `takeMessageId` 抛出同一个错误，Turn 失败。现在模型循环会立刻看到错误；按本设计，它在下一段文本到达时或消息结束时看到。                                                   |
| store 变慢                             | 提交期间到达的块并入下一次提交。达到 3 KiB 时，`delta` 等待 store。                                                                                                                              |
| Harness 进程死亡                       | 未提交的文本丢失：通常最多是一个窗口（200 ms 或 500 ms）内的文本。store 变慢时，可能是进行中的那次提交加上一个满的缓冲，总共几 KiB。没有客户端见过这些文本，而且接管会丢弃旧前缀并重新请求模型。 |
| 缓冲中有文本时 Harness 失去 activation | journal 拒绝这次提交，与拒绝任何已被 fence 的 owner 的提交相同。                                                                                                                                 |

## 7. 兼容性与上线

- `message.delta` 事件的格式不变，所以新旧 Harness 版本可以互相读取 journal。
- 公开的 `item.output_text.delta` 事件会变少、变长，拼接后的文本不变。API 没有承诺每个 provider 块对应一个事件：超过 3 KiB 的文本现在就会被拆分。
- 首段文本到达客户端的速度与现在相同。后续文本最多可能晚 200 ms 到达，流式输出满两秒后最多可能晚 500 ms；如果单次 store 提交耗时更长，则会更晚。
- 回滚方式是 revert，不需要迁移数据。

## 8. 验证计划与验收标准

单元测试，与时间有关的用例使用 fake timers：

- 首块在 `delta` resolve 之前已提交。窗口内的块在窗口结束时一起提交，不需要另一个模型事件。
- 到达间隔大于窗口的块各自立即提交。
- 一条消息流式输出满两秒后窗口放宽。下一条消息，以及长时间思考之后的答案，都重新从短窗口开始。
- 一次提交被挂起期间，后续的块会攒在一起，在它之后一并提交。
- 达到 3 KiB 的缓冲在窗口结束之前提交，且 `delta` 会等待它。现有的拆分与代理对用例仍然通过。
- `takeMessageId` 先提交缓冲。`retract` 丢弃缓冲，只撤回已提交的 delta。下一条消息的首块再次立即提交。
- 定时器提交失败后，下一次 `delta` 与 `takeMessageId` 都抛出原始错误，且没有未处理的 rejection。
- 模型循环：流成功或失败时，缓冲都在 attempt 结束之前提交，失败的流仍报告自己的错误。取消经由同一个 `finally` 块退出。
- 去掉 `takeMessageId` 中的 `flush()` 必须使某个测试失败。

现有 gate：Hosted session、recovery 与 takeover 测试集；延迟基线，它要求两块的前导文本产生两个有序的帧；以及续写故障接管 E2E，它在首个已发布的块之后杀死 Harness。

压测使用 #19230 的环境，模拟模型每秒发送 20 块，新旧版本在同一台主机上交替运行：

- 流式输出的前两秒每秒最多 5 次 delta 事务，之后每秒最多 2 次，另加每条消息 2 次。
- 在两个版本都能稳定承受、实际提交与完成速率一致的最高目标速率下，从 `POST /events` 到首段文本提交的 P95 不上升。高于该速率时，新版本在窗口内完成的 Turn 不少于旧版本。
- 每个完成的 Turn 所用的 Harness CPU 下降。
- 每个 Turn 都完成，且其 delta 拼接后等于最终消息文本。

延迟这一条于 2026-12-09 取代原来 15/s 的门槛。每秒 20 块输出下，旧版本在目标 1 到 2 Turn/s 之间开始积压，目标 15/s 时窗口内一个 Turn 也没有完成，两个版本无法在匹配的 15/s 下比较。

## 9. 风险、待定问题与后续

- **丢失尾部。** 这是最重要的失败情形，因为最终消息不会重复这些文本。§4.2 让消息 ID 在文本提交之前不可用，§8 直接测试这一点。
- **模拟的真实性。** 收益取决于真实 provider 发送多少块。应先用每秒 20 块的模拟模型测量当前版本，以检验 §1.2 的估算。
- **首段文本仍要等推送。** 立即提交的内容要到推送的下一个 250 ms 周期才可见，平均约晚 125 ms。在消息的首个 delta 提交时唤醒推送，可以去掉这段等待。这是对 event ingest 的另一项改动。
