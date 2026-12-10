# Rust 双轨冷会话产物库扫描器（`scan-artifacts`）

[English](2026-12-07-rust-artifact-scanner.md) | [简体中文](2026-12-07-rust-artifact-scanner.zh-CN.md)

- **状态：** 已在 PR #19318 实现（issue #19308；`x64-linux`、`arm64-linux`、`riscv64-linux` 与 `arm64-darwin` 四平台二进制均已同步至合并后源码 SHA-256 `30f319575705` 并由 `.github/workflows/verify-session-scan-helper.yml` 校验）
- **日期：** 2026-12-07
- **关联 PR / Issue：** Issue #19308；复用并扩展 PR #19011（`scan-catalog`）、PR #19163（`prune-transcript`）、PR #19167（`search-sessions`）的 `qwen-session-scan` 双轨基础设施以及 PR #19268 的按平台原生二进制分发体系

## 背景与问题

`SessionService.readSessionArtifactSnapshot()`（以及 `removeSessionArtifactForLibrary()`）支撑 Web Shell 产物库（Artifact Library）的冷会话读取路由（`GET /workspaces/:workspace/artifact-library`、`POST /workspaces/:workspace/artifact-library/query` 与 `GET /workspaces/:workspace/session/:id/artifact-library`）。打开工作区产物库面板时，单次请求最多可查询 100 个冷会话。

在 `origin/main`（`4a8f0abbf89`）上基于本机真实 `qwen-code` 会话语料的实测剖析揭示了冷会话产物扫描的性能瓶颈：

- **单个大冷会话（`269.3 MiB`，2 条活跃产物）：** 纯 JS 耗时 `2,051.1 ms`。
- **批量 100 个最大冷会话（`2,536.6 MiB`，4 并发 worker）：** 经 `WorkspaceArtifactCache` 端到端耗时 `18,815.3 ms`。
- **根因：** 大型会话转录中超过 99.9% 的字节属于非产物记录（`message`、`toolCallResult`、遥测与快照 `systemPayload`）。现有纯 JS 流式读取器把全文件字节解码为 V8 UTF-16 字符串并逐行 `JSON.parse()`，随后丢弃几乎全部消息体，仅保留 6 个极短的链式身份字段（`uuid`、`parentUuid`、`sessionId`、`timestamp`、`type`、`subtype`）以及极少数 `session_artifact_event` / `session_artifact_snapshot` 记录。

## 目标

1. 将单个大型冷会话（`> 250 MiB`）产物扫描提速 **10 倍以上**，并将 100 个多 GiB 冷会话的批量查询从 **数十秒压至 1 秒以内**，同时把重 JSON 解析与磁盘 I/O 移出 Node.js 事件循环。
2. 与权威 TypeScript 读取器 `readArtifactLibraryState()` 保持 **100% 行为等价**：
   - 严格对齐活跃链解析（`prepareTranscriptRecords` + `selectActiveSideArtifactRecordUuids`），包括回退分支排除、首条 prompt 前的根产物记录、链式侧边产物记录、`session_artifact_snapshot` 重置、`updated`/`removed` 变更、非阻塞侧边记录（`custom_title`、`session_sources_snapshot`、`generated_ui_state`）、阻塞型 `managed_session_*_v1` 记录以及纯侧边记录会话。
   - 严格对齐 `maxLineBytes`（含换行终止行与跨块未终止尾行）以及 `maxRetainedEstimateBytes`（按与 JS `string.length` 一致的 UTF-16 码元估算），并在多线程分区与批处理 worker 间共用同一保留内存预算。
   - 对损坏、截断、粘连（`}{`）、重复顶层键、转义顶层键、非法 UTF-8、孤立代理、裸 `\r`、BOM、纯空白非空文件、外域 `sessionId`、断链（gap）或环（cycle）记录一律 fail-closed 回退至 JS 权威路径。
   - 严格非跟随、非阻塞拒绝符号链接与 FIFO 命名管道（`O_NOFOLLOW | O_NONBLOCK` + `lstat`/`fstat` dev/ino 校验）。
