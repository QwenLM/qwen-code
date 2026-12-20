# 模型流式输出的逐流计时器

[English](2026-12-14-per-stream-timers.md) | [简体中文](2026-12-14-per-stream-timers.zh-CN.md)

- **日期：** 2026-12-14
- **组件：** `packages/core` — `stream-guards.ts`、
  `loggingContentGenerator/loggingContentGenerator.ts`
- **状态：** 已实现
- **跟踪：** #20229（模型流式路径的逐 chunk CPU 开销）

## 问题

每个流式 chunk 都要为两个几乎从不触发的计时器付出开销：

- `withStreamGuards` 让每次 `it.next()` 与一个新建的超时竞争：一个新的
  `Promise`、一个带闭包的 `setTimeout`、`unref()`、对新数组的 `Promise.race`，
  以及 chunk 到达后的 `clearTimeout`。空闲保护默认 240 s，总时长上限默认
  30 min，因此一个健康的流每个 chunk 都白白创建并取消一个计时器。
- 日志包装层的 span 空闲计时器（`resetSpanTimeout`，5 min）在每个 chunk 上清除
  并重新创建 `setTimeout`。遥测关闭时它同样会运行，因为 no-op span 是真值。

在生产 bundle 上测量（见[测量](#测量)），这两者在自身帧中每个 chunk 占
4–7 µs，其中约 2.5 µs 可以在不改变两个保护行为的前提下去掉。

## 改动前的行为

`withStreamGuards`（被 OpenAI 兼容 pipeline、Anthropic 生成器和
`llm-content-generator` 使用）维护三个保护，见
[流式空闲超时设计](2026-06-24-stream-inactivity-timeout-design.md)及该函数自身的
注释：

1. **空闲：** 等待上游时 `idleMs` 内没有 chunk。
2. **总时长：** 累计上游等待达到 `maxLifetimeMs`。消费者在 `yield` 之后花费的
   时间从不计入。
3. **进度窗口：** 在 chunk 到达时检查；不涉及计时器。

每次等待时它计算 `wait = min(idleIn, remainingMs)`，为 `wait` 设置一个计时器，
并让它与 `it.next()` 竞争。计时器胜出时按以下优先级拒绝：父 signal 已中止则为
`AbortError`；否则若 `remainingMs <= idleIn` 则为
`StreamLifetimeExceededError`；否则为 `StreamInactivityTimeoutError`。后两者先
调用 `abortRequest()`。被遗弃的 `next()` 之后的拒绝会被吞掉。每次等待的
`finally` 都会清除计时器，因此消费者持有 chunk 期间不存在计时器。

span 空闲计时器在最后一个 chunk 之后 5 分钟以 `stream.timed_out` 结束 LLM 请求
span、关闭 exchange，并记录用量历史。流完成时以及包装层的 `finally` 中会清除它。

## 目标与非目标

目标：

- 两个保护各自每个流只用一个计时器，而不是每个 chunk 一个。
- 抛出哪个错误、何时抛出、带哪些字段都不变，除了
  [行为差异](#行为差异)中说明的计时精度。

非目标：

- 修改超时数值、配置、错误类或重试处理。
- 让等待可被打断的那个逐 chunk `Promise`。去掉它需要上游及时响应
  `abortRequest()`，而原先的竞争机制并不依赖这一点。
- #20229 中跟踪的其他逐 chunk 开销。

## 提议方案

### 流保护：一个复查截止时间的计时器

等待循环及其计时统计保持不变。用以下内容替代逐次等待的计时器和竞争：

- 一个 `deadline`（`performance.now()` 时间）及拥有它的保护，每次等待时设为
  `awaitedAt + wait` 和 `remainingMs <= idleIn`，与原先代码传给 `setTimeout`
  和计时器回调的值完全相同；
- 一个回调为 `onTimer` 的计时器，在等待开始且没有已设置的计时器时为 `wait`
  设置；
- 一个 `rejectWait` 函数，仅在有等待挂起时设置。

计时器触发时先清除自身句柄，然后：

- 如果没有挂起的等待（消费者持有 chunk），什么也不做；下一次等待会设置新的
  计时器；
- 如果 `performance.now()` 早于 `deadline`（chunk 把截止时间推后了），按差值
  重新设置；
- 否则以与原先相同的优先级、相同的错误构造拒绝挂起的等待，并在原先调用
  `abortRequest()` 的地方同样先调用它。

每次等待变为：

```ts
const nextPromise = it.next();
const awaitedAt = performance.now();
const idleIn = idleMs > 0 ? idleMs : Number.POSITIVE_INFINITY;
const wait = Math.max(Math.min(idleIn, remainingMs), 0);
deadline = awaitedAt + wait;
lifetimeOwnsDeadline = remainingMs <= idleIn;
if (timer === undefined) {
  timer = setTimeout(onTimer, wait);
  timer.unref?.();
}
let result: IteratorResult<T>;
try {
  result = await new Promise<IteratorResult<T>>((resolve, reject) => {
    rejectWait = reject;
    nextPromise.then(resolve, reject);
  });
} finally {
  rejectWait = undefined;
}
```

`nextPromise.then(resolve, reject)` 已经处理了被遗弃的 `next()` 之后的拒绝，
因此不再需要单独吞掉它。外层 `finally` 在 `abortRequest()` 之前清除计时器。

为什么一个计时器就够：截止时间从不提前。两次等待之间，空闲部分
`awaitedAt + idleMs` 随 `awaitedAt` 增长。总时长部分是
`awaitedAt + maxLifetimeMs - upstreamMs`；一个耗时 `d` ms 的 chunk 让
`upstreamMs` 增加 `d`，但下一次等待至少晚 `d` ms 开始，所以它不会缩小。因此已
设置的计时器总在当前截止时间或之前触发，只可能提前，而复查会处理提前的情况。

### span 空闲计时器：每个 chunk 记一个时间戳

每个 chunk 上，`resetSpanTimeout` 记录 `lastChunkAt = performance.now()`，并且
只在没有已设置的计时器时才设置。计时器回调先检查
`performance.now() - lastChunkAt`；不足 5 分钟则按剩余时间重新设置并返回，否则
原样执行原先的回调体。完成时和包装层的 `finally` 照旧清除它。

## 行为差异

- **触发时间：** 超时在 `performance.now()` 到达截止时间时触发，而不是在 Node 的
  计时器列表从设置起到达延迟时触发。Node 的计时器时钟以整毫秒计，因此两者可能
  相差约一毫秒。提前触发会多一次重新设置。在 240 s、30 min 和 5 min 的尺度上
  无法察觉。
- **消费者时间内的计时器：** 消费者持有 chunk 时，已设置的保护计时器可能仍挂着。
  若此时触发，它什么也不做。与原先一样，不会把消费者时间算作错误。
- **回调的异步上下文：** 每个回调运行在首次设置它的那次 `next()` 调用的上下文中，
  而不是最新 chunk 的上下文。一个流由一个消费者迭代，且
  `bindAsyncGeneratorToContext` 在每次 `next()` 上进入同一个请求上下文，因此
  span 回调读取的 OpenTelemetry 上下文和 `subagentIdentityContext` 相同。
- **持有时间：** 未调用 `return()` 就被丢弃的流，会持有未 ref 的计时器及其闭包，
  直到计时器触发（最多一个空闲周期或剩余总时长）。原先这样的流不持有计时器，但
  仍持有它未关闭的请求。

## 设计决策

| 决策           | 选择                                 | 原因                                                                         |
| -------------- | ------------------------------------ | ---------------------------------------------------------------------------- |
| 计时器 API     | `setTimeout`，提前触发时重新设置     | `timeout.refresh()` 只省约 0.4 µs/chunk：它每个 chunk 仍要重新插入计时器列表 |
| 时钟           | `performance.now()`                  | 单调；总时长统计已在使用；Vitest 默认的假计时器会模拟它                      |
| 可打断的等待   | 每次等待保留一个 `Promise`           | 释放消费者不能依赖上游响应中止                                               |
| 提前触发的容差 | 无：只要 `now < deadline` 就重新设置 | 最简单；每个周期最多多一次 1 ms 的跳转                                       |
| 范围           | 两个计时器放在同一个改动中           | 模式相同；单独的 span 计时器（约 0.7 µs/chunk）低于 #20229 的单 PR 门槛      |

## 约束与风险

- **核心模块。** `stream-guards.ts` 服务三个 provider；优先级或清除计时器上的
  错误会改变它们所有的重试行为。现有流保护测试固定了优先级、被遗弃的拒绝、
  总时长上限、消费者时间统计和进度窗口，必须原样通过。
- **span 测试手动触发回调。** `loggingContentGenerator.test.ts` 中的
  `captureIdleTimeout` 通过 `setTimeout` spy 捕获 5 分钟回调，并在不推进时间的
  情况下调用它（四个测试）。有了复查后，该辅助函数还必须在触发前把 mock 的
  `performance.now()` 推过截止时间。这是唯一预期的测试改动。
- **测量噪声。** 在测试机上，这个量级的单次 profile 波动 ±50%。结果至少需要在
  空闲主机上做三组交替的 A/B 对比。

## 验证计划

1. 原样运行流保护和超时相关测试：`pipeline.test.ts`、
   `anthropicContentGenerator.test.ts`、`llm-content-generator.test.ts`、
   `llm-content-generator.compat.test.ts`、`responses-pipeline.test.ts`、
   `llm-chat.test.ts`、`model-failure-reason.test.ts`，以及只做上述辅助函数改动
   的 `loggingContentGenerator` 测试。
2. 为新机制添加测试，放在新建的同目录 `stream-guards.test.ts`，以及已经用假
   计时器驱动 span 空闲计时器的 `logging-content-generator.failure-reason.test.ts`
   中（`pipeline.test.ts` 和 `loggingContentGenerator.test.ts` 已超过测试文件
   大小限制）：
   - 一个包含许多快速 chunk 的流只创建一次 `setTimeout`；
   - 消费者持有 chunk 时触发的计时器不抛错，下一次等待仍在 `idleMs` 后超时；
   - 跨越多个空闲周期陆续到达的 chunk 会重新设置计时器而不是失败；
   - 剩余总时长少于空闲超时后，截止时间交由总时长上限负责；
   - span 在最后一个 chunk 之后 5 分钟结束，而不是第一个 chunk 之后 5 分钟。
3. 在生产 bundle 上重新测量：在空闲主机上至少做三组交替的带 profile A/B 对比，
   比较保护自身的帧和 `resetSpanTimeout`，并检查流式输出逐字节一致。
4. 核心包的类型检查、lint、格式化和文件大小 ratchet。

## 验收标准

- 上述现有测试全部通过；对现有测试的唯一改动是 span 辅助函数。
- 一个由快速 chunk 组成的流恰好创建一个保护计时器和一个 span 计时器。
- 错误、优先级、字段以及 `abortRequest()` 的调用都不变。
- 在至少三组空闲主机 A/B 对比中，保护自身的帧加上 `resetSpanTimeout` 平均每个
  chunk 至少减少 2.5 µs。

## 待决问题

无。两个计时器一起改动，见[设计决策](#设计决策)。

## 测量

无头 `qwen -p` 对接本地 mock SSE 服务器，流式输出 20,200 个文本 chunk；在未做
空白压缩的 bundle 上以 250 µs 间隔采集 CPU profile，并通过其 sourcemap 映射。
“保护自身”是 `withStreamGuards` 的包含时间减去它调用的上游迭代器。数值单位为
每 chunk µs。

本设计的原型（打补丁到 bundle 中），空闲主机上四组交替对比：

| 组  | 改动前：保护自身 + span | 提议        | 节省 |
| --- | ----------------------- | ----------- | ---- |
| 1   | 6.19 + 1.01             | 3.62 + 0.43 | 3.15 |
| 2   | 5.54 + 1.11             | 3.56 + 0.32 | 2.77 |
| 3   | 5.04 + 1.00             | 3.25 + 0.29 | 2.50 |
| 4   | 6.77 + 1.00             | 2.44 + 0.25 | 5.08 |

第 4 组末尾与另一个进程重叠，可能偏高；去掉它平均节省 2.8 µs。计时器内部
（`setTimeout`、`clearTimeout`、计时器列表插入、`toggleTimerRef`）从 1.3–2.3
降到约 0。八次运行的流式输出逐字节一致。

实际实现分别从 main `c4052637ae`（A）和本改动（B）构建，在空闲主机上做了八组
交替对比：保护自身的帧加上 `resetSpanTimeout` 每 chunk 节省 1.02–3.55 µs，
平均 2.50（标准误 0.31），中位数 2.53。这约占每 chunk 采样 CPU 的 3%，刚好达到
验收门槛。计时器内部在每一组中都从 1.3–2.2 降到 0。B 的采样总量在八组中有五组
更低，这在主机噪声范围内，因此不声称整体运行有节省。十六次运行的流式输出逐字节
一致。

作为参照，完全去掉逐 chunk 计时器和竞争（不可行的改动）在三组对比中让保护节省
2.8 µs、span 计时器节省 1.1 µs；单独使用 `timeout.refresh()` 约节省 0.4 µs。
