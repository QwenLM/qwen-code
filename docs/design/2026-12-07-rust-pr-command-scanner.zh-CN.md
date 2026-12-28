# Rust 双轨 PR 命令扫描器与流式回填兜底（`scan-pr-commands`）

[English](2026-12-07-rust-pr-command-scanner.md) | [简体中文](2026-12-07-rust-pr-command-scanner.zh-CN.md)

- **状态：** 已实现（PR #19411，`d1af0a9d51b`）
- **日期：** 2026-12-07
- **关联 PR / Issue：** 承接 PR #19011（`qwen-session-scan` 会话目录扫描器）、PR #19163（转录索引加速）、PR #19167（跨会话全文搜索）、PR #19268（按平台可选原生包分发）、PR #19318（冷会话产物库批扫）、PR #19321 与 PR #19368（用量回放与 Token 账本聚合）；并行跟进 Issue #19401、#19402、#19403

## 背景与问题

`POST /sessions/backfill-prs`（底层由 `packages/cli/src/serve/routes/session-pr-backfill.ts` → `backfillWorkspaceSessionPrs` 实现）会扫描工作区内所有活跃与归档会话转录，以发现用户键入的 `/review` 与 `/verify-pr` 命令：

1. **在 Node.js 事件循环上整文件读入 UTF-8 字符串：** `backfillWorkspaceSessionPrs` 串行执行 `await fs.readFile(path.join(dir, '${sessionId}.jsonl'), 'utf8')` 与 `raw.split('\n')`，将每个会话完整载入 V8 堆内存。
2. **大工作区下严重耗时与事件循环卡死：** 在真实 `qwen-code` 工作区目录（**3,425 个会话 JSONL，合计 4.03 GiB**）上，原 `fs.readFile` + `split('\n')` 耗时 **32,581.9 ms（约 32.6 秒）**，并因数百 MiB V8 字符串分配、UTF-8 解码与 GC 停顿造成最高 **2,220.0 ms** 的事件循环冻结。
3. **超过 V8 512 MiB 字符串上限后静默失败：** 体积超过 V8 ~512 MiB 字符串硬上限的转录文件会在 `fs.readFile(..., 'utf8')` 抛出 `ERR_STRING_TOO_LONG` / `RangeError: Invalid string length`，被 `catch` 吞为 `transcriptRaw = ''`，导致大会话的 PR 绑定静默丢失。

## 目标

1. 将工作区转录的 PR 命令扫描耗时**降低一个数量级以上**（3,425 文件 / 4.03 GiB 实测 **19.2x–20.6x**：32,581.9 ms → 1,580.8–1,698.2 ms；全部本机项目 9,500 文件 / 13.85 GiB 仅需 **3,805.6 ms**），同时彻底消除秒级 Node.js 事件循环冻结（最大延迟 **2,220.0 ms → 2.4 ms**）。
2. 用 **256 KiB 分块流式扫描器**（`extractPrCommandPromptsStreaming`）替换 JS 回退路径上的整文件 `fs.readFile(..., 'utf8')`，使回退模式与无原生二进制平台（如 Windows）不再分配整文件字符串、较原 `fs.readFile` **提速约 2.2x**，且可稳定解析 `>512 MiB` 转录文件。
3. 在常规转录文件上与 `session-pr-backfill.ts` 保持**行为等价**（同时对符号链接与 FIFO 做有意安全收紧）：
   - Rust 仅提取候选 `/review` 与 `/verify-pr` 命令提示串；TypeScript 中的 `parsePrCommand` 与 `collectCommandPrNumbersFromPrompts` 继续作为正则语法、`--repo`/`-R` 仓库限定、Aone/GitHub URL 处理、去重与排序的唯一权威。
   - 精确提取 `system`（`subtype: 'slash_command'`、`systemPayload.phase === 'invocation'`、字符串 `rawCommand`）与 `user`（`message.parts[0].text` 且 `functionResponse` 为 JS falsy）记录，严格拒绝 RFC 8259 尾随逗号，并对齐 16 KiB UTF-16 长度上限与 Unicode/BOM 前导空白判定（`\s` 且排除 `U+0085`）。
   - 双轨一致执行 fail-closed 符号链接 / FIFO / 非常规文件拒绝（与原 `fs.readFile` 不同，符号链接转录有意不再贡献 PR 绑定），并在边缘输入（`>4 MiB` 命中行、重复 JSON 键、对象形态 `message.parts`、孤立 UTF-16 代理、深层嵌套、非法 UTF-8）下按单文件回退至流式 JS，使双轨产出一致绑定（Rust 轨仅对受影响文件多一次重扫）。
4. 复用现有零外部依赖的 `qwen-session-scan` 单二进制与分平台打包管线（`#19011`、`#19268`），**不引入新二进制或外部 crate**。

## 非目标

