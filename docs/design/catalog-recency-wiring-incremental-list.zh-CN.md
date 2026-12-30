# 目录 Recency 预填充接通与会话列表增量有序刷新

[English](catalog-recency-wiring-incremental-list.md) | [简体中文](catalog-recency-wiring-incremental-list.zh-CN.md)

状态：已实现并完成本地验证（2026-12-12）

## 问题背景

第一波性能优化合入后，`origin/main` 上仍存在两处明确的 Daemon 热路径瓶颈：

1. **S1 × S6 接缝断链（冷扫丢弃 `item.recencyAt`）**：
   Rust `scan-catalog` 辅助程序（PR `#19981` / `#20040`）已在单次原生扫描中解析全部合法的 `<sessionId>.recency.json`（`2,098/2,098` 条约 128.7 ms），并通过 `SessionService.listSessions()` 透传到 `SessionListItem.recencyAt`（`packages/core/src/services/sessionService.ts`）。但 `packages/cli/src/serve/server/session-list.ts` 中的 `loadAllPersistedSummaries()` 完全忽略了 `item.recencyAt` 并构造了空的 `recencyBySessionId: new Map()`，导致每次冷扫后的首次 `sortBy=recencyAt`（或默认排序）查询仍在 Node.js 侧重复发起数千次异步 `.recency.json` 读盘（单个大工作区 `2,098` 次，24 个工作区累计 `3,400+` 次）。
2. **单文件增量刷新触发整表重建与 `O(N log N)` 重排**：
   当任一活跃会话向 `.jsonl` 追加 1 行时，`packages/cli/src/serve/server/session-list.ts` 中的 `refreshPersistedCatalogFiles()` 会：
   - 遍历全量 `N` 条记录构造 `O(N)` 的 `existingKeyByFileName` 反向索引表；
   - 全量拷贝 4 张 `N` 条规模的 `Map`（`summaryById`、`storageMetaById`、`promptTimesBySessionId`、`recencyBySessionId`——其中后者在接通预填充后固定包含全量 `N` 条）；
   - 展开 `[...nextSummaryById.values()]` 并对全量 `N` 条执行 `.sort(compareStorageMeta)`；
   - 此外，默认非组织视图路径（`listWorkspaceSessionsForResponseInRuntime()`）在每次缓存命中时还会再次拷贝并重排 `[...cachedCatalog.sessions]`。

## 目标

1. **接通 `SessionListItem.recencyAt` 预填充**：
   - 在 `loadAllPersistedSummaries()`、`refreshPersistedCatalogFiles()` 以及超限直接分页回退路径（`> MAX_ORGANIZED_SESSIONS`）中消费 `item.recencyAt`：当 `item.recencyAt !== undefined` 时直接填入 `recencyBySessionId`（标记 `{ value: item.recencyAt, persisted: true }`）。
   - 对拥有合法 `.recency.json` 的会话，彻底消除冷扫后首次 `sortBy=recencyAt` 或默认列表查询在 Node.js 侧的 `.recency.json` 重复读盘。
   - 严格保持全部既有 recency 不变量（缺失/损坏 sidecar 回落、`allowSidecarWrite`、watcher 失效、大小写双胞胎清理、冷扫/增量刷新并发竞态，以及 `liveSessionIds` 跳过持久化缓存）。
2. **消除 `refreshPersistedCatalogFiles()` 的整表排序与冗余重建**：
   - 确立并维持不变量：每个 `PersistedSessionListSnapshot.sessions` 均严格按 `compareStorageMeta` 排好序。
   - 用稀疏 `WeakMap` 维护非规范文件名映射（常规 `fileName === `${id}.jsonl``场景下大小为 0），消除每次刷新的`O(N)` `existingKeyByFileName` 全表构造。
   - 对小批量变更（`inserted.length <= 16`，并对位置不变的单文件更新提供原地替换快路径）改用二分定位删除 + 二分插入，与 `compareStorageMeta` 全量排序保持 100% 确定性顺序等价。
   - 在增量刷新间直接复用可变的 `recencyBySessionId` 及其配对的 `recencyInFlight` epoch 守卫，避免每写一行全量复制 `N` 条预填 recency 缓存。
   - 消除默认列表缓存命中路径上冗余的 `O(N log N)` 重排。
