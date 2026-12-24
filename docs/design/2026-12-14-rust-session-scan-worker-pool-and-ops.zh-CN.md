# 常驻 Rust `qwen-session-scan worker`：高频能力补全与有界共享线程池设计

[English](2026-12-14-rust-session-scan-worker-pool-and-ops.md) | [简体中文](2026-12-14-rust-session-scan-worker-pool-and-ops.zh-CN.md)

**状态：** 已在全部 4 个发布目标完成实现与验证（`x64-linux`、`riscv64-linux` 本机重编，`arm64-linux`、`arm64-darwin` 从 run `49271673657` 同步并核验），已合流 `main` `5811a5829ae7`（2026-12-14）

**更新（2026-12-16）：** 默认常驻 worker 预算改为 `total_budget = pool_threads <= 8`（不再取 `default_threads().max(pool_threads)`），默认 worker 线程数硬上界降至 `1 (stdin reader) + pool_threads (<= 8) + (total_budget - 1) (<= 7) <= 16` OS 线程；显式 `--threads N` 上界保持不变。TypeScript 客户端现在为 worker 子进程环境注入 `MALLOC_ARENA_MAX=2`，且 worker 在 `pending_tasks` 归零后调用 glibc `malloc_trim(0)`。下文历史 24 线程测量记录的是本次更新前的状态。

## 问题陈述

基于 0.30.0 线上 7.24 小时真实 `qwen serve` 运行剖析，原生 Rust 扫描器（`packages/core/vendor/session-scan/`）存在两处显著的结构性性能瓶颈：

1. **常驻 worker 能力断层：** `src/worker.rs` 中的 `WORKER_CAPABILITIES` 仅纳管了 7 个旧 op（`scan-catalog`、`scan-project-ids`、`verify-prefix`、`scan-prompt-time`、`scan-pr-commands`、`scan-artifacts`、`aggregate-token-ledger`）。W7–W10 新增的高频原生命令及全文搜索共 7 个子命令（`dir-fingerprint`、含 `--compact-turn-projection` 与 `--collapse-turn-projection` 的 `prune-transcript`、`select-restore`、`select-transcript-page`、`summarize-usage`、`search-sessions`、`search-sessions-text`）均未接入常驻 worker，每次请求仍触发短命 OS 子进程冷启动。
2. **每请求反复建/毁 OS 线程风暴：** 线上常驻 `qwen-session-scan worker`（PID `1535203`）运行 4.73 小时累计消耗 `2,944s` CPU，而当前存活的 9 个线程总计仅 `127s`；高达 `2,817s`（`95.7%`）消耗在 `verify_prefix.rs`、`prompt_time.rs`、`catalog.rs`、`dir_fingerprint.rs` 等模块每次请求通过 `std::thread::scope` 反复创建和销毁临时 OS 线程上。

## 目标与非目标

### 目标

- 将缺失的 7 个高频 op 完整接入现有 NDJSON 常驻 worker 协议（`WORKER_PROTOCOL_VERSION = 1`），与 one-shot 子进程保持逐字节语义等价，完整支持流式输出、协同取消、`--initial-state-stdin` / `--files-stdin` / `--manifest-stdin` / `--query-stdin` 载荷以及 `EXIT_CODE_LINE_TOO_LARGE`（`3`）退出码契约。
- 新增零外部依赖的有界常驻共享计算线程池（`src/thread_pool.rs`），替代全 crate 各并行扫描模块的每请求 `std::thread::scope` 线程创建，保证在高并发请求与嵌套并行下数学级无死锁。
- 将 `packages/core/src/services/` 中对应的全部 TypeScript 原生调用点接入常驻 worker，并保持基于 `capabilities` 的自动能力协商与无缝 one-shot / JS 回退兼容。
- 严格遵守切片正交边界，并满足全仓 TS 文件体积棘轮与 diff 级测试体积门禁。

### 非目标

