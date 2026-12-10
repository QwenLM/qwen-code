# Rust 双轨会话目录扫描器与事件驱动目录缓存

[English](2026-12-03-rust-session-scanner.md) | [简体中文](2026-12-03-rust-session-scanner.zh-CN.md)

- **状态：** 已实现（PR #19011，提交 `d98e19cb2b27`；后续加固跟踪见 #19116）
- **日期：** 2026-12-03
- **相关先例：** PR #18991（`perf(lint): adopt Oxlint dual-track with ESLint concurrency and CI cache`）、`packages/core/vendor/landlock-run/`

## 问题陈述

本机 daemon 实测运行日志（`~/.qwen/debug/daemon/daemon.log` 及归档日志；采样工作区 `chats/` 下含 1,435 个活跃 `.jsonl` 与 4,266 个总文件 / 3.9 GB）表明，持久化会话目录扫描消耗了 daemon 总请求耗时的 80% 以上：

- `GET /workspace/:ws/sessions`：P50 `5,000–8,000 ms`，P95 `8,571 ms`，Max `20,431 ms`（采样窗口累计 61,813 s）。
- `POST /sessions/recovery`：P50 `1,399 ms`，P95 `4,398 ms`，根因在于每个工作区前置调用 `SessionService.listAllProjectSessionIds('active')`，串行逐个读取全部 `.jsonl` 首行。

三个叠加瓶颈共同导致了上述延迟：

1. **`readCatalogTranscript` 存在 87% 的 fallback 穿透率：** 绝大多数真实会话在第 4 行写入一条 `41–53 KiB` 的 `memory_catalog_snapshot` 系统记录，紧随 `session_source`（第 0 行）与首条 `user` 提问（第 2–4 行）之后。由于 `64 KiB`（`LITE_READ_BUF_SIZE`）头部窗口内凑不满 `MAX_PROMPT_SCAN_LINES`（`10`）条完整记录，`readCatalogTranscript` 会丢弃已解析的记录并退回 `readCatalogTranscriptFallback`（重新打开文件、重读尾部、走 `readline` 流式读取并再次 `JSON.parse` 那条 52 KiB 快照）。在实测 1,435 个会话中，**1,248 个（87%）**穿透到 fallback，而其中 **1,209 个（96.9%）**在前 `64 KiB` 内早已同时拿到非空用户提问与非空 `session_source`。
2. **V8 单线程解析瓶颈：** 即使消除 ENOENT sidecar 系统调用并将 Node.js 并发度提升到 16，扫描 1,435 个会话也仅从 `2,248 ms` 降到 `2,089 ms`（`1.1x`），同时 V8 堆增量升至 `67.2 MB`——瓶颈在单线程 UTF-8 解码与 `JSON.parse` 计算，而非磁盘 I/O。
3. **2 秒硬过期缓存：** `PersistedSessionListCache` 在 `PERSISTED_SESSION_LIST_CACHE_TTL_MS = 2_000 ms` 后无条件淘汰缓存快照，导致周期性侧栏轮询（如每 ~19 s 一次）在目录无任何变化时反复触发全量扫盘。

## 目标

- 将 1,400+ 会话目录的全量目录扫描（`listSessions({ forCatalog: true })`）与项目会话 ID 枚举（`listAllProjectSessionIds`）从秒级压低到 `< 100 ms`，同时保持 Node.js 主线程事件循环延迟接近基线且大幅降低 V8 堆波动。
- 与 TypeScript 现有实现保持 **100% 行为与安全等价**：`O_NOFOLLOW` 拒绝软链、常规文件校验、TOCTOU `size/mtime/ctime` 二次 `stat` 校验、managed 会话回退、`}{` 粘连 JSONL 回退、游标排序（`mtime desc, name asc`）、项目归属判定、标题/来源优先级以及 `AbortSignal` 取消语义。
- **零第三方 Rust crate 依赖**（纯 Rust 标准库，Edition 2021），离线 `< 1 s` 完成编译且供应链面极小，对齐 `packages/core/vendor/landlock-run/` 先例。
- 在缺失预编译二进制或不支持的平台上**零回归**：保留并同步修复 87% `memory_catalog_snapshot` fallback 缺陷的 JS 兜底轨。
- 在非 macOS 平台上由非持久化目录监听（`fs.watch`）、在 macOS 上由基于异步 `stat` 的目录指纹盯住工作区 `chats/` 目录时，将 `PersistedSessionListCache` 有效期从 `2_000 ms` 延长至 `30_000 ms`；监听/指纹不可用、超过 `50,000` 文件指纹上限或报错时 fail-closed 自动回退到 `2_000 ms`。

