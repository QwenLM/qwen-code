# 原生会话扫描器 Cargo 模块化拆分（#19608 阶段一）

[English](2026-12-09-rust-session-scanner-modularization.md) | [简体中文](2026-12-09-rust-session-scanner-modularization.zh-CN.md)

- **状态：** 已由 #19611 合入（#19608 阶段一）；阶段二常驻 Daemon Worker 留作后续 PR
- **日期：** 2026-12-09
- **跟踪 Issue：** #19608
- **相关设计：** [Rust 双轨会话目录扫描器](2026-12-03-rust-session-scanner.zh-CN.md)、[Rust 转录索引加速](2026-12-04-rust-transcript-index.zh-CN.md)、[Rust 会话内容搜索](2026-12-04-rust-session-search.zh-CN.md)、[Rust 用量扫描器](2026-12-07-rust-usage-scanner.zh-CN.md)、[Rust 产物扫描器](2026-12-07-rust-artifact-scanner.zh-CN.md)、[Rust PR 命令扫描器](2026-12-07-rust-pr-command-scanner.zh-CN.md)

## 问题背景

`packages/core/vendor/session-scan/src/qwen-session-scan.rs` 在本次拆分所落到的合并基线上已膨胀至 **20,181 行**（分支点为 12,223 行，每次向前合并前基线分支的扫描器改动都会使其增长，最近为 #19613），全部堆叠在单一零依赖 Rust 源文件中并直接通过 `rustc` 编译。该文件同时承载 11 个 CLI 子命令（`scan-catalog`、`scan-project-ids`、`prune-transcript`、`verify-prefix`、`search-sessions`、`summarize-usage`、`aggregate-token-ledger`、`scan-artifacts`、`scan-pr-commands`、`project-export`、`scan-prompt-time`）以及底层 OS 安全打开文件、严格 JSON 解析与 SIMD SHA-256 原语。

所有能力集中在单一文件内导致并行推进的多项原生扫描优化单（#19401、#19402、#19515、#19595、#19604、#19605、#19606、#19607）频繁发生合并冲突，也使后续新增常驻 Daemon Worker（#19608 阶段二）的改动面难以清晰评审。

## 目标

- 将 `packages/core/vendor/session-scan/src/qwen-session-scan.rs` 拆分为标准的零依赖 Rust 2021 Cargo 二进制工程（`packages/core/vendor/session-scan/Cargo.toml`、`Cargo.lock`、`src/*.rs`），建立清晰的无环模块依赖图。
- 保持全部 11 个子命令 **100% 行为、安全性与 CLI 线协议等价**——零逻辑修改、零命令行参数或 JSON/TSV 输出格式变更。
- 保持离线、确定性编译（`cargo build --release --frozen`）与零第三方 crate 依赖，并确保 Cargo 元数据或 `target/` 目录不会泄漏进 `dist/vendor/` 或 CLI/`@qwen-code/native-*` 发版 tarball（`@qwen-code/qwen-code-core` 与既有 `vendor/landlock-run/src/` 一致，按设计随 `vendor/` 一并发布 crate 源码与二进制，同时通过 `.gitignore` 排除 `target/`）。
- 将单文件 SHA-256 源码摘要升级为带路径与长度分帧的确定性 Cargo 源码树 SHA-256，覆盖 `Cargo.toml`、`Cargo.lock` 及 `src/**/*.rs` 全部源码文件。
- 确保 5 个 Rust 目标（`x86_64-unknown-linux-gnu`、`aarch64-unknown-linux-gnu`、`riscv64gc-unknown-linux-musl`、`aarch64-apple-darwin`、`x86_64-pc-windows-msvc`）在 `-D warnings` 下零告警通过，并保持随仓 4 个预编译二进制同步更新。

## 非目标

- 实现 #19608 阶段二（Daemon 托管的常驻原生 Worker 进程、分帧 stdio/UDS IPC 协议与原生内存缓存/索引驻留）——留待阶段一合入后由独立后续 PR 承接。
- 引入外部 Cargo 依赖，或修改任意子命令算法、启发式规则及 TypeScript 调用侧逻辑。
- 变更发版二进制打包路径（`packages/core/vendor/session-scan/<target>/qwen-session-scan`）或 `@qwen-code/native-*` 可选包目录布局。

## 架构方案

### 1. Cargo 工程布局与无环模块图

