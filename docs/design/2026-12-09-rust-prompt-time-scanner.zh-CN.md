# Rust 双轨最后用户提问时间扫描器（`scan-prompt-time`）

[English](2026-12-09-rust-prompt-time-scanner.md) | [简体中文](2026-12-09-rust-prompt-time-scanner.zh-CN.md)

**状态：** 已实现（Issue #19605）
**日期：** 2026-12-09
**跟踪 Issue：** QwenLM/qwen-code#19605

## 问题陈述

按最后用户提问时间排序或补齐的会话列表路由（`GET /workspace/:ws/sessions?sortBy=lastUserPromptAt`、`GET /standalone/sessions`、`POST /sessions/catalog`）均经由 `packages/cli/src/serve/server/session-list.ts` 中的 `enrichPromptTimes` 调用 `SessionService.getLastUserPromptAt` 与 `SessionTranscriptReader.getLastUserPromptAt`。

当会话缺失 `.prompt-time.json` 侧车文件、或侧车因回退（rewind）、Bloom 饱和、非线性追加或冷启动而失效时，`SessionTranscriptReader.scanLastUserPromptAt` 会执行纯 JavaScript 全文件扫描——在 Node.js 主线程逐行 `JSON.parse` 全部 JSONL 记录并同步计算整文件 SHA-256 摘要。当热侧车进入线性尾部扩展（`tryTailExtendPromptTime`）时，`verifyPrefixSha256` 也会在主线程同步读取并哈希整个 `[0, sidecar.snapshotSize)` 前缀。

在真实工作区会话语料（Linux x86_64，无 SHA-NI）上的实测显示：纯 JS 扫描单个 239.0 MiB 会话耗时 **3,541.6 ms**，其中主线程活跃占用达 **3,266.6 ms**（92.2% ELU）；20 个冷会话批量扫描（共 438.6 MiB）耗时 **5,622.8 ms**，主线程活跃占用达 **5,227.2 ms**（93.0% ELU）。

## 目标

- 在 `qwen-session-scan` 中新增 `scan-prompt-time` 子命令，为冷会话最后用户提问时间与前缀哈希扫描提供支持单文件与批量的原生双轨快路径。
- 保留 `SessionTranscriptReader` 现有 JavaScript 实现作为权威回退路径，在任何不支持、畸形、非常规文件或降级路径下无损回退。
- 在线性 `sidecar_tail` 扩展（`tryTailExtendPromptTime`）中，复用现有 `verify-prefix` 原生辅助命令与 `Sha256Incremental.fromMidstate`，将大前缀 SHA-256 校验移出主线程。
- 在 `enrichPromptTimes` 中通过 `AsyncLocalStorage` 将同一次请求的冷扫描会话合并到单次原生子进程调用，同时跳过已命中内存缓存、热转录索引、精确侧车或 `sidecar_tail` 资格的会话。
- 保证与 JS 在 `lastUserPromptAt`、`leafUuid`、`anchorLeafUuid`、`firstRecordOwner`、`prefixSha256`、`prefixUuidBloom`（`bits`、`hashes`、`count`）以及预算异常（`SessionTranscriptPageTooLargeError`、`SessionTranscriptTooLargeError`、`EmptySessionTranscriptError`、`SessionTranscriptSnapshotUnavailableError`）上逐字节一致。

## 范围边界

- **范围内：** `qwen-session-scan` 的 `scan-prompt-time` 子命令、`packages/core/src/services/session-prompt-time-scanner.ts`、`SessionTranscriptReader` / `SessionService` / `packages/cli/src/serve/server/session-list.ts` 接入、`verify-session-scan-helper.yml` 跨平台验证及双轨对账单测。
- **范围外：** 修改会话列表缓存/ETag 策略（#19594）、修改会话近期排序时间定义（#19534）、变更 `.prompt-time.json` 磁盘格式，或新增独立原生二进制产物。

## 方案设计

### 1. Rust 辅助程序子命令（`scan-prompt-time`）

直接加入 `packages/core/vendor/session-scan/src/qwen-session-scan.rs`（零新增 crate、零新增二进制）：

```text
qwen-session-scan scan-prompt-time - [--threads N] [--max-line-bytes N] [--max-index-bytes N]
```

