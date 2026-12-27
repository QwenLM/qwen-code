# 会话打开性能优化（S4）：字节主导的磁盘转录索引缓存、成本感知淘汰与单飞断连取消

[English version](./session-open-disk-index-cache-and-abort.md)

## 1. 背景与实测瓶颈

对线上多工作区 Qwen Code daemon 的实测剖析（共 `12,559` 个 `.jsonl` 会话文件，其中 `379` 个 `> 10 MiB`、`103` 个 `> 50 MiB`，最大达 `907 MiB` 与 `799 MiB`）暴露出导致大历史会话 7–13 秒冷扫长尾与无效扫描资源浪费的两个根因：

1. **磁盘转录索引缓存（`~/.qwen/cache/transcript-index/`）被文件数硬上限过早饿死**：
   - 原实现硬编码 `PERSISTED_INDEX_CACHE_MAX_FILES = 32`（按缓存类别分桶：最多 32 个 `.v4.json` 全量索引文件与 32 个 `.v4.proj.json` 轮次投影文件，即 64 个物理文件 / 32 个会话）以及 `PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES = 128 MiB`。
   - 线上实际缓存长期仅占约 50 MiB（远未触及字节上限），却持续触发 32 会话文件数淘汰；纯按 `mtime` 淘汰会让刚打开的 1–2 MiB 小会话立刻挤掉 799 MiB 大会话刚建好的索引，导致再次打开时触发 7–13 秒全量冷扫。
2. **`GET /transcript` 与 `GET /turn-index` 客户端断连后的取消链路与取消后清理存在缺口**：
   - 用户打开超大历史会话卡顿后中途切走（取消前端 HTTP 请求）时，链路中仍存在多处缺口导致无效计算继续占用资源或残留脏状态：
     - `TranscriptSingleFlight` 未将 `onAllAborted` 回调传入 `createSharedAbortableTask`，最后一个等待者断开后，已取消任务仍滞留在内存 `Map` 中直到 runner Promise 最终 settle（若 runner 清理慢或忽略 abort 会造成 in-flight map 泄漏）。
     - `computeSerializedWithCache` 在 `compute()` 与 `canCache()` 返回后未再次校验 `computeSignal.throwIfAborted()`，若计算在 abort 同刻或延后 resolve，仍会把已取消结果写入 `transcriptResponseCache`。
     - `handleTranscriptRequest`、`handleTurnIndexRequest` 和 `readTranscriptPageResult` 的部分异步阶段边界（`resolveRuntime`、`resolveReaderCodec`、`readPage`、`replayTranscriptRecordPage`、`readTurnIndexPage` 之后）缺少 `throwIfAborted()` 短路。
     - `SessionTranscriptReader` 内 `forEachAggregatedRecord`、`readAggregatedRecords`、`readGoalStatePayloadBeforePosition` 未接收与检查 `AbortSignal`（导致热索引下的 `readPage` 与 `readTurnIndexPage` 预览/记录读取循环不可中断），且 `getCachedIndexOnce` 与 `readTurnIndexSnapshot` 在写入内存/磁盘缓存前未再次检查取消状态。

## 2. 设计方案

### 2.1 字节预算主导的磁盘索引缓存上限与安全环境变量覆盖

- **默认上限调整**（`packages/core/src/services/session-transcript-index-cache.ts`）：
  - `PERSISTED_INDEX_CACHE_MAX_FILES`：由 `32` 提升至 **`256`**（保持既有分桶口径：最多 `256` 个 `.v4.json` 索引文件 **且** 最多 `256` 个 `.v4.proj.json` 轮次投影文件，即最多 256 组会话 / 512 个物理文件）。
  - `PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES`：由 `128 MiB` 提升至 **`512 MiB`**（目录内全部 `.v4.json` 与 `.v4.proj.json` 总字节数上限），使缓存容量由字节预算主导而非小会话数主导。
  - `PERSISTED_INDEX_CACHE_MAX_FILE_BYTES`：保持单文件 **`32 MiB`** 不变。
