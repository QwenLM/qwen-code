# `SessionTranscriptReader.buildIndex` 多线程 Rust 转录裁剪器与异步前缀哈希设计

[English](2026-12-04-rust-transcript-index.md) | [简体中文](2026-12-04-rust-transcript-index.zh-CN.md)

- **状态：** 实施中
- **日期：** 2026-12-04
- **相关先例：** PR #19011（[`docs/design/2026-12-03-rust-session-scanner.zh-CN.md`](2026-12-03-rust-session-scanner.zh-CN.md)）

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
- **有界内存 + 多线程并行 `pread`：** 在 `[startOffset, endOffset)` 区间按换行边界分片，各工作线程通过 `FileExt::read_at`（Windows 走顺序读回退）以每线程 `64 KiB` 网格对齐读缓冲与 `128 KiB` 刷写批次流式读取裁剪，无需把整份几百 MB 文件一次性读入内存。
- **100% 保持字面 `prefixSha256` 协议兼容，同时把 643 ms 移出关键路径：** 在独立 Node `Worker` 线程中与 Rust 裁剪并行计算 OpenSSL SHA-256（读前/读后执行严格 `fstat` 快照校验，任何并发变化一律 fail-closed），`buildIndex` 在 Rust + TS 构索引完成后立即返回；仅有的两个异步消费者（增量扩展 `buildIndex(base)` 与写 `.prompt-time.json` 侧车的 `resolvePromptTimeCold`）通过 `await` 获取精确 64 位 SHA-256。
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
  [--threads <N>]