3. 在 `WorkspaceArtifactCache.runBatchRead()` 中通过 **单次辅助进程调用实现多文件并行批扫**，且不破坏任何既有函数签名、缓存语义、归档并发锁、SSE 流式输出与客户端断开取消契约。
4. 复用零外部依赖的 `qwen-session-scan` 单二进制、统一的严格 JSON 校验器与跨平台校验流水线（不引入新二进制或第三方 Rust crate）。

## 非目标

- 不在现有内存 `WorkspaceArtifactCache` 和摘要 sidecar 之外引入新的持久化磁盘索引。
- 不改变 REST API 协议、SSE 事件帧格式、归档锁语义或 `SessionArtifactStore` 归一化规则。
- 不加速 `moveSessionToProject()` 的 `forMove = true` 读取或启用 `setArtifactLibraryRetainedRecordsHookForTest` 时的读取（二者继续走 JS 路径）。
- 与用量统计面板加速及会话恢复缓存复用相互正交，互不耦合。

## 技术方案

### 1. Rust 辅助程序新增子命令：`scan-artifacts`

在 `packages/core/vendor/session-scan/src/qwen-session-scan.rs` 中新增子命令：

```text
qwen-session-scan scan-artifacts - [--threads N] [--max-line-bytes N] [--max-retained-bytes N]
```

- **输入（stdin NDJSON）：** 每行一个目标文件 JSON 对象：
  `{"key":"...","path":"/abs/path/to/session.jsonl","expectedSessionId":"...","expectedSize":123,"expectedDev":456,"expectedIno":789}`
  通过 stdin 传递路径可规避 `ARG_MAX` 限制、避免路径出现在进程 `argv` 中，并允许在单次调用内混合扫描 `active` 与 `archived` 目录中的文件。
- **输出（stdout NDJSON）：**
  - 首行头：`{"version":1,"type":"header"}`
  - 逐文件流式结果（工作线程完成即立即 flush）：
    - `{"type":"result","key":"...","status":"ok","firstCwd":...,"firstVersion":...,"artifactParentUuid":...|null,"artifactRecords":[<raw_validated_json>,...]}`
    - `{"type":"result","key":"...","status":"empty"}`
    - `{"type":"result","key":"...","status":"line_too_large","measuredBytes":N}`
    - `{"type":"result","key":"...","status":"retained_too_large","measuredBytes":N}`
    - `{"type":"result","key":"...","status":"changed"}`
    - `{"type":"result","key":"...","status":"fallback"}`
  - 尾行结束标志：`{"type":"done"}`
- **正确性与性能设计：**
  - 通过 `open_regular_nofollow()`（`symlink_metadata` + `O_NOFOLLOW | O_NONBLOCK` + `fstat().is_file()` + Unix `dev/ino` 一致性）安全打开，读前核验 `expectedSize`/`expectedDev`/`expectedIno`，读后复核 `file_stamp` 未变。
  - 复用已升级 8 字节 SWAR 字符串扫描的单一严格 RFC 8259 JSON 校验器（`p_scan_str_strict`、`p_skip_val_strict_with_stack`、`p_parse_object_members_with_stack`），拒绝控制字符 `< 0x20`、非法转义、重复或转义顶层键、粘连/尾随字符（如 `}{`）以及超 256 层嵌套。
  - 对无转义的 `sessionId`、`type`、`subtype`、`timestamp` 执行零堆分配字段校验；内存仅保留紧凑链身份（`uuid`、`parentUuid`、1 字节 `ArtifactRecordRole`、`retained_delta`）。
  - 仅把活跃链上存活的 `session_artifact_event` / `session_artifact_snapshot` 原始 JSON 行返回给 TypeScript，由 `rebuildSessionArtifactSnapshot()` 保持产物载荷校验、tombstone、sticky ephemeral 与 warning 的单一事实源。
  - **并行执行与内存封顶：**
    - 多文件批量按 `expectedSize DESC`（LPT 最大文件优先）排序，启动 `min(threads, targets.len())` 个 work-stealing 工作线程并共享同一个 `AtomicUsize` 实时保留内存预算（`BatchMemoryBudget`），预算预约持续到 `finalize_artifact_records`（按值移动原始产物零克隆）、`write_artifact_result_line`、`flush()` 与释放 `outcome` 完毕；当多个并发 worker 合计超出 `max_retained_bytes` 时，次级 worker 立即释放自身缓冲并将该文件延后到尾段串行处理，确保无死锁且峰值 RSS 始终受控。
    - 单个大文件（Unix 上 `>= 4 MiB` 且 `threads > 1`）按 64 KiB 网格对齐切分为 `threads.clamp(2, 8)` 个 `pread` 分区（带有限换行探测上限）并行扫描。仅分区 0 捕获 `first_meta`（若分区 0 无记录则回退顺序扫描），且所有分区共享一个 `AtomicUsize` 保留内存预算，避免重产物大文件按分区数倍增 RSS；若因全局预算提前截断而无法在当前分区确定顺序溢出点，则立即释放分区缓冲并改走单线程顺序扫描，输出与 JS 逐字节一致的 `measuredBytes`。