- 不把 `parsePrCommand`、`--repo`/`-R` 限定语法、GitHub/Aone 接口解析或 sidecar 容量淘汰逻辑迁入 Rust。
- 不改动实时提示词准入快路径（`options.liveCommand`），该路径直接解析内存中的单条提示词，不读磁盘转录。
- 不引入落盘 PR 命令索引，不修改 `.pr.json` sidecar 格式。

## 技术方案

### 1. Rust 辅助程序子命令：`scan-pr-commands`

在 `packages/core/vendor/session-scan/src/qwen-session-scan.rs` 新增 `scan-pr-commands --files-stdin [--threads N]`：

- **输入：** 通过 `stdin` 传入按换行分隔的转录文件绝对路径列表。
- **执行：** 工作窃取线程池（`threads.clamp(1, 32).min(files.len())`，默认 `available_parallelism().clamp(2, 16)`）。每个 worker 通过 `open_regular_nofollow` 打开文件（缺失文件、符号链接、FIFO、非常规文件返回 `SafeOpen::Skip`；不可读元数据/I/O 错误返回 `SafeOpen::Fallback`）。
- **流式读取与 O(1) 块级快跳：** 以 `64 KiB` 缓冲流式读取，严格按 `\n`（`0x0A`）切行，并通过粘性标志 `line_has_marker` 以 O(1) 追踪当前挂起行是否含标记（避免对长无标记行二次重扫前缀）。当整块 64 KiB、与挂起行尾部的 10 字节跨块重叠区以及 `line_has_marker` 均未命中 `/review` 或 `/verify-pr`（通过 SWAR `contains_bytes_anchored` 判定）时，直接跳至该块最后一个 `\n` 之后，免去逐行切分与 JSON 解析。超过 `4 MiB` 的非命中行以 O(1) 内存丢弃；超过 `4 MiB` 的命中行上报 `status: "fallback"`。
- **Fail-closed JSON 提取：** 对候选行校验 UTF-8 并用既有零拷贝 `JsonParser` 解析（在所有对象层级严格拒绝尾随逗号），检查 `type === "system"`（`subtype === "slash_command"`、`systemPayload.phase === "invocation"`）与 `type === "user"`（`message.parts[0].text` 且 `functionResponse` 为 JS falsy：缺省、`null`、`false`、`0`、`-0`、`""`）。遇重复键、对象形态 `message.parts`、嵌套深度上限、`\u` 转义解析失败（如孤立代理）或非有限数值时按文件上报 `status: "fallback"`；截断/语法错误行跳过（`Ok(None)`），与 JS `JSON.parse` 的 `try/catch` 语义一致。提取后的提示串按 `encode_utf16().count() <= 16384` 及去除 BOM/Unicode 空白后的 `/review`、`/verify-pr` 前缀过滤。
- **流式 NDJSON 输出：** 输出 `{"version":1,"type":"header"}`，每个文件完成后立即刷新一条 `{"type":"file","idx":N,"status":"ok"|"skip"|"fallback",...}` 帧，末尾输出 `{"type":"done"}`。

### 2. TypeScript 双轨编排与流式兜底（`packages/core/src/services/pr-command-scanner.ts`）

- **`scanPrCommandsWithRust(filePaths)`：**
  - 响应专属开关 `QWEN_DISABLE_RUST_PR_COMMAND_SCAN` 与全局开关 `QWEN_DISABLE_RUST_SESSION_SCAN`。
  - 对路径去重，跳过包含 `\n` 或 `\r` 的路径（交由流式 JS 兜底）。
  - 以 O(n) 方式对原始 UTF-8 `Buffer` 分块严格按 `0x0A`（`\n`）拆帧并施加真正的 `64 MiB` 字节上限（`MAX_STDOUT_LINE_BYTES`），替代 `readline.createInterface`，确保提示词内原始 `U+2028` / `U+2029` 不会误拆 NDJSON 帧、跨块多字节 UTF-8 完整解码，且 ASCII 与多字节帧共享同一字节上限。
  - 复用 `session-scanner.ts` 共享的 30 秒静默 watchdog（`createSessionScanInactivityWatchdog` 与 `MAX_EMPTY_STDOUT_LINES = 1024`），在协议中止与超时路径输出辅助程序 `stderr` 诊断日志，强制严格单调帧状态机（`header` → 唯一且不越界的 `file` → `done`）、永久错误（`ENOENT`/`EACCES`/`ENOEXEC`/`EPERM` 或退出码 `2`/`126`/`127`）与瞬态错误区分退役，以及协议中止/超时后竞态 `close(2)` 不误退役保护。
