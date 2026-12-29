# SSE 相邻文本 Delta 短窗合批

[English](2026-12-17-sse-delta-coalescing.md) | [简体中文](2026-12-17-sse-delta-coalescing.zh-CN.md)

**状态：** 已实现
**日期：** 2026-12-17
**范围：** `packages/cli/src/serve/routes/sse-delta-coalescer.ts`、`sse-events.ts`、`sse-events-multiplex.ts`

## 1. 背景与动机

单会话 SSE（`GET /session/:id/events`）与多路复用 SSE（`GET /events/multiplex`）都会把 `EventBus` 事件编码为 JSON SSE 帧（`id: ...\nevent: ...\ndata: ...\n\n`）写出。在模型高速输出 token 或断线追赶回放时，每一条仅包含几字节文本的 `agent_message_chunk` 或 `agent_thought_chunk` 都要附带约 220–260 字节的 JSON 信封开销，从而放大：

- 服务端的 `JSON.stringify` 与 `res.write` 写帧频次；
- HTTP 分块传输封装与网络传输字节量；
- Web Shell 及各类 SDK 客户端的 `EventSource` 解析、状态归约与 React 渲染提交频率。

尽管 ACP 子进程侧的 `StreamDeltaCoalescer`（`packages/cli/src/acp-integration/session/emitters/stream-delta-coalescer.ts`）已经对 ACP 路径做了微批合并，但 daemon SSE 出口还同时承接直接 `EventBus` 发布者、托管/虚拟子代理流、回放追赶与多会话复用流。在 SSE 路由出口增加短窗合批层，可以在不改动 `EventBus` 环形缓冲、不改动回放游标、不引入新线协议的前提下，为全部 SSE 订阅者统一削减写帧压力。

由于 ACP 侧已按 24 ms / 4 KiB 节奏合批，若 SSE 出口对每一批空闲到达的帧都再固定暂存 12 ms，会在该路径引入额外延迟而无降帧收益。因此出口合批器采用**空闲态 `0 ms` 瞬发合批 + 活跃流 `windowMs`（默认 `12 ms`）短窗合批**：当流处于空闲态（首帧或距上次 delta 落定 `>= windowMs`）时，挂起 `0 ms` 宏任务定时器——同一 tick 内的 `EventBus` 突发仍会在微任务阶段合并成单帧后立刻发出，而 ACP 24 ms 节奏的预合批帧几乎以 `~0 ms` 额外延迟透传；当后续帧在 `< windowMs` 内连续到达（高频节奏流或刚经历 `drain` 背压）时，自动进入 `windowMs` 合批短窗。运维仍可通过 `QWEN_SERVE_SSE_COALESCE_MS` 调节窗口或设为 `0` 即时关闭。

### 非目标

- 不新增 SSE 事件类型，也不破坏既有 `BridgeEvent` 线协议契约；合并帧仅在既有信封上附加可选的 `_meta.firstEventId` 与 `_meta.coalescedCount` 来源字段。
- 不原地修改 `EventBus` 持有或在多订阅者间共享的 `BridgeEvent` 对象。
- 不新增面向用户的设置面板或 HTTP 查询参数；运行时调优仅通过运维环境变量 `QWEN_SERVE_SSE_COALESCE_MS` 提供回退与调节逃生口。

## 2. 合并不变式

合批能力封装在独立模块 `packages/cli/src/serve/routes/sse-delta-coalescer.ts` 中，并以轻量方式接入 `sse-events.ts` 与 `sse-events-multiplex.ts`。

### 可合并准入条件

一条 `BridgeEvent` 仅在满足以下**全部**条件时才允许进入合批：

