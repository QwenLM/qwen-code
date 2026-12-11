# Rust 双轨用量回放与 Token 账本聚合（`summarize-usage` 与 `aggregate-token-ledger`）

[English](2026-12-07-rust-usage-scanner.md) | [简体中文](2026-12-07-rust-usage-scanner.zh-CN.md)

- **状态：** 已实现（PR #19321，提交 `03075499867`；PR #19421、PR #19464、PR #19479 与 PR #19525 针对 #19402 更新）
- **日期：** 2026-12-07
- **关联 PR / Issue：** 实现于 PR #19321（`03075499867`）；合入后跟进 Issue #19364（已由 #19368 关闭）与 #19402（PR #19421 部分覆盖：顶层 `forkedFrom` 行级过滤、前置嵌套 `"timestamp"` 支持与 Phase-1 异步发现；PR #19464：发现候选 stat 改为必填、收敛为唯一一处上移的 stat 失败守卫并删除不可达的无上限 stat 重试，另加 2 条回归测试；PR #19479：在 stat 失败路径上新增逐路径发现 stat 计数；PR #19525：该夹具按 stat 失败码参数化、跳过日志钉到本臂的码，并把逐路径计数扩展到 stat、lstat、open 与 existsSync 探针）。承接 PR #19011（`qwen-session-scan` 会话目录扫描器）、PR #19163（转录索引加速）、PR #19167（跨会话全文搜索）与 PR #19268（按平台可选原生包分发）；并行跟进 Issue #19307（已由 #19319 关闭）、#19308、#19309、#19310（已关闭）、#19311（已由 #19325 关闭）

## 背景与问题

`GET /usage/dashboard`（底层由 `usageHistoryService.ts` 与 `tokenUsageService.ts` 支撑）是 `origin/main` 上剩余最大的 Daemon 延迟与事件循环热点：

1. **会话转录用量回放（`usageHistoryService.ts` → `rebuildFromSessionJsonl` / `summarizeTranscriptFile`）**：
   - 在真实开发机 `~/.qwen/projects` 目录（8,013 个项目目录、6,353 个会话 JSONL 合计 **13.50 GiB**、单会话最大 **447.6 MiB**）上，即便已硬截断至 `LIVE_REBUILD_WINDOW_DAYS = 35` 天窗口，冷回放仍命中 **5,235 个文件（12.25 GiB / 4,917,855 行）**。
   - 现有纯 JS 选择性扫描假定 `"ui_telemetry"` 行很稀疏，但实测表明 **71.4% 的行（3,513,664 行）** 含 `"ui_telemetry"`，且其中 **68.4%** 是随手丢弃的生命周期事件（`request_lifecycle`、`tool_lifecycle`、`hook_lifecycle`）——Node.js 仍逐行完整 `JSON.parse` 后立刻抛弃。
   - 纯 Node.js 回放（并发 8）仅扫描+解析就耗时 **67,976 ms（约 68 秒）**（未计入 `UiTelemetryService` 状态机聚合），打满 libuv 线程池并连带拖慢并发 Daemon 请求。
2. **按请求 Token 账本聚合（`tokenUsageService.ts` → `loadTokenUsageDailyByModel` / `accumulateMonthByDay`）**：
   - 仅 3 个月的 `~/.qwen/usage/token-usage-YYYY-MM.jsonl` 就达 **233.4 MiB**（单月高峰达 **186.42 MiB / 487,682 行**）。
   - 纯 Node.js `readline` + `JSON.parse` 解析单月 `2026-11` 需 **1,211.7 ms**，`2026-10` 需 **215.9 ms**，`2026-12`（仅 6 天）需 **113.7 ms**。由于当月账本不进入 `completedMonthCache`，每 60 秒看板 TTL 刷新都会在主事件循环上从第 1 行全量重解析当月文件。

## 目标

1. 将多 GiB 历史下的冷会话用量回放**在扫描/解析层提速一个数量级以上**（12.26 GiB 实测 **16.3x**：67,976 ms → 4,179.7 ms），显著降低端到端实时历史延迟（实测 **5.5x**：85,500.6 ms → 15,563.5 ms，含约 1.85 GiB 损坏/分叉回退文件），并将重磁盘 I/O 与 JSONL 解析移出 Node.js 主线程和 libuv 线程池。
2. 将大月度 Token 账本（`186.4 MiB`、487,682 行）聚合提速约 **5x**（实测 **5.3x**：1,211.7 ms → 229.9 ms；3 个月 233.4 MiB 端到端 **4.3x**：1,820.9 ms → 426.0 ms）。
3. 与 `usageHistoryService.ts` 和 `tokenUsageService.ts` 保持 **100% 行为等价**：
   - 精确一致的 `UsageSummaryRecord` 计数（`models` 保持首次出现插入顺序、`tools`、`files`、`totalLatencyMs`、`durationMs`、`requestExecutionIds`、`successfulRequestExecutionIds`，含 `MAX_TRACKED_EXECUTION_IDS = 10_000` 溢出清空语义）。
   - 精确一致的 `TokenUsageDailyByModel` 计数（含 `outputIncludesThoughts` 厂商归一化与 `componentTotal || record.totalTokens`）、`sessionIds`、`unidentifiedSessionIds`、`MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS = 10_000` 执行证据预算（原样保留未知字段与原始键序）、`latestLedgerDayEvidence` 以及 `dropped` 告警行为。
   - 精确一致的 fail-closed 符号链接 / FIFO / 非常规文件拒绝、原始顶层 `forkedFrom` 记录的行级丢弃，以及面对畸形、粘连（`}{`）、嵌套/转义/畸形 `forkedFrom`、硬边界或边缘输入时的无缝 JS 回退。
