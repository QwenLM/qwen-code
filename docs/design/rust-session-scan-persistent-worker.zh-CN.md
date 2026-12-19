# 常驻 Rust `qwen-session-scan` Worker（Issue #19608 阶段二 a）

[English](rust-session-scan-persistent-worker.md) | [简体中文](rust-session-scan-persistent-worker.zh-CN.md)

- **状态**：已由 `#20147` 合入（squash 提交 `a0f0a2703b9f`，2026-12-13）。`#19608` 阶段二 a：worker 传输层；原生常驻延后。该 PR **评审线程**中的 R1-2（并非本文档记录的条目）——合并手抄的帧校验器——延后由[共享 NDJSON 帧解析器](session-scan-ndjson-frame-parser.zh-CN.md)承接。
- **日期**：2026-12-12（2026-12-13 合入）
- **关联 Issue**：`#19608`（阶段一 Cargo 多模块拆分已由 `#19611` 合入）。**本切片不闭合 `#19608`**：该 issue 中可量化的载荷一半——`prune-transcript` 跨管道送入 V8 的 39.73 MiB TSV、`summarize-usage` 的 38.71 MiB JSON，以及热索引/缓存常驻原生内存——仍未完成；这两个 op 在本文档中属非目标，worker 内常驻见下方演进路线。

## 问题背景

`qwen-session-scan` 目前在单一零依赖、多模块 Rust 二进制（约 1.5–1.6 MiB）中承载了 13 个高频原生子命令：`scan-catalog`、`scan-project-ids`、`prune-transcript`、`verify-prefix`、`search-sessions`、`search-sessions-text`、`build-search-text`、`scan-artifacts`、`scan-prompt-time`、`summarize-usage`、`aggregate-token-ledger`、`scan-pr-commands` 与 `project-export`。

本次改造前，TypeScript 每次调用都要短命 `fork+exec` 一个独立子进程：

1. **单次调用冷启动开销**：每次请求都要付出 4–8 ms 的进程创建、动态链接/分配器初始化与内部线程池拉起开销。
2. **多工作区并发 CPU 过度订阅**：在长驻 `qwen serve` daemon 中，多个工作区并发刷新时会同时拉起 N 个独立 helper 进程，每个进程内部再开最多 `default_threads()` 条工作线程，互相争抢同一批 CPU 核心。
3. **缺少跨调用原生内存边界**：短命进程无法在调用间保留热原生状态，只能反复经管道序列化传输大 JSON，加剧 V8 GC 压力（线上 4170 daemon 实测：`V8Worker` 4.5 小时累计 `958s` CPU，`heapUsed` 峰值 `1.20 GiB`）。

## 目标与范围边界

### 目标

- 在 `qwen-session-scan` 中新增 `worker` 子命令，经由 stdin/stdout 提供精简、可并发多路复用的 NDJSON 协议与有界共享线程池。
- 通过最小、零语义变更的 `Write` sink / stdin 切片 / 协作取消标志透传直接复用既有子命令核心函数，不重写任何业务逻辑，保持 one-shot 输出：确定性 op 逐字节一致，多目标流式 op 逐记录一致（见下方「输出 parity 范围」）。
- 提供按 `binaryPath` 懒启动的 TypeScript 常驻客户端（`packages/core/src/services/session-scanner-worker.ts`），在长驻 daemon（`qwen serve`）中默认开启，具备完整容错、无缝 one-shot 回退、空闲自动回收以及 CLI 零挂起退出保证。
- 为后续将原生索引与缓存下沉到 worker 内存奠定稳定的常驻进程基础设施。

### 非目标与正交边界

- **不修改** `catalog.rs`、`prune.rs`、`usage.rs` 内部扫描、裁剪或用量聚合业务逻辑。
- 阶段二**不**将复杂大流式子命令（`prune-transcript`、`search-sessions`、`search-sessions-text`、`build-search-text`、`summarize-usage`、`project-export`）迁入 worker；它们经由显式能力表继续走既有 one-shot 路径。
- **不触碰** `session-list.ts`、`packages/acp-bridge/` 与 `packages/cli/src/acp-integration/`。
- 本切片**不**在 worker 内部引入持久化缓存状态（详见下方演进路线）。

