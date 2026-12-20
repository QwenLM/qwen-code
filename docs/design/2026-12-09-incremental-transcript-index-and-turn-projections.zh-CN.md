# 大会话转录尾部增量索引与轻量 Turn/Hook 投影

[English](2026-12-09-incremental-transcript-index-and-turn-projections.md) | [简体中文](2026-12-09-incremental-transcript-index-and-turn-projections.zh-CN.md)

**状态：** 已实现（[#19595](https://github.com/QwenLM/qwen-code/issues/19595)）
**日期：** 2026-12-09

## 问题背景

长周期编码会话经常增长到 50–269 MiB，包含数万条 JSONL 记录（其中绝大多数是 `system:ui_telemetry`、`system:custom_title` 与 `system:session_source`，而实际用户回合数较少）。在 `main`（`833e2a4b575`）上对一份真实的 269.3 MiB 转录（62,466 条记录、17 个导航回合）剖析 `SessionTranscriptReader`，定位出三处叠加瓶颈：

1. **跨进程追加退化为串行前缀校验（`941 ms` vs `73 ms`）**：持久化 `.v3.json` 缓存为避免 `tailMidstate` 携带至多 63 字节的原始转录尾部明文，完全丢弃了 `chunkState`。当另一进程（或内存缓存 TTL 过期/被淘汰后）在文件追加数 KB 后扩展磁盘基线时，`verifyIncrementalBasePrefix` 退化为 `verify-prefix --expected-sha256`（单核串行线性 SHA-256，269.3 MiB 耗时 `941.4 ms`），而不是多线程并行分块校验（`verify-prefix --expected-chunk-root`，仅 `73.4 ms`）。
2. **全量索引在磁盘（`26.09 MiB`）和内存（`91.3 MiB`）中严重膨胀**：
   - `branchPointRecords`（`inc.bpr`）为每条对话记录都存了一份副本（`52,727` 条 = `6.63 MiB` JSON / 约 `18 MiB` 内存），但 `resolveBranchPoints` 除了 `byUuid` 已有的 `{ uuid, parentUuid, type, subtype }` 外，仅实际使用 `message.parts` 与 `branch_checkpoint` 的 `systemPayload`。
   - `physicalRecords`（`5.73 MiB`）、`runtimeUuids`（`1.96 MiB`）、`replayUuids`（`1.96 MiB`）与 `byUuid`（`9.81 MiB`）将 36 字节 UUID 字符串每条记录重复序列化多达七次，并带有大量尾部 `null` 槽位。
   - 结果导致冷内存命中磁盘缓存仍需阻塞 daemon 主线程 `643 ms` 做 SHA-256、`JSON.parse` 与对象还原；跨进程追加 +1.7 KiB 耗时 `2,433 ms`（比 `1,949 ms` 冷全扫还慢）；即便热内存带 `chunkState` 追加 +1.7 KiB 也仍需 `863 ms`（主要消耗在同步重新序列化与写回 `26.09 MiB` JSON）。
3. **轻量 turn-index 与 turn-hooks 查询被迫还原整份全量索引**：`qwen serve` 的 `GET /session/:id/turn-index`、`GET /workspaces/:workspace/session/:id/turn-index`、`GET /session/:id/turns/:promptId/hooks` 与 `GET /workspaces/:workspace/session/:id/turns/:promptId/hooks` 实际仅需要 `navigationTurns`（17 回合约 2 KiB）、活跃回合 prompt ID 集合（约 1 KiB）以及活跃 `hook_lifecycle` 记录的字节偏移（约 1–5 KiB）。但每次缓存未命中或 +2 KiB 追加都必须还原全部 `62,466` 条记录（`91.3 MiB` 堆内存）并重写 `26.09 MiB` 磁盘缓存，引发秒级事件循环停顿（40 小时真实 daemon 日志：`turn-index` 均值 `750 ms` / 峰值 `9.8 s`，`turns/:pid/hooks` 均值 `229 ms` / 峰值 `13.1 s`，`/daemon/status` 峰值 `9.6 s`）。

## 目标

1. **高速跨进程尾部增量追加**：在持久化增量状态中仅保存单向 SHA-256 分块哈希元数据（`chunkSize`、`chunkRoot`、`fullChunkHashes`），绝不落盘原始 `linearMidstate` 或 `tailMidstate` 字节；跨进程或淘汰后追加直接走并行 `verify-prefix --expected-chunk-root`（约 `73–90 ms` 替代 `941 ms`），并在 `< 1 ms` 内仅重读 `< 1 MiB` 末尾残块重建 `tailMidstate` 且与 `chunkRoot` 做加密交叉自检。
2. **紧凑全量索引格式（v4）**：稀疏化 `branchPointRecords`，并通过 UUID 表整数索引、`subtype` 字符串驻留、裁剪元组尾部 `null`、按 `segments` 无损重建 `physicalRecords` 以及 `runtimeUuids`/`replayUuids` 游程编码压缩全量持久化索引（`.v4.json`），将 269.3 MiB 转录的全量缓存从 `26.09 MiB` 降至约 `6 MiB`（实测 `6.08 MiB`，缩减 4.3×）。
3. **轻量 Turn/Hook 投影缓存与纯追加尾部更新**：新增独立紧凑投影缓存（磁盘 `.v4.proj.json` + 有界内存 `turnProjectionCache`），仅保存导航回合提示、活跃回合 prompt ID、活跃 hook 记录字节段、零漏报 UUID Bloom 过滤器（20 bits/item 并带增长余量）与单向分块哈希（视唯一 UUID 数量而定约 `4 KiB` 至 `~2.8 MiB`——Bloom 位图上限为 `PROJECTION_UUID_BLOOM_MAX_BYTES = 2 MiB` 且以 base64 持久化，`selectProjectionBloomByteLength` 在 **209,716 个唯一 UUID**（约 21 万，而非 42 万）处触顶后仅它一项就约 2.79 MB—— sizing 按 `max(2x, x+4096)` 条目、2.5 字节/条目计算，2 倍增长余量使触顶提前一半；62,466 条记录 / 269.3 MiB 转录的 `1,045 KiB` 是该区间低端，较 `26.09 MiB` 缩减 25.6×）。`readTurnIndexPage` 与 `readTurnHooksPage` 直接由该投影提供服务，并在文件尾部纯追加时（包括 sibling 与链式 `custom_title`/`session_source` 元数据重锚）仅扫描新增字节并原子更新 `.v4.proj.json`，无需解析或重写数 MB 全量索引。
4. **零原生二进制、零 ACP 协议、零 `acp-bridge` 改动**：直接复用现有 vendored `qwen-session-scan` 二进制（`verify-prefix --expected-chunk-root` 与 `prune-transcript --initial-tail-midstate`），并提供纯 TypeScript 等价回退路径。
5. **完整保留全部安全、信任边界、堆预算与 fail-closed 不变量**：
   - `.v4.json`、`.v4.proj.json` 与 `.prompt-time.json` 均保证零原始转录字节落盘。
   - `allowPersistedIndexCache: false`（不可信次级工作区）对两类缓存文件均执行零磁盘读、写和建目录操作。
   - 遇到任何前缀篡改、非线性回退/分叉、重复 UUID 或 Bloom 命中、畸形行、`managed_session_header`、外部 `sessionId`、`side_task` `session_source` 或 `deleted_telemetry` 追加时，静默 fail-closed 回退到完整精确的 `getCachedIndex` 路径。
   - 在验证信封 SHA-256 之后、解码磁盘体之前仍严格执行当前进程堆预算门控（`SessionTranscriptTooLargeError`），并在磁盘解码与增量扩展全程持有单个构建信号量许可。

## 非目标

- 修改 vendored Rust `qwen-session-scan` 二进制或交叉编译新平台产物。
- 在追加时跳过前缀密码学校验（原地改写前缀后再追加的场景必须继续被检测并回退到偏移 0 全量重建）。
- 让 Managed 会话（`managed_session_header`）走轻量投影（Managed 会话继续走完整 `TranscriptIndex` 与 Managed 投影）。
- 跨进程持久化已解码的 `hookTurns` 或 `managedProjections` 正文。

## 方案设计

### 1. 稀疏化 `branchPointRecords` 与无 Checkpoint 的 O(1) 快路径

- `packages/core/src/services/branch-points.ts` 中的 `appendSparseBranchPointRecord`（取代原先位于 `session-transcript-reader.ts` 的稠密 `appendBranchPointRecord`）仅在 `projectBranchPointParts(record)` 非空或记录包含合法 `branch_checkpoint` `systemPayload` 时，才写入/保留 `branchPointRecords` 条目。
- 当同一 UUID 的多个物理分片中，前片无有效 parts/payload 而后片携带时，稀疏条目从 `byUuid.get(record.uuid)` 继承 first-wins 的 `{ parentUuid, type, subtype }`，保证分片合并语义逐比特一致。
- `buildIndex` 结束时，若 `branchPointRecords` 中无任何 `branch_checkpoint` 记录，直接返回空 `branchPointsByAssistantUuid`（O(1)），不再构造 `replayUuids` 等长数组；仅在存在 `branch_checkpoint` 时，用 `byUuid` 的基础字段叠加稀疏 `branchPointRecords` 的 `{ message, systemPayload }` 组装 `activeChain`。

### 2. 单向分块摘要持久化与 `chunk_only` 校验（`session-transcript-prefix-hash.ts`）

- 引入 `PrefixChunkDigest`：
  ```ts
  export interface PrefixChunkDigest {
    readonly chunkSize: number;
    readonly totalLength: number;
    readonly fullChunkHashes: Buffer;
    readonly chunkRoot: string;
  }
  ```
  （`PrefixChunkState extends PrefixChunkDigest { readonly tailMidstate: Sha256Midstate; }`）。
- 持久化增量状态保存 `{ cs: chunkSize, cr: chunkRoot, fch: fullChunkHashes.toString('hex') }` 及可选的 `sha: prefixSha256`。所有字段均为单向 SHA-256 摘要或整数，绝不含原始转录字节。
- 为 `VerifiedIncrementalPrefix` 增加 `{ kind: 'chunk_only'; chunkState: PrefixChunkState }`：
  - 当 `verifyIncrementalBasePrefix` 收到 `chunkDigest`（不含 `linearMidstate`/`tailMidstate`）时，优先走现有 Rust `verify-prefix --expected-chunk-root`（或 JS 回退下的原生 OpenSSL `verifyPrefixChunkRoot`）校验 `[0 .. baseSize)`。
  - 校验通过后，`reconstructPrefixChunkStateFromDigest` 仅通过 `O_NOFOLLOW` 常规文件句柄读取最后一个未满块 `[(fullChunkHashes.length / 32) * chunkSize .. baseSize)`（`< 1 MiB`），计算 `tailMidstate`、验证结尾 `\n`，并交叉验证 `computePrefixChunkRoot(chunkSize, baseSize, fullChunkHashes, tailMidstate) === chunkRoot`（并发篡改时 fail-closed）。
  - `TranscriptDeltaHasher` 与 `tryRunRustTranscriptIndexPass` 均支持 `kind: 'chunk_only'`（`>= minBytes` 增量仅传 `--initial-tail-midstate` 给 `prune-transcript`，`< minBytes` 增量仅推进 `PrefixChunkAccumulator`），产出 `{ prefixSha256: '', chunkState }`，确保后续追加持续停留在并行 `--expected-chunk-root` 快轨。
  - `.prompt-time.json`（`session-prompt-time-sidecar.ts`）在跨进程 `chunk_only` 追加导致无 `prefixSha256` 时同步支持可选单向 `prefixChunkDigest`，使 `getLastUserPromptAt` 持续命中 `sidecar_exact` / `sidecar_tail` 而不退化为 `lightweight_scan`。

### 3. 紧凑持久化全量索引编码 v4（`session-transcript-index-cache.ts`）

- 将 `PERSISTED_INDEX_CACHE_VERSION` 从 `3` 升级至 `4`（`.v4.json`；`prunePersistedIndexCacheDir` 清理旧 `.v3.json` / `.v3.proj.json`，并按 v4 文件种类分别约束 `maxFiles`——最多 32 个 `.v4.json` + 32 个 `.v4.proj.json` 共 64 文件，对应 32 个缓存会话——同时两类文件共享统一的 128 MiB `maxTotalBytes` 目录总预算）。
- 将 `byUuid` 序列化为有序数组 `by[0..N-1]`：
  - `parentUuid` 命中 `by` 时存整数下标（缺失父记录 gap 保留原始字符串，根记录为 `null`）。
  - `subtype` 驻留到顶层字符串表 `subs: string[]`，按整数下标引用。
  - 裁剪每个 `by[i]` 元组的尾部 `null`。
- `physicalRecords` 由 `by[i].segments[].sequence` 无损还原：仅存 `pl: physicalRecords.length` 与可选稀疏覆盖 `po`（仅当重复 UUID 的后续物理分片与 `by[uuidIdx]` 的 `parentUuid`/`type`/`subtype` 不同时写出）。
- `runtimeUuids`（`rt`）采用游程编码 `[startIdx, count]`（或单个下标），`replayUuids` 与 `rt` 相同时写 `rp: null`。
- `inc.bpr` 中的 UUID 同样以整数下标引用 `by`（且 `buildIndex` 仅写入稀疏条目）。
- 延续既有两行认证 NDJSON 信封（`header\nbody\n`）、严格 schema 校验、`0o600` 权限、`O_NOFOLLOW` 常规文件守卫、发布锁文件与 `sha256` 完整性校验。

### 4. 轻量 Turn/Hook 投影缓存与纯追加扩展（`session-transcript-turn-projection.ts`）

- 在同一 `transcript-index/` 缓存目录下增设伴生文件 `<hash>.v4.proj.json`（复用同一套原子写、发布锁、`0o600`、`O_NOFOLLOW`、SHA-256 信封、`allowPersistedIndexCache`、`minBytes` 与总开关机制）。
- 仅保存：
  - 快照元数据：`fp`、`id`、`sz`、`lu`、`leaf`、可选 `abl` / `ad`（末尾 `custom_title` / `session_source` 元数据重锚的前置对话基线叶与深度）、`st`、`rst`（`rawStartTime`）、`src`（`sourceReadComplete`）、`gaps`（`hasGaps`）、`mng`（`hasManagedHeader`）、`rl`（`replayLength`）、`pl`（`physicalRecordCount`）、`cpt`（`currentPromptTurnIndex`）、`crt`（`currentRealtimeTurnIndex`）。
  - `nav`：导航回合元组，含 `turnId`、`replayPosition`、`kind`、`promptId`、`historyPromptId`、`finalAssistantRecordId`、`turnSegments`、`finalAssistantSegments`。
  - `tp`：活跃 `turnPromptIds` 数组（用于区分 `404 turn_not_found` 与 `coverage: 'unrecorded'`）。
  - `hk`：按 `promptId` 分组的活跃 hook 记录字节段（`[promptId, [[uuid, flatSegments], ...]]`）。
  - `inc`（仅在可扩展、非 Managed、换行结尾且已校验时存在）：单向 `sha` / `cs` / `cr` / `fch` 及投影专用 2 的幂大小 UUID Bloom 过滤器（`bloom`，按 20 bits/item 并预留 `max(2×, +4096)` 增长余量、`k = 14`，上限 2 MiB / 1,000,000 唯一 UUID、零漏报，复用 `session-prompt-time-sidecar.ts` 的哈希原语）。
- 内存 `turnProjectionCache`：独立轻量 LRU（64 条目、32 MiB 上限、5 分钟 TTL），保存 `CompactTurnHookProjection` 与有界单回合 `HookTurnAggregate`，入口显式拒绝 Managed 投影，随测试重置钩子与 `indexCache` 一并清空。
- `SessionTranscriptReader.readTurnIndexPage` 与 `readTurnHooksPage` 查询流程：
  1. 若 `indexCache` 已存在精确热命中，直接零开销服务（完整保留既有小文件与 `hookTurns` 预算记账语义）。
  2. 检查 `turnProjectionCache` 精确命中；命中后仅通过 `forEachAggregatedRecordFromSegments` 读取所选回合/hook 的物理字节段（保留 `O_NOFOLLOW`、`AbortSignal` 与 `snapshotSize` 守卫）。
  3. 否则若存在热内存轻量基线或允许持久化缓存（`allowPersistedIndexCache && snapshotSize >= minBytes && !disabled`），获取单个 `transcriptBuildSemaphore` 许可：
     - 先验证信封 SHA-256，再在解码磁盘体前用已认证的 header `est`（轻量投影估算）检查堆预算（超限抛 `SessionTranscriptTooLargeError`，`bodyDecodes === 0`）。
     - 精确命中 `.v4.proj.json`：仅解码约 `4 KiB` 至 `~2.8 MiB`（2 MiB base64 Bloom 触顶时）轻量文件、验证快照签名、入 `turnProjectionCache` 并直接返回，完全不碰 `.v4.json`。
     - 前缀基线（`base.snapshotSize < snapshotSize`，优先用热内存基线免读盘）：经 `verifyIncrementalBasePrefix` 并行校验 `[0 .. base.snapshotSize)`（Mode A 约 `73–90 ms`），仅扫描 `[base.snapshotSize .. snapshotSize)`，逐条验证纯尾部追加不变量（合法 JSON 与 `uuid`、匹配 `sessionId`、无 `managed_session_header`、无 `side_task` `session_source`、无 `deletedTelemetry`、`!uuidBloom.mayContain(uuid) && !deltaSeenUuids.has(uuid)`、对话记录线性衔接活跃叶或 sibling/链式 `custom_title`/`session_source` 重锚的前置基线叶），推进 turns/hooks/Bloom/chunkState，仅原子写回 `.v4.proj.json`（约 `1–3 ms`）并返回。
     - 任一不变量不满足、命中 Managed 头、损坏或前缀篡改：释放许可并无感回退到完整 `getCachedIndex`，由全量构建修复并同时刷新 `.v4.json` 与 `.v4.proj.json`。
- 每次 `getCachedIndex` 为非 Managed 会话写入 `.v4.json` 时，同步写出 `.v4.proj.json`，使 daemon 后续 `turn-index` 与 `turns/:promptId/hooks` 查询立即命中轻量投影。

## 约束与风险

- **文件行数棘轮**：`scripts/ts-file-size-ratchet.json` 将 `packages/core/src/services/session-transcript-reader.ts` 锁定在 `7,368` 行（当前 `7,338` 行）。新增轻量投影类型、编解码、LRU 缓存与增量扩展逻辑全部放在独立模块 `packages/core/src/services/session-transcript-turn-projection.ts` 中，确保 `session-transcript-reader.ts` 不突破棘轮。
- **Bloom 过滤器容量上限**：`PROJECTION_UUID_BLOOM_MAX_ITEMS` 为 `1,000,000`（上限 `2 MiB` / 1,678 万比特，按约 20 bits/item 并预留 `max(2×, +4096)` 增长余量与 `k = 14`，在 `>= 20 bits/item` 区间（约 60–87 万唯一 UUID 内）单条假阳性率 `< 0.01%`，在 1,000,000 上限处最坏约 `0.035%`，且任何假阳性均安全 fail-closed 回退到全量重建）。唯一 UUID 超过 `1,000,000` 的超大会话省略 Bloom 过滤器，fail-closed 回退到紧凑 v4 全量索引增量路径（仍受益于 4.3× 缩小的 v4 缓存与 10.5× 提速的并行 Mode A 前缀校验）。
- **缓存目录文件数与字节上限**：`prunePersistedIndexCacheDir` 对两种 v4 文件（`.v4.json` 与 `.v4.proj.json`）各自独立执行 `maxFiles`（默认 `32`，32 个缓存会话最多 64 文件），同时统一受控于单一 `128 MiB` `maxTotalBytes` 目录总预算，并自动清理旧版 `.v3.*` 文件。
- **大增量 Rust 回退一致性**：当 `deltaBytes >= getRustTranscriptIndexMinBytes()` 且 Rust `prune-transcript` 失败、同时基线/增量比偏小（`baseSize < 16 * deltaBytes`）时，`tryExtendCompactTurnHookProjection` fail-closed 回退到 `getCachedIndex`，保证原有 `#19341` 回退语义不被破坏。
- **双文件快照偏移差**：`.v4.proj.json` 可能推进到 `S2 > S1` 而 `.v4.json` 仍停留在 `S1`。全量索引消费者（`readRestoreProjection`、`readPage`）将 `S1` 的 `.v4.json` 视为合法前缀，经并行 Mode A 校验 `[0 .. S1)` 后仅扫 `[S1 .. S2)`，并将两份文件同步推进到 `S2`。

## 验证计划与验收标准

1. **单元与契约测试**：
   - `session-transcript-prefix-hash.test.ts`：覆盖 `verifyPrefixChunkRoot`、`reconstructPrefixChunkStateFromDigest`（正常与尾部篡改）、`verifyIncrementalBasePrefix` 的 `chunk_only` Mode A 与 JS 回退、以及 `TranscriptDeltaHasher` 和 `tryRunRustTranscriptIndexPass` 的 `chunk_only` 路径。
   - `session-transcript-index-cache.test.ts`：覆盖 v4 无损往返（含异构重复 UUID 的 `physicalRecords` 覆盖、缺失父节点 gap、`rt !== rp`、稀疏 `bpr`、零原始尾部字节的 `chunkDigest` 持久化）、解压炸弹拒绝、篡改拒绝、以及对 `.v3.json` / `.v4.json` / `.v4.proj.json` 的清理。
   - `session-transcript-turn-projection.test.ts`：覆盖轻量投影（磁盘命中 + 多步线性追加 + hook 回合 + realtime/scheduled/prompt 回合）与全量 `TranscriptIndex` 的逐字段等价性；覆盖回退/分叉、重复 UUID、畸形行、外部 `sessionId`、`side_task` `session_source`、`deleted_telemetry`、`managed_session_header`、0 对话记录基线、软链替换与前缀篡改下的 fail-closed 回退；校验 `.v4.proj.json` 零原始尾部字节。
   - `branch-points.test.ts`、`session-transcript-reader.test.ts`、`session-hook-history.test.ts` 与 `packages/cli/src/serve/routes/session-persisted-index-trust.test.ts`：稀疏分支点语义、既有测试全绿，并补充真实 HTTP 路由下的轻量投影等价性与不可信工作区零磁盘访问断言。
2. **真实大转录 A/B 基准**（基于 269.3 MiB 真实会话 `/tmp` 副本，`62,466` 条记录、`17` 回合、7 个回合含约 `4,800` 条 hook 生命周期事件）。下表由**未提交进仓库的一次性隔离 daemon harness** 产出：它用一次性 runtime 目录承载该转录副本启动 `packages/cli/dist/index.js serve`，并对跨进程重启的真实 HTTP 请求计时。已提交的测试套件刻意不是该 harness——多数夹具强制 `setSessionTranscriptPersistedIndexCacheMinBytesForTest(0)`（`.v4.proj.json` 激活用例是例外，它刻意恢复真实默认 1 MiB 门槛），Rust 相关分支还会打桩或禁用扫描器，因此只在小夹具上钉住行为与一致性，并不复现下表量级：

| 指标                                                               |   基线（`main` `833e2a4b575`） |                           优化后 |       提升 / 缩减 |
| ------------------------------------------------------------------ | -----------------------------: | -------------------------------: | ----------------: |
| 磁盘全量索引缓存体积                                               |      `26.09 MiB`（`.v3.json`） |         `6.08 MiB`（`.v4.json`） |     **缩减 4.3×** |
| 磁盘轻量 Turn/Hook 投影体积                                        |         无（需读 `26.09 MiB`） |   `1,045 KiB`（`.v4.proj.json`） |    **缩减 25.6×** |
| 冷构建常驻 `indexCache` 堆估算                                     |                    `91.34 MiB` |                      `74.58 MiB` |     **-16.8 MiB** |
| 跨进程前缀校验（`verifyIncrementalBasePrefix`）                    |      `941.4 ms`（Mode B 串行） |         `89.7 ms`（Mode A 并行） |    **提速 10.5×** |
| 冷内存/暖磁盘 `readTurnIndexPage`                                  |    `643.3 ms`（`91.3 MiB` 堆） |  `16.2 ms`（`0 B` `indexCache`） |    **提速 39.7×** |
| 冷内存/暖磁盘 `readTurnHooksPage`                                  |   约 `643 ms`（`91.3 MiB` 堆） |   `9.8 ms`（`0 B` `indexCache`） |    **提速约 65×** |
| 热内存 +3.5 KiB 追加 `readTurnIndexPage`                           | `1,805.5 ms`（`182.5 MiB` 堆） | `129.5 ms`（`0 B` `indexCache`） |    **提速 13.9×** |
| 跨进程 +1.7 KiB 追加 `readTurnIndexPage`                           |                   `2,433.1 ms` | `146.5 ms`（`0 B` `indexCache`） |    **提速 16.6×** |
| 真实 `qwen serve` 重启后暖盘 HTTP `turn-index`                     |                              — |                        `58.1 ms` | `.v4.json` 零触碰 |
| 真实 `qwen serve` 重启 + sibling `custom_title` + 回合 + hook 追加 |                              — |                       `172.4 ms` | `.v4.json` 零触碰 |
| 真实 `qwen serve` +2,001 条突发记录追加                            |                              — |                       `191.4 ms` | 零 Bloom 假阳回退 |
| 回合索引与全量冷重建逐字段等价性                                   |                              — |                         完全一致 |            已验证 |

3. **仓库门禁**：`npm run build`、`npm run typecheck`、`npm run lint`、Prettier 格式检查与 TS 文件行数棘轮（`session-transcript-reader.ts` 为 `7,338` 行 ≤ `7,368` 上限）全部通过。