1. `event.type === 'session_update'`；若存在 `event.id` 则必须为有限数值；若存在 `event._meta` 则必须为普通对象，且其中可选的 `serverTimestamp` 若存在也必须为有限数值。
2. `event.data` 为普通对象，包含普通对象 `update`，且 `update.sessionUpdate` 为 `'agent_message_chunk'` 或 `'agent_thought_chunk'`。
3. `update.content` 为普通对象，满足 `content.type === 'text'`、`typeof content.text === 'string'` 且 `content.text.length > 0`（空文本哨兵/纯元数据帧绝不缓冲）。
4. 若存在 `update._meta`，其必须为普通对象且**仅包含白名单归属键**：`parentToolCallId`、`subagentType`、`agent`、`backgroundTurn`、`timestamp`。
   - 采用白名单（fail-closed）策略，确保承载在 `agent_message_chunk._meta` 上的离散事件或累计指标帧——如 `usage`、`timing`、`durationMs`、`apiErrors`、`apiRetries`、`stopHookLoop`、`goalState`、`goalStatus`、`qwenDiscreteMessage`、`source`（`stop_hook_notice`、`background_task_completed`、`background_notification_turn_started`、`slash_command`）、`promptCancelled`、`localCommandId` 以及未来新增控制字段——永远不会被延迟或误合并。

### 相邻帧等价条件

相邻两条可合并事件 `prev` 与 `next` 仅在满足以下全部条件时合并进同一批次：

- `prev.v === next.v`、`prev.promptId === next.promptId`、`prev.originatorClientId === next.originatorClientId`；
- `id` 存在性一致，且存在时严格连续递增（`(next._meta.firstEventId ?? next.id) === prev.id + 1`），确保不会跨上游空洞折叠，且 `_meta.firstEventId..id` 始终表示精确连续区间；
- 已知顶层字段之外的扩展属性满足 `isDeepStrictEqual`；
- 顶层 `_meta` 除去 `serverTimestamp`、`firstEventId` 与 `coalescedCount` 之外的所有键满足 `isDeepStrictEqual`；
- `data.sessionId` 以及 `data` 除去 `update` 之外的所有键满足 `isDeepStrictEqual`；
- `update.sessionUpdate` 以及 `update` 除去 `content` 之外的所有键（包含 `update._meta`）满足 `isDeepStrictEqual`；
- `content` 除去 `text` 之外的所有键（例如 `annotations`）满足 `isDeepStrictEqual`；
- 追加 `Buffer.byteLength(next.text, 'utf8')` 后总字节数不超过 `maxCoalescedBytes`（默认 `16 KiB`）。

### 不可变性

- 批次内仅有单条事件时直接原样发出，零额外拷贝。
- 批次包含两条及以上事件时，`buildMergedDeltaEvent` 构造全新的浅拷贝链（`event`、`data`、`update`、`content`、`_meta`）并拼接 `text = texts.join('')`，绝不修改 `EventBus` 或回放环中共享的源对象。

## 3. 零延迟刷新边界

合批器仅在短窗（默认 `12ms`）内暂存相邻纯文本增量。以下任意边界都会以 `0ms` 立即刷出已有待发批次，并保证边界帧严格在刷出批次落定之后发送：

- 任意非文本增量事件（`tool_call`、`tool_call_update`、`permission_request`、`replay_complete`、`turn_complete`、`turn_error`、`session_closed`、`session_died`、`client_evicted` 等）。
- 任何携带非白名单 `update._meta` 的帧（如用量统计、取消通知、目标卡片、stop-hook 通知、离散消息）或空文本帧。
- 任意不兼容的相邻文本增量（例如 `agent_thought_chunk` 与 `agent_message_chunk` 切换，或 `sessionId`、`promptId`、`originatorClientId`、`parentToolCallId`、内容注解发生变化）。
- 达到载荷字节上限：单条文本已 `>= maxCoalescedBytes` 时先刷出前序批次再立即直发；追加后累计字节 `>= maxCoalescedBytes` 时立即刷出。
- 迭代器自然结束（`next.done`）或迭代器抛错（`catch (err)` 写出 `stream_error` 之前），前提是响应仍可写且未被中止。

## 4. `Last-Event-ID`、时间戳与遥测语义

