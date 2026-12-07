# `SessionTranscriptReader.buildIndex` 多线程 Rust 转录裁剪器、单遍前缀哈希与并行前缀校验设计

[English](2026-12-04-rust-transcript-index.md) | [简体中文](2026-12-04-rust-transcript-index.zh-CN.md)

- **状态：** 已实现（PR #19163 合入于 `319ffbc7b81`，PR #19325 合入于 `e7cb384c8603`，含 #19341 的 JS 回退守卫与 no-follow 加固）
- **日期：** 2026-12-04（2026-12-07 随 #19311 更新为单遍前缀哈希与并行增量前缀校验）
- **相关先例：** PR #19011（[`docs/design/2026-12-03-rust-session-scanner.zh-CN.md`](2026-12-03-rust-session-scanner.zh-CN.md)）、PR #19163、PR #19325

---

## 1. 问题与实测基线

PR #19011 解决会话目录列表扫描耗时后，本机真实 daemon 日志（`~/.qwen/debug/daemon/daemon.log`）显示排名前四的慢 HTTP 路由全部阻塞在同一个函数 `SessionTranscriptReader.buildIndex`（`packages/core/src/services/session-transcript-reader.ts`）：

- `GET /session/:id/turn-index`：P50 `2,623 ms`，P95 `7,685 ms`，Max `10,128 ms`
- `GET /workspace/:ws/session/:id/turns/:promptId/hooks`：P50 `1,157–4,814 ms`，Max `9,817 ms`
- `GET /session/:id/transcript`：P50 `2,643 ms`，P95 `7,754 ms`
- `POST /session/:id/load`：P50 `1,217 ms`，P95 `4,514 ms`

对本机真实转录文件（9,207 个 `.jsonl` / 12.8 GB，其中 328 个 > 5 MB、最大 447.6 MB）中一个 **217.79 MB**（52,210 行）文件做字节剖析，定位到根因：

1. **89.4%（`194.66 MB` / `217.79 MB`）的文件字节集中在三类重负载字段中，且在全量 `JSON.parse()` 后绝大部分被 `buildIndex` 立刻丢弃：**
   - `systemPayload`：`117.79 MB`（`54.1%`）——其中 `attribution_snapshot` 占 `71.54 MB`（`buildIndex` 只判断 `'snapshot' in systemPayload`）、`ui_telemetry` 占 `33.41 MB`（`buildIndex` 只读 `uiEvent['event.name']`、`uiEvent['prompt_id']` 或完整 `hook_lifecycle`/`kind: "hook"`）、`file_history_snapshot` 占 `12.19 MB`（`buildIndex` 只读 `snapshots[*].promptId`），其余子类型占 `0.65 MB`。
   - `toolCallResult`：`56.11 MB`（`25.8%`）——`buildIndex` 从未读取。
   - `message`：`20.76 MB`（`9.5%`）——其中 `functionResponse.response` 占 `8.00 MB`、`functionCall.args` 占 `4.96 MB`、助手正文占 `0.98 MB`、其余消息分片与结构占 `6.82 MB`，而 `buildIndex` 仅检查 `functionCall.{id,name}`、`functionResponse.{id,name}`、`thought` 及非思考助手文本是否非空白。
2. **209.1 MB 真实转录的分阶段实测耗时（生产 `buildIndex` 总耗时 `2,623.4 ms`，主线程事件循环最大卡顿 `155.0 ms`）：**
   - 顺序纯读：`51.2 ms`（`2.0%`）
   - 主线程单流 OpenSSL SHA-256：`643.5 ms`（`24.5%`）
   - V8 切行解码 + 全量 `JSON.parse`：`1,016.7 ms`（`38.8%`）
   - JS 索引构建、校验与 GC 开销：`~912 ms`（`34.7%`）

---

## 2. 设计目标与非目标

### 目标

