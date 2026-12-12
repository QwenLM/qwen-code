# 会话 Recency 异步读取与快照缓存

[English](session-recency-async-cache.md) | [简体中文](session-recency-async-cache.zh-CN.md)

## 状态

已于 2026-12-12 通过 PR #20002（`2109c398a27`）合入 `main`，对应 Daemon 0.29.9 性能切片 S1 的实现。验证章节反映最终交付变更集的实测结果。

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

`packages/core/src/services/session-recency.ts` 导出 `readSessionRecencyAsync(filePath, { signal })`。它使用已有的异步 `openNoFollow(..., { nonBlocking: true })`：支持的平台以 `O_NOFOLLOW | O_NONBLOCK` 打开，其他平台保留补偿性的身份核对。读取前先 stat 已打开的 handle，只接受 1 至 4096 字节的常规文件。实现不调用 `handle.readFile('utf8')`（其内部会多做一次 `fstat` 和一次 EOF `read`，且文件在 `stat` 后暴涨时无内存上限），而是直接用有界 `handle.read(...)` 读入 4097 字节缓冲区，超过 4096 字节立即拒绝。JSON parse 与 version/timestamp/turn schema 校验和同步读取共用。无论成功或失败，handle 都在 `finally` 中关闭。

文件缺失、0 字节空文件、软链、非常规文件、超限（含 `stat` 后增长）、坏 JSON 和非法记录通过 `readSessionRecencyAsync()` 按同步读取的语义 fail closed 到 `undefined`。Abort 则不同：整段操作与调用方 `AbortSignal` 竞速（`Promise.race` + abort 时关闭 handle），确保取消及时且对调用方可见，不会误当作数据不存在。内部 `readSessionRecencyOutcomeAsync()` 将查找划分为四态：`valid`（合法 sidecar）、`missing`（`ENOENT`/`ENOTDIR`）、`unreadable`（已存在但未通过常规文件、1..4096 字节、JSON/schema、`EISDIR`/`ENXIO` 或 POSIX `O_NOFOLLOW` `ELOOP` 校验；在无 `O_NOFOLLOW` 平台上 `ELOOP` 可能来自并发原子替换，故保守归为 `error`）以及 `error`（`EMFILE`/`EACCES`/`EIO` 等瞬时或未分类 I/O 失败）。`SessionService.getSessionRecencyAt()` 先 await 该异步读取再走 transcript fallback：遇 `unreadable` 时跳过同步 `initializeSessionRecencyAt()`（其 `linkSync` 必定 `EEXIST` 且不会覆盖）并上报 `onSidecarUnreadable`；遇 `error` 时上报 `onTransientReadError`。`readSessionRecencyAt()` 与 recency 写入方保留同步行为。

### 快照内 recency 条目

`PersistedSessionListSnapshot` 新增 `recencyBySessionId` 与 `recencyInFlight`，生命周期参照 prompt-time 条目。每项缓存保存解析出的非空持久化值（`string`）、该条目是否权威（合法 sidecar 读取、成功 fallback 落盘或持久不可读 sidecar 降级为 `persisted: true`；缺失 sidecar 上的只读降级为 `persisted: false`），以及可选的自身写回声期限。`recencyInFlight` 按小写 sessionId 跟踪在途读取（稳态为空）并维护单调失效 epoch，防止并发 watcher 或 reconcile 失效之后，旧的在途读取把过期值写回缓存。

冷扫描与增量快照替换都携带该缓存。`enrichRecencyTimes()` 接收快照 map、在途跟踪 map 和 live 会话 ID 集合：

- 非 live 缓存命中同时回填 cursor floor（`persistedTimes`）与 `session.recencyAt`，既不调用也不实例化 `SessionService`。
- 未命中沿既有并发上限走异步 service 读取，并通过 `waitForQuestionTime` 对 `signal` 立即竞速取消；仅对非 live 会话、结果非空（`!== undefined`）、未取消、在途 epoch 未推进，且结果属于权威态（`onSidecarRead`、`onSidecarWrite` 或 `onSidecarUnreadable`）或无瞬时错误的只读降级（`!allowSidecarWrite && !transientReadErrorObserved`）时写入缓存。
- 持久不可读的 sidecar（畸形 JSON、0 字节、超限、非法 schema、非常规文件或 POSIX 软链）将其非空 transcript fallback 以 `persisted: true` 且无回声窗口写入缓存，因此热写使能请求执行零次 sidecar I/O，而任意外部修复、删除或 transcript 更新都会立即驱逐。
- 瞬时 I/O 失败（如 `EMFILE`/`EACCES`）、写使能初始化失败以及瞬态 `undefined` 在写使能和只读请求下均永不钉入 30 秒快照缓存。
- live 会话始终重新解析与合并，避免旧的持久化条目遮蔽内存中的新 recency。
- `allowSidecarWrite=false` 在缺失 sidecar 上得到的值可供后续只读请求使用，但后续可写请求必须重新解析，不能跳过初始化。
- 内部列表结果把同一份快照 map 传到最后仅针对当前页的 enrichment，避免出现失去缓存跟踪的第二套缓存。

