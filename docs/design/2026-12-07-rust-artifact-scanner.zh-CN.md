# Rust 双轨冷会话产物库扫描器（`scan-artifacts`）

[English](2026-12-07-rust-artifact-scanner.md) | [简体中文](2026-12-07-rust-artifact-scanner.zh-CN.md)

- **状态：** 已在 PR #19318 实现（issue #19308；`x64-linux`、`arm64-linux`、`riscv64-linux` 与 `arm64-darwin` 四平台二进制均已同步至源码 SHA-256 `a99099a7be19`，由 `.github/workflows/verify-session-scan-helper.yml` 校验）
- **日期：** 2026-12-07
- **关联 PR / Issue：** Issue #19308；复用并扩展 PR #19011（`scan-catalog`）、PR #19163（`prune-transcript`）、PR #19167（`search-sessions`）的 `qwen-session-scan` 双轨基础设施以及 PR #19268 的按平台原生二进制分发体系

## 背景与问题

`SessionService.readSessionArtifactSnapshot()`（以及 `removeSessionArtifactsForLibrary()`）支撑 Web Shell 产物库（Artifact Library）的冷会话读取路由（`GET /workspaces/:workspace/artifact-library`、`POST /workspaces/:workspace/artifact-library/query` 与 `GET /workspaces/:workspace/session/:id/artifact-library`）。打开工作区产物库面板时，单次请求最多可查询 100 个冷会话。

在 `origin/main`（`4a8f0abbf89`）上基于本机真实 `qwen-code` 会话语料的实测剖析揭示了冷会话产物扫描的性能瓶颈：

- **单个大冷会话（`269.3 MiB`，2 条活跃产物）：** 纯 JS 耗时 `2,051.1 ms`。
- **批量 100 个最大冷会话（`2,536.6 MiB`，4 并发 worker）：** Core 层耗时 `18,529.1 ms`，经 `WorkspaceArtifactCache` 端到端耗时 `18,815.3 ms`。
- **根因：** 大型会话转录中超过 99.9% 的字节属于非产物记录（`message`、`toolCallResult`、遥测与快照 `systemPayload`）。现有纯 JS 流式读取器把全文件字节解码为 V8 UTF-16 字符串并逐行 `JSON.parse()`，随后丢弃几乎全部消息体，仅保留 6 个极短的链式身份字段（`uuid`、`parentUuid`、`sessionId`、`timestamp`、`type`、`subtype`）以及极少数 `session_artifact_event` / `session_artifact_snapshot` 记录。

## 目标

1. 将单个大型冷会话（`> 250 MiB`）产物扫描提速 **10 倍以上**，并将 100 个多 GiB 冷会话的批量查询从 **数十秒压至 1 秒以内**，同时把重 JSON 解析与磁盘 I/O 移出 Node.js 事件循环。
2. 与权威 TypeScript 读取器 `readArtifactLibraryState()` 保持 **100% 行为等价**：
   - 严格对齐活跃链解析（`prepareTranscriptRecords` + `selectActiveSideArtifactRecordUuids`），包括回退分支排除、首条 prompt 前的根产物记录、链式侧边产物记录、非阻塞侧边记录（`custom_title`、`session_sources_snapshot`、`generated_ui_state`）、阻塞型 `managed_session_*_v1` 记录以及纯侧边记录会话。
   - 严格对齐 `maxLineBytes`（含换行终止行与跨块未终止尾行）以及 `maxRetainedEstimateBytes`（按与 JS `string.length` 一致的 UTF-16 码元估算）。
   - 对损坏、截断、粘连（`}{`）、重复顶层键、转义顶层键、非法 UTF-8、孤立代理、裸 `\r`、BOM、纯空白非空文件、外域 `sessionId`、断链（gap）或环（cycle）记录一律 fail-closed 回退至 JS 权威路径。
   - 严格非跟随、非阻塞拒绝符号链接与 FIFO 命名管道（`O_NOFOLLOW | O_NONBLOCK` + `lstat`/`fstat` dev/ino 校验）。