## 非目标

- 替换单个超大 transcript 的 `SessionTranscriptReader.buildIndex`（`turn-index` / `load` / `transcript`）——其 40–50% 耗时在单线程 SHA-256，需配合哈希策略变更（如 `blake3`），单独拆项。
- 将 `searchSessionContent` 或 `WorkspaceFileSystem.glob` 切换为 `ripgrep`——单独拆项。
- 在本切片引入持久化 SQLite 元数据索引或常驻后台索引线程。
- 变更任何对外 REST 或 ACP 响应结构。

## 总体设计

### 1. JS 快路径修复（`readCatalogTranscript` / `readCatalogHeadWindow`）

在 `packages/core/src/services/sessionService.ts`（`readCatalogTranscript` / `hasSufficientCatalogHead`）与 `packages/core/src/services/session-scanner.ts`（`readCatalogHeadWindow`）中，当 `!headComplete && records.length < MAX_PROMPT_SCAN_LINES` 时，只要目录列表所需的全部头部元数据已齐备，即保留单次打开快路径：

- `records.length > 0`，且
- `this.extractFirstPromptFromRecords(records) !== ''`（已拿到首条非空用户提问），且
- `this.extractCreationMetadataFromRecords(records).sourceType !== undefined`（已拿到非空 `session_source.sourceType`）。

理由：`records[0]` 已提供 `sessionId`/`cwd`/`timestamp`/`gitBranch`；仓库内置子会话创建流程会在首条用户提问之前写入 `parent_session`（注：当首条用户提问与非空 `session_source` 均已出现在首 `64 KiB` 窗口内时，快路径会在 `64 KiB` 处提前结束，因此仅在窗口内已有 `session_source` 后又于 `> 64 KiB` 快照之后延迟写入 `parent_session` 的非标准记录仍超出 `64 KiB` 提前完成前提；而当首 `64 KiB` 尚未同时解析出 `prompt` 与非空 `session_source` 时，有界续读会一直扫描到满 `MAX_PROMPT_SCAN_LINES` 行或 EOF，直至 `MAX_CATALOG_HEAD_BYTES` 上限，从而保留快照之后出现的 `parent_session` 与 `session_source`）；`extractCreationMetadataFromRecords` 只取第一条 `parent_session` 与第一条 `session_source`；`extractFirstPromptFromRecords` 只取首条非空用户提问；`custom_title` 本就会从尾部（再首 `64 KiB` 头部窗口）扫描；且 `forCatalog: true` 不计算 `goalObjective`。

当首 `64 KiB` 窗口已解析出至少 1 条合法记录（`records.length > 0`）、完整行不足 `MAX_PROMPT_SCAN_LINES`（`10`）行且尚未同时拿到非空提问与非空 `sourceType` 时（例如缺少 `session_source`、前 10 行含大型 `attribution_snapshot` 或 `memory_catalog_snapshot` 的普通会话），`packages/core/src/services/session-scanner.ts` 中的 `readCatalogHeadWindow` 会在已打开的文件句柄上继续前向扫描，直至凑满 `MAX_PROMPT_SCAN_LINES` 行、到达 EOF 或触及 `MAX_CATALOG_HEAD_BYTES`（`1 MiB`）上限（文件 `<= 128 KiB` 时直接复用已在内存中的合并缓冲区，零额外磁盘读；更大文件按 `64 KiB` 分块并以原始换行字节切分）。若第 0 行超过 `64 KiB`、到达 `MAX_CATALOG_HEAD_BYTES`（`1 MiB`）仍未满 `MAX_PROMPT_SCAN_LINES` 行且未到 EOF，或任意扫描行存在损坏/粘连/managed 记录，仍按原逻辑回退到 `readCatalogTranscriptFallback`。

