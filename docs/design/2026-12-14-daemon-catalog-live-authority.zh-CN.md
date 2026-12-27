# Daemon 0.30.0 会话目录活会话时间轴权威化与缓存连续性设计

[English](2026-12-14-daemon-catalog-live-authority.md) | [简体中文](2026-12-14-daemon-catalog-live-authority.zh-CN.md)

- **状态：** 已实现（PR 切片 A）
- **日期：** 2026-12-14
- **基线：** `d5c5d3df46279bb0c850eea74b6e5ce154845d1e`

## 1. 问题陈述

一台长时运行的 Qwen Code `0.30.0` 常驻 Daemon（7.24 小时、23 个工作区、40 个活跃会话、17 路并发 prompt，主工作区 `chats/` 含 11,555 个文件 / 42.0 GiB，活跃 `.jsonl` 转录高达 926 MiB）线上实测显示，会话目录列表请求占全部 HTTP 耗时的约 78%：

- `POST /sessions/catalog`：5,019 次，均值 `805.5 ms`，p50 `570 ms`，p95 `2,355 ms`，最大 `18,547 ms`。
- `GET /workspaces/:workspace/sessions`：2,647 次，均值 `873 ms`，最大 `18,041 ms`（其中命中 `304 Not Modified` 仍约 `132 ms`）。

四条相互叠加的根因驱动了高延迟与海量磁盘 I/O：

1. **活会话绕过缓存引发全前缀 SHA-256 读盘风暴：** `packages/cli/src/serve/server/session-list.ts` 中的 `enrichPromptTimes` 与 `enrichRecencyTimes` 对 `liveSessionIds` 强制跳过快照缓存（`!liveSessionIds?.has(session.sessionId)`），直接调用 `SessionService.getLastUserPromptAt` / `getSessionRecencyAt` 读盘。每当 180–926 MiB 的活跃转录追加几 KiB，列表刷新便触发 `verifyAndExtendPromptPrefix` → Rust `verify-prefix` 重读整段前缀（单次刷新读盘 `215–389 MiB`，4.73 小时累计 `799.4 GiB`）。而实际上 `Session.ts` 与 `bridgeClient.ts` 已持续向 `acp-bridge` 推送 `qwen/notify/session/last-user-prompt` 与 `qwen/notify/session/recency`，`BridgeSessionSummary` 也已声明对应字段，但 `SessionEntry` 仅缓存了 `recencyAt`，从未保存或导出 `lastUserPromptAt`。
2. **prompt-time 读取缺少跨请求 per-file single-flight：** 同一秒并发落到同一未缓存或刚变更的大转录文件上的目录请求，会并行触发多份 Rust `prompt-time-batch` 扫描与多次 `getLastUserPromptAt` 读盘。
3. **30 秒硬 TTL 周期性蒸发健康 watcher 快照与二级缓存：** 即便 `fs.watch` 持续健康且工作区活跃，`PersistedSessionListCache` 仍在 `PERSISTED_SESSION_LIST_WATCHED_TTL_MS = 30_000` 到期时整份销毁 `PersistedSessionListSnapshot`，连带清空全部 11,555 条摘要、`promptTimesBySessionId`、`recencyBySessionId` 以及挂在摘要对象引用上的 `WeakMap` 行 sidecar（`persistedSidecarLoads` / `persistedSidecarMasks`），引发 `sortBy=lastUserPromptAt` 约 `3,290 ms` 的周期性冷重建并打断快 `304` 命中。
4. **304 校验偏重、20 工作区批处理拆包与 Web Shell 双轨并发：**
   - `MAX_BATCH_WORKSPACES = 20` 迫使 23 个工作区在每次刷新时拆成 2 次并发 `POST /sessions/catalog`。
   - `packages/cli/src/serve/server/session-list-etag.ts` 的 `worktreeTargetsStillMatch` 缺少跨请求 single-flight，且每次活会话变动重建 `FastEtagRecord` 都会丢弃已稳定的 `markerStamp`，退回 `preStat + open/read/close + postStat` 三倍文件操作。
   - Web Shell 中 `useWorkspaceSessionLiveState` 在将最新 `GET /workspaces/:ws/sessions` 页提交进 `SessionCatalogStore` 后立即回调 `onCatalogVersionChange(workspaceCwd)`，而 `WebShellSidebar.tsx` 丢弃了 `workspaceCwd` 参数并递增全局 token，触发 `RecentSessions.tsx` 同秒对全部 23 个工作区重发 `POST /sessions/catalog`。

