# Managed Session `GlobTool` 的 Rust `walk-contained` 算子设计

[English](2026-12-17-rust-walk-contained-managed-glob.md) | [简体中文](2026-12-17-rust-walk-contained-managed-glob.zh-CN.md)

- **状态：** 已实现；S3（2026-12-19）将预编译覆盖扩展至 `x64-darwin`/`x64-win32` 并移除逐子目录 `canonicalize`（源码摘要 `59150ae60f7a`；`arm64-*`/`x64-darwin`/`x64-win32` 二进制待 CI 回填——见 [S3 设计](2026-12-19-rust-session-scan-s3-targets-review.zh-CN.md)）
- **日期：** 2026-12-17
- **基线提交：** `4c2fcd2aeec5bc9842a42b69106b2248897a41ae`

---

## 1. 问题背景与现状

PR #19840 已通过 `ripgrep --files`（`packages/core/src/tools/glob-native.ts`）加速了普通 `GlobTool` 调用，但刻意保留了两条受约束路径留在纯 JavaScript 上：

1. **`containmentRoot !== undefined`**（Managed Session 与受限工作区）：`buildNativeWalkPlan` 显式返回 `null`，原因是 `ripgrep --files` 无法强制规范路径 `containmentRoot` 边界、会跳过符号链接条目（破坏 `glob` 对根内外指软链如 `session/peek` 或 venv `bin/python` 的列出语义），且不携带条目级 `lstat` `mtimeMs`。
2. **`executionTimeoutMs !== undefined`**（Managed Session 运行时通过 `new GlobTool(config, { containmentRoot: directory, executionTimeoutMs: 5_000 })` 实例化）：`GlobToolInvocation.globInDirectory` 无条件拉起一个新的 Node.js `worker_threads.Worker`（`glob-search-worker.js`），在 JS 侧运行 `globStream` 与同步 `FileDiscoveryService` 遍历。

在大型仓库（~24,800 个未忽略文件，叠加庞大的 `.git`/`node_modules`/`dist` 忽略子树）上，每次 Managed `GlobTool` 调用都要付出双重代价：

- 冷启动 `worker_threads.Worker` 固定开销（哪怕只匹配 4 个文件的 `*.json` 也耗时 ~65–80 ms）；
- JS 单线程文件系统遍历（`globStream`）叠加同步 `realpathSync` / `GitIgnoreParser` 开销（`**/*.ts`、`**/*session*`、`**/*.nonexistent` 耗时 ~950–1,300 ms）。

---

## 2. 目标与范围边界

### 目标

- 在 `packages/core/vendor/session-scan` 中新增零外部依赖的 Rust `walk-contained` 算子（同时提供独立 CLI 子命令与接入 `WORKER_CAPABILITIES` 的常驻 `worker` op，复用 `thread_pool.rs` 共享计算线程池）。
- 接入 `GlobToolInvocation.globInDirectory`（`packages/core/src/tools/glob.ts` + 聚焦模块 `packages/core/src/tools/glob-contained-native.ts`），使带 `containmentRoot` 或 `executionTimeoutMs` 的调用优先走 Rust `walk-contained`，并在不可原生处理的模式、非 UTF-8 路径或缺失/旧版二进制时透明回退 JS（`searchGlobDirectory` / `glob-search-worker`）。
- 100% 保持 `glob-search.ts` 的 containment 安全不变量、符号链接语义、ignore 语义、`entryLimit` 的 N vs N+1 截断边界、`executionTimeoutMs` 硬超时契约以及 `AbortSignal` 取消语义。
- 通过 4 ms 协作式流消费时间片让出，将主线程 `monitorEventLoopDelay` 压在低水平，保障 TUI / Web Shell / HTTP 服务响应性。

### 非目标与严格边界

- 普通 CLI `GlobTool` 路径（`containmentRoot === undefined && executionTimeoutMs === undefined`）保持原 `glob-native.ts`（`ripgrep --files`）不变。
- 本切片不修改 `packages/cli/src/llm.tsx`、`packages/cli/src/serve/managed-runtime-attestation-worker.ts`、`.github/workflows/verify-session-scan-helper.yml` 与 `scripts/release-packages.mjs`。
- `packages/core/vendor/session-scan/Cargo.toml` 严格保持零外部依赖。

---

## 3. 技术方案与关键设计决策

### 3.1 Rust `walk-contained` 算子（`packages/core/vendor/session-scan/src/walk_contained.rs`）