### 2. 纯标准库 Rust 助手（`packages/core/vendor/session-scan/`）

沿用 `packages/core/vendor/landlock-run/` 的目录与打包规范：

- 源码：`packages/core/vendor/session-scan/`——现为 Cargo crate；本设计起步时的单文件 `src/qwen-session-scan.rs` 已由 #19611 拆分为 `src/*.rs` 多模块。
- 构建脚本：`scripts/build_session_scan.mjs`
- 预编译二进制：`packages/core/vendor/session-scan/<arch>-<platform>/qwen-session-scan[.exe]`（当前内置 `x64-linux`、`arm64-linux`、`riscv64-linux` 与 `arm64-darwin`；其余平台在 CI/发布补齐前自动走 JS 兜底轨）。
- 打包与权限自愈：
  - `scripts/copy_bundle_assets.js` 已自动将整个 `packages/core/vendor/` 复制到 `dist/vendor/`。
  - `packages/core/scripts/postinstall.js` 与 `packages/cli/src/utils/managed-npm-update.ts` 恢复 `vendor/session-scan/*/qwen-session-scan` 的 `0o755` 执行位（macOS 同步清除 quarantine），在 `resolveSessionScanner()` 内提供懒自愈，并通过 `scripts/check-release-tarball-exec-bits.mjs` 在发布 tarball 阶段校验 `0111` 权限位。
  - `scripts/build_session_scan.mjs` 将 Cargo 源码树（`Cargo.toml`、`Cargo.lock`、`src/**/*.rs`）的 sha256 通过 `QWEN_SESSION_SCAN_SOURCE_SHA256` 编入 `--source-sha256` 并用 `--remap-path-prefix` 消除本机路径；`.github/workflows/verify-session-scan-helper.yml` 在 `x64-linux`/`arm64-linux`/`riscv64-linux`（交叉编译静态 musl 并经 `qemu-riscv64` 验证）/`arm64-darwin` 四平台矩阵上重编校验 `--source-sha256` 并比对已提交与现编二进制在安全/边界夹具上的输出一致性。

#### CLI 子命令与通信协议

助手仅接收只读目录路径与有界数值参数，向 stdout 输出单个 JSON 对象：

