# 会话 Recency 异步读取与快照缓存

[English](session-recency-async-cache.md) | [简体中文](session-recency-async-cache.zh-CN.md)

## 状态

本文对应 Daemon 0.29.9 性能切片 S1 的实现。验证章节按最终变更集的实测结果更新。

## 问题与现状

`sortBy=recencyAt` 会通过 `SessionService.getSessionRecencyAt()` 解析每个匹配会话。现有 sidecar 命中路径是同步的：no-follow open、描述符 stat、描述符 read、JSON parse 和 close 全部在 daemon 主线程执行。持久化目录快照已有 prompt-time 缓存，却没有对应的 recency 缓存，因此即使会话没有变化，重复目录请求仍会完整重走 sidecar 读取。

本切片随附的 0.29.9 线上观测覆盖 23 个工作区和 3,362 个会话。同步 sidecar 读取会卡住主线程；在热页缓存下复现完整遍历可单次卡住 235.7 ms。本改动只处理这条 recency 专项路径。

## 目标

- 将异步 recency sidecar 读取移出主线程，同时不削弱安全与 schema 校验。
- 通过现有持久化列表快照在请求之间复用 recency 值。
- recency 和 transcript 变化时只失效对应会话，不把 sidecar 写入升级成全目录重扫。
- 保持 live 会话新鲜度、只读行为、取消语义以及所有响应和 cursor 语义。
- 用真实隔离 daemon 和 2,000 个以上持久化会话测量冷、热行为。

## 非目标与范围边界

- 不修改目录路由、ETag、通用 row-sidecar enrichment、standalone 会话或 vendored 原生扫描器。
- 不删除或改变现有同步调用方使用的 `readSessionRecency()` 行为。
- 不增加进程全局 recency 缓存，不跨工作区共享。
- 除现有目录快照生命周期及其 watcher/reconcile 路径外，不新增基于 TTL 的新鲜度承诺。

## 方案

### Core 异步读取

`packages/core/src/services/session-recency.ts` 导出 `readSessionRecencyAsync(filePath, { signal })`。它使用已有的异步 `openNoFollow(..., { nonBlocking: true })`：支持的平台以 `O_NOFOLLOW | O_NONBLOCK` 打开，其他平台保留补偿性的身份核对。读取前先 stat 已打开的 handle，只接受不超过 4096 字节的常规文件。JSON parse 与 version/timestamp/turn schema 校验和同步读取共用。无论成功或失败，handle 都在 `finally` 中关闭。

文件缺失、软链、非常规文件、超限、坏 JSON 和非法记录都按同步读取的语义 fail closed 到 `undefined`。Abort 则不同：取消必须对调用方可见，不能误当作数据不存在。`SessionService.getSessionRecencyAt()` 先 await 异步读取，再执行既有 transcript fallback 和可选初始化。`readSessionRecencyAt()` 与 recency 写入方保留同步行为。

### 快照内 recency 条目

`PersistedSessionListSnapshot` 新增 `recencyBySessionId`，生命周期参照 prompt-time 条目。每项保存解析出的持久化值、读取是否允许落盘，以及可选的自身写回声期限。

冷扫描与增量快照替换都携带该缓存。`enrichRecencyTimes()` 接收快照 map 和 live 会话 ID 集合：

- 非 live 缓存命中同时回填 cursor floor（`persistedTimes`）与 `session.recencyAt`，无需调用 `SessionService`。
- 未命中沿既有并发上限走异步 service 读取，且只为非 live 会话写入缓存。
- live 会话始终重新解析与合并，避免旧的持久化条目遮蔽内存中的新 recency。
- `allowSidecarWrite=false` 得到的值可供后续只读请求使用，但后续可写请求必须重新解析，不能跳过初始化。
- 内部列表结果把同一份快照 map 传到最后仅针对当前页的 enrichment，避免出现失去缓存跟踪的第二套缓存。

### 精准失效与写回声

watcher 将 `.recency.json` 与通用 row sidecar 分开分类。外部 recency 事件仅删除该会话的 recency 项并推进既有 sidecar version；它不会排队 transcript refresh、调用目录 loader，或删除无关 sidecar 投影。对应 `.jsonl` 事件和 daemon 观测到的会话 reconcile 也删除该会话的 recency 项，因为 transcript fallback 可能已改变。

只有 fallback 初始化确实返回可读 sidecar 的解析器才为新条目设置 500 ms 短回声窗口，与 prompt-time 缓存一致。普通 sidecar 命中没有该窗口，外部更新不会被误当作初始化写入。窗口内 recency watcher 回声保留刚安装的值；transcript 事件始终失效，窗口过期或其他 recency 事件正常失效。该窗口只用于抑制解析器自身初始化产生的重复观测，不是通用的时间戳新鲜度判定。

## 正确性与并发

- 缓存 map 始终归属于 `PersistedSessionListSnapshot`，其身份已包含 runtime base dir、workspace 和 archive state。
- 既有列表缓存的 generation 检查继续负责快照替换与拆除，本切片不增加另一个失效权威。
- 读取保留 `RECENCY_ENRICH_CONCURRENCY = 16` 和调用方的 `AbortSignal`。请求被取消时，不会把取消误写成可缓存的 `createdAt` fallback。
- 命中与未命中共用 `createdAt` fallback 和 `laterActivityTimestamp` 合并，保持排序键与 emitted-cursor floor 不变。
- 单行读取失败保留既有 fallback，不使整页失败。