3. **审查并守住 `persistedSidecarLoads` 复用语义**：
   - 确认未变化行在增量刷新后保持原 `BridgeSessionSummary` 对象引用不变，使 `persistedSidecarLoads`（`WeakMap`）持续命中，同时绝不破坏 `onSidecarDirty` 与 `watcherHealthy` 不变量。

## 范围边界（非目标）

为与第二波并行切片严格正交：

- **纯 TypeScript 切片**：不修改 `packages/core/vendor/session-scan/` 下的任何 Rust 源码或 vendored 二进制。
- 不修改 `enrichSingleRowSidecars()` 或引入按 sidecar 类型掩码失效的 `sidecarMask`（留给 W10）。
- 不修改 `packages/cli/src/serve/server/persisted-session-list-cache-fs.ts`（留给 W10）。
- 不修改 `packages/core/src/services/sessionService.ts`（已透传 `SessionListItem.recencyAt`，且接近文件行数棘轮上限）。

## 方案设计

### 1. Recency 预填充接通（`session-list.ts` 与 `persisted-session-list-cache.ts`）

- **`loadAllPersistedSummaries()`**：
  遍历 `page.items.slice(0, remaining)` 时，当 `item.recencyAt !== undefined` 写入 `recencyBySessionId.set(summary.sessionId, { value: item.recencyAt, persisted: true })`（不设 `ignoreSidecarEchoUntil` 窗口）；当 `item.recencyAt === undefined` 时调用 `recencyBySessionId.delete(summary.sessionId)`，防止冷扫中同 `sessionId` 的后续项没有合法 sidecar 时错误继承被覆盖前项的 `recencyAt`。
- **不在 `toSummary()` 中把 `item.recencyAt` 写入 `BridgeSessionSummary`**：
  缓存快照中的 `BridgeSessionSummary` 在快照生命周期内不可变，而 `enrichRecencyTimes()` 使用 `laterActivityTimestamp(session.recencyAt, persisted)` 合并持久化时间。若把冷扫时的 `recencyAt` 固化在 `BridgeSessionSummary` 上，一旦 `.recency.json` 在 watcher 失效后被改小或删除（回退到 `createdAt`），旧值会被 `laterActivityTimestamp` 锁死。仅写入 `recencyBySessionId` 既能实现零读盘命中，又能保证 watcher 对调大、调小和删除三类变更均精准生效。
- **`refreshPersistedCatalogFiles()`**：
  透传 `readCatalogSessionItem()` 返回的 `item.recencyAt`；先按小写键清理本批脏会话（含大小写双胞胎）并递增其 `recencyInFlight.epoch`，随后对 `update.recencyAt !== undefined` 的条目预填入 `nextRecency`。
- **超限直接分页回退路径（`> MAX_ORGANIZED_SESSIONS`）**：
  将 `persisted.items` 中的 `item.recencyAt !== undefined` 收集进请求级局部 `recencyBySessionId` 随回退页一并返回，避免 `enrichRecencyTimes()` 重复读取 Rust 已解析的 sidecar。
- **冷扫与增量刷新期间的并发失效守卫（`persisted-session-list-cache.ts`）**：
  改造前冷扫快照的 `recencyBySessionId` 恒为空，因此 `slot.inFlight` 运行中到达的 `.recency.json` / `.jsonl` watcher 事件不会钉住过期预填值。接通预填充后，为 `InFlightLoad` 与 `InFlightIncrementalRefresh` 新增 `dirtyRecencySessionIds?: Set<string>`（以及无指定 `sessionIds` 的 `reconcile()` 中断标记 `recencyAllDirty?: boolean`）。在快照装入缓存或返回给调用方前，统一调用 `deleteRecencyEntry()` 逐出并发期间变脏的条目（含大小写双胞胎）。

### 2. 增量有序列表维护（`session-list.ts`）

- **稀疏非规范文件名索引（`snapshotNonCanonicalFileNameToId`）**：
  模块私有 `WeakMap<PersistedSessionListSnapshot, Map<string, string>>` 仅记录 `meta.fileName !== `${sessionId}.jsonl`` 的异常映射（常规工作区大小为 0）。`findExistingIdByFileName()` 先 `O(1)` 查 `storageMetaById.get(fileId)?.fileName === `${fileId}.jsonl``，未命中再 `O(1)`查稀疏映射，彻底取代每次刷新的`O(N)` `existingKeyByFileName` 全表构造。