4. 复用现有零外部依赖 `qwen-session-scan` 单二进制与分平台分发管线（`#19011`、`#19268`），**不引入新二进制或外部 crate**，并通过独立编排模块 `usage-scanner.ts` 保持 `usageHistoryService.ts` 与 `tokenUsageService.ts` 改动极薄。

## 非目标

- 不修改 `LIVE_REBUILD_WINDOW_DAYS = 35`，不改动 `usageHistoryService.ts` 与 `usage-dashboard-service.ts` 的跨源去重/对账语义（回放变快后可独立评估放宽窗口）。
- 不引入落盘持久化用量缓存，不更改 `~/.qwen/usage_record.jsonl` 与 `token-usage-YYYY-MM.jsonl` 格式。
- 不把复杂的硬时间边界 / 未来归属回放逻辑（`beforeMs`、`futureWindows`、`futureOwnedRequestIds`）搬入 Rust——这类少数硬边界文件留在权威 TypeScript 路径处理，而常见的按次持久化 `afterMs` 会话仍走 Rust 批扫。

## 技术方案

### 1. Rust 辅助程序子命令 1：`summarize-usage`

在 `packages/core/vendor/session-scan/src/qwen-session-scan.rs` 中新增：

```text
qwen-session-scan summarize-usage --files-stdin [--threads N]
```

- **通过 stdin 传入文件列表（`--files-stdin`）**：按行分隔的绝对路径，顺序编号 `0..N-1`，对于 `runScoped` 补充回放可在路径后附带 `\t<afterMs>`（避免触碰 `ARG_MAX` 且不在 `ps` 参数中暴露路径；若某路径含 `\n`、`\r` 或 `\t`，TypeScript 直接将该文件留给 JS 处理）。
- **动态任务窃取多线程扫描 + 流式 NDJSON 输出**：
  - 工作线程（`std::thread::scope`，默认 `clamp(available_parallelism, 2, 16)`）通过共享 `AtomicUsize` 动态领取下标，避免 200–450 MiB 大会话阻塞小文件。
  - 经互斥保护的 `BufWriter` 流式输出 NDJSON，并在每个完成文件帧后立即 flush，确保慢速存储上客户端无进展看门狗持续观测到进度：
    - 协议头：`{"version":1,"type":"header"}`
    - 单文件结果：`{"type":"file","idx":<usize>,"status":"ok"|"empty"|"skip"|"fallback", ...}`
    - 完成哨兵：`{"type":"done"}`
- **文件安全与严格 fail-closed 回退**：
  - 复用 `open_regular_nofollow`（`O_NOFOLLOW | O_NONBLOCK` + `fstat().is_file()` + Unix `dev/ino` 校验）：软链、FIFO、目录与 `ENOENT` 返回 `"skip"`；其余 I/O 错误返回 `"fallback"`，确保 TypeScript 保留“读错抛异常、不误缓存为无用量”的精确语义。
  - 256 KiB 分块物理行切分完全对齐 Node `readline`（`crlfDelay: Infinity`，切分 `\n`、`\r\n` 与独立 `\r`），单行上限 `64 MiB`（超限即 `"fallback"`）。若行内含未转义原始 UTF-8 `U+2028`（行分隔符）或 `U+2029`（段分隔符）也返回 `"fallback"`——因为新版 Node.js 运行时（在 Node v26.12.1 实测为 3 行）会在 `readline` 中按 `U+2028`/`U+2029` 切行，而 Node v22 保持单行，回退 JS 可确保跨 Node 版本完全一致（35 天窗口 5,240 个真实会话中，共 25 个回退：1 个命中 `U+2028` 守卫 + 24 个分叉或语法损坏文件）。
  - 在逐行解析前，深度 1 的 `line_fork_check` 镜像 JS `retainTranscriptRows` / `hasTopLevelForkedFrom`：单个良构 JSON 对象若带有原始顶层 `"forkedFrom"` 键（前后由 `{` 或 `,` 与 `:` 界定），仅跳过该行而将其余行留在快路径。凡遇到仅嵌套、畸形或 `}{` 粘连的 `"forkedFrom"` 标记、顶层粘连对象（`}{` 或闭合 `}` 后存在尾随字符）、转义顶层关键键（如 `"forked\u0046rom"` 或 `"timest\u0061mp"`）、非对象/损坏 JSON、孤立 UTF-16 代理对、关键键重复、非严格 ISO-8601 时间戳（不匹配 `YYYY-MM-DDTHH:MM:SS(.d{1,3})?(Z|[+-]HH:MM)`）、匹配的原始 `"timestamp"` 值中含非法转义、缺失或非有限数值字段、或 `Object.prototype` 模型/工具名，均对该单文件返回 `"fallback"` 交由 TypeScript 执行 `summarizeTranscriptFile`。