## 涉及文件

- `packages/core/src/services/session-recency.ts` 及同目录测试。
- `packages/core/src/services/sessionService.ts`（异步 recency getter，包括用于回声抑制的窄化初始化观测）。
- `packages/cli/src/serve/server/persisted-session-list-cache.ts` 及聚焦 watcher 测试。
- `packages/cli/src/serve/server/session-list.ts` 及同目录测试。
- 本双语文档。

## 验证计划

1. 单测异步读取与同步读取的一致性，以及合法输入、软链、FIFO/非常规文件、超限、坏输入、handle 关闭、预先 abort 与进行中 abort。
2. 单测缓存命中、未命中、live 绕过、只读与可写复用边界、取消和排序不变性。
3. 驱动 `.recency.json` 与 `.jsonl` watcher 事件，证明单条失效、不全扫、recency-only 事件不触发增量 transcript refresh，并覆盖自身回声抑制与过期。
4. 运行 `npm run build && npm run typecheck && npm run bundle`、聚焦 Vitest、变更文件 Prettier/ESLint，以及包含棘轮门禁的 `npm run test:scripts:unit`。
5. 用修改前 `d891a1c9165` bundle 和最终本地 bundle 分别启动随机端口隔离 daemon，在等价的 2,048 会话夹具上测量目录热/recency 冷与重复/recency 热的 `POST /sessions/catalog`，以及单次冷、热窗口内 1 ms timer 的最大延迟；对全量返回 recency 排序和值做正确性对账。全局 0.29.9 安装包因 catalog schema 尚不接受 `recencyAt`，dry-run 后确认不能充当同协议基准臂。

## 验收标准

- `getSessionRecencyAt()` 不再同步读取 recency sidecar。
- 非 live recency enrichment 在快照项未失效前的热请求不调用 `getSessionRecencyAt()`。
- recency-only 事件不触发工作区全扫；transcript 变化不能遗留旧缓存项。
- live、只读、abort、软链、非常规文件、大小上限和 schema 行为都有聚焦测试。
- 真实 daemon A/B 报告包含夹具、基线身份、取样方式、冷/热耗时、事件循环最大值和口径限制。
- 双语文档结构与实质内容保持对齐。

## 实测结果

本机 Linux、Node v26.14.0，测量时没有并行构建或测试负载。两臂各自在随机回环端口启动隔离 daemon，使用等价夹具：2,048 份合法 UUID transcript 和 2,048 份预先存在的 recency sidecar。修改前臂使用编辑前构建的原始 `d891a1c91653f89ce7da67c9e3048bbf37442958` bundle；修改后臂使用本地最终 `build && typecheck && bundle` 产物。

先以单行默认请求预热目录并触及一条 recency；计时冷请求使用 `sortBy=recencyAt&size=100`，对应 2,047 个未缓存候选项。随后 5 次请求测量热中位数。测试专用 preload 在每个 daemon 内采样 1 ms timer 的真实延迟，分别覆盖单个冷、热窗口；信号快照包含请求工作以及窗口内其他 daemon 活动。

| 指标                    | 修改前（`d891`） |     修改后 |        变化 |
| ----------------------- | ---------------: | ---------: | ----------: |
| 目录热 / recency 冷墙钟 |       347.037 ms | 598.887 ms | **+72.57%** |
| 热墙钟中位数（5 次）    |       109.927 ms |  57.384 ms | **-47.80%** |
| 冷窗口最大 timer 延迟   |        93.180 ms |  23.631 ms | **-74.64%** |
| 热窗口最大 timer 延迟   |       127.986 ms |  30.283 ms | **-76.34%** |

修改前热样本为 `167.964, 109.927, 118.503, 109.325, 91.096 ms`，修改后为 `72.342, 60.105, 50.695, 57.384, 52.052 ms`。两臂全量分页得到的 2,048 个 `(sessionId, recencyAt)` 完全相等。计时完成后，把一个受 watch 的 recency sidecar 替换为 `2027-01-01T00:00:00.000Z`，真实响应中会话 `00000000-0000-4000-8000-000000001023` 随即排到首位。

冷路径墙钟回退是结果的一部分，不隐藏这项开销：数千个微小文件的异步 open/stat/read/close 均要支付 libuv 桥接成本，此处并发上限为 16；同步实现则直接完成这些调用。收益在于主线程调度不再等待整个冷遍历，而后续快照命中完全不再调用 recency service，单元测试中的 spy 已对此钉住。剩余热墙钟还包含目录响应和其他行 sidecar 工作，不能将其声称为零磁盘 I/O 的耗时。timer 延迟衡量的是调度停顿，不是纯文件系统时间，并包含同窗口的其他 daemon 活动。这些回环数据不承诺网络路径或其他机器上的绝对延迟。

## 待解决问题

无。不同平台的异步文件耗时会随文件系统与主机负载变化；基准只报告本机 Linux 回环环境，不承诺其他环境获得相同绝对延迟。