- 不修改 Daemon HTTP 路由、会话列表编排（`session-list*`、`session-catalog.ts`）、ACP 桥接（`acp-bridge`、`acpAgent.ts`）、重启恢复（`session-restart-recovery*`）、PR 监视/worktree 服务以及 `packages/web-shell/`。
- 不引入任何外部 Rust crate 依赖（`Cargo.toml` 保持严格零外部依赖）。
- 不将低频 `project-export` 或后台异步 `build-search-text` 纳入常驻 worker。

## 架构与设计决策

### 1. 零依赖 Caller-Helps 有界常驻线程池（`src/thread_pool.rs`）

#### 为什么必须采用 Caller-Helps 协同抢占模型

普通固定大小线程池在 `qwen-session-scan` 中存在两类必现死锁拓扑：

- **嵌套并行：** `usage.rs` 外层通过 `run_usage_worker_pool` 并发扫描文件，内层对 `>= 16 MiB` 单文件通过 `scan_usage_file_parallel_unix` 再次分区并行。若外层任务占满池线程并阻塞等待排队中的内层任务，线程池立即死锁。
- **有界通道生产者-消费者管线：** `verify_prefix.rs`（Mode B `--expected-sha256`）、`prune.rs` 和 `turn_projection.rs` 原先用有界 `mpsc::sync_channel` 串联 reader、linear SHA-256 与分块 worker；将互相等待的阶段放入固定大小线程池，当消费者排在被阻塞的生产者后面时必然死锁。

#### 绝对无死锁设计

1. **线程池生命周期：** `run_worker_loop_with_budget` 在启动请求调度线程前通过 `acquire_global_pool(total_budget.saturating_sub(1))` 获取带引用计数的 `GlobalPoolGuard`，并在关机阶段等待全部调度线程 `join()` 完成后释放，优雅关闭并 `join()` 全部后台池线程。默认预算下（`total_budget <= 16`、`pool_threads <= 8`），常驻 worker 模式全进程线程数硬上界为 `1 (stdin reader) + pool_threads (<= 8) + (total_budget - 1) (<= 15) <= 24`；显式指定 `--threads N` 覆盖时总线程数按 `1 + min(N, 32) + (min(N, 32) - 1) <= 64` 有界缩放（TS 客户端仅在显式配置时才传 `--threads`）。one-shot CLI 模式不启动全局常驻池，自动退回轻量级 scoped 线程组并显式 `join` 全部 `ScopedJoinHandle`。
2. **Caller-Helps 执行模型（`parallel_workers`）：**
   - 每次并行调用构造一个共享 `BatchSlot` 并向 `pool.queue` 放出最多 `(max_workers - 1).min(pool.worker_count)` 个 helper 槽位。
   - 调用方线程自身始终作为 worker 0 原地执行 `f()`。
   - 空闲池线程按严格偏序锁 `pool.state -> batch.state` 领取槽位（在 `closed == false` 条件下递增 `active_helpers`），并在 `panic::catch_unwind` 保护下执行 `f()`。
   - 调用方完成 `f()`（或栈展开）时，`BatchGuard::drop` 置 `closed = true`、清零 `remaining_slots`，并在 `batch.done_cv` 上阻塞等待 `active_helpers == 0` 后才允许栈上闭包与借用引用析构。
   - 由于每个并行任务都采用工作共享拉取循环（原子递增索引或共享工作队列），即使线程池 100% 饱和（包括嵌套并行），调用方单线程也总能独自推进完整个批次，零阻塞、零死锁。
3. **管线阶段的 Bounded Wave（有界波次）改造：**
   - `verify_prefix.rs`（Mode B）、`prune.rs`（含 `--emit-hash` 与无哈希流式路径）及 `turn_projection.rs` 全部消除 `mpsc::sync_channel` 互等管线，改为每波最多 `worker_count` 块（总原始内存受 `<= 8 MiB` 上限约束）的有界波次。
   - 每波仅做一次 `pread` 读入快照（保持 linear SHA-256 与分块哈希之间的零 TOCTOU 一致性），通过 `parallel_workers` 并行推进线性哈希与各块处理，波次结束后按严格顺序消费输出与错误（完全保持 `LineTooLarge` 与 fail-closed 回退优先级）。