- **环境变量覆盖与安全上下界**（`packages/core/src/services/session-transcript-disk-cache-eviction.ts`）：
  - `QWEN_PERSISTED_TRANSCRIPT_INDEX_CACHE_MAX_FILES`：正十进制整数，钳制至 **`[1, 4096]`**（单桶上限）。
  - `QWEN_PERSISTED_TRANSCRIPT_INDEX_CACHE_MAX_TOTAL_BYTES`：正十进制整数字节数，钳制至 **`[1 MiB, 4 GiB]`**。
  - 空字符串、非正数（`<= 0`）、小数或非法字符一律安全回退默认值。
  - 优先级：测试覆写（`setPersistedTranscriptIndexCacheLimitsForTest`，不做 1 MiB 下界钳制以兼容小夹具单测）> 受限环境变量 > 默认值。

### 2.2 成本感知大文件保护与同会话双文件协调淘汰

所有纯函数评分与淘汰规划逻辑抽离至独立同级模块 `packages/core/src/services/session-transcript-disk-cache-eviction.ts`：

- **按会话分组**：将 `<sessionKey>.v4.json` 与 `<sessionKey>.v4.proj.json` 按 `sessionKey` 归为同一会话组：
  - `group.mtimeMs = max(file.mtimeMs)`：任一文件近期被读写，整组视为活跃。
  - `group.totalBytes = sum(file.size)`：该会话磁盘缓存总占用字节。
  - `group.costBytes = max(max(file.snapshotSize), group.totalBytes)`：重建代价字节量。
- **按需、记忆化且安全的头部 `snapshotSize` 探测**：
  - 版本化缓存文件名在目录扫描与分组两处统一复用单一解析函数 `parseVersionedPersistedCacheFilename`，避免正则漂移导致条目静默漏淘汰。仅接受规范化数字拼写（`String(version) === digits`）作为缓存条目：外部写入的 `v04` 虽数值等于 `v4`，但任何读取路径都不可达，故按遗留文件回收，而不与规范条目共享同一会话分组（否则会计数却无法被任何组淘汰）。
  - 当目录满足所有上限（`indexCount <= maxFiles && projCount <= maxFiles && totalBytes <= maxTotalBytes`）时，`prunePersistedIndexCacheDir` 直接返回，**零额外文件打开**。
  - 仅在确实超限触发淘汰时，`resolvePersistedCacheSnapshotSize` 先查询有界内存 memo（以 `fullPath` 结合 `(dev, ino, size, mtimeMs)` 校验，上限 `8,192` 条并随目录现存文件清理），未命中时再经 `peekPersistedCacheSnapshotSize` 单 FD 串行以 `O_RDONLY | O_NOFOLLOW` 读取非受保护文件的 v4 头部 `sz`（原始 `.jsonl` 大小）；未变化文件跨轮 prune 最多读取一次，任意 I/O 或解析异常不写入 memo 并自动回退至缓存文件自身 `st.size`。
  - 以 `max(snapshotSize, totalBytes)` 作为代价基准，即使 500 MiB `.jsonl` 因单条大附件导致 `.v4.json` 体积不大，仍能获得完整的大文件重建代价保护。
- **有界对数保留分公式**：

  ```text
  costCreditMs(costBytes) =
    if costBytes <= 64 KiB: 0
    else: min(7 days, log2(costBytes / 64 KiB) * 12 hours)

  retentionScore = group.mtimeMs + costCreditMs(group.costBytes)
  ```
  - **小/等体积条目零扰动**：`<= 64 KiB` 的条目成本加分为 `0`，严格退化为纯 `mtime` LRU。
  - **覆盖至 `1 GiB` 的平滑区分**：`64 KiB * 2^14 = 1 GiB`（恰好对应 `SESSION_TRANSCRIPT_MAX_INDEX_BYTES`），在该点触顶 `7 天` 上限：
    - `1 MiB` → `2.0 天` 加分
    - `100 MiB` → `5.32 天` 加分（相对 `1 MiB` 多 `3.32 天` 保护窗口）
    - `799 MiB` → `6.82 天` 加分（相对 `1 MiB` 多 `4.82 天` 保护窗口）
    - `>= 1 GiB` → 封顶 `7.0 天`
  - **防永久占死配额**：成本加分严格封顶 7 天，长期未访问（如 6–10 天前）的 799 MiB 陈旧索引得分会低于今日活跃的 1 MiB 会话，可被正常淘汰。
  - **确定性平局裁决**：按 `retentionScore` 升序 → `mtimeMs` 升序 → `costBytes` 升序 → `sessionKey` 字典序。