- **Rust 侧零业务规则双写：** 将全部转录校验（`SessionExecutionEngineAccumulator`、`validateTranscriptRecord`）、索引条目派生（`newIndexEntry`、`navigationKindForRecord`、`userPromptTimestamp`、`getSessionTurnRecordHint`、`projectBranchPointRecord`）、分支链遍历与遥测删除记录 100% 保留在 TypeScript 单一真相中。
- **直接复用已有 `qwen-session-scan` 二进制：** 在 `packages/core/vendor/session-scan/src/qwen-session-scan.rs` 中新增 `prune-transcript` 子命令，零新增二进制、零新增 `postinstall` 与发版 tarball 项。
- **有界内存 + 单遍多线程流水线：** Rust 轨道对 `[startOffset, endOffset)` 仅顺序读盘 1 遍（彻底消除原有独立 Node `Worker` 的整文件二次读盘），通过有界通道将零拷贝 `1 MiB` `Arc<Vec<u8>>` 块分发给多个并行 JSON 裁剪 + 分块 SHA-256 工作线程及 1 个专用线性 SHA-256 线程（通过零依赖运行时探测启用硬件 SHA-256 —— `x86_64` SHA-NI 与 `aarch64` ARMv8 Crypto `sha2` —— 并在无硬件 SHA 指令时回退至 `x86_64` AVX2+BMI 8 块向量调度或可移植展开标量实现），峰值 RSS 有界且与文件总大小无关。
- **100% 保持字面 `prefixSha256` 协议兼容并加速增量前缀校验：** 单遍同时输出标准线性 `prefixSha256`（附带可序列化的 112 字节 SHA-256 midstate 供后续 `O(|delta|)` 续算）与 `1 MiB` 分块 SHA-256 根摘要（`chunkRoot = SHA-256(H_0 || ... || H_{k-1} [|| H_tail] || le64(chunkSize) || le64(prefixSize))`，其中 `k = floor(prefixSize / chunkSize)`，可选的 `H_tail` 为当 `prefixSize % chunkSize != 0` 时最后不足一整块字节的 SHA-256 摘要）。增量追加时，`qwen-session-scan verify-prefix` 跨核并行校验 100% 前缀字节（支持硬件 SHA-NI / ARMv8 Crypto，其余场景走 `x86_64` AVX2 8-way 多缓冲或展开标量 SHA-256），将 250–450 MiB 会话的增量前缀校验耗时从 ~900–1,630 ms 压至 ~115–165 ms，同时完整保留截断与原地改写的密码学级失效安全性。
- **严格 fail-closed 与开关回退：** 任何畸形 JSON、单行多 JSON、顶层重复键、含转义的键名、非对象根或未识别结构均原文透传给 TypeScript；辅助进程缺失或异常时无缝回退至既有 JS `forEachLineInSnapshot`；支持 `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1`（及 `QWEN_DISABLE_RUST_SESSION_SCAN=1`）一键回退。

### 非目标

- 不将 `.prompt-time.json` 或增量前缀校验中的 SHA-256 替换为非 SHA-256 哈希算法。
- 不将分支解析、回放投影或 Managed Session 投影迁入 Rust。
- 不对小于 `2 MiB` 的小转录文件启用子进程（留在进程内 JS 以避免 spawn 开销）。

---

## 3. 架构设计

### 3.1 Rust 子命令：`qwen-session-scan prune-transcript`

调用方式：

```text
qwen-session-scan prune-transcript <file_path> \
  --start-offset <u64> \
  --end-offset <u64> \
  --max-line-bytes <usize> \
  [--threads <N>] \
  [--emit-hash [--chunk-size <u64>] [--initial-linear-midstate <spec>] [--initial-tail-midstate <spec>]]

qwen-session-scan verify-prefix <file_path> \
  --prefix-size <u64> \
  [--chunk-size <u64>] \
  (--expected-chunk-root <64-hex> | --expected-sha256 <64-hex>) \
  [--require-trailing-newline] \
  [--threads <N>]
```

Midstate `<spec>` 语法与长度不变式（与 `#hash` 尾帧输出格式完全一致）：`<64-hex-state>:<total_len_decimal>:<tail_hex>`，其中 `<64-hex-state>` 为 8 个大端 `u32` SHA-256 链式状态字的 64 位小写十六进制编码，`<tail_hex>` 为未填充尾部字节且须满足 `tail_hex.len() == (total_len % 64) * 2`；`prune-transcript` 强制校验 `linear.total_len == --start-offset` 及 `tail.total_len == --start-offset % --chunk-size`，任一不符即非零退出。

安全与分帧契约：

