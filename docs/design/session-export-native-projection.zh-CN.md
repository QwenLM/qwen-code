# 大会话导出原生流式投影设计

[English](session-export-native-projection.md) | [简体中文](session-export-native-projection.zh-CN.md)

**状态：** 已合入（2026-12-09 经 [#19624](https://github.com/QwenLM/qwen-code/pull/19624)，关闭 [#19607](https://github.com/QwenLM/qwen-code/issues/19607)）

## 问题背景

通过 `GET /session/:id/export` 导出大型持久化会话（`html`、`md`、`json`、`jsonl`）时，原实现会调用 `SessionService.loadSession()` / `loadArchivedSession()`，在开始任何过滤、投影或格式化之前，先将整份 JSONL 转录文件反序列化为 `ChatRecord[]` 放入 Node.js V8 堆中。

基于真实生产转录文件（基线 `origin/main` `cd3c53c00f5`）的实测剖析表明，仅靠导出大小上限或仅对 HTML 输出分块并不能解决核心瓶颈：

1. **内部非导出系统记录占据了大转录文件的绝大部分体积。**
   - 在一份 269.3 MiB 转录（`62,468` 行）中，主链共 `52,727` 条记录，其中 `47,308` 条（`177.0 MiB`，占比 **67%**）属于所有导出格式都不展示的内部 `system` 记录（`attribution_snapshot` 103.8 MiB、`ui_telemetry` 57.8 MiB、`file_history_snapshot` 13.3 MiB、`memory_catalog_snapshot` 等）。仅 `loadSession` 就耗时 `6,732 ms`，V8 堆暴涨 `+400 MiB`（RSS 达 `615.7 MiB`）。
   - 在一份 447.6 MiB 转录（`99,590` 行）中，主链上有 `57,636` 条（`239.4 MiB`）内部系统记录外加 `13.7 MiB` 非主链记录从不被导出。仅 `loadSession` 就耗时 `8,996 ms`，V8 堆达 `700.4 MiB`（RSS 达 `838.4 MiB`）。
2. **HTML 最终产出本身很小（`1.7–2.6 MiB`），但 `toHtmlAsync` 存在 O(N²) 驱逐热点。**
   - 在 `packages/sdk-typescript/src/daemon/ui/transcript.ts` 中，超出 `maxBlocks`（`1,000`）后的每次块驱逐都会在 `trimTranscriptState` 和 `pruneTrimmedToolIndexes` 中全量扫描 `toolBlockByCallId` / `permissionBlockByRequestId` 并重建 `keptIds`。在 447.6 MiB 转录（约 2 万条对话/工具事件）上，`toHtmlAsync` 耗时 `21,530 ms`（总计 `30.5 s`，RSS `1,001 MiB`），而最终仅产出 `2.59 MiB` HTML。
3. **Markdown / JSON / JSONL 导出会同时滞留多份全量副本。**
   - `ChatRecord[]`（`700 MiB`）与 `ExportSessionData`（`110+ MiB`）、`lines.join('\n')` / `JSON.stringify` 整串（`72–111 MiB`）以及 Express `res.send()` 拷贝出的 UTF-8 `Buffer`（`72–111 MiB`）同时存活，将 V8 堆峰值推至 `1,110 MiB`（RSS `1,257 MiB`）。
4. **已发布的大小上限契约不允许截断活跃会话导出。**
   - 按 `docs/design/daemon-archived-session-export.md` 的约定，归档导出执行 `ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES`（`256 MiB`，返回 HTTP `413 transcript_too_large`），而活跃会话导出保持无上限契约，确保合法的 269–448 MiB 大会话仍可导出。

## 目标与范围边界

### 目标

- 消除大型会话导出（`html`、`md`、`json`、`jsonl`）在 V8 堆中物化整份原始 `ChatRecord[]` 的开销，覆盖活跃、归档、多工作区及独立对话全部导出入口。
- 沿用 `scanArtifactLibraryRecordsDualTrack` 与 `scanCatalogWithRust` 建立的双轨 fail-closed 回退模式，以现有 JS 导出链路（`session-export.ts` + `packages/cli/src/ui/utils/export/`）作为唯一权威格式化基线。
- 修复 `packages/sdk-typescript` 中 `trimTranscriptState` / `pruneTrimmedToolIndexes` 的 O(N²) 驱逐热点。
- 以约 64 KiB 分块流式写出所有格式（`html`、`md`、`json`、`jsonl`）的 HTTP 响应并处理 `drain` 背压，保持与 `toMarkdown`、`toJson`、`toJsonl`、`toHtmlAsync` 逐字节等价。

### 非目标

- 不将 Ajv schema 校验的 HTML 渲染器或 Markdown/JSON/JSONL 格式化器用 Rust 重写。
- 不改变归档导出的 `256 MiB` 上限（`ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES`）或活跃导出的无上限契约。
- 不改变 `SessionArchiveCoordinator` 共享锁语义或工作区隔离边界。

## 架构与设计决策

### 1. 原生两遍流式投影（`qwen-session-scan project-export`）

在 `packages/core/vendor/session-scan/src/export.rs` 新增 `project-export` 子命令：

- **安全打开与预检：** 通过 `open_regular_nofollow` 打开转录文件，记录读前 `(len, mtime, dev, ino)`，校验可选参数 `--expected-size` / `--expected-dev` / `--expected-ino`（不符返回 `changed`）及 `--max-bytes`（超限返回 `too_large`）。
- **Pass 1（流式建索引，RSS 约 20–30 MiB）：** 按 256 KiB 分块流式读取文件，不驻留原始 JSON 载荷。使用 `p_parse_object_members_with_stack` 严格校验 UTF-8 与 RFC 8259 顶层对象语法，仅记录轻量元数据（`offset`、`len`、`uuid`、`parentUuid`、`is_droppable_internal_system`），并按与 `selectTranscriptLeaf` + `walkTranscriptUuidChain` 完全一致的规则解析主链（`NON_CONVERSATION_RECORD_SUBTYPES` 不参与选叶与走链）。
- **Fail-Closed 回退：** 遇非常规文件、损坏或粘连 JSON 行、非法 UTF-8、身份字段含孤立代理项、未知 `type` 或 `subtype`、混杂 `sessionId`、重复 `uuid`、`history_gap` 或 `parent_cycle` 时，输出 `s\t{"status":"fallback","reason":"..."}` 并以 0 退出，由上层透明回退到权威 JS `SessionService.loadSession` / `loadArchivedSession` 路径。
- **Pass 2（流式过滤输出）：**
  - 先输出头帧 `h\t{version:1, sessionId, firstCwd, firstTimestamp, excludedInternalSystemCount, activeRecordCount, emittedRecordCount, fileSize}`。
  - 始终保留主链第 `0` 条记录，使 `collectSessionMetadata` 保留准确的 `cwd` 与 `gitBranch`（若第 `0` 条为可丢弃内部系统记录，则剥离其 `systemPayload`）。
  - 跳过 27 类已知非回放内部 `system` 子类型（`attribution_snapshot`、`ui_telemetry`、`file_history_snapshot`、`chat_compression`、`microcompaction`、`memory_catalog_snapshot` 等，前提为无 `message` 字段且 `timestamp` 缺失或合法 ISO-8601），累加至 `excludedInternalSystemCount` 并将后继记录的 `parentUuid` 缝合到上一条保留记录。
  - 完整保留全部对话记录（`user`、`assistant`、`tool_result`，含 `backgroundTurn` 与 `toolCallResult.artifacts`）及全部 12 类可见/参与回放的 `system` 子类型（`slash_command`、`notification`、`cron`、`mid_turn_user_message`、`realtime_message`、`goal_state`、`goal_runtime`、`agent_mention`、`agent_message`、`turn_result`、`background_task_completed`、`agent_session_ready`），仅剥离导出未使用的顶层键（`provenance`、`version` 以及第 `0` 条之后的 `cwd`/`gitBranch`）。
  - 流式输出结束后复检 `file_stamp`，输出尾帧 `t\t{"status":"ok"}` 或 `t\t{"status":"changed"}`。

### 2. Core TypeScript 流式桥接层（`session-export-scanner.ts` + `SessionService.streamSessionForExport`）

- `packages/core/src/services/session-export-scanner.ts` 启动 `qwen-session-scan project-export`，使用字节级 `0x0a` 分帧（避开 Node 26 `readline` 对原始 `U+2028`/`U+2029` 的拆行问题），配备空闲看门狗（`createSessionScanInactivityWatchdog`）、`AbortSignal` 清理与单行字节上限保护。
- 环境变量开关收敛在 `packages/core` 内：
  - `QWEN_DISABLE_RUST_EXPORT_PROJECTION=1`（及全局 `QWEN_DISABLE_RUST_SESSION_SCAN=1`）强制走 JS 基线路径。
  - `QWEN_EXPORT_PROJECTION_MIN_BYTES`（默认 `2 * 1024 * 1024`，即 2 MiB）控制原生快路径触发阈值，小会话和已有测试 spy 保持走进程内 JS 路径。
- `SessionService.streamSessionForExport` 负责校验 `maxBytes`（超限立即抛出 `SessionTranscriptTooLargeError`）、在收到首帧头信息时先核对 `sessionBelongsToCurrentProject`，并在流式结束后复检 `archiveReadIdentity`。

### 3. 流式消费者与分块 HTTP 格式化器（`packages/sdk-typescript` + `packages/cli`）

- **O(evicted) 驱逐优化：** 在 `DaemonTranscriptState` 维度以 WeakMap 维护按插入顺序排列的 `Set<string>`，跟踪 `TRIMMED_TOOL_BLOCK_ID` 与 `TRIMMED_PERMISSION_BLOCK_ID` 键集合，将每次驱逐与上限裁剪由 O(全部条目) 降至 O(被驱逐数)；外部反序列化状态自动执行一次全量扫描回退并回填索引。
- **流式 HTML 导出：** `createStreamingChatRecordProjector` + `SessionMetadataAccumulator` + `createStreamingHtmlExporter` 逐条消费投影记录并每 12 ms 协作让出事件循环，V8 堆全程不堆积 `ChatRecord[]`，并将 `excludedInternalSystemCount` 精确并入 `record_internal_excluded` 诊断计数。
- **流式 MD / JSON / JSONL 导出：** `StreamingExportCollector` 逐条驱动 `HistoryReplayer.replayRecord` 与增量标准化（复用 `mergeToolCallData` / `buildToolCallMessageFromResult`），不再持有原始 `ChatRecord[]`。
- **HTTP 分块流式响应：** `iterateMarkdownChunks`、`iterateJsonChunks`、`iterateJsonlChunks` 及 HTML `finishChunks` 按约 64 KiB 产出分块，由 `writeSessionExportBody` 配合 `drain` 背压与客户端断连早停写出；同时保留 `exportSessionTranscript` 返回 `result.content` 的向后兼容行为。

## 实测数据（2026-12-09，Node v22.23.4，Linux x64）

在独立全新 Node 进程中对真实生产转录文件实测，对比 `origin/main`（`cd3c53c00f5`）、本分支纯 JS 路径（含 `trimTranscriptState` 修复）及本分支 Rust 流式路径（`preferStream: true`）：

| 转录文件                | 格式  |   输出大小 |      `origin/main` 耗时 / 堆峰值 / RSS |   本分支 JS-only 耗时 / 堆峰值 / RSS |  本分支 Rust 流式 耗时 / 堆峰值 / RSS | 相对 `origin/main` 收益                                             |
| ----------------------- | ----- | ---------: | -------------------------------------: | -----------------------------------: | ------------------------------------: | ------------------------------------------------------------------- |
| 269.3 MiB（`89ab9fba`） | HTML  |   1.71 MiB |         12,455 ms / ~550 MiB / 688 MiB |     6,982 ms / 546.9 MiB / 698.1 MiB |  **4,256 ms / 150.6 MiB / 298.0 MiB** | **提速 2.9×**、**V8 堆 -73%**、**RSS -57%**                         |
| 269.3 MiB（`89ab9fba`） | MD    |  17.03 MiB |       7,254 ms / 543.2 MiB / 676.0 MiB |     5,161 ms / 543.2 MiB / 676.0 MiB |  **1,971 ms / 152.3 MiB / 272.0 MiB** | **提速 3.7×**、**V8 堆 -72%**、**RSS -60%**                         |
| 269.3 MiB（`89ab9fba`） | JSON  |  31.34 MiB |      ~7,021 ms / 557.4 MiB / 695.0 MiB |     5,123 ms / 557.4 MiB / 695.0 MiB |  **1,984 ms / 140.6 MiB / 273.8 MiB** | **提速 3.5×**、**V8 堆 -75%**、**RSS -61%**                         |
| 269.3 MiB（`89ab9fba`） | JSONL |  29.91 MiB |      ~6,994 ms / 592.8 MiB / 731.4 MiB |     5,243 ms / 592.8 MiB / 731.4 MiB |  **2,013 ms / 142.9 MiB / 277.8 MiB** | **提速 3.5×**、**V8 堆 -76%**、**RSS -62%**                         |
| 447.6 MiB（`56a55f2b`） | HTML  |   2.59 MiB |        30,526 ms / 828 MiB / 1,001 MiB |  15,291 ms / 858.0 MiB / 1,019.5 MiB | **10,123 ms / 192.8 MiB / 339.7 MiB** | **提速 3.0×**、**V8 堆 -77%**、**RSS -67%**                         |
| 447.6 MiB（`56a55f2b`） | MD    |  72.64 MiB |    10,749 ms / 929.9 MiB / 1,072.5 MiB |   8,160 ms / 929.9 MiB / 1,072.5 MiB |  **3,834 ms / 258.2 MiB / 399.8 MiB** | **提速 2.8×**、**V8 堆 -72%**、**RSS -63%**                         |
| 447.6 MiB（`56a55f2b`） | JSON  | 111.36 MiB |   ~10,016 ms / 942.7 MiB / 1,079.4 MiB |   8,254 ms / 942.7 MiB / 1,079.4 MiB |  **4,497 ms / 279.2 MiB / 417.8 MiB** | **提速 2.2×**、**V8 堆 -70%**、**RSS -61%**                         |
| 447.6 MiB（`56a55f2b`） | JSONL | 106.23 MiB | ~10,079 ms / 1,110.3 MiB / 1,257.3 MiB | 8,890 ms / 1,110.3 MiB / 1,257.3 MiB |  **5,061 ms / 272.0 MiB / 403.2 MiB** | **提速 2.0×**、**V8 堆 -76%（-838 MiB）**、**RSS -68%（-854 MiB）** |

全部 8 组真实语料等价性验证通过（269.3 MiB 与 447.6 MiB × `html`/`md`/`json`/`jsonl`）：HTML 导出文档深度等价（含 `record_internal_excluded = 58259` 及全部 7 类诊断计数），Markdown（72.6 MiB）、JSON（1.136 亿字符）与 JSONL（1.082 亿字符）逐字节/结构完全一致。

## 约束、风险与后续事项

- **跨平台预编译二进制：** 四个平台的预编译辅助二进制（`x64-linux`、`riscv64-linux`、`arm64-linux`、`arm64-darwin`）均按同一 Cargo 源码树 SHA-256（`Cargo.toml`、`Cargo.lock`、`src/**/*.rs`）构建并由 `verify-session-scan-helper.yml` 校验，Windows 编译已通过 `cargo check --manifest-path packages/core/vendor/session-scan/Cargo.toml --release --frozen --target x86_64-pc-windows-msvc` 验证。该车道在每个目标上断言内嵌摘要，并对该 helper 暴露的**每一个**子命令比对 committed 与 rebuilt 的输出——包括 `scan-catalog`、`scan-project-ids`、`prune-transcript`、`scan-pr-commands` 与 `project-export`——因此导出投影本身在四个目标上都被比对（riscv64 经 qemu-user），而不只是摘要钉住。
- **子类型表同步：** `src/export.rs` 镜像了 `KNOWN_RECORD_SUBTYPES`、`NON_CONVERSATION_RECORD_SUBTYPES` 与 `ARTIFACT_RECORD_SUBTYPES`。未来新增未知子类型时默认 fail-closed 回退 JS oracle（绝不静默丢弃），且 `session-export-scanner.test.ts` 直接导入这些权威集合进行校验，任何漂移都会在单元测试阶段立即失败。
- **后续演进：** 多模块 Cargo 拆分已由 #19611 落地（`#19608` 阶段一）；常驻原生 Worker 仍作为阶段二由 `#19608` 跟踪。