- **双层单行高速通道**：
  - **非 telemetry 行（占 90%+ 字节，含数 MB 的 `tool_result`）**：单遍 SWAR 加速扫描（`find_quote_or_backslash`）验证单个顶层 JSON 对象无粘连尾，零 DOM 分配提取顶层 `"timestamp"` 字符串（`JSON.parse` / `extractLastTopLevelTimestamp` 语义，用作结束时间戳）。当嵌套 `"timestamp"` 子串先于顶层键出现（或无顶层键仅存在嵌套 `"timestamp"`）时，行时间单独经 `first_timestamp_field` 解析（镜像 JS `extractJsonStringField` 深度无关的首个原始匹配），使两套时间戳口径均与 JS 逐字节一致且不为常见行增加第二遍扫描。
  - **`"ui_telemetry"` 行**：零 DOM 流式 `JsonParser` 仅提取 `UiTelemetryService` 所需标量字段：
    - 直接零分配跳过 `request_lifecycle`、`tool_lifecycle` 与 `hook_lifecycle`。
    - 累加 `qwen-code.api_response`、`qwen-code.api_error` 与 `qwen-code.tool_call`（含 `metadata.model_added_lines` / `metadata.model_removed_lines`，忽略字面量 `null` 以对齐 `UiTelemetryService`）到紧凑单文件计数器，并精确执行 `MAX_TRACKED_EXECUTION_IDS = 10_000` 溢出清空语义。
    - 当传入 `afterMs` 时，跳过具有有限时间戳且 `effectiveTime >= afterMs` 的 `qwen-code.tool_call`，并收集紧凑的 `postRunApiEvents`（`effectiveTime > afterMs` 且 `execution_id` 非空，上限 `20_000`），交由 TypeScript 按 `excludedRequestIds` 过滤并精确构造 `transcriptSupplement` 记录。
    - `models` 与 `tools.byName` 均按首次出现插入顺序以 `[name, counters]` 二元组数组输出，既保持看板排序一致又彻底消除 JS 反序列化时的 `__proto__` 键名污染风险。

### 2. Rust 辅助程序子命令 2：`aggregate-token-ledger`

在 `qwen-session-scan.rs` 中新增：

```text
qwen-session-scan aggregate-token-ledger <file_path> [--since <YYYY-MM-DD>] [--threads N]
```

- **Unix 多线程按字节分块并行**：
  - Unix 上使用 `O_NONBLOCK` 打开账本（不加 `O_NOFOLLOW`，既对齐 `fs.createReadStream` 跟随符号链接的行为，又绝不在 FIFO 上阻塞），非常规文件立即返回 `{"version":1,"status":"fallback"}`。
  - 小于 `1 MiB`（或非 Unix）单线程流式扫描；更大 Unix 文件按 `\n` 边界切分为 `T` 块，通过 `pread`（`FileExt::read_at`）并行扫描，再严格按块顺序 `0..T-1` 确定性归并，同时跨分块保留 `localDate` 与每日 `model` 的首次出现插入顺序（对齐 JS `Map` 顺序以保证平票模型看板排序一致）。若任意输入字段为负数、小数或超出 `[0, 2^53 - 1]`，或归并后任意桶累加离开 `[0, 2^53 - 1]`，Rust 自动退回单线程顺序重算，确保 IEEE-754 浮点求和在任意 CPU 核数下均与 JS 逐位一致。若遇到 JSON 解析深度上限（`> 256`）、非法 UTF-8 字节或非有限 `f64` 溢出，两个子命令均输出合法 fail-closed 回退 JSON（`status: "fallback"`），绝不静默丢行或输出非法 JSON 词元。
  - 遇到顶层粘连行（`}{`）、非 `{` 开头但含可恢复 `{` 对象的行、原始 `U+2028`/`U+2029`、孤立代理对、非 ASCII `localDate`、重复关键键、未来版本 `schemaVersion > LEDGER_SCHEMA_VERSION` 或超过 `16 MiB` 的超长行，立即置原子 fallback 标志并输出 `{"version":1,"status":"fallback"}` 交回 TypeScript `accumulateMonthByDay`。
  - 非粘连的截断/语法损坏行（且不含可恢复 `{` 对象）以及非对象 JSON 原始值/数组（`null`、`12345`、`[1,2]`）与 `jsonl.parseLineTolerant` 一致静默跳过（不计入 `dropped`）；语法合法但不满足 `isTokenUsageRecord` 的对象（如 `{}` 或 `executionId: null`）精确计入 `dropped`。
- **精确记账与有界证据**：
  - 完整镜像 `isTokenUsageRecord`（`1..=LEDGER_SCHEMA_VERSION`，并在 `usage-scanner.test.ts` 与 CI 中双向钉死与 `tokenUsageService.ts` 的 `SCHEMA_VERSION` 一致）、`normalizedOutputTokens` / `outputIncludesThoughts`（`openai`、`openai-responses`、`qwen-oauth`、`qwen-subscription`）与 `componentTotal || record.totalTokens`。
  - 聚合按 `(localDate, model)` 计数器、`sessionIds`、`unidentifiedSessionIds`（缺失或空串 `executionId`）、`validCount` + `executionRecords`（通过跨 chunk 共享计数在越过 `10_000` 后立刻停止保留并置 `incompleteEvidence: true`，控制多线程峰值内存）、以及 `latestDay` + `latestDayRecords`（当日记录数越过 `10_000` 时省略明细数组）。保留的证据记录原样输出经校验的原始 JSON 对象，完整保留未知字段与键序。
  - 对于高活跃月账本（>10,000 行），`executionRecords` 省略；当最新日也超 10,000 行时 stdout 仅数十 KiB，若最新日 `<= 10,000` 行则保留该日明细数组用于 `reusableLatestDayEvidence`（例如 186.4 MiB 的 `2026-11` 账本保留 6,019 条最新日记录，stdout 约 2.9 MiB）。

### 3. TypeScript 编排模块（`usage-scanner.ts`）

新增 `packages/core/src/services/usage-scanner.ts`（避免膨胀 `usageHistoryService.ts` 与 `tokenUsageService.ts`）：