### 2. Core 双轨集成（`packages/core/src/services/session-artifact-scanner.ts` 与 `sessionService.ts`）

- **开关与阈值：**
  - `QWEN_DISABLE_RUST_ARTIFACT_SCAN=1`（或全局 `QWEN_DISABLE_RUST_SESSION_SCAN=1`）禁用 Rust，强制回退纯 JS。
  - `QWEN_ARTIFACT_SCAN_MIN_BYTES`（默认 `1 MiB`）控制单文件与批量总字节触发阈值。
  - `QWEN_ARTIFACT_SCAN_MIN_FILES`（默认 `8`）控制小文件批量的文件数触发阈值。
- **进程容错与熔断：**
  - 退出码 `2`、`126`、`127`（如旧版二进制无 `scan-artifacts` 子命令）或永久拉起失败（`ENOENT`、`EACCES`、`ENOEXEC`、`EPERM`）将在进程生命周期内熔断该二进制路径并回退 JS。
  - 瞬时退出码 `1`、30 秒流空闲超时、`AbortSignal` 取消或畸形/截断 NDJSON 协议帧均会立即终止子进程并单次 fail-closed 回退 JS，不永久熔断。
- **请求作用域批扫预取（`AsyncLocalStorage`）：**
  - `collectArtifactScanBatchCandidates(sessionIds, resolveCandidate, { signal })` 以固定有界并发（`ARTIFACT_SCAN_CANDIDATE_CONCURRENCY = 8`）收集冷候选，并在 `signal.aborted` 时立即停止派发后续检查；每个候选须先通过 `SessionService.resolveArtifactScanCandidate()`（复用 `resolveMaintainableSessionSnapshot()` 并显式要求首条记录存在且通过项目归属校验），确保共享 `chats` 目录的他区会话以及无有效首记录的截断未知归属文件绝不进入预取扫描。
  - `startArtifactScanBatch(entries, { signal })` 从单一来源读取全局 `maxLineBytes` 与 `maxRetainedEstimateBytes` 上限，复用共享 `toWireTarget()` 映射，以零重复存储的流式 `onResult` 模式启动单次 `scan-artifacts` 进程，每条结果消费后立即从槽位释放并归还字节计数，并对全部 `ok` 结果（含无产物的元数据返回）按完整返回行长度强制执行 TS 侧未消费聚合保留字节上限（`2 * maxRetainedEstimateBytes`，超额条目回落为 `undefined` 交由受 `ARTIFACT_LIBRARY_CONCURRENCY` 限流的惰性 JS 读取）。
  - `SessionService.readArtifactLibraryState()` 仍保持权威性：照常执行 `resolveMaintainableSessionSnapshot()`，按完整 7 元组 `(filePath, expectedSessionId, size, dev, ino, mtimeMs, ctimeMs)` 及 `(maxLineBytes, maxRetainedBytes)` 精确核对预扫结果，再执行 `assertMaintainableSessionUnchanged()` 与 `rebuildSessionArtifactSnapshot()`。当处于活跃批扫上下文且预扫返回 `undefined`（如客户端断开中止、超时或批次协议异常）时，直接回退 `readArtifactLibraryRecordsWithJs()`，不再起新的无取消信号单会话辅助进程。