- **双文件协调一致性与硬上限严格兜底**：
  - `keepFilename` 同时保护 `<keepSessionKey>.v4.json` 与 `<keepSessionKey>.v4.proj.json`（保留 R1-5 同胞保护契约）。
  - 仅当 `!group.protected` 且该组至少能缓解一项当前超限维度（`totalBytes > maxTotalBytes`，或 `indexCount > maxFiles && group.index !== undefined`，或 `projCount > maxFiles && group.proj !== undefined`）时才具淘汰资格，避免在仅 `.v4.json` 超限时误删仅存 `.v4.proj.json` 的独立会话（反之亦然）。
  - 选中某会话组淘汰时，其 `.v4.json` 与 `.v4.proj.json` 一并移除，不留孤儿半成品。
  - 生产清理与策略单测共用同一淘汰循环（`executePersistedCacheEvictions`）。若某个文件 `unlink` 返回 `ENOENT`（并发清理者已先删除），仍按已释放扣减计数避免误淘汰多余条目；若遇其他瞬态错误（如 `EBUSY`/`EPERM`），则不扣减计数并立即 `break` 跳过同组剩余同胞文件以保持该组完整不产生孤儿半对，由外层循环继续尝试下一候选组来兜底硬上限（边界说明：因两次 POSIX `unlink` 非原子，若首个文件已删而第二个文件失败，仍可能留下半对并在下次 prune 清理）。
- **限频命中刷新 `mtime`（Touch-on-Read）**：
  - 在 `readAuthenticatedPersistedCacheBody` 完成信封 SHA-256 与堆预算校验后（涵盖精确命中与更长前缀命中），若 `Date.now() - st.mtimeMs >= 5 分钟`，通过已打开的 `O_NOFOLLOW` 句柄调用 `fh.utimes(nowSec, nowSec)` 刷新 `mtime`（Windows 下 `O_RDONLY` 句柄缺 `FILE_WRITE_ATTRIBUTES` 时仅在 `win32` 回落 `fsp.lutimes`，仍不跟随符号链接；best-effort，只读文件系统失败静默忽略）。
  - 定期只读打开的历史大文件可维持新鲜度而不被误判为陈旧，真正长期不打开的大文件仍会正常老化淘汰。

### 2.3 `GET /transcript` 与 `GET /turn-index` 单飞引用计数断连取消

- **`TranscriptSingleFlight`（`packages/cli/src/serve/routes/session/transcript-response-cache.ts`）**：
  - 将 `clear` 作为 `onAllAborted` 传入 `createSharedAbortableTask`，在最后一个等待客户端断连（引用计数归零）的瞬间，**同步**中止共享 `AbortSignal` 并从 `this.tasks` 删除条目，即使底层 runner 清理缓慢或挂起也不会泄漏 in-flight map。
- **`transcript-routes.ts`（`packages/cli/src/serve/routes/session/transcript-routes.ts`）**：
  - `computeSerializedWithCache` 在 `compute()` 前后以及 `canCache()` 后、写入 `transcriptResponseCache.set()` 之前均显式校验 `computeSignal.throwIfAborted()`，彻底杜绝取消后将残缺或迟到结果写入响应缓存。
  - 在 `readTranscriptPageResult`、`handleTranscriptRequest`、`handleTurnIndexRequest` 补齐各异步边界（`resolveRuntime`、`resolveReaderCodec`、`readPage`、`replayTranscriptRecordPage`、`readTurnIndexPage` 之后）的取消校验，并在 `catch` 中优先判断已取消状态，避免继续做无效的 `getSessionLocation` 磁盘探测。