1. **安全打开：** 复用 `open_regular_nofollow`（`O_NONBLOCK | O_NOFOLLOW` + `fstat` 常规文件校验），拒绝符号链接与恶意 FIFO 防止阻塞或越界读。
2. **严格快照边界：** 仅读取 `[start_offset, min(end_offset, file_len))`，文件并发追加时绝不越界。
3. **与 `forEachLineInSnapshot` 逐字节一致的分帧：**
   - 计算精确的 `segment.offset`（绝对文件字节偏移）与 `segment.length`（**不含**尾部 `\n` 及紧邻其前的 `\r`，与 `forEachLineInSnapshot` 完全一致）。
   - 按全局 `start_offset + k * 64 KiB` 网格检查去掉 `\n` 前的原始行字节数（含 `\r`）是否超过 `max_line_bytes`：超限时以退出码 `3` 退出并在 `stderr` 输出 `{"code":"line_too_large","measuredBytes":N}`，TypeScript 据此抛出完全一致的 `SessionTranscriptPageTooLargeError`。
   - `stdout` 首行输出 JSON 头 `{"version":1,"bytesRead":N,"endsWithNewline":true|false}\n`，随后对每个 trim 后非空的物理行输出 `<offset>\t<length>\t<pruned_or_verbatim_json>\n`。
   - 传入 `--emit-hash` 时，在所有裁剪行写完后追加单行 `#hash\t{"version":1,"sha256":"...","linearMidstate":"...","chunkSize":...,"deltaFullChunkHashes":"...","tailMidstate":"..."[,"chunkRoot":"..."],"snapshotStable":true|false}\n` 尾帧，哈希完全基于本次裁剪读入内存的同一批字节计算：
     - `sha256`：小写 64 位十六进制线性 SHA-256 摘要，覆盖 `[0, end_offset)`（未传 `--initial-linear-midstate` 时覆盖 `[start_offset, end_offset)`）。
     - `linearMidstate` / `tailMidstate`：`<64-hex-state>:<total_len_decimal>:<tail_hex>` 格式的线性流与尾部残块中间态快照（`tail.total_len == end_offset % chunkSize`）。
     - `deltaFullChunkHashes`：按文件顺序拼接的 64 位十六进制摘要列表，**仅包含本次扫描完成的完整 `chunkSize` 块**（增量调用方将其追加到 `base.fullChunkHashes` 后重算 `chunkRoot`）。
     - `chunkRoot`：小写 64 位十六进制分块根摘要，**仅**在全量扫描（`start_offset == 0` 且无初始 midstate）时输出。
     - `snapshotStable`：布尔值，反映读前与读后 `fstat(fd)` 的文件长度和 `mtime` 是否一致（文件系统不支持 `mtime` 时 fail-closed 为 `false`）。
4. **单遍有界流水线（Unix 下的 `--emit-hash`）：**
   - 当待扫区间 ≥ `1 MiB`、`threads > 1` 且 `chunk_size ∈ [64 KiB, 4 MiB]` 时（较小区间、`threads == 1` 或 Windows 走单线程顺序流式路径），由 1 个顺序读盘线程按 `chunk_size`（`1 MiB`）对齐读入 `Arc<Vec<u8>>` 块，按精确 `64 KiB` 网格切分跨块行边界，再经有界通道将零拷贝 `Arc` 分发给 1 个线性 SHA-256 线程与 `threads.clamp(2, 8)` 个并行裁剪 + 分块 SHA-256 工作线程；主线程按块顺序实时将裁剪输出写入 `stdout`，全部写完后输出 `#hash\t...`。
   - 由于裁剪与哈希消费完全同一份 `Arc<Vec<u8>>` 字节，既彻底消除了全文件二次读盘，也从根本上消除了裁剪与哈希两次读盘之间的 TOCTOU 窗口。
   - 未传 `--emit-hash` 的既有 `prune-transcript` 调用保持原有输出格式逐字节不变。
5. **并行前缀校验（`verify-prefix`）：**
   - 扫描前以 `O(1)` 校验 `meta.len() >= prefix_size` 以及（传入 `--require-trailing-newline` 时）`byte[prefix_size - 1] == '\n'`。
   - 传入 `--expected-chunk-root` 时，跨核并行计算 `[0, prefix_size)` 中每个 `1 MiB` 块的 SHA-256（具备硬件指令时优先使用 SHA-NI / ARMv8 Crypto `sha2`，无 SHA-NI 的 `x86_64` 上每 8 个完整块走 AVX2 8-way 多缓冲 SHA-256，其余块与架构走展开标量 SHA-256），汇总计算 `SHA-256(H_0 || ... || H_{k-1} [|| H_tail] || le64(chunk_size) || le64(prefix_size))`（其中 `k = floor(prefix_size / chunk_size)`，`H_tail` 仅在 `prefix_size % chunk_size != 0` 时折入）并做常数时间比对；任意单比特改写或截断均 fail-closed 返回 `matched: false`。
   - 传入 `--expected-sha256` 时，用于校验仅含线性 `prefixSha256` 的既有基线（例如起初 `< 2 MiB` 走 JS 构建、后续追加跨过阈值的会话），Unix 下采用单遍并行流水线（1 个读盘线程向 1 个线性 SHA-256 线程与并行分块工作线程扇出零拷贝 `Arc<Vec<u8>>` 块，避免单核双倍计算），校验通过时一并返回 `linearMidstate` 与 `chunkState`，自动升级进入并行分块快轨。