- **`extractPrCommandPromptsStreaming(filePath)`：**
  - 以与 Rust 等价的安全口径打开常规非软链文件（`lstat` + `O_NOFOLLOW | O_NONBLOCK` + `fstat` dev/ino 校验），按 `256 KiB` `Buffer` 分块流式读取，维护精确 10 字节跨块重叠尾部、块级快跳与对齐 V8 `buffer.constants.MAX_STRING_LENGTH`（约 512 MiB）的单行上限。
  - 通过 `extractPrCommandPromptFromLine` 提取候选提示串，对所有 V8 字符串可承载的合法单行（含 >64 MiB 单行）保持与原 `JSON.parse` 一致，并在 O(chunk) 内存内稳定支持 `>512 MiB` 多行转录；若单条命中行本身超过 `MAX_STRING_LENGTH`（约 512 MiB，原 `fs.readFile` 同样无法解析），记录含文件路径与字节数的告警日志。

### 3. 路由接入（`packages/cli/src/serve/routes/session-pr-backfill.ts`）

- 将 `collectCommandPrNumbers(raw)` 重构为 `collectCommandPrNumbersFromPrompts(prompts)`，`parsePrCommand`、mention 累积与 URL 表单提取逻辑零改动。
- 在 `backfillWorkspaceSessionPrs` 中先收集活跃与归档会话条目，共用 `pr-command-scanner.ts` 导出的 `PR_COMMAND_MAX_LENGTH`，对全部非实时转录一次性调用 `scanPrCommandsWithRust`；`status === 'ok'` 直接消费 Rust 提取的提示串，`status === 'skip'` 记调试日志并视作空数组，`fallback` 或 Rust 返回 `null` 时按单文件调用 `extractPrCommandPromptsStreaming`。
- 彻底移除整文件 `fs.readFile(..., 'utf8')`。

## 实测性能与一致性

在真实开发机（`x64-linux`，Node.js，页缓存实测）上的三路对比结果：

| 工作负载 / 指标                                             | 原 `fs.readFile` + `split('\n')`            | 流式 JS 兜底（`256 KiB`）  | Rust `scan-pr-commands`                    | 变化幅度                         |
| ----------------------------------------------------------- | ------------------------------------------- | -------------------------- | ------------------------------------------ | -------------------------------- |
| `qwen-code` 工作区（3,425 文件 / 4.03 GiB）                 | `32,581.9 ms`                               | `14,652.3 ms`（`2.22x`）   | `1,580.8–1,698.2 ms`                       | **提速约 20x（`19.2x–20.6x`）**  |
| 扫描期间 Node.js 最大事件循环冻结                           | `2,220.0 ms`                                | 受单块 256 KiB 有界约束    | `2.4 ms`                                   | **延迟降低 925x**                |
| 全部本机项目（9,500 文件 / 13.85 GiB，750 份命中）          | —                                           | —                          | `3,805.6 ms`（`3.64 GiB/s`，`0` fallback） | —                                |
| 三路一致性抽检（全部 750 份命中 + 200 份最大文件 = 950 份） | 基线                                        | `0` 差异                   | `0` 差异                                   | **950 份语料 100% 一致**         |
| 隔离 Daemon E2E（`536.7 MiB` 大转录 + 5 个对照会话）        | 失败（`RangeError: Invalid string length`） | `2,748.5 ms`（绑定 `4/4`） | `1,112.1 ms`（绑定 `4/4`，`2.47x`）        | **解除 `>512 MiB` 会话静默丢绑** |

## 约束与验收标准

1. 随仓分发的全部 4 个 `qwen-session-scan` 二进制（`x64-linux`、`arm64-linux`、`riscv64-linux`、`arm64-darwin`）均内嵌最新源码 SHA-256，并通过 `.github/workflows/verify-session-scan-helper.yml`（含 Rust 单测、Windows `x86_64-pc-windows-msvc` 元数据检查及 `scan-pr-commands` `--threads 1`/`--threads 4` 一致性、尾随逗号、重复键/对象 `parts` 回退与软链/FIFO 断言）。
2. `packages/core/src/services/pr-command-scanner.test.ts` 通过全部依赖二进制一致性测试与不依赖二进制的协议/watchdog/退役/跨块 UTF-8/帧上限韧性测试（且在 `QWEN_DISABLE_RUST_PR_COMMAND_SCAN=1` 时干净跳过二进制一致性套件）。
3. `packages/cli/src/serve/routes/session-pr-backfill.test.ts` 在默认（Rust 启用）与 `QWEN_DISABLE_RUST_PR_COMMAND_SCAN=1`（流式 JS）双轨下全部用例（含专门的 `status: 'skip'` 与双轨用例）全绿，且 `packages/cli/src/serve/process-env-guard.test.ts` 保持全绿。
4. 真实隔离 Daemon E2E（`POST /sessions/backfill-prs`）在双轨下产出一致绑定结果，且对原 `fs.readFile` 会因 `ERR_STRING_TOO_LONG` 失败的 `>512 MiB` 转录文件能够正确完成扫描与 PR 绑定。