- **两阶段有界异步 Phase-1 发现（`rebuildFromSessionJsonl`）**：
  - 顶层 `projectsDir` 存在性检查（`fs.promises.access`）与目录列出（`fs.promises.readdir`）每次调用各异步执行一次，不计入上限；随后的各项目 `chats/` 枚举（`fs.promises.readdir`）与展平的候选文件 `fs.promises.stat` 通过两个有界异步工作池执行，并共享模块级 `async-mutex` `Semaphore` 并发信号量（`DISCOVERY_CONCURRENCY = 16`）。该 16 并发上限覆盖这两个池，因此无论面对数千个项目目录、单个目录内数千份转录，还是多 runtime root 并发看板加载（`loadUsageDashboardSources`），既不阻塞事件循环，池内发现 I/O 也不随 root 数放大。每个候选在池内恰好 stat 一次：`candidates` 携带必填 `fs.Stats`，后续阶段不会在上限之外重新 stat。
  - 单目录 `readdir` 异常被隔离在该目录槽位内（记录 `cannot read chatsDir` 调试日志），不会中止其余目录。候选按 readdir 顺序追加进各目录自己的数组（仅目录数组是预分配的），由 stat 池原地填充；随后的筛选按目录与文件顺序串行遍历，保证候选序、`pathsBySessionId` 与 `TranscriptScope` 与同步扫描完全一致。
- **`summarize-usage` 双重边界守卫**：
  - 调用 Rust 前，`rebuildFromSessionJsonl` 划分未命中内存缓存的 `replayCandidates`：仅将文件名 `sessionId` 出现在硬时间/归属表（`beforeMsBySession`、`futureOwnedRequestIdsBySession`、`futureWindowsBySession`、`beforeMsByCallerSession`）的文件直接送交 `summarizeTranscriptFile`；仅带 `afterMs` / `excludedRequestIds` 的 `runScoped` 会话（含 `usedSupplementalExemption` 候选）全部进入 Rust 批扫；`afterMsByExpectedPath` 按 `Storage(project).getProjectDir()/chats/<sid>.jsonl` 精确索引预期路径，避免主仓启动后 `/cd` 进入 worktree 的会话将 worktree 的 `afterMs` 误套用到主仓转录文件。
  - Rust 返回 `"ok"` 及权威 `header.sessionId` / `header.cwd` 后，TypeScript 重新计算 `projectKey = "${sessionId}\0${cwd}"`，先校验 `usedSupplementalExemption` 的 `expectedSupplementalKey` 拒绝条件，再二次核对所有硬边界表以及 `expectedAfterMs === sentAfterMs`；任何不匹配均对该单文件透明回退 `summarizeTranscriptFile` 重算。
  - `"skip"` 与 Phase 2 `openNoFollow` 拒绝等价（不写入 `summarizedByPath` 与 `nextCache`）；`"empty"` 映射为 `null`；`"fallback"` 回退 `summarizeTranscriptFile`。
- **`aggregate-token-ledger` 原子合入**：
  - `tokenUsageService.ts` 在 `accumulateMonthByDay` 入口先经 `fs.promises.stat` 检查文件大小 `>= minBytes`（保持原有 `ENOENT`/I/O 报错传播），再调用 `aggregateTokenUsageMonthWithRust`。
  - 仅在收到完整 `"ok"` 载荷后一次性把计数、会话集合、执行证据（兼容 `table` 中已有历史月数据）、`latestLedgerDayEvidence` 与相同的 `Dropped N invalid record(s)` 日志合入目标 `table`。
- **启用阈值、紧急开关与容错**：
  - 全局 `QWEN_DISABLE_RUST_SESSION_SCAN=1` 或专用 `QWEN_DISABLE_RUST_USAGE_SCAN=1` 可一键禁用两个子命令。
  - 小输入直通阈值让小型单测和轻量工作区留在进程内 JS 执行，避免 ~2 ms 子进程派生开销：
    - 会话回放：`fileCount < QWEN_USAGE_REPLAY_MIN_FILES`（默认 `16`）**且** `totalBytes < QWEN_USAGE_REPLAY_MIN_BYTES`（默认 `1 MiB`）。
    - Token 账本：`fileSize < QWEN_TOKEN_LEDGER_MIN_BYTES`（默认 `256 KiB`）。
  - 沿用 `session-search-scanner.ts` 的 `30 s` 共享无进展看门狗（仅在有效且单调推进协议状态机的帧上重置，空行不重置，重复 `header`/`done` 与 `done` 后 `file` 帧立即拒绝）、`{"type":"done"}` 截断检测、账本 `64 MiB` stdout 上限，以及对退出码 `2`/`126`/`127` 或永久派生错误二进制的进程内淘汰机制。

## 设计决策与权衡

| 决策项     | 选定方案                                                                    | 理由                                                                                                         |
| ---------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 二进制形态 | 在 `qwen-session-scan` 中新增两个子命令                                     | 直接复用 `resolveSessionScanner`、PR #19268 分平台包与 `verify-session-scan-helper.yml`，零新增依赖。        |
| 有边界回放 | `beforeMs`/`futureWindows`/`futureOwned` 留在 TypeScript；`afterMs` 走 Rust | 常见 `runScoped` 会话只带 `afterMs` 且占冷回放字节约 26%；仅把硬时间/未来归属对账留在 TS，兼顾性能与简洁度。 |
| 时间戳解析 | Rust 仅接受严格 RFC-3339/ISO-8601，其余一律回退 JS                          | 保证与 V8 `Date.parse` 比特级等价，避免在 Rust 中复刻非标准 JS 日期解析癖好。                                |
| Map 序列化 | `models`/`tools` 用 `[key, value]` 二元组数组而非 JSON 对象                 | 消除任意模型名/工具名反序列化到 JS 对象时的 `__proto__` 原型污染风险。                                       |
| 小输入旁路 | 回放低于 `16 文件 && 1 MiB`、账本低于 `256 KiB` 时留在 JS                   | 避免小工作区的子进程派生开销，同时保持既有 `fs` spy 与故障注入单测零破坏通过。                               |
| 窗口不改动 | 保持 `LIVE_REBUILD_WINDOW_DAYS = 35` 不变                                   | 维持既有行为契约与单元测试稳定；加速落地后可在独立跟进中评估放宽窗口。                                       |