- **`Last-Event-ID` 单调连续性：** 合并帧的 `id` 恒取批次内最大序号 `max(id_1, ..., id_k)`（即最后一条被折叠事件的 ID）。客户端携 `Last-Event-ID: id_k` 断线重连后从 `id_k + 1` 续传，文本不丢不重。
- **线上传输 `_meta.serverTimestamp`：** 合并帧携带 `latestServerTimestamp = max(ts_1, ..., ts_k)`，与 `id = maxId` 保持口径一致。
- **合批区间来源（`_meta.firstEventId` 与 `_meta.coalescedCount`）：** 当 2 条及以上源增量被折叠为单帧时，`_meta.coalescedCount` 记录被折叠的源事件总数（`>= 2`）；存在数值 ID 时，`_meta.firstEventId` 记录首批首条源事件 ID，保证 `_meta.firstEventId..id` 为长度为 `_meta.coalescedCount` 的精确连续区间。未合批的单帧省略这两个字段。严格客户端据此即可校验序号连续性，并用 `_meta.coalescedCount ?? 1` 求和与 `replay_complete.replayedCount` 对账。
- **实时延迟遥测准确性：** `emit(event, meta)` 同时传递 `SseCoalescerEmitMeta`（`{ earliestServerTimestamp }`）。`sse-events.ts` 使用 `meta.earliestServerTimestamp ?? event._meta?.serverTimestamp` 计算 `maxLivePublishToWriteSettledMs`，确保最坏发布-到-写落定延迟如实包含合批等待耗时，而不会被批次尾条事件的新时间戳掩盖。
- **逐条 `update._meta.timestamp`：** 两个其余字段相容的增量允许携带不同的逐条 `update._meta.timestamp`（如虚拟子代理转录消息）；该时间戳不参与相容性比较，合并帧保留基础事件的 `update._meta`。
- **回放切实时边界：** 由于 `replay_complete` 是非增量边界事件，所有历史回放 delta 必然在 `liveTimingEnabled === false` 时刷出落定；仅当 `replay_complete` 写落定后 `liveTimingEnabled` 才翻转为 `true`，避免历史回放时间戳污染实时延迟指标。
- **`eventFramesWriteSettled` 与 `lastEventIdWritten`：** 仅在 `writeWithBackpressure` 返回 `'settled'` 后递增/更新，严格对应实际落盘到 socket 的线帧数量与最后确认写出的事件 ID。

## 5. 串行写链、背压传递、多路复用隔离与异常收尾

### 单飞严格串行状态机

`createSseDeltaCoalescer` 内部的全部写路径——调用方 `push()`、调用方 `flush()` 以及定时器触发的后台刷新——均统一通过同一条严格 FIFO Promise 链（`opChain`）执行：

- **零并发写帧与严格保序：** 任意时刻最多只有一个 `options.emit()` 在飞。当定时器触发的写帧因 socket `drain` 发生背压而阻塞时，后续 `push()`（无论边界事件还是新 delta）与 `flush()` 都会在 `opChain` 上顺序排队；非增量边界绝不可能抢在延迟 delta 之前写出，同时 `takePending()` 在串行临界区内同步清理 `timer` 与 `pending`，彻底消除重复写同一批次的竞态。
- **背压真实回传上游：** 后台定时器写帧处于 `drain` 挂起态时，下一次 `push()` 会等待 `opChain` 完成，而不再继续接收新 delta 并在内存中无界堆积 Promise。背压因此准确反压至 `for await` 循环与 `EventBus` 有界队列（`maxQueued` / `maxQueuedBytes`），完整保留 `slow_client_warning` 与 `client_evicted` 保护机制。
- **背压期间不提前启动新窗口：** 当遇到不兼容 delta 或超字节切批时，`push()` 会先等待前一批次写出落定，再为新 delta 启动计时窗口。

### 错误处理与零未捕获 Rejection 保障