### 3. Serve 批量集成（`workspace-artifact-cache.ts` 与 `routes/session.ts`）

- `WorkspaceArtifactCache.runBatchRead(sessionIds, fn, { cancelOnClose, canPrefetchSession })` 在 `sessionIds.length >= 2` 时先按路由级 live owner 与非内部运行时资格（`canPrefetchSession`，单会话抛错仅跳过该 ID 预取、交由 `processGroup` 生成单成员错误而不中断整批）筛选，跳过已销毁连接与未变化的已缓存冷条目，以有界并发经 `SessionService.resolveArtifactScanCandidate()` 核验项目归属（断连即停），再经 `startArtifactScanBatch()` 启动单次 Rust 批扫并在 `runWithArtifactScanBatch()` 内执行 `fn()`，完成或提前断连时立即终止清理子进程。
- `packages/cli/src/serve/routes/session.ts` 将 `GET /workspaces/:workspace/artifact-library` 与 `POST /workspaces/:workspace/artifact-library/query` 的 worker 池包裹在 `cache.runBatchRead(..., { cancelOnClose: res, canPrefetchSession })` 中。
- 既有的 `WorkspaceArtifactCache.read()`、`readPersistedWorkspaceArtifactLibrary()` 与 `SessionService.readSessionArtifactSnapshot()` 签名、归档协调器共享锁、SSE 准入/背压及缓存失效语义均完整保持不变。

## 实测结果（本机真实语料）

在 Linux x86_64 本机真实 `qwen-code` 会话语料（`origin/main` `4a8f0abbf89`）上的 A/B 实测结果：

| 场景                                                                | 语料规模                                                              |         纯 JS |                                Rust 双轨 |         加速比 | 等价性                              |
| ------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------: | ---------------------------------------: | -------------: | ----------------------------------- |
| 单冷会话（`readSessionArtifactSnapshot`）                           | 1 个文件，`269.3 MiB`（2 条产物）                                     |  `2,051.1 ms` |                               `178.9 ms` |      **11.5x** | 100% `deepStrictEqual`              |
| Serve 缓存批量 100（`WorkspaceArtifactCache.runBatchRead`，4 并发） | 最大 100 个文件，`2,536.6 MiB`（99 成功、67 个含 242 条产物、1 异常） | `18,815.3 ms` |                               `929.7 ms` |      **20.2x** | 100% `deepStrictEqual`              |
| 混合活跃 + 归档广度等价抽检                                         | 202 个混合 active/archived 会话                                       |             — |                                        — |              — | 202/202 `deepStrictEqual`           |
| 单文件共享预算 RSS 见证（`--max-retained-bytes 128 MiB`）           | 300 MiB 重产物夹具（`threads=1` vs `threads=8`）                      |             — | `67.4 MiB`（`t=1`）/ `72.5 MiB`（`t=8`） | 峰值 RSS 1.07x | 相同 `retained_too_large/134277838` |

## 约束与风险

- **跨平台预编译二进制同步：** 全部四个平台二进制（`x64-linux`、`arm64-linux`、`riscv64-linux` 与 `arm64-darwin`）均已同步对齐合并后 `qwen-session-scan.rs` SHA-256 `30f319575705`（其中 `arm64-linux` 与 `arm64-darwin` 同步自 `.github/workflows/verify-session-scan-helper.yml` run `47752764938`）。
- **与 `transcript-records.ts` 的 subtype 同步约束：** `ARTIFACT_RECORD_SUBTYPES`、`MANAGED_SESSION_RECORD_SUBTYPES` 与 `NON_CONVERSATION_RECORD_SUBTYPES` 已由 `packages/core/src/utils/transcript-records.ts` 导出，并由 `session-artifact-scanner.test.ts` 的表驱动双轨等价单测逐项枚举验证；未来新增 subtype 若未同步更新 Rust `ArtifactRecordRole`，该单测会立即失败。
- **多产物会话的 stdout 缓冲：** 单文件返回的产物记录受 `maxRetainedEstimateBytes`（默认 `128 MiB`）与 TS 单行缓冲上限双重约束；异常大输出行会终止子进程并 fail-closed 回退至 JS。