## 2. 目标与范围边界

### 目标

1. 在 `acp-bridge` 内存中权威维护活会话的 `lastUserPromptAt` 与 `recencyAt`，列表丰富阶段直接复用，稳态下活会话的 prompt-time / recency 磁盘读取归零。
2. 为 `enrichPromptTimes`（含 Rust 批量扫描候选收集）增加跨请求 per-file single-flight，支持独立等待者取消隔离与失效防陈旧写回。
3. 当目录 watcher 健康且工作区活跃时，将 `watchedTtlMs`（30 秒）从整份销毁改为原地软重验续期，保留全部未变行的摘要与二级缓存，同时以空闲回收上限（`300 s`）约束内存与文件描述符占用。
4. 为 `worktreeTargetsStillMatch` 增加共享 per-path single-flight 与跨 `FastEtagRecord` 已稳定 `markerStamp` 缓存，在不削弱外部变更立即失效契约（`R1-14` / `#19594`）的前提下显著压低 `304` 开销。
5. 将 `POST /sessions/catalog` 批处理上限从 `20` 提升至 `64`（附旧版 daemon `400` 自动降级回 `20`），并打通 Web Shell `RecentSessions` 与 `SessionCatalogStore` 的新鲜页/在途页复用及脏工作区定向刷新，消除同秒双轨重复请求。

### 非目标与正交边界

为与 0.30.0 其余性能优化切片严格保持正交，本设计**禁止修改**：

- `packages/core/vendor/session-scan/`（切片 B）
- `session-restart-recovery*` 及 `POST /sessions/recovery` 上限（切片 C）
- `packages/cli/src/acp-integration/acpAgent.ts`（`newSession` / hibernation，切片 D）
- `autofix-pr-watches.ts`、`workspace-git.ts`、`git-ignored.ts`、`workspace-session-live-state.ts` 及 `POST /sessions/live-state` 上限（切片 E）
- `packages/core/src/**`（无需改动核心包）

## 3. 详细设计方案

### 3.1 活会话时间轴内存权威化（`packages/acp-bridge` + `session-list.ts`）

- **新增辅助模块 `packages/acp-bridge/src/live-session-timeline.ts`：** 导出 `preloadRestoredSessionTimeline(workspaceCwd, sessionId, runtimeBaseDir)`，在 `restoreSession` 时并行预热 `recencyAt` 与 `lastUserPromptAt`（调用 `getLastUserPromptAt(sessionId, 'active', { preferCache: true })`），读异常时容错返回 `undefined`。
- **`packages/acp-bridge/src/session-control-plane.ts`：**
  - 为 `SessionEntry` 增加 `lastUserPromptAt?: string`，并在 `toSessionSummary(entry)` 中输出（`BridgeSessionSummary` 与 `session-list-live-fingerprint.ts` 已包含 `lastUserPromptAt`，ETag 活会话指纹自动保持一致）。
  - `restoreSession` 并行预热 `recencyAt` 与 `lastUserPromptAt` 并透传给 `createSessionEntry`。
  - 在 `onLastUserPromptRecorded` 回调中同步更新 `entry.lastUserPromptAt = timestamp`（真实用户提问时为 ISO 时间戳，`rewind` / `deleteMessageGroups` 时为 `undefined`），并保留既有的 `SessionService.setLastUserPromptAt` 同步。
  - 在非 managed 引擎的 `rewindSession` 与 `deleteMessageGroups` 完成后防御性清空 `entry.lastUserPromptAt = undefined`，确保旧子进程或 mock 未发送通知时也不会残留 rewind 前的时间戳。