- `opChain` 内部链接始终吞掉 rejection（`run.then(() => undefined, () => undefined)`），同时将原始 Promise 返回给前景调用方（`push`/`flush`）。
- 后台定时器刷新在 `opChain` 内部捕获异常：将状态置为 `closed = true`，锁存 `deferredError`（若尚未 `dispose`，会在下一次前景 `push()`/`flush()` 抛给调用方一次），并在防御性 `try/catch` 内回调 `onBackgroundError` / `onBackgroundClosed`，保证任何错误路径都不会产生 `unhandledRejection`。
- 在 `sse-events.ts` 中：
  - `onBackgroundClosed` 调用 `cleanup()`（同步销毁合批器并中止迭代器）。`next.done` 分支检查 `!abort.signal.aborted` 以及 `flushOutcome === 'closed'`，避免已关闭/已中止连接被误记为 `source_complete`。
  - `onBackgroundError` 在调用 `cleanup()` 前确保 `closeReason` 准确归因（若尚未设置，响应已关闭/销毁时归为 `socket_error`，否则归为 `iterator_error`）。
  - `onSubscriberDiagnostic`（`event_bus_evicted`）与 `cleanup()` 均在关闭 socket 前同步销毁合批器，清除全部定时器（定时器亦标记 `.unref()` 避免拖住进程退出）。

### 多路复用隔离与 `DELETE` 退订语义

- `/events/multiplex` 为每个订阅创建独立的 `SseDeltaCoalescer` 实例，彻底杜绝跨会话合批串台。
- 同连接上的多路订阅共享物理流的 `writeChain`，保证底层 socket 写帧始终单飞串行。
- 当客户端调用 `DELETE /events/multiplex/:streamId/subscriptions/:subscriptionId` 退订某会话时：
  1. `sub.abort.abort()` 同步触发 `coalescer.dispose()`，立即取消定时器并丢弃未刷出的 `pending` 文本，不向已退订会话补发幽灵帧。
  2. `stream.write(frame, countEventFrame, subAbort.signal)` 将 `subAbort.signal` 透传至 `doWrite`。即便该订阅的定时器此前已把合批帧排进物理流 `writeChain`（正等待另一会话的 `drain` 背压释放），轮到它写出前 `doWrite` 会检查 `signal?.aborted` 并直接返回 `'closed'` 跳过写出，彻底消除背压下的幽灵帧竞态，且不影响同连接上的其他活跃订阅。
  3. 订阅 `emit` 中发生物理写异常（而非单订阅本地 abort）时会触发 `stream.cleanup('socket_error')`，确保故障物理流及时收尾，不会使空闲迭代器滞留。

## 6. 配置与回退策略

| 配置面        | 常量 / 键名                                                    | 默认值                    | 边界与行为                                                                                                                                         |
| ------------- | -------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 环境变量      | `QWEN_SERVE_SSE_COALESCE_MS`（经 `snapshotProcessEnv()` 读取） | `12` ms                   | `0` 禁用合批（零延迟直通）；正整数钳制在 `[1, 1000]`（`MAX_SSE_COALESCE_WINDOW_MS`）；空值、负数、非整数、`NaN`、`Infinity` 均安全回退为 `12` ms。 |
| 嵌入/测试参数 | `RegisterSseEventsRoutesDeps.sseCoalesceWindowMs`              | `undefined`（读环境变量） | `<= 0` 返回 `0`；非有限值（`NaN`、`±Infinity`）回退 `12` ms；正有限值向下取整并钳制到 `[0, 1000]`。                                                |
| 嵌入/测试参数 | `RegisterSseEventsRoutesDeps.sseCoalesceMaxBytes`              | `16384`（16 KiB）         | 正有限值（`>= 1`）向下取整，否则回退 `16 KiB`。                                                                                                    |

配置 `QWEN_SERVE_SSE_COALESCE_MS=0` 即可零代码改造即时回退到逐事件直通模式，且不分配任何定时器。

## 7. 验证与压测实测数据

### 真实 HTTP 压测（基于本分支最新构建 `packages/cli/dist`，`GET /session/:id/events`）