4. **取消及时响应：**
   - `search.rs` 和 `search_text.rs` 将无限期 `Condvar::wait` 改为 `wait_timeout(20ms)`，确保外部 worker 取消帧能在毫秒级唤醒所有等待线程且不额外耗费 CPU。

### 2. 扩展常驻 Worker 协议（`src/worker.rs`）

`WORKER_CAPABILITIES` 从 7 个扩展到 14 个 op：

| Operation                | 流式传输                | Stdin 载荷                             | 特殊契约语义                                                                                                                                                                                                                        |
| ------------------------ | ----------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dir-fingerprint`        | 可选 / 自动分片         | 无                                     | 默认 `--max-files = 50_000`；NDJSON header + 元组行                                                                                                                                                                                 |
| `prune-transcript`       | 是                      | 可选 `--initial-state-stdin` 单行 JSON | 支持 `--compact-turn-projection`、`--collapse-turn-projection`、`--emit-hash`、`--chunk-only`；`PruneError::LineTooLarge(n)` 映射为 `code: "line_too_large"`、`exitCode: 3`、`message: {"code":"line_too_large","measuredBytes":n}` |
| `select-restore`         | 缓冲 / 超阈值自动分片   | 无                                     | 直接复用 `parse_select_restore_args`；支持协同 `cancel`                                                                                                                                                                             |
| `select-transcript-page` | 缓冲 / 超阈值自动分片   | 无                                     | 直接复用 `parse_select_transcript_page_args`；支持协同 `cancel`                                                                                                                                                                     |
| `summarize-usage`        | 是                      | `--files-stdin` 或 `--manifest-stdin`  | 全部 19 处 `std::process::exit(2)` 参数/manifest 校验改为返回 `UsageScanError::Usage(String)`，非法请求返回 `exitCode: 2` 且绝不杀掉常驻 worker 进程                                                                                |
| `search-sessions`        | 是（逐命中/进度 flush） | `--query-stdin`                        | 泛型化 `SearchOutState<W>`；命中达 `maxResults` 时协同 `cancel` 早停                                                                                                                                                                |
| `search-sessions-text`   | 是（逐命中/进度 flush） | `--query-stdin`                        | 校验 `--text-cache-dir`；透传 `--max-raw-files`                                                                                                                                                                                     |

### 3. TypeScript 侧接入与体积棘轮约束（`packages/core/src/services/`）

为避免复制数百行久经验证的帧解析、归属校验与超时看门狗逻辑，同时严格守住 TS 行数棘轮（`session-transcript-native-select.ts` 余量仅 7 行），新增独立适配模块 `session-scanner-worker-ops.ts`：

- `session-scanner-worker.ts` 导出 `startSessionScannerWorkerStream`：等待 worker 就绪后，在**同一同步执行轮次（零中间 `await`）**内完成 capability、孤立代理项、并发余量、进程存活与帧大小检查，并原子占位 `inFlight`、写入请求帧（若同步写管道失败则立即回滚并返回 `{ kind: 'fallback' }`）。这彻底消除了预检与提交之间的 TOCTOU 竞态窗口，确保并发打满或能力缺失时 `tryOpenWorkerBackedChild` 确定性返回 `undefined` 无缝回退 one-shot `spawn()`。
- `tryOpenWorkerBackedChild` 提供极简类 `ChildProcess` 适配器（基于 `PassThrough` `stdout`/`stderr`，严格在流排空后才派发 `'close'`；并在调用方提前 `kill()` 如 `search` 触发 `maxResults` 早停时调用 `stdout.resume()` 防止 `PassThrough` 背压卡住 `'end' -> 'close'` 链）。
- `tryRunNativeSelectViaWorker` 处理 `select-restore` 与 `select-transcript-page` 的单帧 JSON 响应。
- 业务文件极简接线：
  - `session-scanner.ts`：`runSessionScanner` 白名单加入 `'dir-fingerprint'`（+1 行），`forEachPrunedTranscriptLine` 接入 `tryOpenWorkerBackedChild`。
  - `session-transcript-native-select.ts`：`spawnSelector` 在 `spawnImpl === spawn` 时委派给 `tryRunNativeSelectViaWorker`。
  - `usage-scanner.ts`：`summarizeUsageTranscriptsWithRust` 与 `discoverAndSummarizeUsageWithRust` 接入 `tryOpenWorkerBackedChild`。
  - `session-search-scanner.ts`：前台 `search-sessions` 与 `search-sessions-text` 接入 `tryOpenWorkerBackedChild`。
- 当测试注入自定义 `spawnImpl` / `execFileImpl` 时自动跳过 worker，100% 兼容所有既有单测 mock。

## 约束、风险与缓解

- **跨平台编译面：** `Verify Session Scan helper` 车道会对 `x86_64-pc-windows-msvc` 执行 `not(unix)` 交叉检查。已对全部 5 个 Rust 目标（`x86_64-unknown-linux-gnu`、`aarch64-unknown-linux-gnu`、`aarch64-apple-darwin`、`riscv64gc-unknown-linux-musl`、`x86_64-pc-windows-msvc`）通过 `RUSTFLAGS="-D warnings" cargo check --offline`。
- **单尾部 `#[cfg(test)]` 摘要约束：** `scripts/build_session_scan.mjs` 按每个 `.rs` 文件尾部唯一 `#[cfg(test)] mod tests` 之前的生产前缀计算摘要；所有测试专用包装函数均放在各自 `mod tests` 内部。
- **预编译二进制同步约束：** 全部 4 个发布目标均已精确嵌入合并后源码摘要 `f80e3294dabfdaffb476aaeed6f53abef1aa8b885619c8557e527dd553eb1d0e`（`x64-linux` 与 `riscv64-linux` 本机重编；`arm64-linux` ELF `EM_AARCH64` 与 `arm64-darwin` Mach-O `arm64` 从 `Verify Session Scan helper` run `49271673657` 产物同步并完成文件头与摘要校验）。旧二进制凭借能力协商无缝回退 one-shot，不破坏功能。
- **diff 级 TS 体积门：** 上游 #20461 已用 PR diff 级门禁取代静态行数清单，本地检查改为 `node scripts/ts-file-size-ratchet.mjs --base <main-sha> --head HEAD`，不再跑全仓棘轮。