### 3.2 无损字段裁剪契约

仅当单行可干净解析为单个顶层 JSON 对象、**顶层键名无重复且不含转义字符**、**`type`/`subtype` 值不含转义字符**、且**闭合 `}` 后无非空白尾随字节**时才执行裁剪；否则**整行原文透传**：

| 字段 / 范围                                                                                                                                                                                                        | 裁剪规则                                                                                                                                                                                                                                                                                      | 消费方核对                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 顶层 `toolCallResult`、`backgroundTurn`、`gitBranch`、`model`、`cwd`、`version`                                                                                                                                    | 省略                                                                                                                                                                                                                                                                                          | `buildIndex` 不读取（首条记录的 `cwd` 由 `resolvePromptTimeCold` 经 `readAggregatedRecords` 按需读盘）                                   |
| 其余顶层键（`uuid`、`parentUuid`、`sessionId`、`timestamp`、`type`、`subtype`、`isSidechain`、`forkedFrom`、`agentId`、`provenance`、`daemonPromptId`、`promptId`、`usageMetadata`、`deletedTelemetry*` 及未知键） | 原样保留（`provenance` 必须保留供 `userPromptTimestamp` 使用）                                                                                                                                                                                                                                | `validateTranscriptRecord`、`userPromptTimestamp`、`getSessionTurnRecordHint`、`readDeletedTelemetryIds`、`isResumeTokenCountsCandidate` |
| `systemPayload`（`subtype == "attribution_snapshot"`）                                                                                                                                                             | 若为对象：存在顶层 `"snapshot"` 键则输出 `{"snapshot":true}`，否则 `{}`                                                                                                                                                                                                                       | `isAttributionSnapshotCandidate`                                                                                                         |
| `systemPayload`（`subtype == "ui_telemetry"`）                                                                                                                                                                     | 若 `uiEvent` 为对象：`uiEvent["event.name"] == "hook_lifecycle"`、`uiEvent["kind"] == "hook"` 或二者任一值含 `\` 时整段原样保留；否则仅保留存在的 `{"uiEvent":{"event.name":...,"prompt_id":...}}`                                                                                            | `isRestoreUiTelemetryCandidate`、`isLifecycleUiTelemetryEvent`、`parseHookLifecycle`、`readTelemetryPromptId`                            |
| `systemPayload`（`subtype == "file_history_snapshot"`）                                                                                                                                                            | 若对象含 `snapshots` 数组，仅保留 `{"snapshots":[{"promptId":...},...]}`（遇异常元素安全透传）                                                                                                                                                                                                | `readFileHistorySnapshotPayload`、`getRecordPromptIds`                                                                                   |
| `systemPayload`（`subtype == "memory_catalog_snapshot"` / `"permission_context_snapshot"`）                                                                                                                        | 省略                                                                                                                                                                                                                                                                                          | `buildIndex` 不读取                                                                                                                      |
| `systemPayload`（`subtype == "chat_compression"`）                                                                                                                                                                 | 若为对象：将 truthy 的 `compressedHistory`（数组/对象/非零数字/非空字符串/`true`）改写为 `true`，falsy 值（`false`/`null`/`0`/`""`）原样保留字节；并将任意存在的 `info` 键（含 `null`/`false`）映射为 `true`（保持 `payload?.info !== undefined` 语义）                                       | `isApiHistoryCompressionCandidate`、`isResumeTokenCountsCandidate`                                                                       |
| `systemPayload`（其余及未知 subtype：`session_execution_engine`、`session_source`、`turn_result`、`goal_state`、`branch_checkpoint`、`cron`、`notification` 等）                                                   | 原样保留                                                                                                                                                                                                                                                                                      | 零解析漂移                                                                                                                               |
| `message.parts`（`type == "assistant"` 或 `"tool_result"`）                                                                                                                                                        | 保留 `functionCall.{id,name}`、`functionResponse.{id,name}`、`thought`；对 `assistant`，仅当原始 JSON 字符串长度 `> 256` 字节且含字面可见 ASCII（`0x21..=0x7e`，跳过转义序列；短文本、纯空白与纯中文均原样保留）时将 `text` 折叠为 `"x"`；省略 `args`、`response` 与非 `user` 的 `inlineData` | `projectBranchPointParts`、`isAssistantPreviewCandidate`、`validateTranscriptRecord`                                                     |
| `message.parts`（`type == "user"`）                                                                                                                                                                                | 原样保留 `text` 与 `thought`，保留 `functionCall.{id,name}` 与 `functionResponse.{id,name}`，将超过 `64` 字节的字符串型 `inlineData.data` 折叠为 `""`（短值原样保留）同时保留 `inlineData.mimeType`                                                                                           | `navigationKindForRecord`、`projectUserTranscriptForDisplay`、`isUserPromptRecord`                                                       |

### 3.3 TypeScript 双轨集成、单遍哈希与并行前缀校验

1. **阈值与开关（`packages/core/src/services/session-scanner.ts`）：**
   - 默认阈值 `RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES = 2 * 1024 * 1024`（`2 MiB`）。
   - 支持 `QWEN_TRANSCRIPT_INDEX_MIN_BYTES`（测试覆盖）与 `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` / `QWEN_DISABLE_RUST_SESSION_SCAN=1` 关闭开关。
   - `forEachPrunedTranscriptLine(filePath, options, onLine)` 流式逐行读取 `stdout`，在 `emitHash: true` 时严格解析并校验末尾 `#hash\t{...}` 帧，配备 30 秒空闲进度看门狗与按字节规模放宽的总上限（`2 s/MiB`，最高 15 分钟），并支持 `AbortSignal` 立即终止子进程。
   - `verifyTranscriptPrefixWithRust(filePath, options)` 调用 `qwen-session-scan verify-prefix` 并返回 `{ matched: boolean, ... }`（进程/协议异常返回 `undefined` 以无缝降级至 JS，而明确的 `matched: false` 立刻 fail-closed，不再重读）。