1. `qwen-session-scan scan-catalog <chats_dir> [--threads N] [--max-files N] [--cursor-mtime M] [--cursor-inclusive]`
   - 一次 `read_dir` 遍历 `<chats_dir>`，筛选符合 `/^[0-9a-fA-F-]{32,36}\.jsonl$/` 的文件，同时把已存在的 `*.title.json` 收集进 `HashSet`；对 `.jsonl` 批量 `stat` 后按 `(mtimeMs desc, name asc)` 排序并应用可选游标过滤（`mtime < cursorMtime`，或在带 `--cursor-inclusive` 时保留 `mtime <= cursorMtime` 同时间戳边界组交由 TypeScript 按 `localeCompare` 精确截断），随后用 `std::thread::scope` 多线程并行处理。
   - 每个文件的处理契约：
     - 拒绝符号链接与非常规文件（`lstat` + Unix `O_NOFOLLOW | O_NONBLOCK` + `fstat` `is_file()` + `dev/ino` 一致性校验）→ 返回 `status: "skip"`，确保 TS 不会通过旧路径重新打开符号链接。
     - 空文件 → `status: "skip"`。
     - 读取头部 `64 KiB`（文件 `<= 128 KiB` 时整文件一次读完），严格校验最多 `MAX_PROMPT_SCAN_LINES`（`10`）条单对象完整 JSON 行：
       - 任何解析失败、尾随非空白字符（`}{` 粘连行）、缺少 `sessionId`/`cwd`、第 0 行超过 `64 KiB`，或首条为 managed 记录（`subtype == "managed_session_header_v1"` 或 `type == "system" && subtype == "session_execution_engine" && systemPayload.engine == "managed"`）→ 返回 `status: "fallback"`。
       - 头部不完整（`size > 64 KiB` 且首 `64 KiB` 完整行为 `1..9` 条）且未同时拿到非空提问与非空 `sourceType` → 在已打开 fd 上继续前向续读，直至满 `MAX_PROMPT_SCAN_LINES`（`10`）行、到达 EOF 或触及 `MAX_CATALOG_HEAD_BYTES`（`1 MiB`）上限（`head_title` 仍严格限定在首 `64 KiB` 窗口内以对齐 `readSessionTitleInfoFromFileSync`）；若到达 `MAX_CATALOG_HEAD_BYTES` 仍未满 `MAX_PROMPT_SCAN_LINES` 行且未到 EOF，或续读行未通过严格校验，则返回 `status: "fallback"`。
     - 当 `size > 128 KiB` 时读取尾部 `64 KiB + 1` 字节，保留前导 1 字节以区分首段是否为半行。
     - 对已打开 fd 执行二次 `fstat`（比对 `size`、纳秒级 `mtime` 及 Unix 纳秒级 `ctime`）；若读期间发生变化 → 返回 `status: "fallback"`。
     - 提取 `sessionId`、`cwd`、`startTime`、`gitBranch`、`parentSessionId`、`sourceType`、`sourceId`、`promptText`（严格对齐 `displayText` 与 `message.parts[].text` 优先级）、`customTitle`、`titleSource`，以及当 `promptText` 或 `customTitle` 缺失且 `.title.json` 存在时经 `open_regular_nofollow` 安全读取 sidecar（拒绝 FIFO 与软链）。缺失 `timestamp`、非字符串 `gitBranch` 或尾扫 `custom_title` 孤立 UTF-16 代理对均回退 `"fallback"`；0 字节 transcript 在 JS 返回 `null`、Rust 返回 `"skip"`，双轨 `catalogReadFallbacks` 均为 `0`。
   - 输出 `{ "version": 1, "truncated": boolean, "entries": [...] }`。

2. `qwen-session-scan scan-project-ids <chats_dir> [--threads N] [--max-files N]`
   - 筛选 `/^[0-9a-fA-F-]{32,36}\.jsonl$/`，按文件名升序排序并截断至 `maxFiles`（`10,000`），以 `O_NOFOLLOW | O_NONBLOCK` 并行读取首个非空行，输出 `{ "version": 1, "entries": [{ "name", "status", "sessionId", "cwd" }] }`。

#### TypeScript 接入层（`packages/core/src/services/session-scanner.ts` 与 `sessionService.ts`）

- **双轨职责边界：** Rust 仅承担并行文件 I/O 与有界 JSON 字段提取；TypeScript 保持以下全部业务规则的唯一权威实现：
  - `sessionBelongsToCurrentProject(sessionId, cwd, signal)`（项目哈希、`worktreeRoot`、`.qwen/worktrees` 推导与 runtime status 回退）
  - `excludeSourceTypes` 过滤
  - `truncateTitleForList`（按 Unicode 码点安全截断）
  - title sidecar 安全读取与合法性校验（`readSessionTitleSidecar` 同样采用 `openSyncNoFollow(..., { nonBlocking: true })` + `fstatSync(fd).isFile()`，确保 fallback 与纯 JS 路径均拒绝软链与 FIFO；校验 `version === 1`、`MAX_DISPLAY_NAME_CHARS` 与合法 `source` 枚举）
  - 游标编码（`formatSessionCursor`）与分页边界——`listSessionsWithRustCatalog` 向 Rust 请求 `MAX_FILES_TO_PROCESS + 1`（`10,001`）条以窥视截断边界：若第 `10,000` 条与第 `10,001` 条 `mtimeMs` 相同（Rust 字节序 `'B' < 'a'` 可能切开同修改时间分组并与 JS `localeCompare` `'a' < 'B'` 分叉），TypeScript 将该页直接交回权威 JS 路径排序分页，避免漏项；若严格递减，则前 `10,000` 条集合在两种序下完全一致，继续走 Rust 快路径。
  - 对每条 `"fallback"` 记录执行原 `readCatalogTranscriptFallback` / `jsonl.readLines`