- `--max-index-bytes` 默认 `512 * 1024 * 1024`（512 MiB）；若传入其他子命令则以退出码 `2` 拒绝。
- 从 `stdin` 读取 NDJSON 目标请求：
  `{"key":"...","path":"...","expectedSessionId":"...","expectedSize":123,"expectedDev":1,"expectedIno":2}`
- 向 `stdout` 流式输出 NDJSON 帧，每完成一个文件立即 `flush`：
  - 帧头：`{"version":1,"type":"header"}`
  - 单文件结果状态：
    - `ok`：`lastUserPromptAt`（`string | null`）、`leafUuid`、可选 `anchorLeafUuid`、`firstRecordOwner`（`{ sessionId, cwd? }`）、`prefixSha256`（64 位小写十六进制）、可选 `prefixUuidBloom`（`{ bits, hashes: 7, count }`）、`estimatedBytes`。
    - `managed`：`leafUuid`、`firstRecordOwner`、`estimatedBytes`（交由 TS 执行 `readManagedPromptTime`）。
    - `empty` / `session_mismatch`：`estimatedBytes`。
    - `line_too_large`：`measuredBytes`、`estimatedBytes`。
    - `index_too_large`：`measuredBytes`。
    - `changed` / `fallback`：fail-closed 回退至权威 JS。
  - 帧尾：`{"type":"done"}`

#### 语义保真规则

- **安全文件打开：** `open_regular_nofollow` 无阻塞拒绝软链、FIFO、socket 与目录。读取前校验 `len >= expectedSize`（对齐 JS `allowAppend = true`）与 Unix `dev`/`ino`；读取 `[0, expectedSize)` 后校验 `after_len >= expectedSize`，且文件长度未变时要求 `FileStamp` 一致。
- **严格 JSON fail-closed 解析：** 复用 `p_parse_object_members_with_stack`（严格 RFC 8259，拒绝 `}{` 粘连对象、顶层重复键、顶层转义键、控制字符及超过 256 层的嵌套）。遇到非法 UTF-8、孤立代理项、空字符串 `parentUuid` 或候选用户提问记录上的非严格时间戳均立即返回 `status: "fallback"`。
- **用户提问筛选：** 精确镜像 `parsePromptScanEnvelope` + `userPromptTimestamp`：
  - 要求 `type === "user"`、`forkedFrom` 键缺失、`agentId` 键缺失、`isSidechain !== true`、`provenance` 缺失或等于 `"real_user"`、`subtype` 缺失/非字符串或属于 `USER_PROMPT_ALLOWED_SUBTYPES`（`mid_turn_user_message`、`realtime_message`、`agent_mention`）。
  - 落在 `1970-01-01T00:00:00.000Z..=9999-12-31T23:59:59.999Z` 的严格 ISO-8601 时间戳统一规范化为 UTC `YYYY-MM-DDTHH:MM:SS.sssZ`；非严格时间戳回退给 JS（`Zod` + `Date.parse`）。
- **父链图、叶节点与 Bloom 对齐：**
  - 按 `uuid` 采用 first-wins 插入节点，同时每条对话记录更新 `leafUuid`。
  - 精确镜像内存估算公式：基础值 `INDEX_ENTRY_BASE_BYTES + INDEX_CONTAINER_BASE_BYTES * 2 + filePath.length * 2`，每个唯一节点增量 `432 + uuid.length * 4 + parentUuid.length * 2 + lastUserPromptAt.length * 2`。
  - `resolveSidecarLeaf` 沿尾部 `custom_title` / `session_source` 重锚链回溯。
  - `build_prompt_uuid_bloom` 在 UTF-16 码元（`encode_utf16()`）上计算 FNV-1a + MurmurHash3 fmix32（`0x811c9dc5`、`0x9e3779b1 | 1`、`k = 7`、`256..131_072` 字节、`maxItems = 120_000`）并做标准 RFC 4648 base64 编码。

#### 并行策略与内存上界