3. 在 `SessionService.readSessionArtifactSnapshots()` 与 `WorkspaceArtifactCache.runBatchRead()` 中通过 **单次辅助进程调用实现多文件并行批扫**，且不破坏任何既有函数签名、缓存语义、归档并发锁与 SSE 流契约。
4. 复用零外部依赖的 `qwen-session-scan` 单二进制与校验流水线（不引入新二进制或第三方 Rust crate）。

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
  - 采用 8 字节 SWAR 字符串扫描器（`a_scan_str_strict`）加速严格 RFC 8259 JSON 对象校验，拒绝控制字符 `< 0x20`、非法转义、重复或转义顶层键、粘连/尾随字符（如 `}{`）以及超 256 层嵌套。
  - 对无转义的 `sessionId`、`type`、`subtype`、`timestamp` 执行零堆分配字段校验；内存仅保留紧凑链身份（`uuid`、`parentUuid`、1 字节 `ArtifactRecordRole`、`retained_delta`）。
  - 仅把活跃链上存活的 `session_artifact_event` / `session_artifact_snapshot` 原始 JSON 行返回给 TypeScript，由 `rebuildSessionArtifactSnapshot()` 保持产物载荷校验、tombstone、sticky ephemeral 与 warning 的单一事实源。
  - **并行执行：**
    - 多文件批量按 `expectedSize DESC`（LPT 最大文件优先）排序，启动 `min(threads, targets.len())` 个 work-stealing 工作线程并行扫描。
    - 单个大文件（Unix 上 `>= 4 MiB` 且 `threads > 1`）按 64 KiB 网格对齐切分为 `threads.clamp(2, 8)` 个 `pread` 分区（带有限换行探测上限）并行扫描，再按分区顺序归并，确保 `maxLineBytes` 与 `maxRetainedEstimateBytes` 的触发顺序及 `measuredBytes` 与顺序扫描逐字节一致。

### 2. Core 双轨集成（`packages/core/src/services/session-artifact-scanner.ts` 与 `sessionService.ts`）

- **开关与阈值：**
  - `QWEN_DISABLE_RUST_ARTIFACT_SCAN=1`（或全局 `QWEN_DISABLE_RUST_SESSION_SCAN=1`）禁用 Rust，强制回退纯 JS。
  - `QWEN_ARTIFACT_SCAN_MIN_BYTES`（默认 `1 MiB`）控制单文件与批量总字节触发阈值。
  - `QWEN_ARTIFACT_SCAN_MIN_FILES`（默认 `8`）控制小文件批量的文件数触发阈值。
- **进程容错与熔断：**
  - 退出码 `2`、`126`、`127`（如旧版二进制无 `scan-artifacts` 子命令）或永久拉起失败（`ENOENT`、`EACCES`、`ENOEXEC`、`EPERM`）将在进程生命周期内熔断该二进制路径并回退 JS。
  - 瞬时退出码 `1`、30 秒流空闲超时、`AbortSignal` 取消或畸形/截断 NDJSON 协议帧均单次 fail-closed 回退 JS，不永久熔断。
- **请求作用域批扫预取（`AsyncLocalStorage`）：**
  - `startArtifactScanBatch()` 启动单次 `scan-artifacts` 进程，并通过 `runWithArtifactScanBatch()` 暴露流式 `ArtifactScanBatchLookup`。
  - `SessionService.readArtifactLibraryState()` 仍保持权威性：照常执行 `resolveMaintainableSessionSnapshot()`，按完整 7 元组 `(filePath, expectedSessionId, size, dev, ino, mtimeMs, ctimeMs)` 及 `(maxLineBytes, maxRetainedBytes)` 精确核对预扫结果，再执行 `assertMaintainableSessionUnchanged()` 与 `rebuildSessionArtifactSnapshot()`；任何身份不匹配或 `fallback` 无缝回退至 JS 流式读取器。
  - `SessionService.readSessionArtifactSnapshots(sessionIds, options?)` 向 Core 调用方直接暴露批量读取接口。

### 3. Serve 批量集成（`workspace-artifact-cache.ts` 与 `routes/session.ts`）

- `WorkspaceArtifactCache.runBatchRead(sessionIds, fn, { signal, cancelOnClose })` 在 `sessionIds.length >= 2` 时筛选冷会话候选，通过 `listWorkspaceSessions` 排除 live 会话并跳过未变化的已缓存冷条目，经 `startArtifactScanBatch()` 启动单次 Rust 批扫，在 `runWithArtifactScanBatch()` 作用域内执行 `fn()`，并在完成或 HTTP/SSE 客户端提前断开时立即终止清理子进程。
- `packages/cli/src/serve/routes/session.ts` 将 `GET /workspaces/:workspace/artifact-library` 与 `POST /workspaces/:workspace/artifact-library/query` 的 worker 池包裹在 `cache.runBatchRead(..., { cancelOnClose: res })` 中。
- 既有的 `WorkspaceArtifactCache.read()`、`readPersistedWorkspaceArtifactLibrary()` 与 `SessionService.readSessionArtifactSnapshot()` 签名、归档协调器共享锁、SSE 准入/背压及缓存失效语义均完整保持不变。