### 精准失效与写回声

watcher 将 `.recency.json` 与通用 row sidecar 分开分类。外部 recency 事件仅删除该会话的 recency 项（非精确大小写时清除全部大小写孪生项）、递增匹配的 `recencyInFlight` epoch 并推进既有 `sidecarVersion`；它不会排队 transcript refresh、调用目录 loader，或删除无关 sidecar 投影。对应 `.jsonl` 事件和 daemon 观测到的会话 reconcile 也调用相同的单会话 recency 失效，因为 transcript fallback 可能已改变。

只有 fallback 初始化确实返回可读 sidecar 的解析器才为新条目设置 500 ms 短回声窗口，与 prompt-time 缓存一致。窗口内跳过 `sidecarVersion` 推进是安全的，因为 `onSidecarWrite` 在 `initializeSessionRecencyAt` 返回可读 sidecar 时触发——可能是本 daemon 自己落盘的 fallback，也可能是 transcript fallback 期间外部写入者并发创建的值（EEXIST 竞争胜者）。后者返回的值已等于缓存值，吞其回声无害；唯一的过期情形是 500 ms 窗口内第二次不同写入，沿用 prompt-time 先例并受快照 TTL / 下一事件约束。只读条目 `persisted: false`，永不设置 `ignoreSidecarEchoUntil`。将 `ignoreSidecarEchoUntil` 挂在缓存条目上而非独立 map 是与 `promptTimesBySessionId` 一致的 fail-safe 选择：一旦 transcript 或 reconcile 驱逐了条目，回声窗口立即清除，避免误吞随后的真实外部更新；最坏情况只是多一次保守的 `sidecarVersion` 推进。普通 sidecar 命中没有该窗口，外部更新会立即失效。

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

- `getSessionRecencyAt()` 在命中路径异步读取 sidecar；fallback 初始化（`initializeSessionRecency`）按设计保留同步读写，因此对尚无 `.recency.json` 的会话，第一条写使能请求仍会在 daemon 主线程做一次同步 sidecar 读写。
- 非 live recency enrichment 在快照项未失效前的热请求不调用 `getSessionRecencyAt()`。
- recency-only 事件不触发工作区全扫；transcript 变化不能遗留旧缓存项。
- live、只读、abort、软链、非常规文件、大小上限和 schema 行为都有聚焦测试。
- 真实 daemon A/B 报告包含夹具、基线身份、取样方式、冷/热耗时、事件循环最大值和口径限制。
- 双语文档结构与实质内容保持对齐。

## 实测结果

本机 Linux、Node v26.14.0，测量时没有并行构建或测试负载。两臂各自在随机回环端口启动隔离 daemon，使用等价夹具：2,048 份合法 UUID transcript 和 2,048 份预先存在的 recency sidecar。修改前臂使用编辑前构建的原始 `d891a1c91653f89ce7da67c9e3048bbf37442958` bundle（其涉及的 4 个 recency/session-list 生产文件与合入后的 `95cc58ece57f` main 逐字节一致）；修改后臂使用改用有界 4-op `handle.read(...)` 后的最终本地 `build && typecheck && bundle` 产物。

先以单行默认请求预热目录并触及一条 recency；计时冷请求使用 `sortBy=recencyAt&size=100`，对应 2,047 个未缓存候选项。夹具预建了全部 `.recency.json`，故同步 fallback 初始化成本（见验收标准）在结构上不在这些测量之内。随后 5 次请求测量热中位数。测试专用 preload 在每个 daemon 内采样 1 ms timer 的真实延迟，分别覆盖单个冷、热窗口；信号快照包含请求工作以及窗口内其他 daemon 活动。修改后独立复测两轮以验证稳定性：