## 约束与风险

- **多平台预编译二进制**：本机 Linux 可同步重编 `x64-linux` 与 `riscv64-linux`；`arm64-linux` 与 `arm64-darwin` 预编译二进制需在合并前从 CI（`verify-session-scan-helper.yml`）产物同步回分支。旧版或不支持平台的二进制遇到未知子命令会退出码 `2` 并自动淘汰降级至 JS（仅打印一条 warning）。
- **浮点精度**：Token 与延迟计数器采用 IEEE-754 `f64` 对齐 JS `number`，严格校验有限数并对精确安全整数按整型输出。
- **软链 / FIFO 一致性**：`summarize-usage` 使用 `open_regular_nofollow`（`O_NOFOLLOW | O_NONBLOCK` + `is_file()` + Unix `dev/ino`）对齐 `summarizeTranscriptFile`；`aggregate-token-ledger` 保留 `fs.createReadStream` 的普通软链行为，同时对非常规文件（FIFO/socket）走回退保护。

## 验证计划与验收标准

1. **单元测试与双轨对拍（`usage-scanner.test.ts`）**：
   - 在强制 Rust（`MIN_FILES=0`、`MIN_BYTES=0`）与强制 JS（`QWEN_DISABLE_RUST_USAGE_SCAN=1`）双模式下断言 `deepStrictEqual`（并附显式 spawn/直调 `ok` 执行见证），覆盖：多模型 `api_response`/`api_error`（含 `errorLatencyMs`）、`tool_call` + `model_added_lines`/`model_removed_lines`（含字面量 `null`）、模型与工具首次出现插入顺序、`MAX_TRACKED_EXECUTION_IDS = 10_000` 溢出、生命周期事件跳过、超大 `tool_result` 行、转义顶层 `"timest\u0061mp"`、顶层 `forkedFrom` 行级过滤（中间行、首行 header、全 fork 返回 `empty`）及仅嵌套/转义/粘连 `forkedFrom` 回退、前置嵌套 `"timestamp"`（非 telemetry、空 `event.timestamp` 的 telemetry、仅嵌套尾行、`> 64 KiB` 尾行及非法转义回退）、`}{` 粘连行回退、`U+2028`/`U+2029` 回退、非标时间戳回退、孤立代理对回退、`Object.prototype` 工具名回退、软链/FIFO 拒绝、`afterMs` 过滤与 `/cd` worktree 路径分离、热缓存重写 header `cwd`、全部 `AuthType` 的 `outputIncludesThoughts` 分支、`MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS = 10_000` 精确临界点（`10_000` 保留 vs `10_001` 丢弃）、浮点与负数近 `2^53` 多线程逐位一致、非有限 `1e308` 累加溢出回退、原样未知字段与键序保留、截断语法损坏行跳过 vs 非法对象计入 `dropped` vs 非对象行跳过、非 `{` 开头含可恢复 `{` 的账本行回退、闭合残头粘连行回退、未来 `schemaVersion` 回退、多月 `table` 累加，以及无二进制依赖的客户端容错套件（紧急开关、小输入旁路、`exit 1`/`exit 2` 淘汰、`child.on('error')` 永久/瞬时区分、`30 s` 看门狗与单调帧校验、错元数畸形载荷、`64 MiB` 账本 stdout 溢出、截断输出与跨语言 `SCHEMA_VERSION` 钉死）。
2. **既有测试套件**：
   - `usageHistoryService.test.ts`（含发现阶段零同步 I/O 守卫、多目录与单目录有界并发及乱序完成保序用例、单目录 `readdir` 拒绝隔离用例，以及在 JS 大尾行 `JSON.parse` 守卫用例中显式固定 `QWEN_DISABLE_RUST_USAGE_SCAN=1`）、`statsDataService.history.test.ts`（异步 `fs.promises.readdir` spy）、`tokenUsageService.test.ts` 与 `usage-dashboard-service.test.ts`（含多 root `<= 16` `stat` 并发上限断言）全部通过。
3. **真实语料 A/B 对拍与基准**：
   - 在本机真实 `~/.qwen/usage/token-usage-2026-{10,11,12}.jsonl`（233.4 MiB）和 `~/.qwen/projects` 真实会话上对比 Rust 与 `QWEN_DISABLE_RUST_USAGE_SCAN=1` 的输出，断言 100% 深度相等并记录实测加速比。
4. **仓库与 CI 门禁**：
   - 扩展 `.github/workflows/verify-session-scan-helper.yml` 增加 `summarize-usage` 与 `aggregate-token-ledger` 的一致性及软链/FIFO 安全断言，同步更新 `.github/workflows/.size-baseline`，并通过 `npm run build`、`npm run typecheck`、`npm run lint` 及 TS 文件行数棘轮校验。

## 验证结果

在 Linux `x64`（`source sha256: bf6adc7c556f`）真实 `~/.qwen` 生产语料上的实测结果：