2. **单遍 `prefixSha256` 与 `O(|delta|)` midstate 续算（`packages/core/src/services/session-transcript-prefix-hash.ts` 与 `session-transcript-reader.ts`）：**
   - 全量构建（`usedBase === undefined`）走 Rust 快轨时，`tryRunRustTranscriptIndexPass` 直接调用 `prune-transcript --emit-hash` 并在同一遍读盘中同步拿到精确的线性 `prefixSha256`、`linearMidstate` 与 `1 MiB` `chunkState`——彻底移除后台 Node `Worker` 线程与重复全文件读盘。
   - 增量扩展（`usedBase !== undefined`）时，`verifyIncrementalBasePrefix` 优先调用 Rust `verify-prefix --expected-chunk-root` 并行校验 `[0, baseSize)`（对仅有线性 `prefixSha256` 的基线经 `--expected-sha256` 自动升级；在关闭 Rust 或 helper 不可用时无缝回退至 JS `verifyPrefixSha256`）。
   - 前缀校验通过后：
     - 小增量（`< 2 MiB`，由 JS 轨道解析）通过 `TranscriptDeltaHasher`（`Sha256Incremental` + `PrefixChunkAccumulator`）在内存中以 `O(|delta|)`（典型亚 KiB 追加 `< 0.1 ms`）同步推进 `linearMidstate` 与 `chunkState`，持续保持精确线性 `prefixSha256` 与 `chunkRoot` 供后续追加及 `.prompt-time.json` 侧车写入。若 `>= 2 MiB` 的大增量从 Rust 路径回退至 JS 且相对基线占比足够大（`delta * 16 >= base`），`buildIndex` 会触发大小守卫改走原生 OpenSSL `verifyPrefixSha256` 复验基线并在原生 `crypto.Hash` 上续算（该降级代次放弃 `linearMidstate`/`chunkState` 以便下次读取经 Rust 自动重新升级；若期间基线发生变化则干净重置为全量原生扫描），避免在主线程纯 JS 中双算超大增量；当基线远大于增量（`base > 16 * delta`）时保留 `O(|delta|)` 中间态续算以避免 `O(base)` 重读。全部 JS 回退哈希与内容读取器（`forEachLineInSnapshot`、`withAggregatedRecordReadContext`、`verifyByteIsNewline`、`verifyPrefixSha256`、`updateHashFromRange`）统一经 `openNoFollow({ nonBlocking: true })` + `fstat().isFile()` 打开，与原生 helper 的符号链接/FIFO 拒绝姿态对齐。
     - 大增量（`>= 2 MiB`，由 Rust 轨道解析）将 `--initial-linear-midstate` 与 `--initial-tail-midstate` 传入 `prune-transcript --emit-hash`，在同一次读盘中续算两套哈希。
   - **并发改写/追加安全保证（双层 fail-closed 契约）：**
     1. _同字节单遍读取 + 读前/读后严格快照校验（摘要准入 `allowAppend = false`）：_ 由于裁剪与哈希消费完全同一份 `Arc<Vec<u8>>` 读缓冲，索引构建与摘要计算之间不存在二次读盘窗口。为防止读取中途发生撕裂读（例如等长原地改写并同时追加）污染 `IncrementalIndexState` 或 `.prompt-time.json`，helper 在读前与读后各执行一次 `fstat(fd)` 比对长度与 `mtime` 输出 `snapshotStable`，`tryRunRustTranscriptIndexPass` 在流结束后还额外执行严格的 `hasSnapshotSignature(filePath, fileIdentity, snapshotSize, lastUpdated)`（`allowAppend = false`）。任一校验发现并发增长、改写、截断或 inode 替换，均不回退重读整文件，而是 fail-closed 返回 `prefixSha256 = ''`（且不附带 `linearMidstate` / `chunkState`），阻止撕裂摘要落盘 `.prompt-time.json` 并促使下次读取干净重建。
     2. _缓存准入守卫 + 读后改写安全性：_ 在将构建好的索引写入 `indexCache` 前，`getCachedIndex` 执行 `verifiedSnapshotSize(..., allowAppend = true)`，拦下所有无追加的原地改写、截断或 inode 替换（抛出 `SessionTranscriptSnapshotUnavailableError`），既不进缓存也不写侧车。若等长改写 + 追加恰好发生在读后快照校验通过*之后*（意味着单遍读取已经完整读完未撕裂的旧字节 `[A, B]`），缓存条目与其 `prefixSha256` 严格对应真实存在过的旧字节 `[A, B]`（绝非未写入过的撕裂字节），且下一次增量读取在 `verifyIncrementalBasePrefix` 校验改写后的磁盘字节时立刻 fail-closed 并干净重建。
   - `IncrementalIndexState` 在 `estimateIncrementalIndexStateBytes` 中准确计入 `linearMidstate` 与 `chunkState` 内存占用（448 MiB 文件约 14.7 KiB，含 `fullChunkHashes`、`tailMidstate.state`、`tailMidstate.tail` 与 `chunkRoot`）并直接保存已落定的 `prefixSha256`，彻底移除 `prefixSha256Promise` 及后台 Worker 生命周期管理。