| 压测场景                                                    | `windowMs`      | 源事件数 | 线帧数   | 降帧率         | 线字节数 / 结果              | 末帧 `Last-Event-ID` |
| ----------------------------------------------------------- | --------------- | -------- | -------- | -------------- | ---------------------------- | -------------------- |
| 1,000 token 突发（`maxQueued=2048`）                        | `0`（直通基线） | 1,000    | 1,000    | 0.0%           | 248,799 B（0.0%）            | `1000`               |
| 1,000 token 突发（`maxQueued=2048`）                        | `12`（默认）    | 1,000    | 1        | 99.9%          | 2,262 B（-99.1%）            | `1000`               |
| 200 token 节奏流（2 ms 间隔）                               | `0`（直通基线） | 200      | 200      | 0.0%           | 50,089 B（0.0%）             | `200`                |
| 200 token 节奏流（2 ms 间隔）                               | `12`（默认）    | 200      | 34       | 83.0%          | 9,265 B（-81.5%）            | `200`                |
| ACP `StreamDeltaCoalescer`（60 tokens @ 5 ms，24 ms/4 KiB） | `0` vs `12`     | 13 批    | 13 vs 13 | 0.0%（零暂存） | 首帧 `0.75 vs 1.4 ms`        | 文本逐字节一致       |
| 慢写队列压力（`maxQueued=16`，48 @ 1 ms）                   | `0` vs `12`     | 48       | 3 vs 4   | —（基线驱逐）  | `client_evicted` vs `0 驱逐` | `3` vs `48`          |

所有压测均已校验还原文本字节级完全一致、末帧 `Last-Event-ID` 严格单调无缺失。

### 自动化测试覆盖

- `packages/cli/src/serve/routes/sse-delta-coalescer.test.ts`：环境变量与参数覆盖钳制（`0`、`-5`、`NaN`、`Infinity`、`1001`、`9999999`、400 位整数溢出）、1,000 token 突发降帧（`>= 70%`）、`Last-Event-ID` 与 `earliestServerTimestamp` 元信息、0 ms 边界刷新、`deepFreeze` 不可变性、白名单与离散 `_meta` 拒绝矩阵、UTF-8 字节上限、`windowMs=0` 直通、`dispose()` 定时器清理、慢写 `drain` 背压与并发边界保序、背压回传防无界堆积、切批遇背压不提前启动窗口、并发未 await 的 `push`/`flush` 单飞保序、以及后台/同步/回调异常下零 `unhandledRejection`。
- `packages/cli/src/serve/routes/sse-delta-coalescer.metadata.test.ts`：逐条不同 `update._meta.timestamp` 合并并保留基础元数据，以及空闲态 `0 ms` 瞬发与活跃流 `windowMs` 切换。
- `packages/cli/src/serve/routes/sse-events-coalescing.test.ts`：真实 HTTP `GET /session/:id/events` 突发合批 + 边界刷新 + `Last-Event-ID` 断点续传、`replay_complete` 切换与 `maxLivePublishToWriteSettledMs` 精确性、后台定时写失败 `closeReason: 'socket_error'` 归因、`/events/multiplex` 跨会话隔离、`DELETE` 退订丢弃未发缓冲及背压 `writeChain` 幽灵帧拦截、以及双会话共享物理流背压串行化与连接占用清理。
- `packages/cli/src/serve/routes/sse-events-coalescing.edge.test.ts`：非 socket 后台 `formatSseFrame` 异常的 `closeReason: 'iterator_error'` 归因（M11）、多路 `DELETE` 退订同步 `clearTimeout` 校验（M13）、预合批 24ms ACP 节奏零额外延迟送达（F1）、以及 `maxQueued=16` 慢 `drain` 背压下 `client_evicted`（`queue_overflow`）防驱逐 A/B 实测（`windowMs=0` vs `12`）。
- 既有回归测试：`sse-events-multiplex.test.ts`、`process-env-guard.test.ts`、`server.sse-stream.test.ts`、`server.sse-admission.test.ts` 与 `scripts/ts-file-size-ratchet.mjs`。