- **小目录直通阈值：** 当目录内会话文件数低于 `RUST_SCAN_MIN_FILES`（`32`）时留在进程内 JS 快路径，避免小工作区承担子进程 spawn 延迟（测试可通过 `QWEN_SESSION_SCAN_MIN_FILES` 覆盖）。
- **紧急开关与路径覆盖：** `QWEN_DISABLE_RUST_SESSION_SCAN=1` 关闭 Rust 轨；`QWEN_SESSION_SCAN_BIN` 覆盖二进制路径。任何 spawn/退出码/JSON 校验失败均返回 `undefined` 并无缝回退 JS（对缺失或不可执行二进制缓存永久不可用状态）。
- **瞬态失败冷却与外部 `SIGKILL` 熔断：** 瞬态冷却按 `(resolvedBinary, subcommand, targetDir)` 维度隔离（有界 Map，上限 `256` 条），避免兄弟工作区或 `scan-project-ids` 抹掉慢目录的 `scan-catalog` 冷却。连续 `2` 次瞬态失败（`killed`/`signal`、`ENOBUFS`、`ERR_CHILD_PROCESS_STDIO_MAXBUFFER` 或 `ETIMEDOUT`）后短路回退 JS，初始 `60 s`。冷却武装期间或探针在途时，请求立即回退 JS；健康探针清除冷却后，由一次单飞恢复扫描确认辅助进程（并发请求回退）。冷却到期后的首个请求懒触发单个分离式后台健康探针（`--source-sha256`、`3 s` 手动 unref 预算、句柄 + stdio unref 不持有事件循环；无持久定时器），由占用者 token 防惊群并隔离冷却前在途旧请求的完成回调。探针健康则仅清除被探测 key 的冷却（保留其失败/退避信用），不触碰该二进制的 `SIGKILL` 连击，兄弟 key 交给各自的探针周期；恢复扫描的瞬态失败以指数退避重入冷却（`60 s × 2`，封顶 `10 min`）。非预算探针瞬态失败同样重武装；空 `SIGKILL` 重武装（探针或请求路径）与 `3 s` 探针预算击杀均用固定基础 `60 s` 间隔并保留指数信用（`5 min` 连击窗口下即便跨 `3` 次预算击杀仍为探针/恢复交接留足余量）使熔断依然可达；未分类非零退出或连续 `3` 次探针预算击杀则恢复一次真实请求路径扫描；永久启动错误退役该二进制；同步抛错干净释放探针位且不武装冷却，使下一个请求可再次探测。调用方 `AbortSignal` 中止仍在请求路径上 reject 且绝不武装冷却。详见 [会话扫描器递增退避与后台健康探针](2026-12-09-session-scanner-backoff-probe.zh-CN.md)（issue #19691）。此外，按已解析二进制维护一张有界连续计数表（上限 `256` 条、`5 min` 滑动时间窗），并通过 `recordSessionScannerOutcome` 在 `session-scanner.ts` 与四个兄弟扫描器（`session-search-scanner.ts`、`session-artifact-scanner.ts`、`usage-scanner.ts`、`pr-command-scanner.ts`）之间共享结果记录：若在 `5 min` 窗内未触发调用方中止或内部超时/协议中止的情况下连续 `2` 次以外部 `SIGKILL` 且空 stdout 退出（例如 macOS EDR / Gatekeeper 拦截 ad-hoc 签名二进制），则将该路径永久加入 `failedBinaryReasons` 并在当前进程剩余生命周期内退役（同时清理该二进制的全部瞬态条目、输出一次 debug 告警日志、所有调用方直接回退 JS，且 `inspectSessionScannerHealth()` 与 `/daemon/status` 的 `runtime.nativeScanner` 翻转为 `available: false`、`retired: true` 并附带无路径泄露的 `retiredReason`）。单次空 stdout 外部 `SIGKILL` 后，若恢复成功（含与调用方中止竞态的正常退出、或裁剪 `onLine` 回调抛错）、真实辅助进程运行出现任意不符合熔断条件的失败（非 `SIGKILL` 退出、带部分 stdout 的 `SIGKILL`、内部超时、协议中止或非永久启动错误），或超出 `5 min` 时间窗，则清零连续计数；后台探针的瞬态失败、预算击杀或未分类退出不清零（仅真实辅助进程运行重置）。`session-scanner.ts` 路径的永久性启动错误清除该二进制对应的全部瞬态条目并记录无路径 `retiredReason`；兄弟扫描器保留各自的子命令级永久退役集合。调用方主动中止绝不计入冷却或退役。已实现（#19691，从 #19601 预期结果 1 拆出）：非 `SIGKILL` 瞬态失败的指数退避与懒触发短超时后台健康探针。
- **取消传播：** 将 `AbortSignal` 传入 `execFile`，中止时立即终止子进程并原样抛出 `signal.reason`。