## 线协议规范

`qwen-session-scan worker [--threads N]` 通过 stdin/stdout 以 UTF-8 NDJSON（每行一条以 `\n` 结尾的 JSON 对象）通信。单条输入请求行上限为 `32 MiB`；超长行返回 `invalid_request` 错误帧并在下一个换行符处干净恢复，不会破坏后续帧边界。

### 1. 启动握手（Worker → Parent）

Worker 启动后立刻发出唯一一条 `ready` 帧：

```json
{
  "id": 0,
  "type": "ready",
  "version": 1,
  "sourceSha256": "<64-hex>",
  "poolThreads": 8,
  "capabilities": [
    "scan-catalog",
    "scan-project-ids",
    "verify-prefix",
    "scan-prompt-time",
    "scan-pr-commands",
    "scan-artifacts",
    "aggregate-token-ledger"
  ]
}
```

若旧版 helper 二进制不识别 `worker`（在发出 `ready` 前以退出码 `2` 退出），TypeScript 客户端会在当前进程生命周期内将该二进制路径标记为不支持 worker，后续调用零开销直走 one-shot，且不会将其标记为 retired。

### 2. 请求帧（Parent → Worker）

- **任务执行**（`id >= 1`，在途请求内唯一）：

```json
{
  "id": 1,
  "op": "scan-catalog",
  "args": ["/path/to/chats", "--max-files", "100"],
  "stdin": "",
  "stream": false
}
```

- `args` 与 one-shot 的 `argv[2..]` 完全一致，保持参数解析与 `main.rs` 语义对齐。
- `stdin` 为依赖标准输入载荷的子命令（`scan-prompt-time`、`scan-pr-commands`、`scan-artifacts`）透传输入文本。
- `stream: true` 指示 `WorkerOutputSink` 在每次子命令 `flush()` 或缓冲达到 `64 KiB` 时增量刷出按 UTF-8 字符边界对齐的 `chunk` 帧。
- **协作取消**：`{"id": 1, "op": "cancel"}` 将对应任务的 `Arc<AtomicBool>` 置为 `true`。仍在队列中的任务跳过执行；运行中的任务在协作检查点或下一次 `WorkerOutputSink::write`/`flush` 时中止。**范围**：三个流式 op（`scan-prompt-time`、`scan-artifacts`、`scan-pr-commands`）在逐文件循环内检查该标志并提前返回；四个请求/响应 op（`scan-catalog`、`scan-project-ids`、`verify-prefix`、`aggregate-token-ledger`）只在启动前检查，并以 `cancelled` 作为终止帧，但其扫描/哈希阶段内部没有检查点，会跑完为止。调用方不会因此被阻塞：`cancelInFlight` 在发送取消帧**之前**就已结算请求 promise，且单请求超时与挂死 worker 的 SIGTERM/SIGKILL 路径为等待兜底。残余影响仅是 worker CPU 与线程预算被占用到该 op 结束。给这四个扫描循环穿入 stop 标志一项延后处理：那会改动本切片刻意不触碰的 catalog/verify/ledger 业务逻辑。
- **健康检查**：`{"id": 0, "op": "ping"}`（任意 `id >= 0`）在读线程中立即回复 `{"id": <id>, "type": "pong"}`，即使工作线程池全忙也能毫秒级确认事件循环存活。
- **优雅退出**：`{"id": 0, "op": "shutdown", "force": false}` 停止接收新任务，排空队列（携带 `force: true` 时立即取消所有在途任务），join 全部工作线程，以 `{"id": 0, "type": "shutdown_ack"}` 作为最后一帧后以退出码 `0` 退出。

### 3. 响应帧（Worker → Parent）