## 验证计划与验收标准

- [x] `packages/core/src/services/session-artifact-scanner.test.ts` 常驻（always-run）单测覆盖环境变量开关/阈值、`header`→`result`→`done` 正常流的精确 `argv` 与 stdin NDJSON 契约、孤立代理零 spawn 预检、协议违例 `child.kill()` fail-closed 处置、30 秒空闲看门狗（超时与重置）、spawn/error/退出码熔断（`2`/`126`/`127`/`ENOENT`/`ENOEXEC`）、不熔断的 `EPIPE`/`exit 1`，以及批扫中止后的零替代单文件 spawn 守卫。
- [x] `packages/core/src/services/session-artifact-scanner.test.ts` 真实二进制双轨等价单测覆盖活跃链与回退分支、`updated` 变更、`session_artifact_snapshot` 重置、全量 `NON_CONVERSATION_RECORD_SUBTYPES` 与 `MANAGED_SESSION_RECORD_SUBTYPES` 表驱动等价、损坏/粘连/未终止/重复键/转义键/非法 UTF-8/裸 `\r`/BOM/纯空白/断链/环路回退、转义 subtype 等价、双轨 symlink 与 FIFO 非阻塞拒绝、`>= 4 MiB` 多线程 `pread` 正常与错误（未终止超长尾行 `line_too_large`、共享预算 `retained_too_large`、非首分区 `cwd: null`）路径、移除记录元数据（`parentUuid`/`cwd`/`version`）等价，以及紧凑共享预算延后下的单次 spawn 批扫。
- [x] CLI 单测（`workspace-artifact-cache.test.ts`、`session-artifact-library.test.ts`、`routes/session-artifact-library.test.ts`、`process-env-guard.test.ts`）全部通过，含单次 spawn 冷批扫、热缓存跳过及 `cancelOnClose` 断开取消零二次 spawn 断言。
- [x] 本机真实语料 100 个最大冷会话（`2.54 GiB`）与 202 个混合活跃/归档会话 A/B 深度等价校验通过，并在本地用 `QWEN_ARTIFACT_SCAN_MIN_BYTES=0` 与 `QWEN_DISABLE_RUST_ARTIFACT_SCAN=1` 双模式实跑通过 `session-artifact-library.test.ts`（38 用例）。
- [x] `.github/workflows/verify-session-scan-helper.yml` 已补充 `scan-artifacts` 跨平台自检（批扫、活跃链、`session_artifact_snapshot`、畸形/symlink/FIFO 回退、`--max-line-bytes` 与 `--max-retained-bytes`）并同步 `.github/workflows/.size-baseline`。
- [x] `arm64-linux` 与 `arm64-darwin` 二进制已从 CI `Verify Session Scan helper` run `47752764938` 产物（`16030688028` / `16031346481`）同步并核验对齐合并后源码 SHA-256 `30f319575705`。

## PR #19612 增量更新（Issue #19606）：融合 SIMD 校验、零分配行解析与 64 KiB 边界平价契约

PR #19612 在本节所述评审修复落地前即已合并，因此本节由跟进 PR #19672 承载。

在不改动通信协议与 fail-closed 语义的前提下加速 `scan-artifacts`。原有的多遍通用成员解析被替换为单遍严格 RFC 8259 校验器，并与 RFC 3629 UTF-8 校验融合：按架构基线指令集实现换行与字符串扫描（x86-64 用 SSE2、小端 ARM64 用 NEON、其余平台用 8 字节 SWAR），常见键使用共享的 `ARTIFACT_KEY_*` 位掩码表、未知键复用溢出缓冲，重型非产物载荷用栈上 256 层容器栈跳过，连续 `ArtifactRecordArena` 消除每行 UUID 堆分配。产物记录直接以已校验字节（`Vec<u8>`）透传给写出端，不再保留第二遍整行 UTF-8 校验。有效对话链归并改用按规范索引下标的布尔数组替代重复字符串哈希集合，并在线性父链上跳过回溯查找。