`packages/core/vendor/session-scan/` 升级为标准二进制 crate（`publish = false`、`[dependencies]` 为空、`[profile.release]` 对齐原有 `rustc -O -C debuginfo=0 -C strip=symbols`，提交 `Cargo.lock` 并在局部 `.gitignore` 忽略 `/target`）：

| 模块                   | 职责                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/main.rs`          | 模块声明、`SOURCE_SHA256`、CLI 参数解析、子命令分派与共享测试辅助 `RecordingWriter`                                                                                                                                                                                                                                                                                                                                      |
| `src/platform.rs`      | `OPEN_SAFE_FLAGS`（`O_NOFOLLOW \| O_NONBLOCK`）、`OPEN_NONBLOCK_FLAGS`、`FileStamp`、`open_regular_nofollow`、`open_nonblock_following_symlinks`、`read_exact_at`、`pread_at_unix`、`find_next_newline_at`、`read_chunk_exact_or_eof`、`file_dev_ino`、`is_session_file_name`、`default_threads`、`BatchMemoryBudget`、`BatchWorkerGuard`、`find_next_newline_bounded`、`zero_byte_mask`、`find_lf_swar`、`find_lf_fast` |
| `src/json.rs`          | 严格 RFC 8259 `JsonParser`（含按孤立代理对切分的搜索文本解析）、SWAR 字节级对象成员扫描器（`p_*`）、空白/换行工具、JSON 字符串/数值写出、`has_trailing_after_first_object`、`has_duplicate_or_valid_tail`、`BorrowedOrOwnedStr`、`a_decode_json_str`、`a_decode_json_str_cow_known`、`a_utf16_len`、`a_parse_u64_val`、`SearchTextValue`、`find_json_string_special`                                                     |
| `src/sha256.rs`        | 标量 + x86_64 SHA-NI/AVX2 + aarch64 SHA2 压缩、`Sha256`、`ChunkHashAccumulator`、`compute_chunk_root`、十六进制与恒定时间比对工具                                                                                                                                                                                                                                                                                        |
| `src/catalog.rs`       | `scan-catalog`、`scan-project-ids`、目录记录解析、尾部标题/来源提取与 `.title.json` 边车读取                                                                                                                                                                                                                                                                                                                             |
| `src/prune.rs`         | `prune-transcript` 顺序流式及单遍多线程裁剪与哈希尾帧输出                                                                                                                                                                                                                                                                                                                                                                |
| `src/verify_prefix.rs` | `verify-prefix` 分块根哈希与线性 SHA-256 校验（含 x86_64 AVX2 8 路并行路径）                                                                                                                                                                                                                                                                                                                                             |
| `src/search.rs`        | `search-sessions`、零假阴性字节级预筛（标量/SWAR/AVX2 一致性）与分块并行大文件扫描                                                                                                                                                                                                                                                                                                                                       |
| `src/usage.rs`         | `summarize-usage` 及同模块 Rust 单元测试                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/ledger.rs`        | `aggregate-token-ledger`、`LEDGER_SCHEMA_VERSION` 及同模块 Rust 单元测试                                                                                                                                                                                                                                                                                                                                                 |
| `src/artifacts.rs`     | `scan-artifacts` 及同模块 Rust 单元测试                                                                                                                                                                                                                                                                                                                                                                                  |
| `src/export.rs`        | `project-export` 流式投影及同模块 Rust 单元测试                                                                                                                                                                                                                                                                                                                                                                          |
| `src/pr_commands.rs`   | `scan-pr-commands` 及同模块 Rust 单元测试                                                                                                                                                                                                                                                                                                                                                                                |
| `src/prompt_time.rs`   | `scan-prompt-time` 末次用户提问时间与前置 SHA-256 双轨扫描及同模块 Rust 单元测试                                                                                                                                                                                                                                                                                                                                         |

依赖方向严格分层且无环：