---

## 4. 验证与验收标准

1. **JS 与 Rust 逐字段全等：** 覆盖全部裁剪 subtype、畸形 JSON、单行多 JSON、重复顶层键、转义键名、CRLF/LF 行尾、带 `provenance`/`inlineData`/`<qwen:user-prompt-submit-context>` 的 `user`、带 `thought`/`functionCall` 的 `assistant`、`tool_result`、增量扩展（`startOffset > 0`，含小增量 JS 续算与大增量 Rust 单遍续算）与 `max_line_bytes` 超限（`SessionTranscriptPageTooLargeError`），验证 Rust 快轨与 JS 轨产出的 `TranscriptIndex` 及 `.prompt-time.json` `prefixSha256` 完全相等。
2. **可复现大文件对拍与提速实测：** 运行 `node scripts/bench-transcript-index.mjs --size-mb 64`（或 `--file <local.jsonl> --cwd <ws>`）复现 Rust 轨与 `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` 双臂的全量与增量扩展耗时、事件循环延迟及 `readTurnIndexPage`/`readPage`/`getLastUserPromptAt` 100% 深度一致。
3. **安全与生命周期：** 软链与 FIFO 转录在 `prune-transcript` 与 `verify-prefix` 两侧均安全拒绝不阻塞；单比特原地改写、截断与非换行边界前缀均立刻 fail-closed 触发完整重建；Rust 轨道零后台 `Worker` 线程。
4. **CI 漂移门禁：** 在 `.github/workflows/verify-session-scan-helper.yml` 中于 `x64-linux`、`arm64-linux`、`riscv64-linux`（交叉编译静态 musl 并经 `qemu-riscv64` 验证）与 `arm64-darwin` 上与 `scan-catalog` 一同验证 `prune-transcript`（含 `--emit-hash`）与 `verify-prefix` 行为一致性，并同步更新 `.github/workflows/.size-baseline`。