- **单大文件（`>= 4 MiB`、`threads > 1`、Unix）：** 将 1 个独立线性 SHA-256 线程（`256 KiB` `pread`）与 `threads.clamp(2, 4)` 个按换行边界切分的 JSON 解析线程并行重叠执行，解析线程按全局 `64 KiB` 网格对齐读块（确保跨块 `maxLineBytes` 测量与 `forEachLineInSnapshot` 逐字节一致）。共享 `AtomicUsize` 预算提前截断时退回单线程顺序扫描，以保证 `measuredBytes` 与错误优先级完全确定。
- **多文件批量（`requests.len() > 1`）：** 按 `expected_size` 降序（LPT）由 `threads.clamp(1, 32).min(total)` 个工作线程窃取任务，通过共享 `BatchMemoryBudget` 约束并发内存峰值，超额文件转入末尾单线程顺序补扫。

### 2. Core TypeScript 接入（`session-prompt-time-scanner.ts`）

- 环境变量开关：
  - `QWEN_DISABLE_RUST_PROMPT_TIME_SCAN=1|true`（及全局 `QWEN_DISABLE_RUST_SESSION_SCAN=1|true`）强制走 JS。
  - `QWEN_PROMPT_TIME_SCAN_MIN_BYTES`（默认 `1024 * 1024`，1 MiB）。
  - `QWEN_PROMPT_TIME_SCAN_MIN_FILES`（默认 `8`）。
- 容错与安全契约：
  - 预检孤立 UTF-16 代理项（不拉起子进程直接返回 `fallback`）。
  - 退出码 `2`、`126`、`127` 或 `ENOENT`/`EACCES`/`ENOEXEC`/`EPERM` 进程级永久退休该二进制路径。
  - 瞬态错误（退出码 `1`）、畸形 NDJSON、非法 64 位十六进制 SHA-256、非法 Bloom 载荷、超长 stdout 行（`> 2 MiB`）、连续空行 `> 1024`、`AbortSignal` 或 30 s 无进展 watchdog 均立即终止子进程并回退 JS，不退休二进制。
- `AsyncLocalStorage` 批量预取（`startPromptTimeScanBatch`、`runWithPromptTimeScanBatch`、`collectPromptTimeScanBatchCandidates`）：
  - 利用 `estimatedBytes` 单调非递减性质（`result.estimatedBytes <= currentLimits.maxIndexBuildBytes`）校验批结果，既避免实时堆轻微波动导致批命中失效，又在预算收紧时 fail-closed 回退。
  - 通过 `wasIncluded(filePath)` 防止已在批内失败/超时/回退的会话再次拉起单文件子进程，同时允许未入批会话（如 `sidecar_tail` 因 rewind 失效）继续走单文件原生快路径。
- `tryTailExtendPromptTime` 前缀校验卸载（`verifyAndExtendPromptPrefixSha256`）：
  - 当 `prefixSize >= minBytes` 且尾部缓冲满足 `shouldAvoidPureJsMidstateDelta` 约束时，通过 `verifyTranscriptPrefixWithRust` 在原生进程校验前缀并以 `Sha256Incremental.fromMidstate` 续算尾部；其余情况无缝回退 `verifyPrefixSha256`。

### 3. Serve 层接入（`session-list.ts`）

`enrichPromptTimes`（由 `GET /workspace/:ws/sessions?sortBy=lastUserPromptAt`、`GET /standalone/sessions` 与 `POST /sessions/catalog` 共同调用）在 `toResolve.length > 1` 时通过 `SessionService.resolveColdPromptTimeScanCandidate` 收集冷扫描候选，拉起单次 `startPromptTimeScanBatch`，在 `runWithPromptTimeScanBatch` 上下文内执行补齐循环并在 `finally` 中释放。

## 设计决策与权衡