### 3. 事件驱动的 `PersistedSessionListCache`

在 `packages/cli/src/serve/server/persisted-session-list-cache.ts` 与 `session-list.ts` 中：

- 未传 `watchDir` 或监听不可用时，保持现有 `ttlMs = 2_000 ms` 行为完全不变。
- 新增可选构造参数 `watchedTtlMs`（`session-list.ts` 中设为 `30_000 ms`）与 `lookup(scope, loader, { signal, watchDir })` 的 `watchDir` 参数。
- 在非 macOS 平台上，于启动 `loader` **之前**挂载非持久化 `fs.watch(watchDir, { persistent: false })` 并搭配基于 `stat` 的目录指纹校验；在 macOS（`darwin`）上跳过 `fs.watch`，直接由基于 `stat` 的目录指纹承载 30s 扩展缓存，因为 libuv 在 macOS 上将全部目录 `fs.watch` 复用到单一共享的 FSEvents CFRunLoop 线程，且在 `FSWatcher.close()` 时于 JS 主线程同步调用 `uv_sem_wait()`，一旦 `fseventsd` 变慢或退化就会将多工作区 daemon 事件循环冻结数分钟：
  - 仅在相关文件名（`*.jsonl` 但排除 `*.ledger.jsonl`、`*.title.json`、`path.basename(watchDir)` 或 `filename === null`）触发事件时失效；已建好的缓存（`cache_hit`）忽略 `.ledger.jsonl`、`.prompt-time.json` 及原子写入的 `.artifacts.json` 等高频噪声，避免活跃回合抖动（在无原生 watcher 的 macOS 上，若扫描进行中的短窗口内发生目录时间戳变动，缓存会保守跳过本次快照写入并将并发请求合并到一次后续重扫，避免扫描中创建后删除的 ABA 短暂会话被钉进 `30 s` 缓存）。
  - 距上次验证在 `ttlMs`（`2_000 ms`）内时，每次 `cache_hit` 在主线程之外执行单飞异步目录新鲜度校验（`fs.promises.stat(watchDir)` + `fs.promises.readdir(watchDir)` 相关文件名集合与数量核对；当目录时间戳稳定越过 50 ms 粗粒度时钟窗口且未推进时跳过逐文件 `lstat`；当目录时钟推进或尚未越过粗粒度时钟窗口时，以有界并发 `fs.promises.lstat` 比对相关文件的 `ino`/`size`/`mtimeMs`/`ctimeMs`，使 `.artifacts.json` 原子更新保持命中而 `.title.json` 原子替换即便伴随新建 `.ledger.jsonl` 也立即失效）。
  - 超过 `ttlMs`（`2_000 ms`）且仍在 `watchedTtlMs`（`30_000 ms`）内时，下一次查找在主线程之外以有界并发执行相关文件全量 `lstat` 指纹复验（先在内存中统计相关文件名数量，超过 `50,000` 直接零 `lstat` fail-closed 退回 `2_000 ms`，同时保留目录 `(dev, ino)` 身份使超限目录被整体替换时仍可即时失效；否则比对 `ino`、`size`、`mtimeMs`、`ctimeMs`），在不打开/解析任何 transcript 的前提下捕获原地追加并在无变更时刷新 `lastVerifiedAt`。
  - 扫描前后的目录指纹比对（无原生 watcher 的 macOS 路径同时核对扫描起始目录 `(mtimeMs, ctimeMs)` 以拦截扫描中创建后立即删除的 ABA 短暂会话）、`single_flight` 合并前对在途扫描起始指纹、`stat_failed` 与目录身份的新鲜度校验（已确认的相关文件变更或 `stat_failed` 恢复可读时立即启动新扫描，而仅目录时间戳变化如扫描中原子更新 `.artifacts.json` 或同 inode 持续 `stat_failed` 时则合并安排一次当前扫描结束后的单次重扫）与 `slot.generation` 递增协同工作，既避免装入陈旧快照或加入陈旧扫描，也避免活跃工作区并发重扫风暴。
  - 行级 sidecar 元数据（`PersistedSidecarLoad`：`.artifacts.json`、`.pr.json`、`.goal.json`、`.worktree.json`、`.ledger.jsonl`）保留独立的 `PERSISTED_SIDECAR_TTL_MS = 2_000 ms` 短有效期，保证外部 sidecar 更新在 2 秒后即可刷新而无需重扫全部 transcript。
  - 在启用原生 `fs.watch` 的平台上，同一目录 `(dev, ino)` 内的普通文件变更（含外部新增/追加/重命名/删除、`.title.json` 替换、扫描中并发写入与显式 `invalidate()`）仅使缓存快照失效并复用当前 `fs.watch` 句柄以减少频繁开关抖动；当目录本身被替换或删除（inode 变化或 `ENOENT`）、`watchDir` 变更或省略、监听出错、LRU 淘汰、`cache.clear()` 或空闲超时（`watchedTtlMs`，仅在首次进入空闲态时启动且不被无后续 `lookup()` 的后台写入或重复 `invalidate()` 续期）时，可靠关闭并按需重新绑定或释放 watcher。
  - 若 `fs.watch` 抛错或触发 `error` 事件，立即关闭 watcher 并 fail-closed 退回 `2_000 ms` `ttlMs`；在条目过期、淘汰或 `cache.clear()` 时可靠关闭全部 watcher，杜绝 fd 泄漏。