| 负载场景                                                                                                      | 纯 JS（`QWEN_DISABLE_RUST_USAGE_SCAN=1`） |                                                                     Rust 双轨 |    加速比 | 一致性（`deepStrictEqual`） |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------: | ----------------------------------------------------------------------------: | --------: | --------------------------- |
| 原始 `summarize-usage` 扫 5,240 个会话（35 天，**12.26 GiB**）                                                |              67,976 ms（仅扫描+解析基线） | **4,179.7 ms**（5,213 ok / 2 empty / 25 fallback：1 `U+2028` + 24 分叉/损坏） | **16.3x** | 快速路径命中率 99.52%       |
| 端到端 `loadUsageHistoryWithLive`（默认 35 天，**12.26 GiB**，含 25 个约 1.85 GiB 损坏/分叉/U+2028 回退文件） |                               85,500.6 ms |                                          **15,563.5 ms** 冷 / **492.5 ms** 热 |  **5.5x** | 所有静止会话 100% 精确一致  |
| 端到端 `loadUsageHistoryWithLive`（3 天窗口，核验 3,111 条静止会话）                                          |                               11,509.4 ms |                                                                **5,500.4 ms** |  **2.1x** | **0 差异**（100% 精确一致） |
| 端到端 `loadTokenUsageDailyByModel('2026-10-01')`（3 个月，**233.4 MiB**）                                    |                                1,799.3 ms |                                                                  **264.6 ms** |  **6.8x** | **0 差异**（100% 精确一致） |
| 端到端 `loadTokenUsageDailyByModel('2026-11-25')`（**205.9 MiB**）                                            |                                1,275.9 ms |                                                                  **305.0 ms** |  **4.2x** | **0 差异**（100% 精确一致） |
| 端到端 `loadTokenUsageDailyByModel('2026-12-06')`（**19.5 MiB**，`complete=true`）                            |                                  126.8 ms |                                                                   **45.7 ms** |  **2.8x** | **0 差异**（100% 精确一致） |
| 单月 `aggregate-token-ledger`（`2026-11`，**186.4 MiB**，487,682 行）                                         |                                1,211.7 ms |                                                                  **229.9 ms** |  **5.3x** | **0 差异**（0 fallback）    |

单元测试（初始 PR #19321 落地）：`usage-scanner.test.ts`（24：18 项依赖二进制 + 6 项跨平台无关）、`usageHistoryService.test.ts`（196）、`tokenUsageService.test.ts`（50）与 `usage-dashboard-service.test.ts`（97）共计 `367 / 367` 全部通过，并附 Rust 单元测试（`rustc --test`）。全部四个目标平台（`x64-linux`、`arm64-linux`、`riscv64-linux`、`arm64-darwin`）预编译二进制曾同步至源码摘要 `bf6adc7c556f`，并经 `.github/workflows/verify-session-scan-helper.yml` 校验。

PR #19421 增量更新（Part of #19402）：在 5,211 份转录 / 12.41 GiB 真实语料上收回全部 9 份 `forkedFrom` 转录（`358.8 MiB`，回退文件 `39 → 30`，节省约 3.0 s 串行 JS 回放，且对已走快路径的文件保持性能中性），消除 Phase-1 发现期同步阻塞（`8,601` 次 `readdirSync` + `8,600` 次 `statSync` → `0 / 0`），并将测试扩展至 `packages/core` `372 / 372`（`usage-scanner.test.ts` 25、`usageHistoryService.test.ts` 200、`tokenUsageService.test.ts` 50、`usage-dashboard-service.test.ts` 97）、`statsDataService.history.test.ts` `10 / 10` 及 Rust 单元测试 `8 / 8`（5 项用量/账本测试 + 来自 `main` 的 3 项 PR 回填扫描测试），四个目标平台二进制重新经 `.github/workflows/verify-session-scan-helper.yml` 同步校验。

PR #19464 增量更新（Part of #19402）：将发现候选的 stat 结果改为必填，把重复的 stat 失败守卫收敛为唯一一处上移检查，并删除不可达的、不受 `DISCOVERY_CONCURRENCY` 上限约束的 stat 兜底；新增 2 条永久测试（缓存覆盖与普通条目的 stat 失败跳过一致性；每次加载对每个转录恰好一次发现 stat）。`packages/core` 套件计数变为 `374 / 374`（`usageHistoryService.test.ts` 202；其余三个文件不变）。Rust 辅助程序源码未改动，四个平台二进制仍然有效。

PR #19479 跟进（Part of #19402）：在 stat 失败路径上新增逐路径发现 stat 计数，使在选择循环守卫处重加的 canonical `if (!stats)` 重试能被捕获；门控条件为本夹具不满足者（如 `ENOENT`）不被捕获。经 `fs.statSync` 的重试对本**计数**不可见（spy 只包 `fs.promises.stat`），但当它把恢复的 stat 赋值回去时，套件仍会经跳过日志断言捕获它。在后续回放循环中，这类重试是**不可达的死代码**——因为上移守卫保证 stat 已定义，而不是类型禁止书写它。另把缓存转录 push 钉成独立路径：暖加载下缓存覆盖条目调用 `stats.isFile()` 零次（缓存 push 与暖缓存命中各自跳过一处 prefilter），普通条目调用两次。套件计数保持 `374 / 374`（`usageHistoryService.test.ts` 202）；未改动生产代码。