- **快照有序不变量（`ensureSessionsSortedByStorageMeta`）**：
  `loadAllPersistedSummaries()` 在返回前用单遍 `O(N)` 扫描验证有序性，仅在检测到逆序（例如冷扫重复 `sessionId` 覆写、跨页 mtime 漂移或乱序单测 mock）时才调用 `.sort()`。由于冷扫与增量刷新均严格维持 `compareStorageMeta` 顺序，默认列表路径直接读取 `cachedCatalog.sessions`，消除每次缓存命中的整表拷贝与重排。
- **有界二分局部更新（`buildIncrementallyUpdatedSessions`）**：
  当 `inserted.length <= INCREMENTAL_BINARY_INSERT_MAX`（`16`）时：
  - **单条热路径**（`removedIds.size === 1 && inserted.length === 1`）：通过二分查找 `findSessionIndexByStorageMeta`（`O(log N)`）定位 `oldIdx`。若更新后的 `meta` 仍满足与 `oldIdx - 1` 和 `oldIdx + 1` 的有序关系（最新活跃会话持续追加行时的常见情形），仅执行一次 `currentSessions.slice()` 并原地替换 `nextSessions[oldIdx]`，零 `splice`、仅 2 次比较。否则移除 `oldIdx` 并通过 `findStorageInsertIndex()` 二分插入（`O(log N)` 比较 + `O(N)` 数组移位）。
  - **小批量混合更新**（`inserted.length <= 16`）：单遍移除删除/被替换项（单项删除走 `O(log N)` 定位），再对每条新增/更新项执行二分插入。
  - **大批量更新**（`inserted.length > 16`，最多到 `MAX_INCREMENTAL_DIRTY_FILES = 64`）：回退到 `sortSessionsByStorageMeta([...nextSummaryById.values()], nextStorageMetaById)`。
- **增量刷新间复用 recency 缓存**：
  `summaryById` 与 `storageMetaById` 仍保留独立拷贝，保证并发持有旧快照的调用方永不观测到撕裂的 `sessions`/`storageMetaById` 组合；`promptTimesBySessionId` 无 `inFlight` epoch 守卫，非空时保持独立拷贝、为空时直接新建空 `Map`。在无新 `recencyAt` 写入的 `.jsonl` 追加热路径上，成对原地复用可变的 `recencyBySessionId` 与 `recencyInFlight`（仅做安全删除与 `inFlight.epoch` 递增，零拷贝）；当刷新结果携带新的 `recencyAt` 时，写入私有克隆的新 `Map`，以便 `runIncrementalRefresh()` 在发布新快照前先清除并发期间变脏的 ID，避免任何微任务级暴露窗口。

### 3. `persistedSidecarLoads` 复用语义审查

- **未变化行（`N - K` 条会话）**：
  `refreshPersistedCatalogFiles()` 在 `summaryById` 与 `sessions` 中均完整保留未变化行的原 `BridgeSessionSummary` 对象引用。`runIncrementalRefresh()` 提交新快照并同步更新 `slot.contentVersion` 与 `snapshotVersions` 后，`isWatcherHealthy()` 仍为 `true`，因此所有未变化行继续命中 `persistedSidecarLoads` 的 15 秒热缓存（跳过 PR、artifact、goal、continuation 4 类 sidecar 读盘；worktree 仍按原有 `revalidateWorktree` 规则校验）。
- **变更行（`K` 条会话）**：
  `<id>.jsonl` / `<id>.title.json` 的 watcher 事件及 `reconcile({ sessionIds })` 均显式触发 `onSidecarDirty(snapshot, id)` 删除该行的 `persistedSidecarLoads`，同时 `refreshPersistedCatalogFiles()` 为变更行创建携带新 `updatedAt`/`displayName` 的 `BridgeSessionSummary`。我们刻意**不**将旧 `PersistedSidecarLoad` 迁移到新 summary 对象上：它缓存的是合并后的整行 `BridgeSessionSummary`（含 `updatedAt`、`displayName` 与 `needsContinuation`），强行迁移会引入过期字段风险并破坏 `onSidecarDirty` 契约。更细粒度的按类掩码失效（`sidecarMask`）留由 W10 处理。