## 合并上游后的冲突解决（main `d1bed1733ba5`）

本次合并 `main` 带入三处与本设计同机制的改动：

- **#20224 把用量分区的 spawn seam 改为可注入。** `scan_usage_file_mt_unix` 现在委派给 `scan_usage_file_mt_unix_with`，其装箱 seam 的存在目的是让 refusal 用例能令第三次 spawn 失败。因此常驻池的选择**上移到外层 wrapper**：`scan_usage_file_mt_unix` 在共享池激活时派发到 `scan_usage_file_mt_unix_pooled`，否则以默认 `spawn_scoped` 调用 seam。seam 函数体、其「归还槽位前先 join」循环，以及上游两条见证（`partially_refused_partition_pool_requests_sequential_rescan`、`padded_usage_session_guard_removes_fixture_even_on_panic`）均逐字保留。把池判定放在 seam 之外，使 refusal 见证不再依赖环境中的全局池状态——这同时消除了一处跨用例竞态，因为 Rust 测试共用同一进程。分区边界探测与分区合并抽出为 `usage_partition_boundaries` 与 `finish_usage_partitions`，由两条执行路径共享，避免切分点与 fail-closed 合并逻辑漂移。
- **#20310 让各扫描流共享同一台 NDJSON 帧机器。** `usage-scanner.ts` 两侧新增都保留：worker 子进程适配与其 stdin 载荷，以及上游的 `parseUsageFileFrame` / `createSessionScanNdjsonMachine` 消费。
- **#20287 加固了 native-select 的 stdout 信任边界。** `validateSelectRestoreOk`、`validateSelectPageOk` 与 `segmentsWithinBounds` 位于消费 `spawnSelector` 结果的调用方，因此本 PR 新增的 worker 路径同样经过这些边界校验，而非绕过它们。

