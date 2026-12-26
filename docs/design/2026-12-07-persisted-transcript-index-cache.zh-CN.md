# 跨进程持久化转录索引缓存

[English](2026-12-07-persisted-transcript-index-cache.md) | [简体中文](2026-12-07-persisted-transcript-index-cache.zh-CN.md)

**状态：** 已实现（[#19309](https://github.com/QwenLM/qwen-code/issues/19309) 第二期）
**日期：** 2026-12-07

## 问题背景

PR #19323 通过让 `SessionTranscriptReader.readRestoreProjection` 统一走 `getCachedIndex`，修复了单进程内冷恢复绕过内存缓存的问题。但在 `qwen serve` 中，转录读取实际分布在两个独立的 OS 进程中：

1. **父 daemon 进程**：直接对持久化转录提供 HTTP `GET /session/:id/transcript`、`GET /session/:id/turn-index`、`GET /session/:id/turns/:promptId/hooks`、`GET /workspaces/:workspace/session/:id/tool-calls` 及工作区限定变体，从而保证快照在工作区子进程退出后依然可读，且不可信次级工作区绝不拉起 ACP 子进程。
2. **工作区 `--acp` 子进程**：在 `Config.initialize()` 内执行 `POST /session/:id/load` 与 `POST /session/:id/resume`（调用 `SessionService.readRestoreProjection`）。

由于 `indexCache` 是进程内 `Map`，`qwen serve` 在打开或恢复大会话（250–450 MiB）时仍会发生两次全量索引构建：

- 先经 `GET /session/:id/turn-index` 或 `GET /session/:id/transcript` 预热的是父 daemon 缓存，随后子进程执行冷 `POST /session/:id/load` 仍会从字节 0 全量重扫。
- 先经 `POST /session/:id/load` 冷恢复预热的是工作区子进程缓存，紧随其后的 UI 请求（`GET /session/:id/turn-index`、`GET /session/:id/turns/:promptId/hooks`、`GET /session/:id/transcript`）在父 daemon 内依然缓存未命中并触发第二次全量扫描。

## 目标

1. 消除 `qwen serve` 父 daemon 与工作区 `--acp` 子进程之间**双向**的重复全量索引构建（daemon 读 → 子进程冷恢复，以及子进程冷恢复 → daemon 后续读）。
2. 支持**跨进程增量扩展**：当进程 A 持久化了快照 `S1`（仅含单向 `prefixSha256` 摘要，省略 SHA-256 中间状态尾部缓冲以确保零原始转录字节落盘）且进程 B 观测到仅追加增长 `S2 > S1` 时，进程 B 从磁盘还原 `S1` 作为增量基线，经原生 OpenSSL `verifyPrefixSha256` 校验前缀摘要后仅扫描 `[S1 .. S2)`。
3. 完整保留[不可信持久化转录设计](untrusted-persisted-transcript.zh-CN.md)的全部安全与生命周期不变量：
   - 保持 HTTP transcript / turn-index / turn-hooks / tool-calls 路由继续在父 daemon 本地执行。
   - 不可信次级工作区（`runtime.trusted === false`）绝不读取、写入持久化索引缓存，也不创建缓存目录。
   - 绝不持久化归属鉴权结论（`validateFirstRecord`）、消息正文或已解码的 Managed 投影（`managedProjections`）。
   - 遇到任意损坏、截断、符号链接、schema 不匹配或 I/O 错误时静默 fail-closed 回退到常规 `buildIndex`。
4. **零 ACP 协议、零 `acp-bridge`、零原生二进制改动**。

## 非目标

- 跨进程共享已解码的 Managed 消息投影（`managedProjections`）或 hook 聚合（`hookTurns`）；仅持久化物理 `TranscriptIndex` 元数据（字节偏移、提示项、链/导航数组及增量前缀哈希状态）。
- 修改进程内 `indexCache` 的既有预算规则（64 MiB 共享类、256 MiB 超大类、32 条目全局 LRU、5 分钟 TTL）。
- 为小体积转录（`< 1 MiB`）落盘缓存（小文件直接扫描本就只需数毫秒）。
- 跨进程在途构建互斥锁（若 daemon 与子进程在完全冷态下同时并发请求同一文件，双方可能同时构建，由单调非覆盖写入守卫保证磁盘缓存文件一致性）。

## 方案设计

新增独立模块 `packages/core/src/services/session-transcript-index-cache.ts`，提供带版本、有界、紧凑 JSON 格式的磁盘转录索引缓存，由 `packages/core/src/services/session-transcript-reader.ts` 内的 `getCachedIndex` 统一调用。

### 为何选用有界磁盘缓存而非 ACP/HTTP IPC

| 评估维度                                              | 有界磁盘缓存（采用）                                                                                   | Daemon ↔ 子进程 IPC / ACP `_meta`                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| daemon → 子进程（`turn-index` → `load`）              | 直接支持                                                                                               | 需新增 ACP `_meta` 或本机回环拉取路由                 |
| 子进程 → daemon（`load` → `turn-index`/`transcript`） | 直接支持                                                                                               | 需经 ACP 响应或回调回传数 MB 载荷                     |
| 子进程重启与 daemon 重启复用                          | 自动保留                                                                                               | 进程重启即失效                                        |
| 独立 CLI `--resume` 复用                              | 自动受益                                                                                               | 不适用                                                |
| `Config.initialize()` 持有 writer lease 期间多次读取  | 无协议耦合、天然兼容                                                                                   | 与 lease 获取及 Managed 日志修复重试深度耦合          |
| 改动面                                                | 纯 TS 集中在 `packages/core` + `serve/routes/session/transcript-routes.ts` 5 处 `runtime.trusted` 接线 | 横跨 `core`、`acp-bridge`、`acp-integration`、`serve` |

### 紧凑 JSON v1 实测基准

在 Linux x86_64 上通过合成 JSONL 夹具直接调用 `serializePersistedTranscriptIndex` / `parsePersistedTranscriptIndex` 实测（注：`scripts/bench-transcript-index.mjs` 刻意关闭磁盘缓存以保证冷启动 JS 与 Rust A/B 口径一致）：

- **31.0 MiB**（3,940 条记录 / 1,970 轮）：Rust 构建 `203.2 ms`、JS 构建 `280.9 ms`、紧凑 JSON 缓存 `188 KiB`（占原文件 0.6%）、写入 `1.4 ms`、读取并还原 `6.0 ms`（**较 Rust 快 34 倍 / 较 JS 快 47 倍**）。
- **236.5 MiB**（30,000 条记录 / 15,000 轮）：Rust 构建 `1,135.3 ms`、JS 构建 `1,639.7 ms`、紧凑 JSON 缓存 `1.5 MiB`（占原文件 0.6%）、写入 `7.3 ms`、读取并还原 `53.2 ms`（**较 Rust 快 21 倍 / 较 JS 快 31 倍**）。

紧凑 JSON（`byUuid` 与 `physicalRecords` 采用定长元组数组加布尔位掩码）内存安全（`JSON.parse` 不会因畸形字节触发 V8 反序列化器进程崩溃）、跨 Node 版本无关、零外部依赖，且在还原前执行严格 schema 校验。

### 存储布局与容量上限

- **目录**：`<runtimeBaseDir>/cache/transcript-index/`（目录权限 `0o700`，父目录 `cache/` 权限 `0o700`）。
  - 独立存放于 `chats/` 之外，确保不干扰会话目录扫描、归档、删除与导出。
  - 自动遵循 `QWEN_RUNTIME_DIR` / `runtimeBaseDir`，天然隔离单测与多运行实例。
- **文件名与 v2 两行信封格式**：`<sha256(filePath)>.v2.json`（文件权限 `0o600`）。每个转录路径仅占一个文件；追加与重写通过临时文件 + 每目标 `.lock` 互斥锁 + 原子 `rename` 原地替换。文件内容为 2 行 NDJSON 信封：
  - 第 1 行（头信息，`< 16 KiB`）：`{"v":2,"fp":...,"id":[dev,ino],"sz":...,"lu":...,"est":...,"sha256":"<64-hex>"}`，支持只读头部快速跳过，无需读入或解析正文。
  - 第 2 行（正文）：紧凑 JSON，包含与第 1 行对齐的头字段、物理索引元数据及可选单向 `prefixSha256` 增量状态（绝不落盘 `linearMidstate` 或 `chunkState`，避免未满 64 字节块的尾缓冲泄露最多 63 字节原始转录正文）。`header.sha256` 同时覆盖规范未签名头字段（`v`、`fp`、`id`、`sz`、`lu`、`est`）+ `\n` + 第 2 行完整 UTF-8 字节，无论单独篡改头部 `est` 还是将第 2 行有效枚举值篡改为另一有效值都会验签失败并安全回退重建。
- **阈值与上限**：
  - `PERSISTED_INDEX_CACHE_MIN_SNAPSHOT_BYTES = 1 * 1024 * 1024`（1 MiB）：小于 1 MiB 的转录跳过磁盘缓存读写。
  - `PERSISTED_INDEX_CACHE_MAX_FILE_BYTES = 32 * 1024 * 1024`（32 MiB）：单缓存文件读写上限。
  - `PERSISTED_INDEX_CACHE_MAX_FILES = 32` 与 `PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES = 128 * 1024 * 1024`（128 MiB）：缓存目录全局容量上限，写入后按最旧 `mtimeMs` 淘汰（同时清理 5 分钟前的残留 `.tmp-*`、通过共用存活检测确认已退出属主的陈旧 `.lock` 与任意更低版本的遗留 `.v<k>.json` 文件）。会话删除/归档刻意不与缓存目录耦合：缓存不含原始正文，凭 `(filePath, dev, ino, snapshotSize, lastUpdated)` 校验绝不会误命中重建后的文件，旧条目按全局 LRU 自动淘汰。
- **总开关**：`QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE=1` 可同时关闭持久化读取与写入（与 `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` 保持一致）。

### `getCachedIndex` 中的查询、准入与持久化流程

1. **进程内内存查询（保持不变）**：精确命中内存 `indexCache` 立即返回（`onCacheState('hit')`）；命中在途共享任务则挂载复用（`onCacheState('pending')`）。
2. **在 `createSharedAbortableTask` 内执行磁盘探测**（同进程并发请求合并为单次磁盘读取）：
   - 当 `allowPersistedIndexCache === true`、`snapshotSize >= minSnapshotBytes` 且未关闭总开关时：
     - 获取单个 `transcriptBuildSemaphore` 许可并使其连续覆盖磁盘查找、前缀解码及随后的 `buildIndex` 增量构建（通过 `heldPermit` 交给 `buildIndex` 在完成构建后释放，使 `maxConcurrentTranscriptBuilds = 1` 既不自死锁也不会让排队的多个增量会话在内存中叠加保留多份已解码前缀），并通过与 `buildIndex` 共享的 `computeIndexHeapBudgets()` 计算本进程堆预算。
     - 经 `lstat` 符号链接检查后以惰性求值的 `O_RDONLY | O_NOFOLLOW` 打开 `<cacheDir>/<sha256(filePath)>.v2.json`，校验其为普通文件且体积 `<= 32 MiB`，并仅读取第 1 行文件头（`<= 16 KiB`）。
     - **文件头快速短路**：若 `(filePath, dev, ino)` 不匹配，或磁盘快照既不是 `(snapshotSize, lastUpdated)` 精确命中、也不比进程内已有内存基线更长（`header.sz <= minPrefixSize`），立即关闭 fd 跳过正文读取与 `JSON.parse`（消除同进程追加时的无效解码）。
     - **读前与解析前堆预算闸门**：读入第 2 行前若 OS 实测 `st.size > maxHeapGrowthBytes`，立即抛出 `SessionTranscriptTooLargeError`（`dimension: 'index'`）；否则读入第 2 行并先校验完整信封 SHA-256（`canonicalHeader + "\n" + bodyLine`）与 `header.sha256` 一致（保证头部 `est` 损坏时回退 `buildIndex` 重建自愈而非误报 413），再在调用 `JSON.parse(bodyLine)` **之前**校验 `Math.max(header.est, st.size)` 不超过 `maxIndexBuildBytes` 与 `maxHeapGrowthBytes`；还原后再以 `estimateIndexCacheBytes(index)` 与实测 `heapUsed` 增量复验。
     - **精确命中**（`sameFileIdentity && disk.snapshotSize === snapshotSize && disk.lastUpdated === lastUpdated`）：
       - 调用 `verifiedSnapshotSize(..., allowAppend = true)` 复验活文件状态（与 `buildIndex` 完成后采用同一 fail-closed 守卫）。
       - 上报 `onCacheState('disk_hit')`。
       - 若存在合法 `IncrementalIndexState`，写入 `pendingIncrementalIndexStates`，随后复用既有内存 `indexCache` 准入流程（`resolveAdmissionSizeAndIncrementalState`、按类字节预算、先验后逐回收、`pruneCache()`）。
       - 直接返回还原后的 `TranscriptIndex`，**0 次 `buildIndex` 扫描**。
     - **可增量扩展前缀命中**（无内存基线或 `disk.snapshotSize > inMemoryBase.snapshotSize`，`fileIdentity.ino !== 0`、`sameFileIdentity`、`disk.snapshotSize < snapshotSize`、`disk.incrementalState?.endsWithNewline === true` 且具备合法 64 位十六进制 `prefixSha256`）：
       - 在同一持有的信号量许可下，以磁盘还原的 `TranscriptIndex`（含 `prefixSha256` 增量状态）作为 `buildIndex` 的 `base`。
       - 上报 `onCacheState('miss')` 并运行 `buildIndex({ ..., base, heldPermit })`，校验 `[0 .. base.snapshotSize)` 前缀摘要后再仅扫描 `[base.snapshotSize .. snapshotSize)`。
   - 未命中（或磁盘缓存关闭 / 低于阈值）时：上报 `onCacheState('miss')` 并运行 `buildIndex({ ..., base, heldPermit })`。
3. **`buildIndex` 校验通过后持久化**：
   - 仅当 `allowPersistedIndexCache === true`、`verifiedSize !== undefined`、`value.projectedRecords === undefined`、`value.snapshotSize >= minSnapshotBytes` 且未关闭总开关时执行。
   - 由于 `#19325` 已在 `buildIndex` 内单遍内联产出 `finalizedHash.prefixSha256`，完整缓存条目（含 `prefixSha256` 与 `est = estimateIndexCacheBytes(value)`、不含中间状态尾缓冲）在锁外写入临时文件，并在 **`getCachedIndex` 返回前**原子发布（1–9 ms），消除子进程 `POST /session/:id/load` 返回后父 daemon 紧随其后的 HTTP 读取撞上落盘竞态窗口的问题。
   - **跨进程互斥锁单调发布**：先向唯一 `.tmp-lock-*` 临时文件（`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`，权限 `0o600`）写入完整 `{ ownerId, pid, procStart, pidNs, host }` JSON 后再通过原子 `fsp.link` 发布到 `${targetPath}.lock`（绝不向其他进程暴露空锁文件），全程严格受 250 ms 重试截止时间约束且遇非 `ENOENT` 错误或非普通文件立即放弃；获取锁与目录清理共用 `inspectPublishLock`（经 `isSameProcess` 核实存活状态，绝不按 mtime 回收同主机同命名空间活进程锁）和 `tryReclaimPublishLock`（经按属主 `ownerId` 键控的守卫 `${lockPath}.reclaim.<ownerId|staleIno>` 互斥回收，在截止时间内支持最多 32 跳链式越过已死守卫，并在守卫内重新核对 inode、属主 `ownerId`/原文与存活状态后再 `unlink`，彻底杜绝双回收与文件系统 inode 复用误删新持有者锁）。锁内重新 `stat` 活转录文件校验 `(dev, ino)`、`liveStats.size >= candidate.sz`，并在等长（`liveStats.size === candidate.sz`）时额外核对 `liveLastUpdated === candidate.lastUpdated` 以防等长重写后旧快照覆盖新索引；随后读取目标文件头（遇非 `ENOENT` 的读/`stat` 错误一律 fail-closed 跳过替换，防止瞬时 `EMFILE`/`EIO` 导致旧快照覆盖新快照），若同 inode 已存在严格更大的有效快照（`existing.sz > candidate.sz && liveStats.size >= existing.sz`）则跳过替换，若活文件真实截短（`liveStats.size < existing.sz`）则允许用新快照替换不可达大快照。校验 `lstat().ino === ownedIno`、`fstat().ino === ownedIno` 与 `ownerId` 释放锁（遇 `EMFILE` 等瞬时错误执行有界内联重试，仍失败则进入单飞的进程内有界待释放队列，由 `.unref()` 退避后台重试定时器——仅在定时器实际触发时才推进重试次数与退避——补释放，且 `acquirePublishLock` 入口无条件以限频非阻塞方式唤醒任意已耗尽重试的排队项，同时仅在 250 ms 截止时间内等待自身目标锁清理而绝不阻塞其他会话；目标锁与回收守卫共享同一容量准入上限以绝不淘汰活进程仍持有的锁），随后无论本次锁释放是否遇到瞬时错误均在 `rename` 后调度按目录合并的后台维护任务异步执行裁剪，让已完成 `rename` 的读取直接返回而不被其他会话的锁检查阻塞（目录清理仅在确认父 `.lock` 为 `ENOENT` 或成功读出其内容且身份已变化时才删除孤儿已死 `.lock.reclaim.*` 守卫）；任何磁盘写、锁或裁剪错误均非致命，仅记 debug 日志。

### 安全与故障边界不变量

1. **不可信次级工作区**：`SessionTranscriptReader` 构造函数新增可选参数 `options?: { allowPersistedIndexCache?: boolean }`（默认 `true`），`SessionServiceOptions` 亦透传该选项，`packages/cli/src/serve/workspace-runtime-storage.ts` 中的 `createWorkspaceRuntimeSessionService` 始终按 `runtime.trusted` 推导传入 `allowPersistedIndexCache: runtime.trusted`，并与 `packages/cli/src/serve/routes/session/transcript-routes.ts` 中 5 处**显式接线**的 daemon-local 读取入口保持一致；为 `false` 时对持久化缓存目录执行零 `stat`/`open`/`mkdir`。还有第六处 daemon-local 构造**未**按标志位接线：`turn-chapter-title` 路由在 `packages/cli/src/serve/routes/session.ts` 中以 `new SessionTranscriptReader(runtime.workspaceCwd)` 构造、不传选项，因此取默认值 `true`，在缓存路径上并非惰性跳过；该处不变量成立靠的是路由级早退——`!runtime.trusted` 时先回 `{ title: null }`，在构造 reader 之前返回。因此这份枚举横跨三个文件：`session/transcript-routes.ts` 中 5 处标志位接线、`routes/session.ts` 中 1 处受守卫保护的构造，以及 `same-host-bridge-options.ts` 中 1 处按次读取构造（`readLocalTranscriptPage`），其标志来自 bridge 的信任闭包而非 `runtime.trusted`。
2. **符号链接防御**：对 `cache/` 与 `cache/transcript-index/` 采用 `lstat`-before-`mkdir` 与 `realpath` 归属包含校验，读路径显式 `lstat` 校验普通文件（覆盖 Windows 下 `O_NOFOLLOW === 0`），并在读（`O_RDONLY | O_NOFOLLOW`）与临时/锁文件创建（`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`，权限 `0o600`）时加 `O_NOFOLLOW`。
3. **零原文、零鉴权结论、零正文泄露**：持久化文件仅包含物理字节偏移元数据与单向 `prefixSha256` 摘要（绝不写入 SHA-256 中间状态尾缓冲、消息正文或已解码 Managed 投影）。每次恢复（包括 `'disk_hit'`）仍在缓存之外执行 `validateFirstRecord` 归属校验，并在返回前执行 `assertIndexSnapshotUnchanged`（`allowAppend = false`）。
4. **篡改与损坏 fail-closed**：解析前先对第 2 行做整行 SHA-256 验签，连保持合法枚举类型的单字段篡改也会被拦截；任何头/正文不一致、版本号不符、`filePath`/`dev`/`ino`/`snapshotSize`/`lastUpdated`/`est` 失配、越界偏移（`offset + length > snapshotSize`）、悬空 UUID 引用或读取异常均返回 `undefined` 并透明回退到 `buildIndex`。
5. **进程堆预算与并发保护**：磁盘加载共用 `transcriptBuildSemaphore`，并在读前、解析前与还原后按与 `buildIndex` 相同的 `maxIndexBuildBytes` / `maxHeapGrowthBytes` 校验，超限时抛出 `SessionTranscriptTooLargeError`。
6. **原地前缀改写防御**：等长原地改写并更新 `mtime` 会未命中精确缓存；原地改写前缀后再追加会在 `buildIndex` 的 `prefixSha256` 校验阶段失败并自动回退到从偏移 0 全量重建。

### 遥测与测试开关

- `qwen-code.daemon.session_restore.index_cache_state` 取值由 `'hit' | 'pending' | 'miss'` 扩展为 `'hit' | 'pending' | 'disk_hit' | 'miss'`。
- `packages/core/src/services/session-transcript-reader.ts` 转出的测试辅助开关（均由 `resetSessionTranscriptIndexCacheForTest()` 统一复位）：
  - `getSessionTranscriptPersistedIndexCacheDirForTest(runtimeBaseDir)`
  - `getSessionTranscriptPersistedIndexCachePathForTest(runtimeBaseDir, filePath)`
  - `setSessionTranscriptPersistedIndexCacheMinBytesForTest(bytes)`
  - `setSessionTranscriptPersistedIndexBodyDecodeHookForTest(hook)`

## 验证计划与验收标准

1. **编解码无损往返与零原文尾部**：`serializePersistedTranscriptIndex` → `parsePersistedTranscriptIndex` 还原出的 `TranscriptIndex` 与基于 `prefixSha256` 的 `IncrementalIndexState` 与 `buildIndex` 产物逐字段全等，且序列化输出绝不包含原始或十六进制编码的转录尾字节（省略 `linearMidstate`/`chunkState`）。
2. **完整性与安全拒绝**：保持合法类型的枚举篡改（如将导航轮次类别由 `0` 改为 `1`）、畸形 JSON、错误版本、`filePath`/`dev`/`ino`/`size`/`mtime` 失配、越界段偏移、悬空 UUID、超限文件（`> maxFileBytes`）以及符号链接目标/父 `cache/` 目录均干净回退 `buildIndex` 且无未捕获异常。
3. **堆预算与并发门控**：在受限堆预算（如 401 条记录转录配 64 KiB 预算）下，恢复与 turn-index 均在解析缓存 JSON 正文前以可重试 `SessionTranscriptTooLargeError` 拒绝；在 `maxConcurrentBuilds = 1` 时，磁盘缓存读取在活跃构建后排队。
4. **文件头快速短路与锁保护单调发布**：同进程已有热内存前缀的追加不触发任何磁盘正文解码；并发新旧写入方绝不令同 inode 缓存倒退为旧快照，真实截短则允许替换不可达大快照；超出 `maxFiles` 或 `maxTotalBytes` 时淘汰最旧条目并清理陈旧 `.tmp-*`、`.lock` 与遗留 `.v1.json` 文件。
5. **不可信工作区隔离**：`allowPersistedIndexCache: false` 不创建任何目录或文件，也不读取既有缓存文件。
6. **跨进程 `qwen serve` 端到端实测（真实 `node dist/cli.js serve`）**：
   - **方向 1（daemon 预热 → 子进程冷恢复）**：`GET /session/:id/turn-index` 在 daemon 构建 1 次并落盘 → 新工作区 `--acp` 子进程冷 `POST /session/:id/load` 上报 `index_cache_state = "disk_hit"`，子进程内 `0` 次 `buildIndex`。
   - **方向 2（子进程冷恢复 → daemon 后续读）**：冷 `POST /session/:id/load` 在子进程构建 1 次并落盘 → 紧随其后的父 daemon `GET /session/:id/turn-index`、`GET /session/:id/turns/:promptId/hooks`、`GET /session/:id/transcript` 首次命中磁盘缓存（`index disk cache hit`），随后命中 daemon 内存缓存，父 daemon 内 `0` 次 `buildIndex`。
   - **方向 3（跨进程追加增量扩展）**：一方落盘 `(S1, T1)` 后尾部追加 1 轮 `(S2, T2)`，另一进程从磁盘加载 `S1` 并执行 `mode=incremental startOffset=S1`，不从偏移 0 全量重扫。
7. **全量门禁通过**：`npm run build && npm run bundle`、`npm run typecheck`、`eslint`、`prettier --check`、`scripts/ts-file-size-ratchet.mjs`、`packages/core` 与 `packages/cli/src/serve` 单元测试套件全部通过。

## 后续工作

- 若大体积 Managed 日志在物理索引复用后仍出现投影解码瓶颈，再评估是否单独持久化 Managed 消息投影。
- 若实际转录经常超过 10 万条记录，再评估是否需要更紧凑的二进制帧格式。