所有 stdout 写入先在线程本地缓冲格式化，再经由单一 `Mutex<W>`（`FrameSink`）原子写出并 `flush()`，确保多线程乱序完成时的帧完整性：

- 紧凑单帧完成（`!stream` 且输出 `<= 256 KiB`）：
  `{"id": 1, "type": "ok", "stdout": "..."}`
- 流式或大输出自动升格（`stream: true` 或输出 `> 256 KiB`）：
  一条或多条 `{"id": 1, "type": "chunk", "data": "..."}` 帧（严格按完整 UTF-8 字符边界切分，绝不截断多字节字符），以 `{"id": 1, "type": "done"}` 收尾。
- 取消终结帧：`{"id": 1, "type": "cancelled"}`
- 错误终结帧：
  `{"id": 1, "type": "error", "code": "usage"|"io"|"unsupported_op"|"invalid_request"|"busy", "exitCode": 1|2, "message": "..."}`

除非 stdout 发生 `BrokenPipe`，每条已受理的 `id >= 1` 任务都会发出**且仅发出一条**终结帧（`ok`、`done`、`cancelled` 或 `error`）。

## 并发多路复用与公平线程预算

1. **有界常驻线程池**：`worker` 启动固定数量 `pool_threads` 条工作线程（默认 `available_parallelism().clamp(2, 8)`，或显式 `--threads N` 限制在 `1..=32`），消费有界任务队列（`MAX_QUEUED_TASKS = 256`）。队列满时立即返回 `{"code": "busy"}`，使调用方直接回退 one-shot 而非无界堆积内存。
2. **共享公平 `ThreadBudget`**：既有子命令内部会通过 `std::thread::scope` 扇出并行线程。为避免 N 个并发请求同时产生 `N × default_threads()` 线程风暴、同时保证单请求空闲时满血并行，运行时维护上限为 `default_threads()`（`available_parallelism().clamp(2, 16)`，或显式 `--threads` 值）的原子 `ThreadBudget`。每个任务通过 RAII 守卫按当前活跃与排队任务数获取公平配额 `min(desired, max(1, total_cap / active_tasks))`：
   - 单请求独立运行时获得全部线程预算（与 one-shot 并行度一致）。
   - 8 路并发突发时各任务公平分摊线程配额，消除饥饿、尾延迟尖刺与 CPU 过度订阅。

## 生命周期、容错与零孤儿进程保证

### TypeScript 客户端（`session-scanner-worker.ts`）

- **按 `binaryPath` 懒启动与单飞握手**：worker 按解析后的 `binaryPath` 索引（上限 16 项）。握手完成前到达的并发请求共享同一启动 Promise，杜绝并发惊群拉起多个进程。
- **Daemon 显式开启与环境开关**：
  - 三类长驻宿主——交互式 CLI、Managed runtime attestation/CSI worker、以及 `qwen serve` daemon——统一通过共享的 `acquireSessionScannerWorkerLifecycle()` helper（`session-scanner-worker-lifecycle.ts`）获取 worker 模式。它对 `acquireSessionScannerWorkerMode()` 做引用计数（同进程多宿主重叠时互不误关），并返回幂等的清理闭包：释放本宿主引用后，一旦 `hasActiveSessionScannerWorkerOwners()` 为假即调用 `shutdownSessionScannerWorkers()`——即使 `QWEN_SESSION_SCAN_WORKER=1` 强制开启（此时受环境变量影响的 `isSessionScannerWorkerEnabled()` 仍会返回 `true`）。CLI 通过 `registerCleanup` 注册该清理（仅交互式、非 Zed 集成），Managed worker 在 `close()` 中执行，daemon 直接把它注册为 `serveAppLifecycle.addAppDrain` 的一步。
  - 显式开启开关：`QWEN_SESSION_SCAN_WORKER=1`。
  - 禁用开关：`QWEN_DISABLE_RUST_SESSION_SCAN=1`、`QWEN_SESSION_SCAN_DISABLE=1`、`QWEN_DISABLE_RUST_SESSION_SCAN_WORKER=1` 或 `QWEN_SESSION_SCAN_WORKER=0`。
  - 保持 `inspectSessionScannerHealth` 健康探针、`admitSessionScan` 冷却梯子与 `retireSessionScannerBinary` 故障分类完全兼容；二进制退休时同步关闭其 worker。
  - 当单测注入 `setSessionScannerExecFileForTesting` / `set*SpawnForTesting` 时自动绕过 worker，确保既有单测零回归。