## 实测结果（本机真实语料）

在 Linux x86_64 本机真实 `qwen-code` 会话语料（`origin/main` `4a8f0abbf89`）上的 A/B 实测结果：

| 场景                                                                | 语料规模                                                              |         纯 JS |  Rust 双轨 |    加速比 | 等价性                    |
| ------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------: | ---------: | --------: | ------------------------- |
| 单冷会话（`readSessionArtifactSnapshot`）                           | 1 个文件，`269.3 MiB`（2 条产物）                                     |  `2,051.1 ms` | `178.9 ms` | **11.5x** | 100% `deepStrictEqual`    |
| Core 批量 100（`readSessionArtifactSnapshots`，4 并发）             | 最大 100 个文件，`2,536.6 MiB`（99 成功、67 个含 242 条产物、1 异常） | `18,529.1 ms` | `782.0 ms` | **23.7x** | 100% `deepStrictEqual`    |
| Serve 缓存批量 100（`WorkspaceArtifactCache.runBatchRead`，4 并发） | 最大 100 个文件，`2,536.6 MiB`                                        | `18,815.3 ms` | `929.7 ms` | **20.2x** | 100% `deepStrictEqual`    |
| 混合活跃 + 归档广度等价抽检                                         | 202 个混合 active/archived 会话                                       |             — |          — |         — | 202/202 `deepStrictEqual` |

## 约束与风险

- **跨平台预编译二进制同步：** 全部四个平台二进制（`x64-linux`、`arm64-linux`、`riscv64-linux` 与 `arm64-darwin`）均已对齐 `qwen-session-scan.rs` SHA-256 `a99099a7be19`（其中 `arm64-linux` 与 `arm64-darwin` 同步自 `.github/workflows/verify-session-scan-helper.yml` CI 产物）。
- **`transcript-records.ts` 与 `ArtifactRecordRole` 的同步约束：** 若未来在 `packages/core/src/utils/transcript-records.ts` 新增非会话或非阻塞 `system` subtype，须同步更新 `qwen-session-scan.rs` 中的 `ArtifactRecordRole` 分类（由双轨等价单测守卫）。
- **多产物会话的 stdout 缓冲：** 单文件返回的产物记录受 `maxRetainedEstimateBytes`（默认 `128 MiB`）与 TS 单行缓冲上限双重约束；异常大输出行自动 fail-closed 回退至 JS。

## 验证计划与验收标准

- [x] `packages/core/src/services/session-artifact-scanner.test.ts` 单测覆盖环境变量开关、多文件单次 spawn 批扫、活跃链与回退分支等价性、畸形/粘连/重复键/转义键/非法 UTF-8/裸 `\r`/BOM/纯空白/断链/环路回退、symlink 与 FIFO 非阻塞拒绝、`line_too_large` 与 `retained_too_large` 精确 `measuredBytes`、`>= 4 MiB` 单文件多线程 `pread` 分区路径、旧二进制退出码 2 熔断、协议校验及 `AbortSignal` 取消。
- [x] 既有 `packages/core/src/services/session-artifact-library.test.ts`（38 个用例）在强制 Rust（`QWEN_ARTIFACT_SCAN_MIN_BYTES=0`）与纯 JS（`QWEN_DISABLE_RUST_ARTIFACT_SCAN=1`）两种模式下均全部通过。
- [x] CLI 既有与新增单测（`workspace-artifact-cache.test.ts`、`session-artifact-library.test.ts`、`routes/session-artifact-library.test.ts`、`process-env-guard.test.ts`）全部通过，含 `WorkspaceArtifactCache.runBatchRead` 单次 spawn 断言。
- [x] 真实语料 100 个最大冷会话（`2.54 GiB`）与 202 个混合活跃/归档会话 A/B 深度等价校验 100% 通过，端到端批量加速 **20.2x**（`18.8 s -> 0.93 s`）。
- [x] `.github/workflows/verify-session-scan-helper.yml` 已补充 `scan-artifacts` 跨平台自检并同步 `.github/workflows/.size-baseline`。
- [x] `arm64-linux` 与 `arm64-darwin` 二进制已从 CI `Verify Session Scan helper`（run `47676665237`）产物同步并核验对齐源码 SHA-256 `a99099a7be19`。