#### CLI 与 Worker 接口

子命令及常驻 worker op 名称：`walk-contained`。

```text
qwen-session-scan walk-contained
  --search-dir <abs>
  [--containment-root <abs>]
  [--project-root <abs>]
  [--respect-git-ignore]
  [--ignore-file <abs>]...
  [--skip-dir-name <name>]...
  [--max-depth <n>]
  [--max-entries <n>]
  [--threads <n>]
  [--fallback-on-dir-symlink]
```

- `worker.rs` 将 `"walk-contained"` 加入 `WORKER_CAPABILITIES`，并通过 `runtime.acquire_task_threads(parsed.threads)` 与 `walk_contained_to_writer(..., &mut output_sink, &cancel)` 复用统一调度与取消机制。
- 并行目录遍历采用 `Mutex` + `Condvar` 协调的工作队列 `VecDeque<DirWorkItem>`（空闲等待 10 ms 轮询以便及时响应 `cancel`），运行在 `thread_pool::parallel_workers` 之上，继承 caller-helps 数学级无死锁特性。

#### Containment 与符号链接安全不变量（逐条对齐 `glob-search.ts`）

1. **根目录规范化与逃逸拦截：** 传入 `--containment-root` 时，同时对 `containment_root` 与 `search_dir` 调用 `fs::canonicalize`。若 `!canonical_search.starts_with(&canonical_root)`（组件级判定，免疫 `/session-2` 对 `/session` 的兄弟前缀碰撞），直接零输出并在结束帧标记 `"escaped":true`。
2. **目录遍历绝不跟随目录软链：** 每个目录项均使用 `fs::symlink_metadata`（`lstat`）判定。仅当真目录（`ft.is_dir() && !ft.is_symlink()`）才入队递归，杜绝目录软链逃逸与软链死循环。其路径按归纳法已是规范路径——根目录只规范化一次，每个下探子目录都是接在规范父路径上的真目录——因此只需 `starts_with(&canonical_root)` 前缀判定即可保持 containment，无需对每个子目录再调 `fs::canonicalize()`（S3 移除了该重解析，它在热路径上每目录付出 O(depth) 次额外 syscall）。启用 `--fallback-on-dir-symlink` 时，一旦遇到 JS `glob` 可能进入的内指目录软链，立即以 `{"version":1,"kind":"unsupported","reason":"dir_symlink"}` 终止并由 TS 回退 JS，避免返回不完整结果集。
3. **保留普通文件与符号链接条目本身：** 常规文件与符号链接本身（包括指向外部的 `session/peek`、venv `bin/python`、内指软链、悬空软链）因其父目录的规范路径已验证落在 `canonical_root` 内部而被直接列出，并同步携带 `lstat` 的 `mtimeMs`，避免 Node.js 侧重复执行海量 `lstat`。
4. **不可读子目录：** `fs::read_dir` 失败（如 `0o000` 权限目录）静默跳过，不中断其他子树遍历。
5. **非 UTF-8 路径 fail-closed 回退：** 一旦遇到 `OsStr::to_str()` 返回 `None` 的条目名，立即通知全部工作线程停机并输出 `{"version":1,"kind":"unsupported","reason":"non_utf8_path"}`，由 TS 侧对整次查询透明回退至 JS 实现。

#### 保守安全（Sound）的层级 Ignore 目录剪枝

大型仓库的 `.git`、`node_modules`、`dist`、`target`、`.qwen/worktrees` 下常含数十万被忽略文件。为做到毫秒级剪枝同时保证 **0% 假阳性误剪枝**：