- **CLI 退出零挂起（`.unref()` / `.ref()` 纪律）**：
  - 有在途请求或正在握手时，对 `child` 与 `stdout` 调用 `.ref()`，保证 Node 事件循环等待结果返回。
  - 当 `inFlight.size === 0` 回到空闲态时，立即将 `child`、`stdin`、`stdout`、`stderr` 与 5 分钟空闲定时器全部 `.unref()`，短命 CLI 脚本完成后毫秒级自然退出，绝不挂起。
  - 显式调用 `shutdown()` 等待子进程退出期间短暂恢复 `child.ref()`，防止无其他活跃句柄的宿主进程因 unsettled top-level `await` 提前退出。
  - `process.on('exit')` 清理钩子仅在存在存活 worker 时挂载，全部退出后立即注销。
- **零孤儿进程保证**：
  - 正常退出时父进程发送 `{"id": 0, "op": "shutdown", "force": true}` 并关闭 `stdin`。
  - 父进程异常崩溃或被 `SIGKILL` 时，操作系统自动关闭子进程 `stdin`（EOF）与 `stdout`（`BrokenPipe`）：未伴随 `shutdown` 帧的意外 `stdin` EOF 会与 `FrameSink` 的 `BrokenPipe` 一同立即触发 `cancel_all()`，中止所有排队与在途任务并快速汇合退出，不白烧 CPU 也不残留孤儿进程。
- **单请求超时、卡死探测、崩溃排空与指数退避**：
  - 每条在途请求配有独立不活动超时定时器（收到 `chunk` 帧即重置）。请求执行超时后立即向调用方返回 `fallback: 'timeout'`、发送 `cancel` 帧，并发起 `ping` 存活探测（`1.5 s` 超时）：收到 `pong` 则继续复用健康 worker；漏回 `pong` 则判定 worker 卡死，执行 `SIGTERM` → `200 ms` → `SIGKILL` 强杀并计入崩溃退避。上层调用方严格区分执行超时 `'timeout'`（直接按超时语义结算，不叠加第二次 30 秒 one-shot 等待）与握手超时 `'handshake_timeout'`（尚未扫描目标，安全落回 one-shot）。
  - 发帧前守卫在客户端提前拦截超长请求（`> 16 MiB`，远低于 Rust 侧 `32 MiB` 行上限，直接回 `'request_too_large'`）与孤立 UTF-16 代理对（Rust 严格 JSON 解析器会拒绝，直接回 `'unsupported'`），避免边缘输入误杀健康 worker；意外的 `id: 0` 协议错误帧与 `chunk` 后接 `ok` 的畸形序列快速判为 `'protocol_error'`；握手前 `exit 126/127` 直接标为永久失败不进入崩溃重试循环。
  - worker 异常退出或破坏协议时，立即将所有在途请求排空为 `fallback`，各调用方透明自动回落 one-shot 完成请求；带 `onResult` 回调的流式调用方仅把尚未交付的 key 回放给 one-shot，杜绝重复回调。
  - 连续崩溃按指数退避（`1 s → 2 s → 4 s → ... → 60 s`），退避窗口内直走 one-shot 不重启 worker，防止崩溃风暴；健康完成请求后立即清零退避计数。

## 零行为漂移集成

阶段二将以下 7 个高频调用点接入常驻 worker：