- `main.rs` -> 各子命令模块（`catalog`、`prune`、`verify_prefix`、`search`、`usage`、`ledger`、`artifacts`、`export`、`pr_commands`、`prompt_time`）及共享辅助（`platform::default_threads`、`sha256::*`）。
- 各子命令模块仅依赖共享底座（`platform`、`json`、`sha256`）；生产代码中任意两个子命令模块之间互不引用。底座之外仅有的跨模块引用都只出现在测试中：`crate::test_support::RecordingWriter`（`main.rs` 内的 `#[cfg(test)]` 模块），以及 prompt-time 测试对 `prune::DEFAULT_MAX_LINE_BYTES` 的 `#[cfg(test)]` 引用。被第二个子命令需要的辅助函数按原文下沉到共享底座，而非跨子命令互相引用：`p_emit_kv`、`parse_strict_iso8601_ms` 及其数字/日历辅助、`BorrowedOrOwnedStr`、`a_*` JSON 字符串解码器、`SearchTextValue` 与 `find_json_string_special` 下沉到 `json.rs`（解析器自身返回前者并调用后者）；`BatchMemoryBudget`、`BatchWorkerGuard`（含其 `Drop` impl，使预算释放契约整体与结构体同处一地）与 SWAR 换行查找器下沉到 `platform.rs`；用量回放与月度账本扫描共用的唯一 `USAGE_READ_BUF_SIZE` 亦下沉至此。
- `json` 与 `sha256` 不依赖 `platform` 或任何子命令模块。

### 2. 确定性源码树 SHA-256 与构建脚本

`scripts/build_session_scan.mjs` 导出 `listSessionScanSourceFiles(crateDir)` 与 `computeSessionScanSourceSha256(crateDir)`：

- 收集 `Cargo.toml`、`Cargo.lock` 及 `src/` 下递归找到的所有常规 `*.rs` 文件；遇到任何软链或缺失 `src/main.rs` 时 fail-closed 报错中止。
- 按严格 ASCII 码点顺序（`a < b ? -1 : a > b ? 1 : 0`）对 POSIX 相对路径排序。
- 每个条目按无歧义分帧格式 `relPath + '\0' + byteLength + '\0' + bytes + '\0'` 喂入 SHA-256。
- 调用 `cargo build --manifest-path packages/core/vendor/session-scan/Cargo.toml --release --frozen --target-dir <tmp>`，通过 `CARGO_ENCODED_RUSTFLAGS` 传入 `-D warnings`、`${homedir()}=/home` 与 `${root}=/src` 的 `--remap-path-prefix` 以及目标专属参数（如 `riscv64-linux` 的静态 `rust-lld` musl 参数），并注入 `QWEN_SESSION_SCAN_SOURCE_SHA256`。
- 每次构建使用独立的临时 `--target-dir` 并在 `finally` 中清理，校验 ELF/Mach-O/PE 二进制头后通过临时文件 + `chmod` + `rename` 原子替换输出路径，避免 Linux 下覆盖运行中二进制时触发 `ETXTBSY`。

### 3. 资源打包与 CI 校验

- `scripts/copy_bundle_assets.js` 在拷贝 `packages/core/vendor/` 至 `dist/vendor/` 时排除 `packages/core/vendor/<helper>/` 顶层的 `src`、`target`、`Cargo.toml`、`Cargo.lock` 与 `.gitignore`，确保仅打包运行时资源（预编译二进制及 `ripgrep/COPYING` 等伴生文件）。
- `.github/workflows/verify-session-scan-helper.yml` 将 Windows `not(unix)` 类型检查改为 `cargo check --release --frozen --target x86_64-pc-windows-msvc`，Rust 单测改为 `cargo test --release --frozen`，源码摘要独立校验升级为规范化 Cargo 源码树 SHA-256，并将 `LEDGER_SCHEMA_VERSION` 锚点更新至 `src/ledger.rs`。
- `packages/core/src/services/session-scanner.test.ts` 与 `usage-scanner.test.ts` 同步更新源码检查锚点（`src/platform.rs`、`src/ledger.rs` 及独立 Cargo 源码树 SHA-256 校验）。

## 设计决策与权衡