**读缓冲与边界契约。** `ARTIFACT_READ_BUF_SIZE` 由 `64 KiB` 提升到 `256 KiB`，但 `line_too_large` 仍须报出 Node 的 64 KiB `createReadStream` 会产生的字节数。`first_exceed_64k_boundary` / `exact_64k_line_too_large_measured` 依据文件绝对偏移还原该网格。该网格有**一处 TypeScript 定义与三个 Rust 常量**，外加消费 TypeScript 那处的调用点；契约记录于此，而不再只存在于代码注释中：

- Rust 侧在同一模读网格上有三个常量，分别位于 `packages/core/vendor/session-scan/src` 下各自的读取器模块：`ARTIFACT_JS_STREAM_CHUNK_BYTES`（`artifacts.rs`，由 `first_exceed_64k_boundary` 使用）、`PRUNE_READ_BUF_SIZE`（`prune.rs`，按 `scan_start + k * PRUNE_READ_BUF_SIZE` 对齐读取）与 `PROMPT_TIME_READ_BUF_SIZE`（`prompt_time.rs`，同样的偏移取模运算）。三者都为复现 JS 读取器网格而存在，以便其跨块 `max_line_bytes` 拒绝报出相同的 `measuredBytes`，且**每一个都必须等于 `READ_CHUNK_SIZE`**——只更新产物那一个，会让 prune 与 prompt-time 两条通道与其承诺平价的读取器分叉。跨语言无法导入 Rust 常量，故三者只能各自硬编码；
- TypeScript 侧 `READ_CHUNK_SIZE`（`session-transcript-reader.ts`），现已导出并被产物扫描器以 `ARTIFACT_JS_STREAM_HIGH_WATER_MARK` 别名导入。这是 TypeScript 侧唯一的定义：`readArtifactLibraryRecordsWithJs` 中传给 `handle.createReadStream` 的 `highWaterMark` 就是这同一个导入值，并非第三个常量，因此两条 TypeScript 通道不会各自漂移。

只改这四处中的任意一处而不同步其余，会让同一条超限物理行因应答通道不同而报出不同字节数。

两条腿都由测试强制而非仅靠注释。`session-scan read-grid contract` 套件放在 `session-transcript-reader.test.ts`、紧邻 `READ_CHUNK_SIZE` 本身，因此调整该常量的人就会跑到它：它从各自的 Rust 模块读出声明——匹配锚定行首，使被注释掉的声明无法冒充真实声明，并对 cfg 分平台的每一臂都评分——并断言三者均等于 `READ_CHUNK_SIZE`，并另行读取 `session-artifact-scanner.ts`，断言 `readArtifactLibraryRecordsWithJs` 中的 `highWaterMark` 是导入的别名而非字面量。缺了第二条断言，TypeScript 这条腿可被换成字面量而所有平价夹具仍通过——因为它们的超限行长度是两种网格的公倍数。该生产文件恰好处于行数棘轮上限，故本 PR 对它只改动 `export` 关键字一处；指引放在守卫与本记录中，而不是常量上方的注释。

**批处理与预算。** 每工作线程的 `ArtifactScanScratch`（读缓冲、`pending` 尾行、未知键缓冲）在批内跨文件复用；`reset_for_next_file` 清空尾行，使正在追加、末条记录缺少换行的转录不会粘连到下一个文件。共享保留预算改为本地分批记账后再触碰全局原子量，消除跨核缓存行争用，同时保持延后重扫行为不变。