| 子命令                   | Rust 入口函数                   | TS 调用方                             | 输出模式                |
| ------------------------ | ------------------------------- | ------------------------------------- | ----------------------- |
| `scan-catalog`           | `cmd_scan_catalog_to`           | `scanCatalogWithRust`                 | `> 256 KiB` 自动切分片  |
| `scan-project-ids`       | `cmd_scan_project_ids_to`       | `scanProjectIdsWithRust`              | `> 256 KiB` 自动切分片  |
| `verify-prefix`          | `cmd_verify_prefix_to`          | `verifyTranscriptPrefixWithRust`      | 紧凑 `ok` 帧            |
| `scan-prompt-time`       | `cmd_scan_prompt_time_with_io`  | `scanSessionPromptTimesBatchWithRust` | `stream: true` 流式分片 |
| `scan-pr-commands`       | `cmd_scan_pr_commands_with_io`  | `scanPrCommandsWithRust`              | `stream: true` 流式分片 |
| `scan-artifacts`         | `cmd_scan_artifacts_with_io`    | `scanSessionArtifactsBatchWithRust`   | `stream: true` 流式分片 |
| `aggregate-token-ledger` | `cmd_aggregate_token_ledger_to` | `aggregateTokenUsageMonthWithRust`    | `> 256 KiB` 自动切分片  |

## 输出 parity 范围

在同一语料上对真实 helper 实测：

- **逐字节一致**：`scan-catalog`、`scan-project-ids`、`verify-prefix`、`aggregate-token-ledger`。
- **逐记录一致**：`scan-prompt-time`、`scan-artifacts` 与 `scan-pr-commands` 返回相同记录，但顺序取决于线程完成次序、每次运行都可能不同——**one-shot 自身**连续两次运行同样如此。加 `--threads 1` 后这三个 op 也逐字节一致。该顺序是 one-shot 既有行为，非 worker 引入；调用方按 `key` 取结果（`scan-pr-commands` 按 `idx`），顺序不承载语义。

## 并发上限权衡

`maxInFlight` 默认 64。超出上限的请求返回 `fallback: 'concurrency_limit'` 并由既有 one-shot 路径承接，因此极大突发（实测 200 路并发目录扫描 → 64 条走 worker + 136 次 one-shot 启动）会让超出部分短暂恢复逐次进程创建，每个自带内部线程池。常规 daemon 突发远低于该上限（8 路突发只用 1 个 worker 进程）。上限可经 `SessionScannerWorkerConfig.maxInFlight` 调整，抬高它以队列内存换取更少的溢出启动。

## 演进路线：将原生索引与缓存挂入 Worker 内存

基于本切片建立的常驻进程生命周期、多路复用、取消传播与故障隔离，后续切片可在不改传输层协议的前提下安全地把读侧热状态迁入原生内存：

1. **基于 stat 指纹的目录元数据缓存**：在 worker 内存中按 `(dev, ino, size, mtime, ctime)` 与 sidecar 指纹缓存已解析的 `CatalogEntry`，未变更文件免重开 `.jsonl`，并可直接返回紧凑增量或弱 ETag 响应。
2. **提示词时间与前缀哈希原生缓存**：在原生内存中保留热分块哈希中间态与 prompt-time 叶子状态，追加写刷新仅对增量尾部做哈希，减少大块 hex 哈希数组向 V8 的重复拷贝。
3. **搜索文本与产物增量投影缓存**：在 Rust 堆内维护严格按字节预算封顶的 LRU 投影缓存（独立于 V8 堆），直接削减 daemon 的 `V8Worker` CPU 与 `heapUsed` 峰值。

## 验证与实测基准

### 自动化测试覆盖