| 决策项           | 采用方案                                                                     | 原因                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Crate 根目录位置 | `packages/core/vendor/session-scan/Cargo.toml` + `src/*.rs`                  | 标准 Cargo 布局，`cargo`、`rust-analyzer` 与 IDE 开箱即用，同时完整保留原有 `packages/core/vendor/session-scan/<target>/` 预编译二进制路径。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Release 编译配置 | `opt-level = 2`、`debug = 0`、`strip = "symbols"`、`codegen-units = 1`       | 优化级别与原 `rustc -O -C debuginfo=0 -C strip=symbols` 一致。必须收敛为单一 codegen unit，否则模块边界会损失跨模块内联：同一工具链下 x64 实测，默认 16 units 时「单体走 Cargo」为 1,437,728 B、模块化树为 1,450,864 B，改为 1 unit 后分别为 1,359,936 B 与 1,360,128 B——模块化增量从 13,136 B 降到 192 B。该组数字每次向前合并后重测，因此 profile 注释刻意不写死数值。在 #19611 的合并基线上相对当时 `origin/main` 的单体二进制实测（该 head 的 crate 源码树摘要为 `904923441fe5`；该测量早于 #19571 等后续上游改动）：`x64-linux` `1,436,112 -> 1,360,128` B（`-75,984` B）、`riscv64-linux` `1,252,368 -> 1,159,104` B（`-93,264` B）、`arm64-linux` `1,315,744 -> 1,184,672` B（`-131,072` B）、`arm64-darwin` `1,277,648 -> 1,178,128` B（`-99,520` B）；四平台合计 `-399,840` B。代价：x64 release 构建耗时由约 5 s 升至约 20 s。 |
| Lockfile 策略    | 提交 7 行零依赖 `Cargo.lock` 并强制 `--frozen`                               | 保证离线确定性构建，避免执行 `build_session_scan.mjs` 或 CI 时在工作树中产生未跟踪的 `Cargo.lock`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 源码树摘要分帧   | 以 NUL 字节分隔路径、字节长度与文件内容                                      | 消除跨文件拼接碰撞，并确保修改 `Cargo.toml`、`Cargo.lock` 或任意 `.rs` 模块都能使旧预编译二进制摘要失效。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 独立校验口径     | Workflow 与核心单测各自独立重算树哈希，而非直接复用 `build_session_scan.mjs` | 防止构建脚本自身缺陷被同源复用掩盖，同时由 `scripts/tests/session-scan-build.test.js` 直接锁定构建辅助函数的边界行为。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## 约束与风险

- **多平台二进制同步：** 本机 Linux 可同步重编 `x64-linux` 与 `riscv64-linux`；`arm64-linux` 与 `arm64-darwin` 预编译二进制需在合并前从 `.github/workflows/verify-session-scan-helper.yml` CI 产物同步回分支，确保全部 4 个平台与新 Cargo 源码树摘要一致。
- **跨平台 `#[cfg]` 告警风险：** 拆分模块后，`#[cfg(unix)]`、`#[cfg(not(unix))]`、`#[cfg(target_arch = "x86_64")]` 下的未使用导入会在 `-D warnings` 门禁下暴露；通过本机与 CI 覆盖全部 5 个 rustup target 的 `cargo check` 消除隐患。
- **向前合并上游扫描器改动：** #19618、#19612、#19624、#19623 与 #19613 均已落地 `main`；#19571 已落地并已合入本树。每次向前合并都要把上游单文件的新增行按原文搬入对应模块（`export.rs`、`prompt_time.rs`、`search.rs`）并把此时被第二个模块需要的辅助函数重新下沉。由于脚本化搬运可能静默丢弃多行 `#[cfg]` 门、`#[inline]` 提示与文档注释，每次合并后都要跑 `node scripts/session-scan-split-audit.mjs --monolith <仍包含单体的 rev>`（拆分已在 `main` 上，故为删除提交的父提交）。其结果集必须与同一命令对 `origin/main` crate 跑出的结果集一致；只有当某条记录只在工作树出现时，非零退出才是搬运疏漏。

## 验证计划与验收标准