## 设计决策与权衡

| 决策项                                     | 选择                                                                                                                    | 理由                                                                                                                   |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 预填 `item.recencyAt` 的落点               | 仅存 `snapshot.recencyBySessionId`（不写入 `toSummary()`）                                                              | 避免 `.recency.json` 调小或删除回退时旧值被 `laterActivityTimestamp` 锁死                                              |
| 冷扫/增量刷新期间 `.recency.json` 并发写入 | 在 `InFlightLoad` 与 `InFlightIncrementalRefresh` 上跟踪 `dirtyRecencySessionIds`                                       | 防止在途扫描/刷新完成后把并发修改前的过期预填值钉进缓存                                                                |
| 小批量二分插入阈值                         | `INCREMENTAL_BINARY_INSERT_MAX = 16`                                                                                    | 以 `O(log N)` 比较覆盖 99%+ 增量刷新（1–16 个脏文件），17–64 文件突发平滑回退 `.sort()`                                |
| 增量刷新 Map 拷贝策略                      | 拷贝 `summaryById`、`storageMetaById`、非空 `promptTimesBySessionId`；成对复用 `recencyBySessionId` + `recencyInFlight` | 守住 `ReadonlyMap` 不可变快照自洽性与无 epoch 守卫的 promptTime 隔离，同时免去每次刷新复制全量 `N` 条预填 recency 缓存 |
| 变更行的 `persistedSidecarLoads` 处理      | 未变化行全保留，变更行维持失效重读                                                                                      | 严守 `onSidecarDirty` 与 `watcherHealthy` 不变量且零过期风险，按类 `sidecarMask` 留给 W10                              |

## 约束与风险

- **共享可变 `recencyBySessionId` + `recencyInFlight`**：两张 Map 必须始终成对复用，且 `refreshPersistedCatalogFiles()` 每次清理脏键必须先递增 `inFlight.epoch` 再删缓存，确保旧快照上在途的 `enrichRecencyTimes()` 无法把旧值写回共享 Map（已配专项回归测试）。
- **快照有序不变量**：`session-list.ts` 中任何构造 `PersistedSessionListSnapshot` 的路径都必须保证 `sessions` 按 `compareStorageMeta` 排序（由 `loadAllPersistedSummaries()` 中的 `ensureSessionsSortedByStorageMeta()` 与 `refreshPersistedCatalogFiles()` 中的 `buildIncrementallyUpdatedSessions()` 共同守卫）。
- **共享主机负载抖动**：多线程共享工作机上的墙钟绝对耗时受主机 CPU 负载影响；确定性操作计数（`getSessionRecencyAt` 次数、`fs.open(*.recency.json)` 次数及输出逐字段等价断言）与 ABBA 交错耗时共同作为验证依据。

## 验证计划与同机 A/B 实测结果

### 自动化测试

- 新建两份独立聚焦单测文件（均远低于 1,000 行绿色阈值）：
  - `packages/cli/src/serve/server/session-list-catalog-recency.test.ts`（7 条用例）：目录 `item.recencyAt` 预填零读盘、缺失 sidecar 的 `allowSidecarWrite: false -> true` 回落、真实 Rust `scan-catalog` 36 文件混合工作区零读盘验证、watcher 调大/调小/删除精准失效、活会话跳过缓存、冷扫/增量刷新/`reconcile` 并发竞态逐出、重复 `sessionId` 覆写清理、跨增量刷新 `recencyInFlight` epoch 守卫，以及超限回退路径预填消费。
  - `packages/cli/src/serve/server/session-list-incremental-order.test.ts`（3 条用例）：单文件原地更新（顶部与中部）、跨位移动、同 mtime tie 组、单项删/增、小批量混合（`<= 16`）、大批量回退（`> 16`）、非规范物理文件名、默认 cursor 翻页遍历与全量 `compareStorageMeta` 排序 100% 等价验证，冷扫乱序归一化，以及未变化行 `persistedSidecarLoads` 复用与 `onSidecarDirty` 精准失效。