- **`SessionTranscriptReader`（`packages/core/src/services/session-transcript-reader.ts`）**：
  - 通过 `AggregatedRecordReadContext` 最小化透传可选 `AbortSignal` 至 `forEachAggregatedRecord`、`withAggregatedRecordReadContext`、`readAggregatedRecords` 与 `readGoalStatePayloadBeforePosition`（按记录/片段检查 `throwIfAborted()`，并透传至 `openRegularTranscriptFile` 与 `CooperativeReadScheduler.afterUnit`）。
  - 在 `readPage` 与 `readTurnIndexPage`（全量索引路径）接入 `options.signal`，并在 `mergePageTelemetry` 前后、`getCachedIndexOnce` 构建/复核后以及 `readTurnIndexSnapshot` 取索引后补齐 `throwIfAborted()`，防止已取消的构建进入内存缓存或落盘写入索引/投影文件。

## 3. 关键安全不变量

1. **多客户端共享单飞隔离**：当 `N >= 2` 个并发 HTTP 客户端共享同一个 `TranscriptSingleFlight` 计算，其中 1 个客户端断连时，共享 `computeSignal` **绝不** abort，其余活跃客户端必须正常收到完整 `200 OK` 响应；仅当最后一个等待者也断连（引用计数归零）时才中止底层扫描。
2. **零缓存污染与零映射泄漏**：取消后的单飞同步清出 in-flight map（`inFlightCount === 0`），且绝不向 `transcriptResponseCache`、内存 `indexCache` 或磁盘 `.v4.json` / `.v4.proj.json` 写入残缺或迟到结果。
3. **双硬上限严格生效**：无论单个会话多大，淘汰后所有非受保护条目严格满足 `indexCount <= maxFiles`、`projCount <= maxFiles` 与 `totalBytes <= maxTotalBytes`。
4. **防符号链接遍历**：头部读取与命中 `mtime` 刷新均严格复用 `O_NOFOLLOW` 句柄并经 `fstat.isFile()` 校验。

## 4. 非目标（边界约束）

- 不修改 v4 磁盘索引与轮次投影文件的序列化格式（与线上存量 `.v4.json` / `.v4.proj.json` 100% 向后兼容）。
- 不触碰 `session-restore.ts`、`acpAgent.ts`、`run-qwen-serve.ts`、`routes/session.ts`、`packages/acp-bridge/**`、`packages/sdk-typescript/**`、`packages/web-shell/**`。

## 5. 验证与验收标准

- 既有测试全绿无回归：
  - `packages/core/src/services/session-transcript-index-cache.test.ts`
  - `packages/cli/src/serve/routes/session/transcript-response-cache.test.ts`
  - `packages/cli/src/serve/routes/session/transcript-routes-cache.test.ts`
- 新增独立专题与对抗测试全绿：
  - `packages/core/src/services/session-transcript-disk-cache-eviction.test.ts`：默认上限保留 120 会话（240 文件）不误驱逐；环境变量上下界钳制与非法值回退；799 MiB vs 1 MiB 成本加权保护；10 天超旧 799 MiB 正常淘汰；字节/文件数双硬上限；双文件协调与非对称分桶资格判断；限频命中刷新 `mtime`；`unlink` 失败继续穿透兜底。
  - `packages/core/src/services/session-transcript-reader-abort.test.ts`：热索引 `readPage` / `readTurnIndexPage` 在 `forEachAggregatedRecord` 中途取消；冷构建中途取消不落盘索引与投影缓存。
  - `packages/cli/src/serve/routes/session/transcript-routes-abort.test.ts`：`TranscriptSingleFlight` 挂起 runner 下末等待者断开同步清表；真实 HTTP `GET /transcript` 与 `GET /turn-index` 单客户端断连取消且迟到结果不污染缓存；双客户端共享单飞一端断开时另一端正常 200；双客户端先后全部断开时第二次断开立即中止底层读取。
- `build`、`typecheck`、ESLint/Oxlint/Prettier 与 `node scripts/ts-file-size-ratchet.mjs --base 202fdcdb5a0a3278b4c82d34c6e287ff00ccc0b5` 全部 exit 0。