**摘要输入与二进制重同步。** #19611 已把辅助程序 crate 拆成按命令划分的模块，本 PR 的 Rust 夹具位于 `src/artifacts.rs`。摘要标识的是随仓发布的机器码，故现在对每个 crate 文件取其**生产前缀**——即其尾部 `#[cfg(test)]` 模块之前的全部内容。因此纯测试改动不再移动摘要、也不再动四个二进制；只有生产改动才强制重同步。该剥离是 fail-closed 的：`#[cfg(test)]` 若不是独占列 0、出现第二处、其后不是模块声明、或其模块不是文件尾部项，都会抛错而非静默按全文取哈希。最后一条尤其关键——否则在测试模块**之后**写的生产代码会被截断丢弃，且构建与工作流校验都看不见。

配方现在**只有一处实现**。`scripts/build_session_scan.mjs --print-source-sha256` 打印它，helper 车道的 parity 脚本（`.github/scripts/verify-session-scan-helper-parity.cjs`，由 #19712 从工作流中抽出）与 core 的 helper 解析用例都改为向其索取而非各自再推导；原先存在的两份重复副本已删除——否则剥离逻辑正是会在副本间漂移。元测试钉住该委托关系、纯测试改动摘要不变而生产改动摘要变，以及移除剥离逻辑会让第一条断言变红。

四个随仓辅助程序均内嵌生产摘要 `ab353f3098f8`。`x64-linux` 与 `riscv64-linux` 在本机用 `cargo` 重建；本机没有 ARM64 主机，故 ARM64 两份取自本分支自己的 `.github/workflows/verify-session-scan-helper.yml` run `48460918259` 的产物（`16360154951` / `16361936709`）。每次重同步都以逐字节比对核验：新 ARM64 blob 与 `main` 的所有差异字节都落在 ELF build-id note、Mach-O `LC_UUID` / `LC_CODE_SIGNATURE` 区域或摘要串内——本次为 `arm64-linux` 82 字节、`arm64-darwin` 142 字节，可执行代码零字节差异。该重同步只在生产 Rust 改动时才需要，落地前摘要车道会判 ARM64 两份过期。

重同步的核验不止于摘要车道（它只报「过期」，不会发现功能被丢）：每个新 ARM64 blob 都与 `main` 的做逐字节比对，所有差异字节必须落在 ELF GNU build-id note、Mach-O `LC_UUID` / `LC_CODE_SIGNATURE` 区域或内嵌摘要字符串之内，可执行代码不得有任何一字节不同——本次重同步实测为 `arm64-linux` 82 字节、`arm64-darwin` 142 字节。上文原始状态行、「约束与风险」下的**跨平台预编译二进制同步**条目，以及验收清单中引用的摘要（`30f319575705`，run `47752764938`）描述的是 PR #19318 落地时的状态，作为历史记录原样保留，不代表当前二进制。

**验证。** 辅助程序校验工作流现在在全部原生 runner 上运行 Rust 单元测试（`matrix.rust_target == ''`），因此 ARM64 NEON 通道映射扫描会在 `arm64-linux` 与 `arm64-darwin` 上真实执行，而不再是编译后未被运行。本轮新增覆盖钉住了四条此前无守卫的路径，且每条都由「只有夹具在位时才变红」的变异确认：`parse_artifact_physical_line` 的转义已知键拒绝、`finalize_artifact_records` 的 `!has_dup_conv_uuid` 邻接快路径、同一函数中的规范叶子替换，以及由「两个文件末尾都无换行的单工作线程多文件批扫」触达的跨文件 `pending.clear()` 重置——这样见证的区分力就不借自批扫的最大文件优先排序。

两条重复 UUID 夹具刻意采用不同形状。叶子 UUID 唯一的链无法区分「规范化叶子」与「直接取 `leaf_idx`」——两者得到同一下标——故第二条夹具让叶子本身成为重复项（`v → x → art(x) → v`）：规范化会让 `x` 保持非活跃、其产物不被选中，而 `leaf_idx` 会经 `x` 回溯并错误选中它。两条夹具还都在平价比较之前断言原生 `status === 'ok'`，因为双轨分支没有 `fallback` 分支：Rust 回退由 JS 应答，仅靠平价会退化为 JS 对 JS。