- **多条独立 OR 链：** Git 忽略链（`.git`、`.git/info/exclude` 以及自顶向下动态压栈的嵌套 `.gitignore`，使用不可变 `Arc<IgnoreLayer>` 持久化栈实现零深拷贝跨线程共享）构成一条链；每个根级 `--ignore-file`（`.qwenignore`、`.agentignore`、`.aiignore` 或 `customIgnoreFiles`）各自构成独立根链，严格匹配 `FileDiscoveryService` 的 OR 语义。
- **仅做目录剪枝 + TS 权威后验过滤：** Rust 仅剪枝确定被忽略的目录、绝不在文件级丢弃条目；所有命中 `Minimatch` 的候选文件仍由 TS 侧权威 `FileDiscoveryService.filterFiles` 精确后验过滤。
- **保守 fail-open 安全网：** 目录匹配采用 ASCII 大小写不敏感比较（与 JS `ignore@7` 默认 `ignorecase: true` 一致）与 O(P \* S) DP 段匹配（尾随 `/**` 要求至少匹配 1 段，与 `ignore@7` 一致）。凡含 `[`（`[!a]` 在 git 与 `ignore@7` 中语义相反）、`\`、`\t`、非 ASCII 字节、空段或段内部分 `**` 的规则，以及软链/不可读/超限（`> 2 MiB`）的 `.gitignore` 文件，正向规则绝不触发剪枝，否定规则或不可读文件保守压入 `NegateAll` 清除先验剪枝。

#### 流式线协议与协同取消

- **极简无引号条目行：** 当 `rel_path` 不以 `[` 或 `{` 开头且不含 `\t`、`\n`、`\r` 时，输出 `rel/posix/path\tmtimeMs\n`。消除双引号避免了常驻 worker `chunk` 帧中约 50,000 次 `\"` 二次转义，同时免去 Node.js 侧逐行 `JSON.parse`。
- **JSON 兜底条目行：** 对以 `[` 或 `{` 开头（如 Next.js `[id].tsx`）或含 `\t`、`\n`、`\r` 的特殊路径自动使用标准 JSON 数组行 `["<escaped>",mtimeMs]\n`，保证 100% 无歧义。
- **控制帧（始终为 `{` 开头的 JSON 对象）：**
  - 正常完成或命中 `--max-entries` 上限：`{"version":1,"kind":"done","truncated":<bool>,"emitted":<usize>}`（逃逸时附 `"escaped":true`）。
  - 非 UTF-8 不支持帧：`{"version":1,"kind":"unsupported","reason":"non_utf8_path"}`。
- **早停与取消：** 每满 16 KiB 即主动 `flush`，支持 TS 侧在命中 `entryLimit + 1` 时立刻早停；遇到 `cancel` 或 `BrokenPipe` 时立即退出且绝不写出虚假的 `done` 帧。

### 3.2 Core TypeScript 接线（`glob-contained-native.ts` 与 `glob.ts`）

- **常驻 worker 优先（`session-scanner-worker.ts` + `glob-contained-native.ts`）：** 在 `SessionScannerWorkerOp` 新增 `'walk-contained'`。常驻 worker 模式开启（`isSessionScannerWorkerEnabled()`）时调用 `tryOpenWorkerBackedChild({ op: 'walk-contained', ... })` 复用常驻进程；否则走 one-shot `spawn(binaryPath, ['walk-contained', ...])`。
- **模式与软链前置检查：** 复用 `prepareNativeGlobPattern`（`glob-native.ts`）单次编译 `Minimatch`、推导 `maxDepth`，并将爬升/点相对/绝对/超限展开模式透明回退 JS。字面目录前缀逐段扫描目录表并按 Unicode 简单大小写折叠解析（`/iu`，与 `minimatch` 的 `nocase: true` 一致，而非小写相等比较）：仅大小写不同的兄弟项歧义、内指软链前缀（未设置 containment 时任意软链前缀）回退 JS，而无歧义的外指软链前缀（如 `peek/**/*`）保留在原生快路径并返回空。对于目录段含通配符、位于 `**` 之后、或为非前导 `**`（即使其后只剩最后一段，如 `a/**/*.ts`、`{a,top}/**/*.ts`）的模式会附加 `--fallback-on-dir-symlink`；前导/尾随 globstar（`**/*.ts`、`a/**`）则不加该标志即保持与 JS 一致。由于 Rust 该信号不感知模式，遍历树中任意位置出现内指目录软链都会使可遍历模式（如 `packages/**/*.ts`）在该次查询整批回退 JS；不含受跟踪目录软链的仓库仍走原生快路径。
- **严格强制 `executionTimeoutMs` 与 `AbortSignal`：** 单个总 deadline 定时器贯穿 worker 握手与流消费全过程。超时或外层取消时立即恢复暂停流、终止子进程/取消 worker 请求（`SIGKILL` / worker `cancel`），并直接拒绝与既有契约一致的超时错误（`Glob search exceeded <N> seconds. Narrow the pattern or path and retry.`）或 `signal.reason`，**绝不触发 JS 回退掩盖超时**。若在超时前因旧二进制或爬升模式回退到 JS `glob-search-worker`，`glob.ts` 将剩余时间 `remainingTimeoutMs = deadline - Date.now()` 传给 JS Worker，确保端到端总耗时不超限。
- **4 ms 协作式流排空让出：** `consumeContainedWalkChild` 使用 `StringDecoder('utf8')`（保障多字节 UTF-8 跨 chunk 边界无乱码）与游标扫描（`pendingOffset`），每 4 ms 时间片暂停 `stdout` 并通过 `setImmediate` 让出事件循环；`terminate()` 无条件先 `resume()` stdout/stderr，防止 `PassThrough` 暂停态阻断 `WorkerChildAdapter` 的 `close` 事件链。
- **旧二进制能力协商与缓存：** 若旧二进制未在 worker 宣称 `walk-contained` 且 one-shot 以 `exitCode 2`（`unknown subcommand`）退出，则将其路径缓存在 `unsupportedWalkContainedBinaries`，后续查询零子进程开销直接回退 JS。

---

## 4. 约束、风险与缓解措施

| 风险 / 约束                                                                                                          | 缓解措施                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4 ms 时间片让出暂停 `PassThrough` 后立刻命中 `hitLimit` 早停，导致 `WorkerChildAdapter.waitStreamDrain` 卡等 `'end'` | `terminate()` 在取消/杀进程前无条件先对 `child.stdout` 和 `child.stderr` 调用 `resume()`；已在 `glob-contained-native.test.ts` 中加入高频突发流回归测试永久锁定。                                                                                                                            |
| one-shot 子进程调用 `unref()` 导致无其他保活句柄的短命进程在 `GlobTool` 返回前提前退出                               | one-shot 子进程与超时定时器在活跃搜索期间保持引用，并在 `finally` / `terminate()` 中确定性清理。                                                                                                                                                                                             |
| 跨平台编译与 `x86_64-pc-windows-msvc` 告警                                                                           | 所有 Unix 专有代码置于 `#[cfg(unix)]` 下；使用 `ft.is_dir() && !ft.is_symlink()` 与「按归纳法规范 + 前缀判定」的 containment 校验；全部 6 个 Rust 目标在 `-D warnings` 下零告警通过（S3 新增 `x86_64-apple-darwin`）。                                                                       |
| 6 平台预编译二进制同步                                                                                               | S3 将覆盖扩展至 `x64-darwin` 与 `x64-win32`。源码摘要 `59150ae60f7a`；`x64-linux`/`riscv64-linux` 已本机重编，`arm64-linux`/`arm64-darwin`/`x64-darwin`/`x64-win32` 待从 `Verify Session Scan helper` CI 工件回填（见 [S3 设计](2026-12-19-rust-session-scan-s3-targets-review.zh-CN.md)）。 |
| 复杂 ignore 语法差异（`[!a]`、转义、非 ASCII）                                                                       | Rust 侧剪枝对不确定语法严格 fail-open；TS 侧 `FileDiscoveryService.filterFiles` 始终对命中路径做权威后验过滤。                                                                                                                                                                               |

---

## 5. 验证结果与真实交错 A/B 性能基准

### 5.1 测试与静态门禁覆盖

- **Rust 单元测试（`RUSTFLAGS="-D warnings" cargo test --offline`）：** 178 passed，0 failed（覆盖 containment 逃逸、兄弟前缀碰撞、外指/内指/悬空软链、软链环、`--fallback-on-dir-symlink` 目录软链回退守卫、嵌套与反排除 `.gitignore`、`.qwenignore`、尾随 `**` 叠加嵌套反排除、字符类/转义保守安全网、`max_depth`/`max_entries` N vs N+1、`0o000` 不可读目录、非 UTF-8 `unsupported` 帧、`[id].tsx`/`{slug}.ts` 特殊路径帧、cancel 早停与 worker parity）。
- **5 目标 Rust 交叉检查（`CARGO_ENCODED_RUSTFLAGS="-D\x1fwarnings" cargo check --offline --target <t>`）：** `x86_64-unknown-linux-gnu`、`aarch64-unknown-linux-gnu`、`aarch64-apple-darwin`、`riscv64gc-unknown-linux-musl`、`x86_64-pc-windows-msvc` 全部零警告通过。
- **Core 与 CLI 单元测试：**
  - `packages/core`：`glob.test.ts`（79）、`glob-native.test.ts`（46）、`glob-search-worker.test.ts`（7）、`glob-dependency-security.test.ts`（3）、`glob-contained-native.test.ts`（11）、全部 10 个 `session-scanner*.test.ts`（135）—— 共 281 passed，0 failed。
  - `packages/cli`：`managed-context-worker.test.ts` —— 816 passed，1 skipped，0 failed。
- **脚本与门禁检查：** `session-scan-prebuilt-targets.test.js`（1/1 通过）、`session-scan-split-audit.test.js`（17/17 通过）、`session-scan-build.test.js`（14/14 全部 4 目标通过）。`ts-file-size-ratchet.mjs`、`npm run build`、`npm run typecheck`、ESLint 与 Prettier 均检查通过。

### 5.2 真实交错 A/B 性能基准

**测量环境与口径声明：**

- **测试仓库：** 本 `qwen-code` worktree（含 `24,829` 个未忽略文件、28 个 `.gitignore` 文件，以及被忽略的 `.git`、`node_modules`、`dist` 目录）。
- **运行时：** Linux x86_64 上编译后的 `packages/core/dist` 产物（`Node v26.12.1`，`qwen-session-scan` release 二进制 `045c7a7f3270`）。
- **被测入口：** `new GlobTool(config, { containmentRoot: repoRoot, executionTimeoutMs: 5_000 })`（`MAX_GLOB_COLLECTED_ENTRIES = 1000`）。
- **交错方案：** 对每一对 `(JS worker vs Rust one-shot)` 与 `(JS worker vs Rust persistent worker)` 分别预热后执行 ABBA × 3（每臂 `6` 次样本）；使用 `perf_hooks.monitorEventLoopDelay({ resolution: 1 })` 记录 6 次样本中观测到的主线程最大事件循环延迟（Max ELD）。
- **明确区分两套 `FileDiscoveryService` 缓存口径：**
  1. **生产 Managed Session 口径（Session 复用 `FileDiscoveryService`）**：与生产中同一 Session 内 `config.getFileService()` 常驻复用一致。
  2. **最坏冷缓存口径（每次调用新建冷 `FileDiscoveryService`）**：衡量首次调用冷解析 `.gitignore` 时的最坏开销。
- **集合一致性核对口径：** 由于 `**/*.ts`（`13,490` 命中）与 `**/*session*`（`2,164` 命中）在生产 `entryLimit = 1000` 下因并行遍历顺序不同会早停于不同的前 1,000 条子集，另行以 `entryLimit = 100_000`（无早停全集）对全部 4 个模式及 `**/*` 做了排序路径集合逐项比对。

#### 无早停全集排序路径一致性核对（`entryLimit = 100,000`）

| 模式               | JS `glob-search` 数量 | Rust `walk-contained` 数量 | 排序路径集合一致性 |
| ------------------ | --------------------: | -------------------------: | :----------------: |
| `**/*`             |                24,829 |                     24,829 | **100%（0 diff）** |
| `**/*.ts`          |                13,490 |                     13,490 | **100%（0 diff）** |
| `**/*session*`     |                 2,164 |                      2,164 | **100%（0 diff）** |
| `*.json`           |                     4 |                          4 | **100%（0 diff）** |
| `**/*.nonexistent` |                     0 |                          0 | **100%（0 diff）** |

#### ABBA 交错实测 — 生产口径（Session 复用 `FileDiscoveryService`）

| 模式               | JS Worker 中位（Max ELD） | Rust One-Shot 中位（Max ELD） | One-Shot 加速比 | JS Worker 中位（Max ELD） | Rust 常驻 Worker 中位（Max ELD） | Worker 加速比 |
| ------------------ | ------------------------- | ----------------------------- | --------------: | ------------------------- | -------------------------------- | ------------: |
| `**/*.ts`          | 1,060.76 ms (4.50 ms)     | **38.62 ms** (28.69 ms)       |      **27.47x** | 1,158.14 ms (12.87 ms)    | **34.80 ms** (3.99 ms)           |    **33.28x** |
| `**/*session*`     | 998.94 ms (18.56 ms)      | **54.01 ms** (28.57 ms)       |      **18.50x** | 986.71 ms (23.77 ms)      | **69.27 ms** (30.95 ms)          |    **14.25x** |
| `*.json`           | 77.90 ms (1.70 ms)        | **6.59 ms** (1.05 ms)         |      **11.81x** | 77.53 ms (4.33 ms)        | **1.25 ms** (0.00 ms)            |    **61.80x** |
| `**/*.nonexistent` | 1,181.66 ms (12.67 ms)    | **26.80 ms** (16.38 ms)       |      **44.09x** | 1,136.10 ms (9.46 ms)     | **93.32 ms** (7.02 ms)           |    **12.17x** |

#### ABBA 交错实测 — 最坏冷缓存口径（每次调用新建 `FileDiscoveryService`）

| 模式               | JS Worker 中位（Max ELD） | Rust One-Shot 中位（Max ELD） | One-Shot 加速比 | JS Worker 中位（Max ELD） | Rust 常驻 Worker 中位（Max ELD） | Worker 加速比 |
| ------------------ | ------------------------- | ----------------------------- | --------------: | ------------------------- | -------------------------------- | ------------: |
| `**/*.ts`          | 1,077.29 ms (11.25 ms)    | **140.98 ms** (13.12 ms)      |       **7.64x** | 1,064.58 ms (2.35 ms)     | **132.57 ms** (16.20 ms)         |     **8.03x** |
| `**/*session*`     | 918.72 ms (10.17 ms)      | **135.14 ms** (11.57 ms)      |       **6.80x** | 1,093.19 ms (13.19 ms)    | **124.67 ms** (30.77 ms)         |     **8.77x** |
| `*.json`           | 79.87 ms (9.69 ms)        | **10.21 ms** (3.05 ms)        |       **7.82x** | 78.76 ms (1.71 ms)        | **2.28 ms** (0.00 ms)            |    **34.48x** |
| `**/*.nonexistent` | 1,300.11 ms (17.79 ms)    | **33.02 ms** (18.02 ms)       |      **39.38x** | 1,189.47 ms (13.03 ms)    | **95.50 ms** (2.16 ms)           |    **12.46x** |

> **说明：** 在全仓 24,829 条零命中扫描（`**/*.nonexistent`）中，one-shot 直接读取裸 UTF-8 stdout，而常驻 worker 需经 JSON `chunk` 帧包裹并在 `session-scanner-worker.ts` 侧多做一次 JSON 字符串解码。两种形态均比 JS Worker 快 **12x–44x**，且常驻 worker 的主线程 `maxEldMs` 仅 `2–7 ms`；浅层查询（`*.json`）则因消除子进程冷启动实现 **61.8x**（`1.25 ms`）的极致延迟。

---

## 6. 验收清单与后续事项

- [x] 零外部依赖 Rust `walk-contained` CLI 子命令与 `worker.rs` op（`WORKER_CAPABILITIES`）接入完成，复用 `thread_pool.rs`。
- [x] Containment 安全不变量、符号链接语义、保守安全 ignore 剪枝、非 UTF-8 回退与协同取消经 Rust / Core / CLI 单测全覆盖验证。
- [x] `GlobTool` 接入 `containmentRoot` 与 `executionTimeoutMs` 原生快路径，严格传播超时与取消（不以 JS 回退掩盖超时）并支持旧二进制能力协商缓存。
- [x] 全部 5 个 Rust 目标 `-D warnings` 检查通过；本机已重编 `x64-linux` 与 `riscv64-linux` 预编译件。
- [x] 已从 `Verify Session Scan helper` run `50233758820` 回填 `packages/core/vendor/session-scan/arm64-linux/qwen-session-scan` 与 `packages/core/vendor/session-scan/arm64-darwin/qwen-session-scan`，4 平台预编译件统一内嵌源码摘要 `7ee80d0fea63...`（`session-scan-build.test.js` 14/14 通过）。
- [x] **切片 S3（2026-12-19）：** 在 `verify-session-scan-helper.yml` 中补齐 `x64-darwin` / `x64-win32` 预编译件交付，并落实四项延后的 Rust 评审项（移除逐子目录 `canonicalize`、软链 ignore fail-open 夹具、合并 bracket/escape/tab/非 ASCII soundness 夹具、`--fallback-on-dir-symlink` parser 测试）——见 [S3 设计](2026-12-19-rust-session-scan-s3-targets-review.zh-CN.md)。
- [ ] **后续：** 从 `Verify Session Scan helper` CI 工件回填 `arm64-linux` / `arm64-darwin` / `x64-darwin` / `x64-win32` 二进制并把 digest 守卫扩展至全部 6 个 target；在 helper battery 中补充 `walk-contained` parity 门禁。