1. **无损拆分与全目标 Rust 编译：**
   - 原 `qwen-session-scan.rs`（**以仍包含该文件的最后一个 rev 为准**）每一行逻辑均无损归入 14 个模块，零逻辑变更。
   - 搬运由五项机械审计把关，已落为 `scripts/session-scan-split-audit.mjs`，调用方式 `node scripts/session-scan-split-audit.mjs --monolith <rev>`，其中 `<rev>` 必须是**仍包含单体文件的最后一个 rev**：拆分进入 `main` 后即为删除提交的父提交（`$(git rev-parse a4560a0584^)`），而**不是**合并基线（其中已无该文件）。有任何差异即非零退出，唯一例外是 `scripts/session-scan-split-audit.allow.json` 中带理由列出的条目；只有行多重集与属性栈两个比较器支持豁免，`item` 条目必须同时写明模块文件与它所豁免的确切属性/文档栈（条目名是 crate 范围的），未知 kind 在加载时即被拒绝，未命中任何差异的条目会被报为 unused 而不计入已生效。基线是拆分前的单体，因此一旦上游直接演进模块化树（如 #19571），工具会如实把这些上游改动报为差异：归因方法是对比两棵树产出的**无行号记录**：先 `node scripts/session-scan-split-audit.mjs --monolith <rev> --json > wt.json`，再用同一命令加 `--crate-dir <origin/main 检出路径>/packages/core/vendor/session-scan --json > main.json`（该参数接收 **crate 目录**，不是检出根），然后 diff 两个 `findings` 数组——必须完全一致，任何只在工作树出现的记录才是搬运疏漏。此对比必须用 `--json`：人类可读输出内嵌 `@ file:line`，删除导致的行号位移会被误读成差异；`--json` 的记录形状与不截断的报告由驱动真实 CLI 入口的用例钉住（二者都不在 `audit()` 内）；`scripts/tests/session-scan-split-audit.test.js` 用「丢弃多行 `#[cfg]` 门 / `#[inline]` 提示 / `///` 契约注释」以及「注释仍在但挂到错误条目」的夹具钉住每个比较器。每个比较器另配一条证明其可失败的反向对照：去缩进行多重集比对（缺失 = 0）；覆盖顶层条目/`impl` 方法/内部条目的逐条目属性栈比对（差异 = 0）；以缩进锚定闭合花括号（避免字符串字面量内的花括号移动边界）的逐函数有序正文比对（此处所测合并基线上 312 个正文相同；每次向前合并后需重测）；「单体导入的每个 `std`/`core` 名仍被某个模块导入」的导入名检查；以及对每个能力模块的有序子列检查——排除 import 块与属性行，因为二者分别已由导入名审计与属性栈审计覆盖（约 13,541 行承载顺序的行）。
   - 全部 5 个目标（`x86_64-unknown-linux-gnu`、`aarch64-unknown-linux-gnu`、`riscv64gc-unknown-linux-musl`、`aarch64-apple-darwin`、`x86_64-pc-windows-msvc`）均在 `-D warnings` 下通过 `cargo check --release --frozen` 与 `cargo check --release --frozen --tests`。
   - `cargo test --release --frozen` 通过全部 29 项同模块 Rust 单元测试。拆分本身不新增用例：原拆分落地时已有 20 项，4 项 `prompt_time` 用例属于上游 #19623，5 项预筛/搜索文本用例属于上游 #19613，均由向前合并带入。
2. **相对原单文件基线的 A/B 行为一致性：**
   - 用 `verify-session-scan-helper.yml` 的完整夹具矩阵对比拆分前单文件 `x64-linux` 二进制与拆分后 Cargo 模块化 `x64-linux` 二进制，覆盖全部 11 个子命令（`scan-catalog`、`scan-project-ids`、`prune-transcript`、`verify-prefix`、`search-sessions`、`scan-artifacts`、`summarize-usage`、`aggregate-token-ledger`、`scan-pr-commands`、`project-export`、`scan-prompt-time`），断言输出逐字节完全一致。
3. **Node/TS 构建、打包与单测门禁：**
   - 通过 `scripts/tests/session-scan-build.test.js`、`scripts/tests/package-assets.test.js`、`scripts/tests/session-scan-prebuilt-targets.test.js` 与 `scripts/tests/workflow-size.test.js`。
   - 通过 `packages/core` 全部扫描器相关单测（`session-scanner.test.ts`、`usage-scanner.test.ts`、`session-search-scanner.test.ts`、`session-artifact-scanner.test.ts`、`pr-command-scanner.test.ts`、`session-transcript-prefix-hash.test.ts`、`session-catalog-read.test.ts`、`session-export-scanner.test.ts`、`session-prompt-time-scanner.test.ts`）。
   - 通过 `npm run build`、`npm run typecheck` 与 `npm run lint`。
4. **CI 多平台校验：**
   - 全部 4 个平台（`x64-linux`、`arm64-linux`、`riscv64-linux`、`arm64-darwin`）均已对齐 Cargo 源码树 SHA-256 并通过 `.github/workflows/verify-session-scan-helper.yml`。

## 后续工作

- **#19608 阶段二（常驻 Daemon Worker）：** 在上述模块化能力底座之上增量叠加可选的常驻 Worker 模块（`src/worker.rs`），引入分帧 stdio/UDS IPC 与原生内存热缓存/索引驻留，并全程保留一次性 CLI 调用模式作为降级回退。