PR #19525 跟进（Part of #19402，#19515 第 2、3 条）：闭合上面 #19479 段落记录的两处覆盖边界。stat 失败夹具改为按失败码的矩阵（`ENOENT`、`EACCES`、`EMFILE`）而非仅 `EACCES`；跳过日志必须带上本臂自己的码，且按「码」匹配而非钉 `Error: <code>:` 字面量，使断言不同时钉住日志如何把 `Error` 字符串化；并在每转录一次 `fs.promises.stat` 之外，对 `fs.statSync`、`fs.promises.lstat`、`fs.lstatSync`、`fs.promises.open`、`fs.openSync` 与 `fs.existsSync` 各断言每转录零次，按 API 名具名键控，使失败输出点名 API 并展开其参数。路径入参在比较前先解析——`URL`、`file:` URL 字符串与相对路径都归一到同一绝对路径——且异步计数与探针计数共用同一条归属谓词，二者不会对「哪次调用属于该路径」产生分歧。归一化本身由四条直接断言钉住，因为「探针列表为空」也正是归属过滤坏掉时的返回。纳入 `open` 族是因为本服务自身正是这样触达转录（`openNoFollow` 后 `handle.stat()`），纳入 `existsSync` 是因为本服务也用它在转录路径上探测；这些 spy 装在暖加载之后，暖加载会合法 open 两份文件。在选择循环守卫处重加、门控为其中某个码的重试，现在会在产生该码的那个臂上失败；经其余五个 API 的只探针重试——它不赋值因而不改动跳过日志——现在会失败在对应 API 的计数上。共实测十八种形态（执行范围限于三个 stat 失败臂，每次变异后生产文件按字节还原）：无条件异步重试；门控 `ENOENT` 与门控 `EMFILE` 的异步重试；经 `fs.statSync`、`fs.promises.lstat`、`fs.lstatSync`、`fs.promises.open` + `fstat` + `close`、`fs.openSync` 与 `fs.existsSync` 的只探针重试；以 `URL`、以 `file:` URL 字符串与以相对路径调用的 `fs.statSync`；赋值的 `fs.statSync` 重试；把跳过日志硬编码为 `EACCES: permission denied` 与硬编码为 `EACCES` 臂恰好产生的文本；把日志改为 `statError.message` 的保行为重构；以及把归一化的 `file:` 分支收窄为 `path.resolve`（单独施加，以及与 `file:` URL 字符串探针组合施加）。十八种中有十七种在本夹具上失败，未变异的正对照全绿。两种硬编码日志变体都恰好打红码不同的那两个臂——前者仍含 `EACCES`，故 `EACCES` 臂能匹配——从而把「码」而非消息措辞隔离为判别依据。唯一按设计存活的那一种即保行为重构，保持绿（`3 passed`），这是匹配器没有过度钉住日志渲染方式的见证。对先前的单码夹具，门控 `ENOENT` 的重试与 `fs.statSync` 探针都保持绿（`1 passed`），故这两处闭合是实测而非声称；探针类失败同时是各 spy 确实记录并匹配这些路径的非空转见证。仍有两处边界，均已在夹具中披露：门控为矩阵之外失败码的重试仍会逃过该计数；这些计数覆盖的是本服务自身在转录上使用的探测 API——stat、lstat、open 与 `existsSync`——而非触达文件的全部途径：`readFile`、`access` 与 `createReadStream` 在其之外。`packages/core` 套件计数变为 `376 / 376`（`usageHistoryService.test.ts` 204；`usage-scanner.test.ts` 25、`tokenUsageService.test.ts` 50 与 `usage-dashboard-service.test.ts` 97 不变），`statsDataService.history.test.ts` 保持 `10 / 10`。未改动生产代码，四平台二进制仍然有效；#19515 第 1 条（深度 1 键遍历去重）保持开放。

## Issue #19604 跟进：跨项目发现下沉、指纹增量跳过、单遍预筛与执行 ID 载荷裁剪

扩展 `qwen-session-scan summarize-usage` 与 TypeScript 用量加载链路，使单次原生后台遍历即可完成跨项目目录发现、元数据指纹跳过、非遥测行单遍预筛与执行 ID 载荷压缩/按需省略：

1. **跨项目目录发现与调用方指纹跳过（`--projects-dir <dir> [--since-ms <ms>] [--manifest-stdin]`）**：
   - 在 `rebuildFromSessionJsonl` 中，当未显式指定 `projectChatsDirs` 且 `projDirCount >= QWEN_USAGE_DISCOVERY_MIN_DIRS`（默认 `32`）或 `cachedCountForRoot >= minDirs` 时启用；小型工作区与既有 `fs.promises.readdir`/`stat` spy 单测继续保留在 Node 异步池路径。
   - 多线程并行枚举 `<projectsDir>/*/chats/*.jsonl`（排除 `*.ledger.jsonl`），并对项目目录列表及每个 `chats/` 下的条目按名称升序排序，与 libuv `uv_fs_scandir`（`alphasort`）目录序完全对齐。
   - 通过紧凑的制表符分隔 stdin manifest 接收调用方上下文（`S` 指定会话、`K` 需保留执行 ID 的会话、`D` 硬边界延后交由 JS 处理的会话、`E` 豁免 `--since-ms` 窗口的 `supplementalTranscriptPaths`、`A` 单路径 `afterMs`、`C` 调用方缓存的 `(size, mtimeSecs, mtimeNanos)` 或 `(size, mtimeMs)` 指纹）。命中指纹的未变更文件不打开不读取，直接输出轻量 `{"type":"disc","st":"unchanged",...}` 帧；变更或新增候选文件在同一次原生遍历中直接并发汇总。
   - `ReplayCacheEntry` 同步保存精确整数 `(nativeMtimeSecs, nativeMtimeNanos)` 与 `mtimeMs`，且 JS 的 `isReplayCacheHit` 仍作为最终守门员，确保新出现的多路径碰撞或参数变更自动重读。