- 全量既有 `session-list*` 与 `persisted-session-list*` 单测套件（8 文件，267 条用例）。
- 完整门禁：`npm run build`、`npm run typecheck`、变更文件 ESLint/Prettier、`node scripts/ts-file-size-ratchet.mjs`、`npm run test:scripts:unit`，以及 `.github/scripts/check-test-file-size.mjs`。

### 同机 ABBA 交错真实 A/B 基准

- **测量口径**：隔离 2,098 会话语料（`/tmp/perf-w1-corpus`，2,098 个含同 mtime tie 组的合法 `.jsonl` 转录 + 2,098 个独立时间戳的合法 `.recency.json`），真实 `qwen-session-scan` 原生二进制与编译后的 `packages/cli/dist`（`origin/main` `11b3725024f` 基线臂 vs 本分支优化臂），1 轮丢弃预热 + 10 轮对称交错独立 Node.js 子进程（`A-B-B-A-A-B-B-A-B-A`，每臂 5 轮，Node `v26.12.1`，32 核 Linux 主机，采集时 loadavg `[40.51, 42.72, 52.95]`）。全部 10 轮均断言输出（`top20`、`nextCursor`、`finalDefaultTop5`）100% 逐字段一致。

| 场景（2,098 会话）                                                                           | 指标                                                                    | 基线（`origin/main`） |  改造后（W1） |                                                                           变化 |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------: | ------------: | -----------------------------------------------------------------------------: |
| 冷扫 + 首次 `sortBy=recencyAt`（`view=organized, size=20`）                                  | `getSessionRecencyAt` 调用次数                                          |                 2,098 |         **0** |                                                            **-100%**（确定性） |
| 冷扫 + 首次 `sortBy=recencyAt`（`view=organized, size=20`）                                  | Node 侧 `fs.open(*.recency.json)` 次数                                  |                 2,098 |         **0** |                                                            **-100%**（确定性） |
| 冷扫 + 首次 `sortBy=recencyAt`（`view=organized, size=20`）                                  | 冷扫后 Node 侧富化/排序/首页中位数（`firstRecencyMs - listSessionsMs`） |             304.57 ms | **102.71 ms** | **-66.3%**（2.97× 提速；5 轮区间无重叠：`248.97–402.29` vs `77.46–123.29 ms`） |
| 冷扫 + 首次 `sortBy=recencyAt`（`view=organized, size=20`）                                  | 端到端 `firstRecencyMs` 中位数                                          |             379.72 ms | **274.89 ms** |                           **-27.6%**（含 loadavg 40+ 下的 Rust 扫描 I/O 波动） |
| 100 次单文件增量刷新（50 次头部原地 + 50 次中段移顶，走 `hasActivePersistedSessionsCached`） | 100 次刷新总耗时中位数                                                  |             336.75 ms | **256.76 ms** |                                                                     **-23.8%** |
| 100 次单文件增量刷新（走 `hasActivePersistedSessionsCached`）                                | 扣除 `readCatalogSessionItem` 后的纯 CPU/缓存耗时中位数                 |             266.78 ms | **199.23 ms** |                                                                     **-25.3%** |

## 验收标准

1. 对含合法 `.recency.json` 的工作区完成冷扫后，首次 `sortBy=recencyAt` 或默认列表查询触发 **0 次** Node 侧 `getSessionRecencyAt` / `fs.open(*.recency.json)` 调用。
2. 缺失或不可读 `.recency.json` 的会话（`item.recencyAt === undefined`）不被误填，完整遵循既有 `allowSidecarWrite` 回填与 watcher 失效规则。
3. `.recency.json` 的 watcher 变更（含时间调小与删除）、活会话，以及冷扫/增量刷新并发竞态均不返回过期预填值。
4. 增量刷新在单文件更新、跨位移动、同 mtime tie 组、删/增、小批量、大批量与非规范文件名场景下与全量 `compareStorageMeta` 排序 100% 顺序一致。
5. 未变化行在增量刷新后持续命中 `persistedSidecarLoads`，且 `onSidecarDirty` 与 `watcherHealthy` 完整保持。
6. 全部 build、typecheck、lint、format、TS 行数棘轮、测试文件体积门禁与单元测试全部通过，且零越界修改。