- **Rust 单元测试（`cargo test --release --frozen`）**：覆盖协议帧解析、`ready`/`ping`/`shutdown`、非法与超长请求恢复、多字节 UTF-8 跨写入切分安全、`> 256 KiB` 自动分片升级、预取消 sink 终结帧、公平 `ThreadBudget` 借还、意外 EOF 取消，以及单线程夹具下全部 7 个 op 对 one-shot 的逐字节 parity。
- **跨目标类型检查**：`cargo check --target x86_64-pc-windows-msvc`（开启 `-D warnings`）。
- **CI 一致性电池**：`.github/scripts/verify-session-scan-helper-parity.cjs` 验证提交件与重建件在 `worker` 握手、`ping`/`pong`、`scan-catalog` 逐字节输出以及 `shutdown_ack` 上完全一致。
- **TypeScript 真实子进程集成测试（`session-scanner-worker.test.ts`、`session-scanner-worker.adversarial.test.ts`）**：覆盖乱序多路复用、并发上限、`AbortSignal` 取消传播、在途崩溃自动回退 one-shot、连续崩溃指数退避与恢复、卡死 `ping` 探测强杀、旧版 exit-2 与永久 exit-126/127 识别、握手超时回退、超长请求发帧前拦截、`id: 0` 协议错误快速失败、`chunk` 后接 `ok` 畸形帧拒绝、孤立 UTF-16 代理对旁路、prompt-time 与 artifact 两条路径的流式部分崩溃 `onResult` 不重复回放、`handshake_timeout` 确切归类、空闲自动回收与懒重启、父进程 `SIGKILL` 触发 `stdin EOF` 零孤儿退出、5 分钟空闲超时下 CLI `.unref()` 零挂起退出、顶层 `await shutdownSessionScannerWorkers()` 正常结算、禁用环境变量兼容以及全部 7 个 op 的输出 parity（确定性 op 逐字节一致，多目标流式 op 逐记录一致——见「输出 parity 范围」）。

### Daemon 接线与退避归类的覆盖增量

后续一次增量补上两份已提交夹具，闭合沙箱验证轮报告的覆盖缺口，每份都配变异见证：

- **`packages/cli/src/serve/run-qwen-serve.scanner-worker-shutdown.test.ts`**（3 条用例）驱动真实 `runQwenServe` 装配与 `ServeAppLifecycleController` 关闭路径。钉住：启动时恰好获取一次 worker 模式；daemon 关闭时释放模式引用并关停 worker；当**第一个** `addAppDrain` 回调（磁盘空间 dispose / PR watch 停止）抛错时，worker 清理仍然执行；以及仍有其他持有者占用 worker 模式时跳过关停。把两个 drain 合并回一个回调会杀掉抛错用例；去掉 `isSessionScannerWorkerEnabled()` 守卫会杀掉共享持有者用例。生命周期控制器对每个 drain 独立启动并以 `Promise.allSettled` 等待，这正是该拆分所依赖的性质。
- **`session-scanner-worker.adversarial.test.ts`** 新增一条同 tick 兄弟请求夹具，钉住 `run()` 顶部的退避快路径。含 NUL 的二进制路径会让 `spawn()` 同步抛错，于是 `recordCrash()` 设置 `restartBlockedUntil` 时，`ensureReady()` 的启动 promise 仍在同一 tick 内结算。该 tick 内发出的第二个请求必须归类为 `backoff`；若没有外层门，`ensureReady()` 会把在途启动 promise 交给它，从而归类为 `spawn_error`。因此删除外层门会杀掉该夹具。该快路径**不是**冗余防御：只要有启动在途，它对失败原因归类就是承重的，而仅针对静默态的变异观察不到这一点。

### 评审驱动的断言加固

后续一轮评审发现本切片新增的多条断言无法失败，且两份夹具并未触达其声称的表面。逐条改为区分性断言并配变异见证：