2. **单遍 SWAR 非遥测行预筛与零分配生命周期跳过**：
   - 将 `contains_bytes_anchored` 与 `has_unicode_line_sep` 升级为 8 字节 SWAR 扫描（并将 `"forkedFrom"` 的锚定字节由高频 `'o'` 改为稀有 `'F'`）。
   - 将原始 `U+2028`/`U+2029` 检测（`find_quote_backslash_or_e2`）、超 64 KiB UTF-16 解析阈值（`> 192 KiB` UTF-8）大行的顶层 `forkedFrom` 检测、顶层 `subtype: "ui_telemetry"` 路由与顶层 `timestamp` 提取合并进单遍 `scan_usage_line_fast`。
   - 新增零拷贝 `JsonParser::parse_str_cow`，使 `parse_usage_telemetry_line` / `parse_ui_event_object` 在校验并跳过 `request_lifecycle`、`tool_lifecycle`、`hook_lifecycle` 遥测行（以及无需保留的 `execution_id`）时免去堆上 `String` 分配。
3. **执行 ID 无损差集压缩与只读看板按需省略（`--omit-execution-ids`）**：
   - 保留 ID 帧的协议层无损压缩：当全部请求均成功时输出 `"allExecutionIdsSuccessful":true` 而不再重复写出整个 `successfulRequestExecutionIds`；当失败数少于成功数时仅写出 `"failedRequestExecutionIds":[...]`，由 TypeScript 无损还原有序 `successfulRequestExecutionIds`。
   - 只读看板按需省略（`loadUsageDashboardSources` -> `loadUsageHistoryWithLive({ omitUnneededExecutionIds: true, requiredExecutionIdSessions })`）：
     - `collectLedgerRequiredExecutionIdSessions` 仅在 `isCompleteLedgerExecutionEvidence(ledger)` 为 `true` 时收集会话集合；当账本超 `10_000` 行（`incompleteEvidence: true`）时，`ledgerCoversModel` 对 `unidentifiedSessionIds` 守卫只需 1-bit 布尔值 `hasRequestExecutionIds(record)`。
     - 开启 `--omit-execution-ids` 时，Rust 对独立会话跳过 `HashSet<String>` 分配（仍计数校验 `seen_exec_id_events <= 10_000`，越界时 fail-closed 回退 JS），仅输出 `"executionIdsOmitted":true` 及在存在非空 `execution_id` 时的 `"hasRequestExecutionIds":true`。
     - 持久化会话、多路径重复会话、硬边界会话、改名文件的 header `sessionId` 碰撞及多 runtime root 跨根碰撞均自动保留或补扫完整执行 ID；`ReplayCacheEntry.executionIdsOmitted` 确保省略 ID 的看板缓存不会污染后续需要完整 ID 的 `loadUsageHistoryWithLive()` 调用。

**Issue #19604 验证结果**（生产语料基准在合入 `#19016` 前的 Linux `x64` 真实 `~/.qwen` 语料上实测：10,461 个项目目录、6,773 份转录、35 天窗口内 5,553 份共 14.53 GB；合入 `#19016` 后辅助程序源码摘要为 `c544a48339b3`）：

- 原始 `summarize-usage` 冷扫描（含发现）：由 `16,465.9 ms`（Node 发现 `494.0 ms` + 旧二进制 `15,971.9 ms`）/ `38.81 MiB` stdout 降至 `10,894.2 ms` / `7.68 MiB` stdout（**耗时 -33.8%**、**载荷 -80.2%**）；全部 `5,549` 份静止真实转录零字段差异（仅 `4` 份为并发实时增长会话）。
- 原始 `summarize-usage --projects-dir` 热扫描：经精确指纹跳过 `5,551 / 5,553` 份未变更文件，仅扫描 `2` 份活跃增长会话，耗时 `411.4 ms`（stdout `2.08 MiB`）。
- 端到端 `loadUsageDashboardSources()` 同语料实测：携带执行 ID 数组的 `transcriptRebuild` 记录由 `2,844` 条（`524,395` 个请求 ID）降至 `224` 条（`92,386` 个请求 ID，**-82.4%**），其余 `3,286` 条独立记录仅保留 1-bit `hasRequestExecutionIds` 状态；端到端热刷新（含 3 个月 `233.4 MiB` 账本聚合 + 10,461 目录发现 + 活跃会话重扫）降至 `984.1 ms`。
- 单元测试：`packages/core` 相关套件 `426 / 426` 全部通过（`session-scanner.test.ts` 43、`usage-scanner.test.ts` 32：25 项依赖二进制 + 7 项平台无关、`usageHistoryService.test.ts` 204、`tokenUsageService.test.ts` 50、`usage-dashboard-service.test.ts` 97），外加 `10 / 10` Rust 单元测试（`rustc --test`）以及 `x86_64-pc-windows-msvc`、`aarch64-apple-darwin`、`aarch64-unknown-linux-gnu` 跨平台 `--emit=metadata` 检查。四个平台预编译二进制（`x64-linux`、`arm64-linux`、`arm64-darwin`、`riscv64-linux`）均已同步至合入后源码摘要 `c544a48339b3`（`x64-linux` 与 `riscv64-linux` 本机构建；`arm64-linux` 与 `arm64-darwin` 同步自 `.github/workflows/verify-session-scan-helper.yml` CI run `48227081109`）。