两枚本机可编的预编译件已按合并后源码重编，`scripts/tests/session-scan-build.test.js` 仍钉住 22 项 crate 文件清单。

## 验证与实测数据

以下结果均在合并后的树上**重新实测**（main `d1bed1733ba5`），未沿用合并前 head 的数字。

### 自动化测试与见证

- **Rust 单元测试（`RUSTFLAGS="-D warnings" cargo test --offline`）：** `158/158` 全绿——含本设计的 `thread_pool::tests`（固定 OS 线程复用、满载嵌套并行零死锁、helper panic 传播与恢复、全局引用计数守卫）与 `worker::tests`（7 个新 op 与 one-shot 逐字节 parity、`line_too_large` exitCode 3、`summarize-usage` 坏 stdin 返回 exitCode 2 且不杀 worker），以及上游 #20224 新增的两条分区见证。
- **5 目标交叉 `cargo check`（`-D warnings`）：** 5/5 全部零警告通过（`x86_64-unknown-linux-gnu`、`aarch64-unknown-linux-gnu`、`aarch64-apple-darwin`、`riscv64gc-unknown-linux-musl`、`x86_64-pc-windows-msvc`）。
- **Core TS 单元测试：** 16 个受影响套件 `338/338` 全绿，含 `session-scanner-worker-ops.test.ts` 的 `7/7`（带 Linux `/proc/<pid>/task` 线程复用实证与 `maxInFlight: 1` 原子占位竞态回归测试），以及上游 #20310 / #20287 / #20224 改动过的 `session-scan-ndjson`、`session-transcript-native-select-guards`、`usage-scanner-fallback-chunks`、`usage-scanner.discovery-keys`、`pr-command-scanner`、`session-artifact-scanner` 等套件。
- **构建、类型、格式、lint 与脚本守卫：** 全仓 `npm run build` 与 `npm run typecheck` 均 exit 0；全部改动文件 Prettier 与 ESLint 全清；`scripts/tests/session-scan-{build,prebuilt-targets,split-audit}.test.js`（`21/21`）与 `ts-file-size-ratchet`（`10/10`）全部通过，确认全部 4 枚预编译件精确嵌入源码摘要 `f80e3294dabf...`。
- **变异见证（`4/4 KILLED`，在合并前 head 实测）：**
  - `M1`（从 Rust `WORKER_CAPABILITIES` 移除 `"dir-fingerprint"` 并重编二进制）：**KILLED**
  - `M2`（在 Rust `thread_pool.rs` 绕过 `current_global_pool()` 退回每请求 `thread::scope` 并重编）：**KILLED**（观测到 `108` 个唯一 TID vs 恒定 `24`）
  - `M3`（在 TS 禁用 `tryRunNativeSelectViaWorker`）：**KILLED**（`completedRequests` 从 `>= 9` 降至 `8`）
  - `M4`（在 TS 移除早停 `PassThrough.resume()` 排空）：**KILLED**（`kill()` 后等待 `'close'` 超时）

### 真实交错 A/B 性能实测（5 轮交替：`B-A, A-B, B-A, A-B, B-A`）

在完全隔离的 `mkdtemp` `HOME` 中执行（全程未触碰本机 4170 常驻 daemon），基于 200 会话真实格式语料（`9.51 MiB`，含 4 个 `1.59 MiB` 多轮大转录），对照基线 `d5c5d3df4627` 二进制（`4572835a158e...`）与合并树 `x64-linux` 二进制（`f80e3294dabf...`），每轮 106 次混合逻辑请求：

