> 语言: [English](./2026-12-14-macos-unwatched-session-catalog-cache.md) | **简体中文**

# macOS 无 Watcher 会话目录缓存：分层校验与原地续期设计

- **状态**：提案中
- **作者**：Qwen Code Daemon 性能优化线（P1-A）
- **日期**：2026-12-14
- **关联文档**：
  - [PR #19295](https://github.com/QwenLM/qwen-code/pull/19295) — 在 macOS 上禁用 `PersistedSessionListCache` 的原生 `fs.watch`
  - [2026-12-03 Rust 会话扫描器](./2026-12-03-rust-session-scanner.zh-CN.md) — Rust `scan-catalog` 与 `dir-fingerprint` 架构
  - [PR #20494](https://github.com/QwenLM/qwen-code/pull/20494)（`b4ed9e0057`）— 已合入的 healthy-watcher 软续期（`persisted-session-list-soft-refresh.ts`）与共享 `watchedIdleEvictMs` / `softWatchedMode` 生命周期

---

## 1. 问题背景与实测瓶颈

在 macOS（`process.platform === 'darwin'`）上，`PersistedSessionListCache` 刻意禁用了原生目录 `fs.watch`（PR `#19295`）。原因是 libuv 将进程内所有 FSEvents 句柄复用到单一共享 CFRunLoop 线程，并在 `FSWatcher.close()` 时在 JS 主线程上同步执行 `uv_sem_wait()`；多工作区缓存集中过期时曾导致 Daemon 主循环冻结 85–200 秒。

**不可违背的安全红线**：macOS 上严禁重新开启原生 `fs.watch`。全部优化必须严格在无 watcher（基于 `dirFingerprint` 的 stat/指纹）路径内完成。

在运行 12.78 小时的本机 macOS v0.30.0 Daemon（最大工作区 `chats/` 含 3,555 个文件 / 1,448 个 `.jsonl` 转录文件）上，Web Shell 稳态轮询（`p50 = 10.09 s`）在无 watcher 路径上叠加命中了四重瓶颈：

1. **2 秒 ETag 必穿（`UNWATCHED_ETAG_MAX_AGE_MS = 2_000`）**：
   - `packages/cli/src/serve/server/persisted-session-list-cache.ts` 在 `now - value.lastVerifiedAt >= this.ttlMs`（`2_000 ms`）时直接让 `peekFreshVersion()` 返回 `undefined`。
   - `packages/cli/src/serve/server/session-list-etag.ts` 在 `!fresh.hasHealthyWatcher && Date.now() - record.recordedAt >= UNWATCHED_ETAG_MAX_AGE_MS`（`2_000 ms`）时同样拒绝 fast-304。
   - 前端每 ~10 秒轮询一次，导致稳态轮询 100% 穿透 fast-304。实测带 ETag 的 `POST /sessions/catalog` 在 `< 2 s` 时仅需 **10.0 ms**（`1.2 KB`，6 工作区全 304），间隔 **2.2 s** 即回弹至 **62.2 ms**（`42.1 KB`）；848 次累计耗时 **68.6 s**（avg 80.9 ms，p95 187 ms，max 1,234 ms）。
2. **每 10 秒全目录 `lstat`**：
   - 回退进入 `PersistedSessionListCache.lookup()` 后，`now - value.lastVerifiedAt >= this.ttlMs` 强制 `forceFullStat = true`，导致 `packages/cli/src/serve/server/persisted-session-list-cache-fs.ts` 中的 `verifyCatalogDirFreshAsync()` 对全部 3,555 个文件重算目录指纹（拉起 `dir-fingerprint` 或发起数千次 `lstat`），即使目录中没有任何文件变化。
   - 主 Daemon 的 4 条 libuv FS 线程累计消耗 **54 s** 纯内核态 syscall CPU 时间。
3. **30 秒整槽硬淘汰**：
   - `watchedTtlMs = 30_000` 到期直接销毁整个 `CachedSnapshot` 及其内存二级缓存（`promptTimesBySessionId`、`recencyBySessionId`），即使目录完全静止，也会每 30 秒触发一次全量冷扫（3,555 文件工作区单次 ~161.6 ms）。
4. **活跃会话 `reconcile()` 整槽失效**：
   - `PersistedSessionListCache.reconcile()` 要求 `slot.watcher !== undefined && value.lightweightWatcherMode`。在 macOS 上退化为 `invalidateSlot()`，任意活跃会话更新一轮都会清空全部 1,448 条缓存摘要并重跑冷扫。

### 与已合入 PR `#20494` 的对齐与正交边界

PR `#20494`（`b4ed9e0057`）已合入软续期（`persisted-session-list-soft-refresh.ts`）、`watchedIdleEvictMs`（`300_000 ms`）、`softWatchedMode`、`lastRevalidatedAt`、`lastAccessedAt` 以及用于 prompt-time 飞行失效的 `onPromptTimeDirty`，但仍遗留无 watcher（macOS）路径的四大瓶颈：`peekFreshVersion()` 的 2 秒与 30 秒截断、`UNWATCHED_ETAG_MAX_AGE_MS = 2_000`、每 10 秒全目录 `forceFullStat` 扫描以及无 watcher `reconcile()` 整槽失效。

为保持正交且不重复维护两套生命周期状态，本设计直接复用 PR `#20494` 的 `watchedIdleEvictMs`、`softWatchedMode`、`lastRevalidatedAt`、`lastAccessedAt` 与 `onPromptTimeDirty` 底座，并将新增的无 watcher 分层校验与续期逻辑独立抽离至专用模块：

- `packages/cli/src/serve/server/persisted-session-list-unwatched-revalidation.ts`

对 `persisted-session-list-cache.ts`、`session-list-etag.ts` 和 `session-list.ts` 仅做精简的无 watcher 分支接线，不扰动 healthy-watcher（`lightweightWatcherMode`）路径。

---

## 2. 正确性不变量与文件系统变更模型

无 `fs.watch` 环境下，所有磁盘变更按是否改变父目录 `stat(chatsDir)` 分为两类：

| 变更类型                                                                                                                                                                                              | 是否改变 `stat(chatsDir)`（`dev`/`ino`/`mtimeMs`/`ctimeMs`） | 本设计的检出机制                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| 新建、删除、重命名 `.jsonl` 或 `.title.json`（Daemon 或外部 CLI）                                                                                                                                     | **是**                                                       | 下一次 `stat(chatsDir)` 立即检出                                                                                              |
| 原子 tmp+rename 写入任意 sidecar（`.artifacts.json`、`.pr.json`、`.goal.json`、`.worktree.json`、`.prompt-time.json`、`.recency.json`）                                                               | **是**                                                       | 下一次 `stat(chatsDir)` 立即检出                                                                                              |
| 目录被删除、重建或替换（`dev`/`ino` 变化或 `ENOENT`）                                                                                                                                                 | **是**                                                       | 下一次 `stat(chatsDir)` 立即检出 → 淘汰并冷扫                                                                                 |
| 本 Daemon 活跃会话轮次变化或 `reconcile(scope, { sessionIds })`                                                                                                                                       | 不一定（原地追加不改目录时钟）                               | 通过 `liveFingerprint` + `slot.dirtyFiles` 增量标脏立即检出（零冷扫）                                                         |
| 组织信息变更（`session-organization.json`）或 `chats/` 外部 worktree marker 变更                                                                                                                      | 在 `chats/` 外                                               | 沿用现有 `readOrgStamp()` 与 `worktreeTargetsStillMatch()` 立即检出                                                           |
| **对已存在的 `.jsonl` 或 `.title.json` 原地追加/覆写**（同 inode，如外部 CLI）                                                                                                                        | **否**                                                       | 热层 `lstat`（最新 Top-K + Daemon 活跃会话 + 当前展示页）每 `ttlMs`（2 s）检出；冷层全量指纹兜底每 `watchedTtlMs`（30 s）检出 |
| **对已存在的行 sidecar 原地追加或原地覆写**（典型如 `.ledger.jsonl` 原地追加，或非原子覆写 `.artifacts.json` / `.pr.json` / `.goal.json` / `.worktree.json` / `.prompt-time.json` / `.recency.json`） | **否**                                                       | 每次 fast-304 校验当前页已存在行 sidecar 的 `lstat` 印记（`< 0.5 ms`），立即检出                                              |
| 同粗粒度时钟 tick（`COARSE_FS_CLOCK_TICK_MS = 50 ms`）内多次修改 / ABA                                                                                                                                | `mtimeMs` 可能相同                                           | 沿用 `clockTickSettled` 守卫：未过 50 ms 稳定窗前拒绝 fast-304 并强制重验                                                     |

---

## 3. 架构与详细设计

### 3.1 复用 `watchedIdleEvictMs` 与 `softWatchedMode` 实现原地续期

直接复用 `PersistedSessionListCacheOptions.watchedIdleEvictMs`（在 `session-list.ts` 中配置为 `PERSISTED_SESSION_LIST_WATCHED_IDLE_EVICT_MS = 300_000 ms`，5 分钟）及 `CachedSnapshot` 既有的 `softWatchedMode`、`lastRevalidatedAt`、`lastAccessedAt` 字段：

- 未传 `watchedIdleEvictMs` 的调用方保持既有 30 秒硬过期语义，确保向后兼容。
- 仅当以下条件**全部满足**时，快照进入无 watcher 软指纹模式（`isUnwatchedSoftFingerprint`）：
  1. `softWatchedMode === true`（`watchedIdleEvictMs > watchedTtlMs`、`effectiveTtlMs === watchedTtlMs`、`supportsIncrementalRefresh === true` 且 `watchDir !== undefined`）
  2. `slot.watcher === undefined` 且 `!value.lightweightWatcherMode`（无原生 watcher）
  3. `dirFingerprint !== undefined`（`missing`、`oversized`、`stat_failed` 一律 fail-closed 回短 TTL `2_000 ms`）

每个无 watcher 软指纹 `CachedSnapshot` 挂载 `unwatchedState: UnwatchedFingerprintState`：

```ts
export interface UnwatchedFingerprintState {
  hotFiles: string[];
  pinnedHotFiles: Set<string>;
  pendingDirReconcile: boolean;
  reconcileEpoch: number;
}
```

生命周期规则：

- **空闲淘汰定时器与内存上限（`scheduleExpiry` / `evictFor`）**：直接复用 `PersistedSessionListCache` 的 `watchedIdleEvictMs` 空闲重调度与 `maxRetainedSummaries`（50,000）下的 `lastAccessedAt` LRU 淘汰。
- **30 秒原地续期（`isUnwatchedFullVerifyDue`）**：当 `now < value.lastRevalidatedAt || now - value.lastRevalidatedAt >= value.ttlMs`（`30_000 ms`）时，**不销毁槽位**，`lookup()` 与 `peekFreshVersion()` 均共享 single-flight 全目录指纹校验（`verifyCatalogDirFreshAsync(..., forceFullStat = true)`）：
  - `'fresh'`：原地更新 `value.lastRevalidatedAt`、`value.lastVerifiedAt`、`value.lastAccessedAt`，刷新 `hotFiles`，完整保留快照及 `promptTimesBySessionId`、`recencyBySessionId` 二级缓存（零冷扫）。
  - `'content_changed'`：走 `tryFingerprintIncrementalRefresh`（最多 `MAX_INCREMENTAL_DIRTY_FILES = 64` 个脏文件），更新 `dirFingerprint` 与 `hotFiles` 并以 `captureStartedAt` 锚定原地续期（零冷扫）。
  - `'dir_replaced'`、变化文件超过 64 个、`refreshFiles` 失败或返回 `undefined`、`oversized` 或 `stat_failed`：fail-closed 整槽淘汰并执行全量冷扫。

### 3.2 分层校验（目录 `stat` → 热层 `lstat` → 30 秒冷层全量兜底）

#### 热层文件选择（`selectHotTierFiles`）

- 常量：`UNWATCHED_HOT_TIER_MAX_FILES = 64`（同时附带已存在于 `dirFingerprint.relevantFiles` 中的配对 `.title.json` / `.jsonl`，总计上限 `96`）。
- 若 `fp.relevantFiles.size <= 64`：热层即**全部 `fp.relevantFiles`**，以 `< 1 ms` 并发 `lstat` 达到 100% 全量精度，且零 Rust 子进程开销。
- 若 `fp.relevantFiles.size > 64`：按 `Math.max(stamp.mtimeMs, stamp.ctimeMs)` 降序选取前 64 个文件，并附带其已存在的配对 `.title.json` / `.jsonl`。
- 并集覆盖：
  - `unwatchedState.pinnedHotFiles`（上限 `UNWATCHED_PINNED_HOT_MAX_FILES = 64`，由 `reconcile(scope, { sessionIds })` 写入）。
  - 调用方传入的 `focusSessionIds`（由 `session-list-etag.ts` 传入当前页 `record.pageSessionIds`），按 `storageMetaById` 及规范 `<id>.jsonl` / `<id>.title.json` 映射，确保翻页到历史老页时同样获得热层覆盖。

#### 校验状态机

每次对可续期无 watcher 槽位调用 `peekFreshVersion()` 或 `lookup()` 时：

1. **硬过期检查**：若 `now < value.lastAccessedAt || now - value.lastAccessedAt >= watchedIdleEvictMs`，fail-closed（`peekFreshVersion` 返回 `undefined`；`lookup` 淘汰重扫）。否则更新 `value.lastAccessedAt = now`。
2. **目录 `stat(watchDir)`（`< 0.05 ms`）**：
   - 目录缺失、非目录或 `dev`/`ino` 变化 → `dir_replaced`（`peekFreshVersion` 返回 `undefined`；`lookup` 淘汰重扫）。
   - `dirClockChanged || !fp.clockTickSettled`：
     - 在 `peekFreshVersion` 中：立即返回 `undefined`，退出 fast-304，让请求进入 `lookup()` + `listWorkspaceSessionsForResponse()` 捕获新文件或新写入/原子替换的 sidecar。
     - 在 `lookup()` 中：执行 `revalidateCachedDirectory(..., forceFullStat = true)`：
       - 返回 `'fresh'`（说明仅非 catalog 文件如 `.artifacts.json` 或 `.prompt-time.json` 改变了目录 mtime）：递增 `slot.sidecarVersion`（防旧 ETag 误用）、通知 `onPromptTimeDirty(scope, null, 'sidecar')`、续期 `lastRevalidatedAt`/`lastVerifiedAt`/`lastAccessedAt`、清除 `pendingDirReconcile`；若 `slot.dirtyFiles` 非空则继续执行 `runIncrementalRefresh`。
       - 返回 `'content_changed'`：执行 `tryFingerprintIncrementalRefresh`（先等待既有 `inFlightRefresh` 完成并合并已有 `slot.dirtyFiles`）并原地续期。
       - 返回 `'dir_replaced'`：淘汰并全量冷扫。
3. **稳态路径（`dirClockChanged === false && fp.clockTickSettled === true`）**：
   - **待处理目录对账（`pendingDirReconcile === true`）**：
     - `peekFreshVersion` 返回 `undefined`。
     - `lookup()` 执行一次 `readdir(watchDir)`（`< 0.3 ms`）核对相对 `fp.relevantFiles` 是否有增删文件名，并合并入 `slot.dirtyFiles`（配合 `reconcileEpoch` 防并发竞态，连续两次漂移 fail-closed 回退全扫）。若有文件名增删则回退全量指纹 diff；否则仅对 `slot.dirtyFiles` 执行 `runIncrementalRefresh`，并用 pre/post `lstat` 校验后更新 `fp.relevantFiles` 中的单个文件印记。
   - **冷层全量兜底到期（`now < value.lastRevalidatedAt || now - value.lastRevalidatedAt >= value.ttlMs`）**：
     - `lookup()` 与 `peekFreshVersion()` 共享 single-flight `revalidateCachedDirectory(..., forceFullStat = true)`。
     - 若 `'fresh'` 且校验前后 `dirMtimeMs`/`dirCtimeMs` 未变：原地续期 `lastRevalidatedAt`/`lastVerifiedAt`/`lastAccessedAt`、刷新 `hotFiles`，`peekFreshVersion()` 直接返回 `fingerprintVerified: true`（跨 30 秒边界依然命中 fast-304，零冷扫且免重跑 `listWorkspaceSessionsForResponse`）。
     - 若 `'fresh'` 但并发发生过 `dirClockChanged`：递增 `slot.sidecarVersion` 并调用 `onPromptTimeDirty(scope, null, 'sidecar')`，`peekFreshVersion()` 返回 `undefined` 确保不掩盖 sidecar 更新。
     - 若 `'content_changed'` 或 `'dir_replaced'`：`peekFreshVersion()` 返回 `undefined`，`lookup()` 执行增量刷新或全量冷扫。
   - **热层校验到期（`now < value.lastVerifiedAt || now - value.lastVerifiedAt >= this.ttlMs`）**：
     - 执行 single-flight 基线热层探测（`probeHotTierFilesAsync`：16 路并发 `lstat` 扫描 `hotFiles ∪ pinnedHotFiles`，通常 64–96 个文件，`< 1.5 ms`）。检出转录文件变更时标脏 `slot.dirtyFiles` 并调用 `onPromptTimeDirty(scope, sessionId, 'transcript')`。
     - 在 `peekFreshVersion()` 中，对 `focusSessionIds` 里不在基线热集合中的差集文件使用调用方 `signal` 补充 `lstat`（首页差集为 0，历史翻页最多 ~20 个）。
     - 异常与变化处理：
       - 任意非 `ENOENT` 的 `lstat` 错误（如 `EACCES`）→ fail-closed（`stat_failed`，交由既有错误/重试合流路径处理）。
       - 任意 `ENOENT` 或探测后 `stat(watchDir)` 时钟变化 → 目录结构发生变动；`peekFreshVersion()` 返回 `undefined`，`lookup()` 走全量目录 diff。
       - 检出文件印记变化（`ino`/`size`/`mtimeMs`/`ctimeMs` 不一致）→ 将变动文件名加入 `slot.dirtyFiles`（超过 64 个或不支持增量刷新时淘汰重扫）。`peekFreshVersion()` 返回 `undefined`；`lookup()` 仅对脏文件跑 `runIncrementalRefresh`，在 pre/post `lstat` 一致时更新 `fp.relevantFiles`（若新印记尚在 50 ms 粗时钟窗内则置 `fp.clockTickSettled = false`）。
       - 零变化 → 更新 `value.lastVerifiedAt = probeStartedAt`，`peekFreshVersion()` 返回 `fingerprintVerified: true`，`lookup()` 返回 `cache_hit`。
   - **`ttlMs` 窗口内（`0 <= now - value.lastVerifiedAt < this.ttlMs`）**：
     - 基线热集合已在 2 秒内验证过，且刚经 `stat(watchDir)` 确认目录身份与时钟未变。
     - 在 `peekFreshVersion()` 中，若 `focusSessionIds` 含不在 `hotFiles ∪ pinnedHotFiles` 的冷页文件，仅校验该差集，避免翻页请求借用首页验证窗口。
     - 返回 `fingerprintVerified: true`。

### 3.3 无 Watcher Fast-ETag 扩展与当前页行 Sidecar 印记校验

在 `packages/cli/src/serve/server/persisted-session-list-cache.ts` 中：

- 无 watcher 槽位严格保持 `hasHealthyWatcher: false`，确保全部既有消费者（`session-list.ts` 的 `isWatcherHealthy()`、`standalone-session-service.ts`、`session-list-etag.test.ts` 的 `R3-21`）语义零破坏。
- 在 `PersistedSessionListFreshVersion` 新增向后兼容的可选字段：
  - `fingerprintBacked?: boolean`（`getCurrentVersions` 返回，表示槽位处于无 watcher 可续期指纹模式）
  - `fingerprintVerified?: boolean`（`peekFreshVersion` 返回，表示已通过目录 + 热层/焦点校验）

在 `packages/cli/src/serve/server/session-list-etag.ts` 中：

- 新增 `UNWATCHED_FINGERPRINT_ETAG_MAX_AGE_MS = 300_000`，同时保留 `UNWATCHED_ETAG_MAX_AGE_MS = 2_000` 供降级/未追踪条目 fail-closed 使用。
- 在 `recordSessionListResponseEtag()` 中，当 `!versions.hasHealthyWatcher && versions.fingerprintBacked === true` 时：
  - 探测当前页每个 `pageSessionId` 在 `chatsDir` 下的 7 类行 sidecar（`.artifacts.json`、`.pr.json`、`.goal.json`、`.worktree.json`、`.prompt-time.json`、`.recency.json`，`archiveState === 'active'` 时含 `.ledger.jsonl`）。
  - 仅记录**实际存在**的文件及其 `lstat` bigint 印记（`dev`、`ino`、`nlink`、`size`、`mtimeNs`、`ctimeNs`）。
  - 将 50 ms 稳定窗校验锚定在 `Math.min(capture.startedAtMs, Date.now())` 并使用精确 BigInt 纳秒比较，防止在响应读取与 ETag 记录之间发生的原地 sidecar 写入把新印记错误绑定到旧响应体上。
  - 若存在非法路径 sessionId、非 `ENOENT` `lstat` 错误、任一已存在 sidecar 相对锚定参考时钟尚未过 50 ms 稳定窗、或已存在 sidecar 总数超过 `MAX_UNWATCHED_TRACKED_SIDECARS = 256`，一律 fail-closed（`unwatchedSidecarsTracked = false`）。
  - 为何无需追踪不存在的 sidecar：从无到有创建新文件必然改变 `chatsDir` 的 `mtimeMs`/`ctimeMs`，会被 `stat(chatsDir)` 立即捕获。
- 在 `checkFastSessionListNotModified()` 中：
  - 向 `peekFreshPersistedSessionListVersions()` 传入 `record.pageSessionIds` 作为 `focusSessionIds`。
  - 计算 `etagAgeMs = Date.now() - record.recordedAt`；若 `etagAgeMs < 0`（时钟回拨），fail-closed。
  - 若 `fresh.hasHealthyWatcher`：沿用现有 healthy-watcher 路径。
  - 否则若 `fresh.fingerprintVerified && record.unwatchedSidecarsTracked`：
    - 若 `etagAgeMs >= UNWATCHED_FINGERPRINT_ETAG_MAX_AGE_MS`，拒绝 fast-304。
    - 并发 `lstat` 校验 `record.unwatchedSidecarChecks`（通常 20–40 个文件，`< 0.5 ms`）；任意缺失或印记漂移立即失效并回退返回最新 `200`。
  - 否则：严格按 `etagAgeMs >= UNWATCHED_ETAG_MAX_AGE_MS`（`2_000 ms`）fail-closed。

### 3.4 无 Watcher 指纹槽位的增量 `reconcile()`

在 `PersistedSessionListCache.reconcile()` 中：

- 当无原生 watcher 但槽位持有有效且未硬过期的 `unwatchedState` + `dirFingerprint` + `supportsIncrementalRefresh`（且无进行中的 `inFlight`/`inFlightRefresh`/`revalidation`）时，不再调用 `invalidateSlot()` 整槽销毁：
  - 递增 `slot.sidecarVersion` 与 `unwatchedState.reconcileEpoch`，置 `unwatchedState.pendingDirReconcile = true`。
  - 用相同的路径安全过滤校验 `options?.sessionIds`，结合 `storageMetaById` 大小写不敏感解析文件名，加入 `slot.dirtyFiles` 与 `unwatchedState.pinnedHotFiles`（超 64 条时按最旧淘汰），并精准触发 `onSidecarDirty`、`onSidecarMaskDirty`、清理 `promptTimesBySessionId` 与 `recencyBySessionId`。
  - 若 `slot.dirtyFiles.size > MAX_INCREMENTAL_DIRTY_FILES`，仍降级回 `invalidateSlot()`。
- 未启用 `unwatchedState` 的槽位（例如不带 `watchDir`/`refreshFiles`/`watchedIdleEvictMs` 的默认实例）保持既有 `invalidateSlot()` 行为。

---

## 4. 边界条件与对抗场景分析

| 对抗场景                                                                                       | 预期行为                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 外部 CLI 新建 `.jsonl` 会话                                                                    | 下一次请求 `stat(chatsDir)` 立即发现时钟变化 → `peekFreshVersion` miss → `lookup` 增量刷新新文件 → 立即返回 `200`                                                    |
| 外部 CLI 对近期/当前页 `.jsonl` 原地 `append`                                                  | `ttlMs`（2 s）内合并；`>= 2 s` 热层 `lstat` 检出 `size`/`mtime` 漂移 → 标脏 → `peekFreshVersion` miss → `lookup` 仅增量刷新该文件（零冷扫、零全目录 `lstat`）→ `200` |
| 外部 CLI 对远古冷层 `.jsonl`（排名 > 64 且不在当前页）原地 `append`                            | 在 `watchedTtlMs`（30 s）冷层全量兜底续期时检出 → 仅增量刷新该文件（零冷扫）→ `200`                                                                                  |
| 外部 CLI 删除或归档 `.jsonl`                                                                   | `stat(chatsDir)` 立即变化（且热层遇 `ENOENT` 回退全量 diff）→ 增量移除 → `200`                                                                                       |
| 原子更新 `.title.json` 或行 sidecar（`.artifacts.json`、`.pr.json`、`.worktree.json`）         | `stat(chatsDir)` 立即变化 → `peekFreshVersion` miss → `lookup` 增量刷新 `.title.json` 或对非 catalog sidecar 递增 `sidecarVersion` → 立即返回 `200`                  |
| 对已存在 `.ledger.jsonl` 原地 `append`（同 inode，不改 `chatsDir` mtime）                      | 当前页 `unwatchedSidecarChecks` 下一次条件请求即检出印记漂移（`< 0.5 ms`）→ 立即返回 `200`                                                                           |
| 隐藏 subagent `.jsonl` 原地 `append`                                                           | 热层检出变化 → `refreshFiles` 返回同一快照引用 → `contentVersion` 不变、更新 `fp.relevantFiles` 印记 → 后续轮询继续命中 fast-304，不抖动                             |
| 热/冷层探测并发请求且单个调用方取消（abort）                                                   | 共享探测使用 `waitForSessionListLoad` 引用计数 `AbortController`；单 waiter 取消不中断共享探测；全部 waiter 取消时中止并清理                                         |
| 系统时钟回拨（`now < lastVerifiedAt` / `lastRevalidatedAt` / `lastAccessedAt` / `recordedAt`） | 所有时间差比较一律 fail-closed，触发重验、回退 `lookup` 或淘汰                                                                                                       |
| 超大目录（`> 50,000` 文件）或持续 `EACCES`                                                     | 无 `dirFingerprint` 或 `stat_failed` → 不启用 `unwatchedState`，fail-closed 回短 TTL `2_000 ms` 与既有共享重试路径                                                   |
| 空闲工作区内存上限                                                                             | `watchedIdleEvictMs`（300 s）无访问后自动淘汰，或由 `maxRetainedSummaries`（50,000）按 LRU 提前淘汰                                                                  |

---

## 5. 验证与验收标准

1. **单元测试覆盖**：
   - macOS 无 watcher 下外部新建、删除、重命名与目录替换立即失效。
   - 外部对热层/当前页 `.jsonl` 原地追加在 `ttlMs`（2 s）后经热层 `lstat` 检出，零全目录 `lstat`、零冷扫。
   - 外部对冷层远古 `.jsonl`（排名 > 64）原地追加在 30 s 冷层兜底周期经增量刷新检出，零冷扫。
   - 跨过 30 s（`watchedTtlMs`）原地续期（`loader` 仅调用 1 次）且 fast-304 保持命中；空闲超过 `watchedIdleEvictMs` 后正确淘汰。
   - 原地 `.ledger.jsonl` 追加与原子 `.artifacts.json` / `.title.json` / `.pr.json` / `.worktree.json` 更新准确使 fast-304 失效。
   - 无 watcher `reconcile(scope, { sessionIds })` 仅增量刷新脏会话，不触发冷扫。
   - 并发探测合流、单 waiter abort 隔离、时钟回拨 fail-closed、降级 `R3-21` 2 s 过期等断言全绿。
2. **本机真实进程 A/B 实测**（3,500 个历史 `.jsonl`、隔离 `HOME`、真实 `qwen serve` darwin 无 watcher 模式）：
   - 间隔 `2.5 s`、`10 s`、`35 s` 的条件 `GET /workspaces/:ws/sessions`（`If-None-Match`）与 `POST /sessions/catalog`（per-workspace `etag`）在预热后 100% 命中 `304`、0 次冷扫，延迟较改动前大幅下降。
   - 外部写入新 `.jsonl` 与原地追加近期 `.jsonl` 后正确失效回 `200` 并返回更新内容。
3. **仓库门禁**：
   - `npm run build`、`npm run typecheck`、`node scripts/ts-file-size-ratchet.mjs`、`process-env-guard` 及相关 vitest 单测全部零错误通过。