## 设计决策与权衡

| 决策项       | 选定方案                                                                      | 理由                                                                                                                                                                           |
| ------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 分发形态     | `vendor/session-scan/` 单二进制 CLI                                           | 复刻 `vendor/landlock-run/` 与 `vendor/ripgrep/`；零外部 crate；`copy_bundle_assets.js` 已自动搬运 `vendor/`；避免引入 `napi-rs` 工具链及跨 Node 版本的 ABI 耦合。             |
| 业务规则归属 | 保留在 TypeScript；Rust 只吐原始提取字段                                      | 避免项目哈希、worktree 根推导、代理对截断、managed 会话与 `}{` 损坏恢复等语义在双语言间漂移。                                                                                  |
| 小目录阈值   | `RUST_SCAN_MIN_FILES = 32`                                                    | 子进程启动约 `3–5 ms`，修复 fallback 后 `< 32` 个文件进程内扫描仅需 `< 3 ms`。                                                                                                 |
| 缓存失效机制 | 非 macOS 非持久化 `fs.watch` + 全平台基于 `stat` 的目录指纹（macOS 仅用指纹） | 零新依赖，覆盖 Linux/macOS/Windows 外部创建/改名/删除与原地追加，维持 `30 s` 上限与 `2 s` fail-closed 回退，同时彻底避免 macOS libuv FSEvents `FSWatcher.close()` 主线程卡死。 |

## 约束与风险