- 夹具临时目录统一用 `realpathSync` 规范化，与生产侧注册键（`resolveSessionScanner`）一致，因此软链 `TMPDIR`（macOS `/var`）不再让 `getWorkerStats` 查不到 worker。
- 7 op parity 夹具改写真正的 `session_artifact_event` 记录（原 `artifact_recorded` subtype 两侧扫描器都不识别，该段实为空对空），并在任何比较之前先断言 one-shot 一侧非空且具区分力。
- `scan-pr-commands` 的 worker 覆盖现在**乱序**投递 `skip`/`fallback`/`ok` 帧，逐 key 与 one-shot 对比，并补 exit-2 退休用例。按到达位置取键、或把 `fallback` 折叠成 `skip`，两种变异都被杀。
- 中批崩溃重放覆盖**两种**调用方形态：传 `onResult`（只重放未见 key）与不传（整批重放）。删掉任一 `seenResultKeys` 清除都会杀掉其对应用例。
- 退避用例现在驱动四次崩溃，真正触达 `maxBackoffMs` 上限；另配夹具钉住健康完成会同时清零崩溃连击与退避窗口。取消用例断言日志中的 id 命中了真实在途任务，而非仅断言日志非空。
- Rust：id-0 拒绝按计数断言（两次不同拒绝）且不得存在 id-0 结果帧；意外 EOF 断言每个排队 id 恰有一个终止帧且队尾被取消；新增排队请求 `cancel` 与 `force: true` 关闭两条用例。
- 真实 daemon 突发改打从未列过的工作区，并断言被复用 worker 的 `/proc` CPU tick 增加，因此完全由 session-list 快照承接的突发无法通过。
- CI parity 电池对 rebuilt 一侧同样断言 `pong` 与 `shutdown_ack`，不再只断言 committed 一侧。

`recordCrash` 中的 `stableWindowMs` 宽恕分支作为防御性代码保留：已服务过的生命周期在每次健康完成时都会清零连击，因此该分支只能经由「已服务生命周期之后的瞬时 spawn 失败」到达，现有夹具构造不出。按覆盖残余如实报告，不删除。

本次增量后各套件计数：`cargo test` **126**（合并时 124，加排队 cancel 与 force 关闭两条），core worker 两套 **23**（10 生命周期 + 13 对抗，三连跑各全绿），真实 daemon 集成 **2/2**。

再经 `#20214` 与 `#20210` 两次合并后计数为：`cargo test` **141**，core worker 与受影响扫描器 8 文件 **201**，CLI 生命周期套件 **3/3**，真实 daemon 集成 **2/2**，三组仓内守卫套件 **136**。七个 helper op 对拍新跑 one-shot 仍全逐字节一致，TS 行数棘轮与 diff 级测试体积门禁均通过（6 个受跟踪测试文件，0 红 0 黄）。

### 真实 Daemon 集成验证

`integration-tests/cli/qwen-serve-session-scan-worker.test.ts` 以隔离存储驱动真实 `qwen serve` 进程走 HTTP，并对真实进程树断言：8 路多工作区并发突发期间复用同一 worker、关闭 worker 的对照 daemon 返回逐字段一致的行且零 worker 进程、存活 worker 被 `SIGKILL` 后由 one-shot 承接冷工作区 listing、退避窗口过后以新 pid 懒重启，以及 daemon 优雅退出与被 `SIGKILL` 两条路径均零孤儿 worker。

**实测范围说明**：对已扫描过的工作区重复请求 listing 会由 daemon 的 metadata/快照路径承接，完全不触发原生扫描。该结论由「不杀 worker」的对照臂采样 worker 的 `/proc` CPU 时间确立：追加新转录（甚至 40 个新会话）后 CPU 增量为 0。因此常驻 worker 的收益作用于**冷原生扫描**（工作区首次 listing、真正到达扫描器的目录刷新、提示词时间与前缀校验等），而非每一次 HTTP listing；崩溃恢复也据此针对目录仍为冷态的工作区取证。

### 同机交错 A/B 实测基准

在 Linux x64（`32` 逻辑核，Node.js `v26.12.1`）同机运行 6 轮 `AB / BA` 交错对拍（取各轮中位数），测试语料为预热页缓存后的 `64` 个目录 `.jsonl` 文件（含 `.title.json` sidecar）、`2,183,713` 字节转录文件（`verify-prefix`）及 8 文件批扫（`scan-prompt-time`）。worker 臂将首次懒启动与 `ready` 握手耗时**一并计入**每轮总耗时。