- **`packages/cli/src/serve/server/session-list.ts`：**
  - 从 `bridge.listWorkspaceSessions(workspaceCwd)` 提取持有非空值的 `liveAuthoritativePromptTimes`（`Map<string, string>`）与 `liveAuthoritativeRecencyTimes`（`Map<string, string>`）。
  - `enrichPromptTimes`：命中 `liveAuthoritativePromptTimes` 的活会话直接赋值并跳过批扫候选收集与 `service.getLastUserPromptAt`。未携带内存权威值的活会话（新建尚无提问、刚 rewind 后、managed 引擎或旧 mock）平滑回退既有磁盘读取。
  - `enrichRecencyTimes`：命中 `liveAuthoritativeRecencyTimes` 的活会话把权威值并入展示用 `recencyAt`（取行内值、内存权威值与已缓存持久化值三者中较晚者），分页持久化下界 `persistedTimes` 取 `recencyCache?.get(session.sessionId)?.value ?? session.createdAt`，零 `service.getSessionRecencyAt` 读盘调用。内存权威值**刻意不参与**下界链：它可能比任何持久化值都新，若以其作下界会在游标携带的会话 ID 到达其持久化位置之前就将其丢弃。

### 3.2 跨请求 per-file prompt-time single-flight

- **新增模块 `packages/cli/src/serve/server/session-list-prompt-time-flight.ts`：**
  - 维护进程级在途表，键为 `${filePath}\0${allowSidecarWrite ? 'w' : 'r'}\0${preferCache ? 'c' : 'f'}`，严格隔离只读不可信工作区与可写信任工作区及 `preferCache` 语义。
  - `hasActivePromptTimeFlight(key)`：在 `enrichPromptTimes` 调用 `collectPromptTimeScanBatchCandidates` **之前**检查，避免并发请求对已有在途读取的大文件再次发起重复的 Rust `prompt-time-batch` 扫描。
  - `runPromptTimeSingleFlight(key, signal, runner)`：内部独立 `AbortController` + `waiterCount` 引用计数。单个等待者取消仅拒绝其自身 Promise；全部等待者均取消时才中止底层任务并卸载。
  - `invalidatePromptTimeFlights(scopePrefix?, sessionId?)`：在缓存失效、`reconcileWorkspaceSessionListCache` 或 watcher 收到 `.jsonl` / `.prompt-time.json` 变更事件时，将匹配中的在途任务标记 `stale = true` 并移出活动表。过期任务结算时不会写回 `promptTimesBySessionId`，失效后新到达的请求直接启动新一轮读取。

### 3.3 健康 watcher 30 秒软重验与 5 分钟空闲回收

- **新增辅助模块 `packages/cli/src/serve/server/persisted-session-list-soft-refresh.ts`：**
  - 在 `watchedTtlMs`（`30 s`）软重验点触发，且仅在 watcher 健康并支持增量刷新时启用。
  - 通过 `stat(watchDir)` 校验目录 `(dev, ino)` 身份，对比 `readdir(watchDir)` 与 `knownRelevantNames` 捕获任何静默漏报的增删，并复用异步目录指纹（大目录走 Rust `dir-fingerprint`）比对既有文件时间戳以捕获静默漏报的原地修改。
  - 返回 `{ kind: 'unchanged' }`、`{ kind: 'incremental', dirtyFiles }`（变更数 `<= MAX_INCREMENTAL_DIRTY_FILES`）或 `{ kind: 'full_rescan' }`（目录替换、权限异常或变更超限时 fail-closed）。
- **`packages/cli/src/serve/server/persisted-session-list-cache.ts` 与 `session-list.ts`：**
  - `PersistedSessionListCacheOptions` 新增可选 `watchedIdleEvictMs?: number`（默认 `undefined`，保持所有既有单测的硬过期契约不变）。
  - `session-list.ts` 配置 `PERSISTED_SESSION_LIST_WATCHED_IDLE_EVICT_MS = 300_000`（5 分钟空闲回收），`PERSISTED_SESSION_LIST_WATCHED_TTL_MS = 30_000` 保留为软重验间隔。
  - 软监视快照行为：
    - 维护 `lastRevalidatedAt`、`lastAccessedAt` 与软重验文件戳表 `softRevalidateStamps`。
    - 回收定时器按 `watchedIdleEvictMs` 调度：到期若距 `lastAccessedAt < watchedIdleEvictMs` 且 watcher 仍健康，则顺延剩余空闲时长而不销毁快照。
    - 读路径 `lookup()` 在 `now - lastRevalidatedAt >= watchedTtlMs` 时执行 single-flight 软重验：无变化则原地推进 `lastRevalidatedAt`（完整保留 11,555 条摘要、`promptTimesBySessionId`、`recencyBySessionId` 及 `WeakMap` 行 sidecar）；有界变化则仅对漂移文件跑 `runIncrementalRefresh`（其余未变行及缓存全量保留）；watcher 异常或校验失败立即 fail-closed 回退短 `ttlMs` 与全量冷扫。
    - `peekFreshVersion()` 同步感知 `softWatchedMode`（按 `lastRevalidatedAt` 与 `lastAccessedAt` 判定），使快 `304` 跨越 30 秒边界后持续命中。