| 指标                                       | 改前（`d5c5d3df4627`）         | 改后（合并树）                                                | 变化                 |
| ------------------------------------------ | ------------------------------ | ------------------------------------------------------------- | -------------------- |
| Worker 纳管能力数                          | 7 ops                          | 14 ops                                                        | +7 个高频 op         |
| 每轮短命 OS 子进程 spawn 数（106 ops）     | 66                             | **0**                                                         | **-100%**            |
| `dir-fingerprint` x30 中位耗时             | 137.7 ms                       | **35.5 ms**                                                   | **-74.2% (3.87x)**   |
| `search-sessions` x10 中位耗时             | 73.6 ms                        | **36.3 ms**                                                   | **-50.7% (2.03x)**   |
| `summarize-usage` x6 中位耗时              | 176.2 ms                       | **143.2 ms**                                                  | **-18.7% (1.23x)**   |
| `select-restore` x12 中位耗时              | 569.0 ms                       | **502.6 ms**                                                  | **-11.7% (1.13x)**   |
| `collapse-turn-projection` x8 中位耗时     | 172.9 ms                       | **159.6 ms**                                                  | **-7.7% (1.08x)**    |
| `verify-prefix` x40（4 线程）中位耗时      | 179.8 ms                       | 228.9 ms                                                      | +27.3%（0 线程生灭） |
| 106 次混合请求总中位耗时                   | 1,352.9 ms                     | **1,119.0 ms**                                                | **-17.3%**           |
| 唯一 OS TID 数（40x `verify-prefix`）      | 89（9 存活 + **80 临时生灭**） | **24**（24 固定池 + **0 临时生灭**）                          | **-100% 线程生灭**   |
| 已销毁线程 CPU 占比（40x `verify-prefix`） | **100.0%**（26/26 ticks）      | **2.9%**（1/33 ticks `/proc` 非原子读取偏差；**0 线程退出**） | **根除死线程风暴**   |

_测量口径限制声明：_ 墙钟耗时受宿主机核数（32 vCPU Linux x64）、宿主负载、本地 NVMe/页缓存热度与语料规模影响。本轮 `verify-prefix` 墙钟上升（合并前那轮为 +6.7%），而其线程生灭仍为零；该回退按实测如实报告、不做平滑，线程池的结构性结论落在 spawn 数与 TID 数而非这个墙钟数字上。消除短命子进程 spawn（`66 -> 0`）与消除临时 OS 线程反复建毁（`+80 -> +0` TID）为不依赖规模的确定性结构收益。

## 验收标准与跟进项

- [x] 全部 7 个缺失高频 op 纳入 `WORKER_CAPABILITIES` 并接入常驻 worker，保持与旧二进制及 one-shot / JS 回退的完整兼容。
- [x] 有界常驻共享线程池 `ScanThreadPool` 覆盖全 crate 并行扫描路径，高并发与嵌套并行零死锁、零临时 OS 线程生灭。
- [x] 已合并 `main` `d1bed1733ba5`，完整保留上游 #20224 的可注入 seam 与两条见证、#20310 的 NDJSON 帧机器、#20287 的 stdout 边界校验。
- [x] 合并树上：Rust `158/158`、5 平台 `-D warnings` 交叉检查、Core TS `338/338`、脚本守卫 `31/31`、全量构建、typecheck、格式与 lint 全部通过。
- [x] 已从 `Verify Session Scan helper` run `49271673657` 同步并核验 `arm64-linux`（ELF `EM_AARCH64`，1,708,960 bytes）与 `arm64-darwin`（Mach-O `arm64`，1,675,136 bytes）预编译件，均精确嵌入源码摘要 `f80e3294dabf...`。
- [x] 已通过 `startSessionScannerWorkerStream` 在单同步轮次内原子占位 `inFlight` 并写入帧闭合 `tryOpenWorkerBackedChild` 晚回退竞态，并补充确定性 `maxInFlight: 1` 回归用例。
- [ ] 在空闲宿主上复测 `verify-prefix` 墙钟；若回退仍在，单独剖析该 op 的线程池交接开销。