- **多平台二进制覆盖：** 当前内置 `x64-linux`、`arm64-linux`、`riscv64-linux` 与 `arm64-darwin`（`riscv64-linux` 通过 `@qwen-code/native-linux-riscv64` 分发）；macOS `x64-darwin` 与 `x64-win32` 在 CI/发版运行 `scripts/build_session_scan.mjs` 前自动走修复后的 JS 兜底轨。
- **JSON 转义与 Unicode 保真：** Rust 必须完整解码包括 `\uXXXX` UTF-16 代理对（如提问/标题中的 emoji）在内的 JSON 转义，保证与 `JSON.parse` 逐字一致。
- **跨平台 `O_NOFOLLOW` 常量差异：** Linux `aarch64` 为 `0x8000`（八进制 `0100000`）、Linux `x86_64` 与 `riscv64` 为 `0x20000`、macOS 为 `0x0100`；通过编译期 `#[cfg]` 常量配合 `lstat`/`fstat` 的 `dev/ino` 双重校验保护全部目标平台。
- **inotify / 监听配额（非 macOS）：** 在 Linux 与 Windows 上，每个缓存中的工作区 `chats/` 仅挂 1 个非递归 watcher 并在过期/淘汰时关闭，任何 `EMFILE`/`ENOSPC` 均 fail-closed 退回 `2 s` TTL。在 macOS（`darwin`）上，`PersistedSessionListCache` 不为缓存中的 `chats/` 目录创建任何 `fs.watch` 句柄，从而彻底消除 libuv FSEvents `FSWatcher.close()` 引起的主线程 `uv_sem_wait()` 卡死。
- **macOS 原地追加检测窗口：** 由于 macOS 仅依赖基于 `stat` 的目录指纹而不挂 `fs.watch`，外部进程对既有 transcript 执行且未改变目录项的原地追加会在 `2_000 ms` 复验窗口后检出，而非依赖 FSEvents 立即回调（daemon 进程自身写入以及外部新增/改名/删除/原子 `.title.json` 替换/目录替换仍立即失效）。

## 验证计划与验收标准

1. **单元与契约测试：**
   - `packages/core/src/services/session-catalog-read.test.ts`：既有全部用例通过，新增回归用例验证第 4 行 52 KiB `memory_catalog_snapshot` 命中单次打开快路径（`catalogReadFallbacks === 0`）。
   - `packages/core/src/services/session-scanner.test.ts`：Rust 与 JS 逐项一致性测试，覆盖 CRLF、中文/emoji 代理对、`displayText: ""`、`memory_catalog_snapshot`、历史空串 `sourceType`、`}{` 粘连行、managed header/owner、软链 `O_NOFOLLOW` 跳过且不回退重开、TOCTOU 增长回退、`AbortSignal`、游标分页、缺失二进制回退以及 `listAllProjectSessionIds`。
   - `packages/cli/src/serve/server/persisted-session-list-cache.test.ts`：既有自定义 watcher 契约测试在全平台通过（真实 `fs.watch` 空闲回收用例在 `darwin` 上通过 `it.skipIf(process.platform === 'darwin')` 跳过，空闲截止回收语义由假时钟测试全平台覆盖），并新增测试覆盖：`darwin` 纯目录指纹 30s 缓存与零 `fs.watch` 调用、非 `darwin` 默认挂载 `fs.watch`、无 watcher ABA 短暂会话拦截、超过 `5,000` 文件零主线程同步 FS 异步保持缓存、超过 `50,000` 文件目录 `(dev, ino)` 身份保持与零 `lstat`、单飞异步重验与等待者中断隔离、粗粒度时钟同 tick 增删检出、`stat_failed`（`EACCES` / 中途消失）重验与共享重试、扫描期原子 `.artifacts.json` 合并单次后续重扫及共享扫描完成后的 first-wins 取消语义、watcher 异常 fail-closed 以及过期/淘汰/清空时清理 watcher。
2. **本机真实数据对拍与性能验证：**
   - 在本机 1,435 会话的 `qwen-code/chats` 目录上运行编译后的 `SessionService.listSessions({ forCatalog: true, size: 10_000 })` 与 `listAllProjectSessionIds('active')`，对比 Rust 开启与关闭（`QWEN_DISABLE_RUST_SESSION_SCAN=1`），断言每一条返回记录与 ID **深度相等**并记录实测耗时改善。
3. **仓库门禁：**
   - `npm run build`、`npm run typecheck`、`npm run lint` 与受影响 Vitest 测试套件全绿。