### 3.4 304 共享 stat 缓存、批处理上限 64 与 Web Shell 请求收敛

- **共享 worktree stat single-flight 与已稳定 marker stamp 缓存（`packages/cli/src/serve/server/session-list-worktree-stat-cache.ts` + `session-list-etag.ts`）：**
  - 对并发 304 与 ETag 记录路径上的 `lstat`（`readRegularFileStamp`、`isPathAbsent`）、`lstat + realpath`（`readDirectoryLstatStamp`）及 `readWorktreeSessionMarker` 提供 per-path in-flight single-flight（带等待者取消隔离）。
  - 维护有界（2,048 条目）的 `sharedWorktreeMarkerStamps` 缓存，由 `clearSessionListEtagCache()` 一并清空。活会话更新重建 `FastEtagRecord` 或同一工作区存在多查询变体时，直接命中已稳定 stamp，仅需 1 次 `lstat` 替代 `preStat + open/read/close + postStat`，同时保持外部 marker 改写、软链替换或删除在亚毫秒级立即失效。
- **`POST /sessions/catalog` 批处理上限 `20` → `64`：**
  - 在 `packages/cli/src/serve/workspace-route-runtime.ts` 新增导出 `MAX_CATALOG_BATCH_WORKSPACES = 64`（保持 `MAX_BATCH_WORKSPACES = 20` 不动，不触碰 `live-state` / `recovery` 路由）。
  - `packages/cli/src/serve/routes/session-catalog.ts` 改用 `MAX_CATALOG_BATCH_WORKSPACES`，并同步更新 `docs/developers/daemon-rest-api.openapi.json`、`docs/developers/qwen-serve-protocol.md`、`rest-integration-docs-contract.test.ts` 与 `session-catalog.test.ts`。
- **Web Shell 请求收敛（`packages/web-shell`）：**
  - 将 `RecentSessions.tsx` 中的 `RECENT_CATALOG_BATCH_MAX_WORKSPACES` 从 `20` 提升至 `64`，并在对接旧版 daemon 返回 HTTP `400`（分块 `> 20`）时按 `client` 自动降级回 `20` 重试一次。
  - 在 `SessionCatalogStore` 新增只读方法 `getFreshWorkspacePage` 与 `getFreshOrInFlightWorkspacePage`，匹配兼容工作区查询（`archiveState`、`sortBy`、`view`、`group`、`sourceType`、`sourceId`、`parentSessionId`、`conversationKind` 严格一致、`cursor === undefined`、`pageSize >= requestedPageSize`、未失效且非陈旧）。
  - `WebShellSidebar.tsx` 记录 `onCatalogVersionChange(workspaceCwd)` 传入的脏 `workspaceCwd` 集合并透传给 `RecentSessions`。
  - `RecentSessions.tsx` 优先复用 `SessionCatalogStore` 中 `1,500 ms` 内的新鲜页或在途页（当复用页已覆盖 `LIMIT` 条有效行或无 `nextCursor` 时直接跳过网络请求），并在定向 live-state 唤醒时仅刷新实际变更的工作区（若 `SessionCatalogStore` 刚经 `GET /workspaces/:ws/sessions` 拉回该工作区，则零 `POST /sessions/catalog`）。

## 4. 风险与缓解