1. **复用 `qwen-session-scan` 子命令架构：** 直接复用 `open_regular_nofollow`、`p_parse_object_members_with_stack`、`Sha256`、`parse_strict_iso8601_ms` 与 `BatchMemoryBudget`，避免增加独立二进制冲击 160 MiB npm 解包体积门禁。
2. **单文件 JSON 解析分区上限设为 4：** 在无 SHA-NI 的 x86_64 上对 239 MiB 真实会话实测，4 个解析线程 + 1 个 SHA-256 线程耗时 **988.6 ms**，优于 8 个解析线程的 **1,296.0 ms**，因为 4 线程已可在 ~200 ms 内完成解析且对 SHA-256 线程的内存带宽竞争更低。
3. **独立模块 `session-prompt-time-scanner.ts`：** 保持 `session-transcript-reader.ts` 低于 7,368 行 TS 文件大小棘轮上限（合入 `#19617` 后为 `7,361` 行，余量 7 行），且无任何循环依赖。
4. **批量候选采集跳过热缓存与侧车资格会话：** 避免对已命中内存缓存、热索引缓存、`sidecar_exact` 或 `sidecar_tail` 的会话做多余全文件扫描。

## 约束与风险

- **多平台预编译二进制同步：** 修改 `qwen-session-scan.rs` 后需同步 4 个目标平台（`x64-linux`、`arm64-linux`、`arm64-darwin`、`riscv64-linux`）预编译产物以满足 `Verify Session Scan helper` 的 `--source-sha256` 校验。
- **无 SHA-NI CPU 的单文件下界：** 单大文件挂钟时间受线性 SHA-256 吞吐约束（无 SHA-NI 约 200–250 MB/s；具备 SHA-NI / AArch64-SHA2 可达 ~1.5–2.5 GB/s），但在所有平台上均将主线程事件循环占用降低 18×–185×。
- **子类型集合锁步维护：** `USER_PROMPT_ALLOWED_SUBTYPES`、`NON_CONVERSATION_RECORD_SUBTYPES` 与 `ARTIFACT_RECORD_SUBTYPES` 在 Rust 侧镜像；`session-prompt-time-scanner.test.ts` 通过表驱动用例逐项锁定双轨一致性。

## 验证与实测数据

在 Linux x86_64（AVX2/AVX-512，无 SHA-NI）上针对 22 个真实工作区会话的不可变快照（总计 702 MiB）实测，并用 `assert.deepEqual` 逐字节校验 `lastUserPromptAt`、`leafUuid`、`anchorLeafUuid`、`firstRecordOwner`、`prefixSha256`、`prefixUuidBloom` 与 `managed`：

| 场景                               | JS 挂钟耗时 | Rust 挂钟耗时 | 挂钟加速比 | JS 主线程活跃（ELU） | Rust 主线程活跃（ELU） | 主线程降幅 | 一致性             |
| ---------------------------------- | ----------- | ------------- | ---------- | -------------------- | ---------------------- | ---------- | ------------------ |
| 单个中等会话（24.6 MiB）           | 370.2 ms    | 126.3 ms      | 2.93×      | 314.3 ms (84.9%)     | 15.9 ms (12.6%)        | 19.8×      | 逐字节一致         |
| 单个大会话（239.0 MiB）            | 3,541.6 ms  | 1,330.6 ms    | 2.66×      | 3,266.6 ms (92.2%)   | 17.6 ms (1.3%)         | 185.8×     | 逐字节一致         |
| 20 会话冷批量（438.6 MiB）         | 5,622.8 ms  | 572.2 ms      | 9.83×      | 5,227.2 ms (93.0%)   | 286.4 ms (50.0%)       | 18.3×      | 逐字节一致 (20/20) |
| 大会话尾部追加（239.0 MiB + 1 条） | 898.7 ms    | 952.2 ms      | 0.94×      | 793.0 ms (88.2%)     | 29.6 ms (3.1%)         | 26.8×      | 逐字节一致         |

## 验收标准

- [x] `scan-prompt-time` 子命令支持单文件与 NDJSON 批量模式，异常形态 fail-closed 回退 JS。
- [x] `enrichPromptTimes` 在 `/workspace/:ws/sessions?sortBy=lastUserPromptAt`、`/standalone/sessions` 与 `/sessions/catalog` 中将冷会话合并为单次 Rust 调用。
- [x] 单元测试、真实二进制双轨对账及 22 个真实工作区会话快照均通过逐字节一致性验证。
- [x] `tryTailExtendPromptTime` 将大前缀 SHA-256 校验移出主线程。
- [x] `verify-session-scan-helper.yml` 覆盖全矩阵 `scan-prompt-time` 验证且 workflow 体积与 CI 预算门禁通过。