| 场景                                               | 调用数 | 子进程 Spawn（One-shot → Worker） | 总耗时（One-shot → Worker） |    提速 | P50（One-shot → Worker） | P95（One-shot → Worker） |
| -------------------------------------------------- | -----: | :-------------------------------: | :-------------------------: | ------: | :----------------------: | :----------------------: |
| `scan-catalog`（连续 50×，64 文件）                |     50 |        `50 → 1`（`-98%`）         |    `237.8 ms → 128.4 ms`    | `1.85×` |   `4.45 ms → 2.33 ms`    |   `6.61 ms → 3.95 ms`    |
| `verify-prefix`（`chunkRoot`，连续 50×，2.08 MiB） |     50 |        `50 → 1`（`-98%`）         |    `377.1 ms → 230.8 ms`    | `1.63×` |   `7.24 ms → 4.34 ms`    |   `9.16 ms → 5.86 ms`    |
| `scan-prompt-time`（连续 50×，8 文件批扫）         |     50 |        `50 → 1`（`-98%`）         |    `142.1 ms → 34.3 ms`     | `4.14×` |   `2.69 ms → 0.58 ms`    |   `3.59 ms → 1.51 ms`    |
| 8 并发混合扫描（5 波 × 8）                         |     40 |       `40 → 1`（`-97.5%`）        |     `77.6 ms → 62.4 ms`     | `1.24×` |   `7.66 ms → 2.78 ms`    |  `12.56 ms → 12.35 ms`   |

**口径限制声明**：绝对墙钟耗时收益随宿主核数、页缓存状态与单次载荷大小变化；跨硬件完全确定性的收益为消除逐次 `fork+exec` 子进程创建（`50 → 1` / `40 → 1`）以及消除并发请求的内部线程过度订阅。

### Vendored 二进制同步说明

四个 vendored target 均内嵌当前源码生产前缀摘要（`e5b7ef53b735`）。`x64-linux` 与 `riscv64-linux` 本机重编；`arm64-linux` 与 `arm64-darwin` 在本 x64 Linux 宿主无法交叉链接，取自 `Verify Session Scan helper` 车道产物，落盘前逐枚以 `--print-source-sha256` 校验内嵌摘要相符。

摘要由 `1f1e9c305eb9` 变为 `9c11e5124560`，是因为 `#20209`（原生 turn 投影折叠）合入 `main` 并新增 `src/turn_projection.rs`。合并保留双方：`main.rs` 同时声明 `mod turn_projection;` 与 `mod worker;`，模块计数守卫期望 19 个受跟踪文件（17 个模块加 `Cargo.toml`、`Cargo.lock`），`cargo test` 在两套特性上共跑 124 条用例。四个二进制均按合并后的源码重编。

随后变为 `2ae0ee92679b`，是因为 `#20214`（catalog sidecar 位图与目录指纹）新增 `src/dir_fingerprint.rs`，并把 catalog 的扫描+写出主体抽成 `scan_catalog_to_writer(out: &mut W)`。文本自动合并把本切片的 `sink: W` 签名拼到上游函数体上、并让 writer 忽略自己的 `out` 参数，产生 14 个编译错误；解法是上游 writer 逐字保留，本切片 `cmd_scan_catalog_to(sink)` 收敛为「建 BufWriter → 以 `&mut out` 委托 → flush」的薄包装。守卫改为 20 个受跟踪文件（18 个模块），`cargo test` 为 132 条。

现为 `e5b7ef53b735`，因 `#20210`（Rust 冷恢复与 transcript 分页选址）新增 `src/transcript_select.rs`。`main.rs` 同时保留 `worker` argv 分支与 `select-restore` / `select-transcript-page` 分派，usage 串列出全部子命令，守卫期望 **21** 个受跟踪文件（19 个模块加 `Cargo.toml`、`Cargo.lock`），`cargo test` 共 **141** 条。CI parity 电池保留两侧追加块——上游的 select-restore / select-transcript-page 的 1T 对 4T 与 committed 对 rebuilt parity，以及本切片的 worker 会话（对两臂均断言 `pong`/`shutdown_ack`）。