| 指标                    | 修改前（`d891`） | 修改后（第 1 轮） | 修改后（第 2 轮） | 变化（第 1 轮 / 第 2 轮） |
| ----------------------- | ---------------: | ----------------: | ----------------: | ------------------------: |
| 目录热 / recency 冷墙钟 |       347.037 ms |        284.527 ms |        322.897 ms |      **-18.01% / -6.96%** |
| 热墙钟中位数（5 次）    |       109.927 ms |         28.013 ms |         51.865 ms |     **-74.52% / -52.82%** |
| 冷窗口最大 timer 延迟   |        93.180 ms |          8.586 ms |         10.133 ms |     **-90.79% / -89.13%** |
| 热窗口最大 timer 延迟   |       127.986 ms |         21.850 ms |         24.330 ms |     **-82.93% / -80.99%** |

修改前热样本为 `167.964, 109.927, 118.503, 109.325, 91.096 ms`；修改后第 1 轮为 `44.764, 29.088, 27.692, 25.500, 28.013 ms`，第 2 轮为 `51.865, 58.916, 75.465, 51.475, 30.370 ms`。两轮修改后与基线的全量 2,048 个分页 `(sessionId, recencyAt)` 均完全相等。计时完成后，把一个受 watch 的 recency sidecar 替换为 `2027-01-01T00:00:00.000Z`，真实响应中会话 `00000000-0000-4000-8000-000000001023` 随即排到首位。

将初版 `handle.readFile('utf8')`（每文件 6 次 libuv 往返，冷墙钟实测 598.887 ms，+72.57%）替换为有界 `handle.read(...)`（每文件 4 次 libuv 往返、4,097 字节上限）后，在保持主线程调度延迟大幅下降的同时消除了冷路径墙钟回退。此外，独立 8 场景真实隔离 daemon E2E 全部通过：冷/热排序与旧会话自动初始化、真实 `fs.watch` `.recency.json` 外部改写、真实 `fs.watch` `.jsonl` 追加失效、软链逃逸攻击拒绝、预填 FIFO 非阻塞拒绝（18 ms）、精确 4,096 字节通过与 4,097 字节拒绝、0 字节/坏 JSON 降级，以及 10 并发请求中 5 次中途 HTTP 取消。

剩余热墙钟还包含目录响应和其他行 sidecar 工作，不能将其声称为零磁盘 I/O 的耗时。timer 延迟衡量的是调度停顿，不是纯文件系统时间，并包含同窗口的其他 daemon 活动。这些回环数据不承诺网络路径或其他机器上的绝对延迟。

## 待解决问题

- **macOS（Darwin）无 `fs.watch` 时的新鲜度**：`PersistedSessionListCache` 在 Darwin 上默认关闭 `fs.watch`，改用目录指纹 + 30 秒 watched TTL。在 macOS 上：(1) daemon 内部回合调用 `reconcileWorkspaceSessionListCache`，无 watcher 时回退为整槽失效（立即新鲜）；(2) 外部 CLI 回合同时写 `.jsonl` 与 `.recency.json`，目录指纹检测到 `.jsonl` 变更后经 `refreshPersistedCatalogFiles` 清除该会话 recency（下次查询立即新鲜）；(3) 仅当外部进程只改 `.recency.json` 而不触碰 `.jsonl` 时，新鲜度受 30 秒快照 TTL 约束——与既有 `promptTimesBySessionId` 行为一致。
- **跨平台耗时**：微小文件的异步 I/O 耗时会随文件系统与主机负载变化；基准只报告本机 Linux 回环环境，不承诺其他环境获得相同绝对延迟。
- **S6 native recency 衔接（已记录的后续项，本切片不消费）**：合入上游 S6（`rust-catalog-annotations-recency`）后，native Rust 目录遍历会读取合法 `.recency.json` sidecar 并以可选附加 `SessionListItem.recencyAt` 上浮。serve 层 `toSummary` 投影不复制该字段，故本切片的有界异步 reader 仍是 serve 层唯一 recency 来源，结果不变（无正确性回归）。冷路径 native 上 sidecar 因此被 Rust 读一次、又被本切片异步 reader 读一次；消费扫描提供的 `recencyAt` 以跳过冗余异步读，正是 S6→S1 的明文衔接（「S1 可在两切片落地后开始消费 recencyAt」），为守住本切片正交边界而刻意留作后续项。