```

安全与分帧契约：

1. **安全打开：** 复用 `open_regular_nofollow`（`O_NONBLOCK | O_NOFOLLOW` + `fstat` 常规文件校验），拒绝符号链接与恶意 FIFO 防止阻塞或越界读。
2. **严格快照边界：** 仅读取 `[start_offset, min(end_offset, file_len))`，文件并发追加时绝不越界。
3. **与 `forEachLineInSnapshot` 逐字节一致的分帧：**
   - 计算精确的 `segment.offset`（绝对文件字节偏移）与 `segment.length`（**不含**尾部 `\n` 及紧邻其前的 `\r`，与 `forEachLineInSnapshot` 完全一致）。
   - 按去掉 `\n` 前的原始行字节数（含 `\r`）检查 `max_line_bytes`：超限时以退出码 `3` 退出并在 `stderr` 输出 `{"code":"line_too_large","measuredBytes":N}`，TypeScript 据此抛出完全一致的 `SessionTranscriptPageTooLargeError`。
   - `stdout` 首行输出 JSON 头 `{"version":1,"bytesRead":N,"endsWithNewline":true|false}\n`，随后对每个 trim 后非空的物理行输出 `<offset>\t<length>\t<pruned_or_verbatim_json>\n`。
4. **多线程并行 `pread` 分片（Unix）：**
   - 当待扫区间 ≥ `1 MiB` 且 `threads > 1` 时（小于 `1 MiB` 或 `threads == 1` 走单分区顺序流式扫描），将 `[start_offset, actual_end)` 划分为 `threads.clamp(2, 8)` 个分区（其中 `threads` 默认取 `available_parallelism` 夹逼至 `[2, 16]`，也可经 `--threads` 指定并夹逼至 `[1, 32]`），再用小步长 `read_at` 将切分点对齐到下一个 `\n`。
   - 各线程按全局 `start_offset + k * 64 KiB` 网格对齐做 `64 KiB` `read_at`（与 JS `READ_CHUNK_SIZE` 完全对齐，确保任意分区内跨块超长行的 `pageBytes` 计量与 JS 逐字节一致），每累计 `128 KiB` 经每分区有界 `sync_channel`（容量 `4`）流式交付主线程；主线程按分片原始顺序直写 `stdout`，在保证记录顺序与 `sequence` 100% 确定性的同时，峰值 RSS 与文件总大小解耦，按 `O(workers × 5 × max(128 KiB, line_size))` 有界（每线程 4 个排队批次 + 1 个在建缓冲；48 MiB 混合语料实测约 9.3 MiB，64→128 MiB 1 MiB 单行纯用户文本持平在约 45.8 MiB）。注：在几乎无可裁剪字段的纯长用户文本场景下，进程通信与二次解析开销会使 Rust 轨比纯 JS 慢约 1.5×（可用 `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` 关闭），而在含工具输出与遥测的真实混合生产会话上稳定提速 1.8×–2.9×。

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

### 3.3 TypeScript 双轨集成与后台异步 SHA-256

1. **阈值与开关（`packages/core/src/services/session-scanner.ts`）：**
   - 默认阈值 `RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES = 2 * 1024 * 1024`（`2 MiB`）。
   - 支持 `QWEN_TRANSCRIPT_INDEX_MIN_BYTES`（测试覆盖）与 `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` / `QWEN_DISABLE_RUST_SESSION_SCAN=1` 关闭开关。
   - `forEachPrunedTranscriptLine(filePath, options, onLine)` 采用流式逐行读取 `stdout`（不受 `execFile` 缓冲上限约束），配备 30 秒空闲进度看门狗（每收到一块 `stdout` 即重置）与按字节规模放宽的总上限（`2 s/MiB`，最高 15 分钟），避免慢盘/网络盘超大文件被误超时重扫，并在 `AbortSignal` 触发时立即终止子进程。
2. **后台异步 `prefixSha256`（`packages/core/src/services/session-transcript-prefix-hash.ts` 与 `session-transcript-reader.ts`）：**
   - 全量构建（`usedBase === undefined`）走 Rust 快轨时，同时启动一个 `.unref()` 的 Node `Worker`（`eval: true`）在独立 OS 线程上用 OpenSSL `crypto.createHash('sha256')` 计算 `file[0..snapshotSize)`（小于 `512 KiB` 的测试覆盖阈值同步直算以规避 Worker 启动开销）。
   - Worker 读前与读后各执行一次 `fstatSync(fd)`，均严格校验 `(dev, ino)`、`size === snapshotSize` 与 `new Date(mtimeMs).toISOString() === lastUpdated`（`allowAppend = false`）。由于 Rust 裁剪与前缀哈希是两次独立读取，窗口内任何文件增长或 `mtime` 变化都无法排除「等长原地改写 + 追加」；无法确认摘要对应建索引时实际读取字节时一律 fail-closed 返回 `''`，放弃该次增量复用并由下次读取干净重建。
   - 增量扩展（`usedBase !== undefined`）走 Rust 快轨时，复用已校验的 `prefixHash`，以异步 `fs.createReadStream` 配合 `CooperativeReadScheduler` 与 Rust 裁剪并行增量更新 `[scanStartOffset, snapshotSize)` 区间，并在读前与读后执行同样的严格快照校验（`allowAppend = false`）。
   - `IncrementalIndexState` 在 `estimateIncrementalIndexStateBytes` 中按固定 64 字符预留字节预算并持有 `prefixSha256Promise?: Promise<string>`；两个异步消费者（增量扩展与写 `.prompt-time.json`）经支持取消的 `resolveIncrementalPrefixSha256(state, signal)` 获取精确 64 位 SHA-256，既 100% 兼容协议，又不阻塞 `turn-index` / `hooks` / `transcript` / `load`。

---

## 4. 验证与验收标准

1. **JS 与 Rust 逐字段全等：** 覆盖全部裁剪 subtype、畸形 JSON、单行多 JSON、重复顶层键、转义键名、CRLF/LF 行尾、带 `provenance`/`inlineData`/`<qwen:user-prompt-submit-context>` 的 `user`、带 `thought`/`functionCall` 的 `assistant`、`tool_result`、增量扩展（`startOffset > 0`）与 `max_line_bytes` 超限（`SessionTranscriptPageTooLargeError`），验证 Rust 快轨与 JS 轨产出的 `TranscriptIndex` 完全相等。
2. **可复现大文件对拍与提速实测：** 运行 `node scripts/bench-transcript-index.mjs --size-mb 64`（或 `--file <local.jsonl> --cwd <ws>`）复现 Rust 轨与 `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1` 双臂的耗时提速、事件循环延迟与 `readTurnIndexPage`/`readPage`/`getLastUserPromptAt` 100% 深度一致。
3. **安全与生命周期：** 软链与 FIFO 转录安全拒绝不阻塞；后台 SHA-256 Worker 在文件并发改写时 fail-closed 返回 `''` 且 `.unref()` 不阻碍进程退出。
4. **CI 漂移门禁：** 在 `.github/workflows/verify-session-scan-helper.yml` 中于 `x64-linux`、`arm64-linux`、`riscv64-linux`（交叉编译静态 musl 并经 `qemu-riscv64` 验证）与 `arm64-darwin` 上与 `scan-catalog` 一同验证 `prune-transcript` 行为一致性，并同步更新 `.github/workflows/.size-baseline`。