| 风险                                                             | 缓解措施                                                                                                                                                                         |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rewind` 或 `deleteMessageGroups` 后 `lastUserPromptAt` 残留旧值 | `onLastUserPromptRecorded(entry, undefined)` 立即清空 `entry.lastUserPromptAt`，且 `rewindSession` / `deleteMessageGroups` 完成后亦防御性清空，下次读取自动回退磁盘重算。        |
| 不可信只读工作区误用可写 sidecar 在途读                          | prompt-time single-flight 键包含 `allowSidecarWrite` 与 `preferCache`，读写路径严格隔离。                                                                                        |
| 软重验期间 OS watcher 静默丢事件                                 | 每 `watchedTtlMs`（`30 s`）软重验均校验目录 `(dev, ino)`、`readdir` 增删及文件时间戳漂移，遇目录替换、异常或漂移超过 `MAX_INCREMENTAL_DIRTY_FILES` 时 fail-closed 回退全量扫描。 |
| 非活跃工作区长期占用内存与 watcher fd                            | `watchedIdleEvictMs = 300_000` 在连续 5 分钟无访问后强制回收快照并关闭 watcher。                                                                                                 |
| 304 缓存遮蔽外部 worktree 删除或改写                             | `session-list-worktree-stat-cache.ts` 仅做在途合并与已稳定 `markerStamp` 跨记录复用（仍做 1 次 `lstat` 校验），不做盲目 TTL，100% 保持 R1-14 / `#19594` 立即失效语义。           |
| 新版 Web Shell 对接旧版 daemon 发送超过 20 个工作区              | `RecentSessions` 在 `> 20` 批收到 HTTP `400` 时按 `client` 记忆降级至 `20` 并重试一次。                                                                                          |

## 5. 验证计划与验收标准

1. **单元测试（按主题拆分新测试文件 + 更新既有契约测试）：**
   - `packages/acp-bridge/src/live-session-timeline.test.ts`：覆盖 restore 预热 `lastUserPromptAt` / `recencyAt`、`onLastUserPromptRecorded` 实时更新、`rewindSession` / `deleteMessageGroups` 清空及 `toSessionSummary` 导出。
   - `packages/cli/src/serve/server/session-list-live-authority.test.ts`：覆盖活会话零 `getLastUserPromptAt` / `getSessionRecencyAt` 读盘、缺省/rewind 后回退读盘，以及跨请求 per-file single-flight（含批扫候选去重、等待者取消隔离与失效防陈旧写回）。
   - `packages/cli/src/serve/server/persisted-session-list-soft-refresh.test.ts`：覆盖 30 秒软重验保留快照身份与 `promptTimesBySessionId` / `recencyBySessionId` / `WeakMap` 行 sidecar、增量捕获静默增删改、目录替换与 watcher 报错 fail-closed、以及超过 `watchedIdleEvictMs` 空闲回收并关闭 watcher。
   - `packages/cli/src/serve/server/session-list-worktree-stat-cache.test.ts`：覆盖并发 304 single-flight 去重、跨记录已稳定 `markerStamp` 复用与改写/删除立即失效。
   - `packages/web-shell/client/components/sidebar/RecentSessions.batch-dedup.test.tsx`：覆盖 64 工作区分批、旧版 daemon `400` 降级回 20、`SessionCatalogStore` 新鲜/在途页复用与定向脏工作区唤醒消除重复 `POST /sessions/catalog`。
2. **真实隔离 Daemon A/B 实测与变异见证：**
   - 在隔离 `HOME` 与临时端口启动真实 `qwen serve`，构造多工作区与持续追加写入的大型活跃 `.jsonl` 语料。
   - 交错对比基线（`d5c5d3df4627`）与改后在 `POST /sessions/catalog`、`GET /workspaces/:ws/sessions`（含 200 与 304）、跨 30 秒边界以及 Rust 扫描器读盘字节（`rchar`）/ CPU 上的真实 A/B 指标。
   - 对核心守卫（活会话权威跳过读盘、per-file single-flight、软重验快照保留、worktree stamp 共享）执行变异见证。
3. **仓库门禁：** `npm run build && npm run typecheck`、变更相关 vitest 定向测试、`node scripts/ts-file-size-ratchet.mjs`、`.github/scripts/check-test-file-size.mjs`，以及全部变更文件的 eslint 与 prettier 检查通过。
