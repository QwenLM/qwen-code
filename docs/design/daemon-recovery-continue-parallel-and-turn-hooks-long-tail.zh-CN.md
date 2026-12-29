# Daemon 重启恢复继续并发化与 Turn Hooks 长尾治理

[English](daemon-recovery-continue-parallel-and-turn-hooks-long-tail.md) | [简体中文](daemon-recovery-continue-parallel-and-turn-hooks-long-tail.zh-CN.md)

状态：已实现（0.30.0 Daemon 性能优化切片 C）
日期：2026-12-14

## 问题背景

0.30.0 线上 7.24 小时运行实测暴露出两处高影响的长尾性能瓶颈：

1. **`POST /sessions/recovery/continue` 串行恢复耗时高达 `77,561 ms`（另一次批量恢复耗时 `50,402 ms`）**：
   - 一次恢复 6 个中断会话采用严格串行的 `for ... await` 循环（`16.2s` + `13.8s` + `11.0s` + `7.6s` + `11.0s` + `17.9s`），各会话冷加载耗时完全累加。
   - 其中两个会话（`167e59e1`、`63b7ca0a`）因永久性 `-32011`（`transcript_too_large`）失败。用户后续反复点击继续恢复时，系统每次都重新触发冷加载并重扫未变更的超限文件，持续产生数秒级失败耗时与重复错误日志。
2. **`GET /workspaces/:workspace/session/:id/turns/:promptId/hooks` 长尾达 p95 `14,623 ms` / max `18,354 ms`（20 次调用总耗时 `44.8s`）**：
   - `resolveCompactTurnProjectionSnapshot` 缺少在途 single-flight 去重：当同一冷会话或刚追加新记录的大会话并发收到多个 turn hooks 请求（如 Web Shell 首屏同时挂载多个 `<HookStatisticsEntry>`）时，请求在同一快照上竞争重复读盘、重复扫描 fail-closed 标记、重复拉起 Rust 扫描器，并打满进程全局 2 槽位的 `transcriptBuildSemaphore`。
   - 当首个回退请求仍在执行冷 `getCachedIndex` 构建时，错峰到达的后续请求会再次获取 `transcriptBuildSemaphore` 并重跑完整的冷预检（`coldTailSupportsCompact` + `coldSnapshotHasFailClosedMarker` / 原生扫描），随后才汇合到 `getCachedIndex`。
   - `coldSnapshotHasFailClosedMarker` 每处理 1 MiB 分块都会重新分配 1 MiB 缓冲区并执行 `Buffer.concat`（扫描 900 MiB 文件产生约 `1.8 GiB` 临时缓冲区抖动）。

## 目标

1. 将多会话 `POST /sessions/recovery/continue` 改为有界并发执行，严格保持响应结果顺序确定性、单会话错误隔离、同会话串行化及 HTTP 断连取消传播。
2. 对永久性不可直接加载的超限/结构性 transcript 错误（`-32011` / `-32012`）按文件指纹 `(sessionId, dev, ino, size, mtimeMs)` 建立短路熔断缓存；一旦文件发生瘦身/改写/替换（例如 PR #20463 压缩后），自动失效并重新允许恢复。
3. 消除 `GET .../turns/:promptId/hooks`（及 `GET .../turns`）上的重复扫描与信号量队头阻塞，使并发请求与持久化命中稳定落在毫秒级而非 14–18 秒。
4. 严格保持与并行 PR 和文件体积棘轮的正交边界：不修改 `session-transcript-reader.ts`、`sessionService.ts`、`session-list*`、`session-catalog.ts`、`packages/core/vendor/session-scan/`、`acpAgent.ts`、`autofix-pr-watches.ts`、`workspace-git.ts` 与 `packages/web-shell/`。

## 范围与非目标

- **范围内**：
  - `packages/cli/src/serve/routes/session-restart-recovery-continue.ts`（新增）：有界并发批处理执行器、永久性 transcript 失败分类器与基于文件指纹的熔断缓存。
  - `packages/cli/src/serve/routes/session.ts`：将 `POST /sessions/recovery/continue` 接入外提的批处理执行器、断连 `AbortController` 与进程级永久失败缓存（行数净增 ≤ 0）。
  - `packages/core/src/services/session-transcript-turn-projection-flight.ts`（新增）：带等待者引用计数的 `SharedAbortableTask` single-flight 注册表与有界精确快照回退备忘录。
  - `packages/core/src/services/session-transcript-turn-projection.ts`：接入 single-flight 去重、精确快照回退备忘录与零分配复用缓冲区的 `coldSnapshotHasFailClosedMarker`。
- **范围外**：
  - Transcript 压缩 / `/compact` / 413 读侧自愈（由 PR #20463 负责）。
  - `DaemonRestartRecoveryContinueResult` 协议字段变更或 Web Shell UI 改造。
  - Rust 扫描器二进制变更。

## 方案设计

### 1. `POST /sessions/recovery/continue` 有界并发与指纹短路熔断

#### 有界并发（`RESTART_RECOVERY_CONTINUE_CONCURRENCY = 3`）

- 将串行 `for ... await` 循环替换为基于既有 `runWithConcurrency(..., 3, ..., { signal })` 的 `runRestartRecoveryContinueBatch`。
- 预分配 `results[index]`，保证无论各会话实际完成顺序如何，响应数组顺序始终与 `req.body.sessions` 严格一致。
- 对同一批次中出现相同规范化 `sessionId.toLowerCase()` 的重复条目按输入顺序链式串行，避免同一会话在批内并发竞态触发人为的 `restore_in_progress` 冲突。
- 参照同文件 `POST /sessions/recovery` 的成熟模式，将请求级 `AbortController` 绑定到 `req.once('aborted')` 与 `res.once('close')`（仅在 `!res.writableEnded` 时触发），并将 `signal` 传播给 `runWithConcurrency`、`inspectRestartRecoverySession` 以及 `restoreSessionCore` 的 `isCancelled` 回调，确保客户端断开后立即停止派发后续会话并取消在途恢复。

#### 永久性 `-32011` / 结构性错误短路

- 通过 `isPermanentRecoveryTranscriptFailure(error, { boundedPageExhausted })` 严格界定可缓存的永久失败：
  - **可缓存（对未变更文件永久成立）**：
    - JSON-RPC `-32011` 且 `data.errorKind === 'transcript_too_large'`、`data.dimension !== 'replay'`、`data.retryable !== true`（如超过 1 GiB 快照上限或非瞬态索引上限）。
    - JSON-RPC `-32012` 且 `data.errorKind === 'transcript_page_too_large'`、`data.retryable !== true`，且满足 `data.reason === undefined`（单行超限）或 `boundedPageExhausted === true`（分页重试同样失败）。
    - 进程内 `SessionTranscriptTooLargeError`（`retryable !== true` 且 `dimension !== 'replay'`）或 `SessionTranscriptPageTooLargeError`。
  - **绝不缓存**：
    - 任意 `data.retryable === true` 的错误（瞬态堆内存压力）。
    - 尚未耗尽分页重试的 replay 超限（`dimension === 'replay'` 或未分页的 `reason: 'bytes' | 'updates'`）。
    - 非 transcript 结构超限类错误（`session_not_found`、`RestoreInProgressError`、`DaemonDrainingError`、`SessionArchivingError`、通用 `Error` 等）。
- 文件指纹绑定（`RecoveryTranscriptFingerprint`）：
  - 在冷会话（`!loaded`）调用 `restoreSessionCore` 前，对 `<activeChatsDir>/<sessionId>.jsonl` 执行 `lstat`。若文件不存在或非普通文件（例如符号链接），按 fail-open 处理并删除过期缓存。
  - 缓存键：`${filePath}\0${sessionId}`，保存 `{ dev, ino, size, mtimeMs, code, errorKind }`，采用绑定到 `registerSessionRoutes` 实例的有界 LRU（`maxEntries = 256`）。
  - **防并发压缩投毒**：永久失败只记录在调用 `restoreSessionCore` **之前**采样的预检指纹下。若文件在恢复失败过程中被并发压缩替换，下一次请求读到新的 `(ino, size, mtimeMs)` 会立即失效旧记录，不会误伤已压缩文件。
  - **自动失效**：`dev`、`ino`、`size`、`mtimeMs` 任意一项变化（例如 PR #20463 压缩或覆盖写）、文件被删除或恢复成功时立即清除缓存。
  - **兼容性**：首次尝试始终放行进入 `restoreSessionCore`（不在首次尝试前预判拒绝 `> 1 GiB`），以完整兼容 PR #20463 的读侧自动压缩；命中短路时返回与原协议完全一致的 `{ workspace, sessionId, status: 'error', code: 'continue_failed' }`，并输出 `info` 日志而非重复刷 `error` 日志。

### 2. `GET .../turns/:promptId/hooks` 长尾消除

#### 带等待者引用计数的 Single-Flight（`inFlightTurnProjections`）

- 在 `resolveCompactTurnProjectionSnapshot` 的同步 `memory_hit` 检查之后，使用以 `(filePath, dev, ino, snapshotSize, lastUpdated, runtimeBaseDir, allowPersistedIndexCache, isFrozen ? 'F' : 'L')` 为键的 `SharedAbortableTask` 包裹全流程。
- 同一快照上的并发请求共享一次 `transcriptBuildSemaphore` 许可、一次磁盘探测 / 正文解码、一次前缀校验 / 冷预检 / Rust 原生扫描、一次持久化发布以及一次回退判定。
- 持久化磁盘缓存正文解码仍保持在 `acquireBuildPermit` 内部执行（严格遵守 `session-transcript-reader.test.ts` 钉死的堆预算与信号量并发约束），同时通过外层 single-flight 消除 N 路同会话并发请求造成的重复排队、重复解码和重复全文件扫描。
- 单个调用方取消仅摘除其自身等待者；仅当所有等待者均取消时才中止底层任务（向原生扫描器发送 `SIGTERM`）。
- 调用方专属的 `verifyFrozenMatch(projection)` 在共享结果返回后逐调用方执行，确保某个冻结请求携带过期 `expectedLeafUuid` 时仅该请求 fail-closed，不影响兄弟请求。

#### 有界精确快照回退备忘录

- 当 single-flight 任务在执行磁盘/增量/冷构建检查后确定性回退（返回 `undefined`）时，对该精确快照键（附带运行期阈值、开关与 helper 可用状态）记录 `60s` TTL、最大 128 项的 LRU 回退备忘录。
- 在 `getCachedIndex` 仍在构建期间错峰到达的后续请求直接命中备忘录，跳过重复标记扫描/原生扫描并立即汇合到 `getCachedIndex` 的 single-flight 任务。
- 一旦 `getCachedIndex` 构建完毕并调用 `putCachedTurnProjection`，立即清除该快照对应的回退备忘录；`clearTurnProjectionCache` 同时清空在途与回退状态。

#### 零分配复用缓冲区的 `coldSnapshotHasFailClosedMarker`

- 用单个大小上限为 `Math.min(snapshotSize, 4 MiB) + COLD_MARKER_MAX_OVERLAP` 的复用缓冲区替换逐块 `fillSnapshotWindow` + `Buffer.concat`，在支持合法短读（FUSE/网络盘）的循环中直接读入 `buf` 的 `overlapLen` 偏移位置，块间仅拷贝末尾 17 字节重叠区。在完全保留短读安全与 0-spawn rewind/fork 预检契约的前提下，将 900 MiB 扫描的临时内存分配从约 `1.8 GiB` 降至单块 4 MiB。

## 设计决策与权衡

- **为何选择 `concurrency = 3` 而非无界 `Promise.all`？** 单批次最多 10 个会话，无界并发容易引发 ACP 子进程堆峰值与磁盘抖动；`concurrency = 3` 在 6 会话场景即可带来约 2.5–3× 墙钟加速且资源占用平稳可控。
- **为何短路命中保持 `code: 'continue_failed'`？** 现有 REST/SDK 契约（`DaemonRestartRecoveryContinueResult`）与 Web Shell 消费方按 `status: 'error', code: 'continue_failed'` 判定，保持协议一致可避免跨界改动 `packages/web-shell/`。
- **为何不在首次尝试前预判拒绝 `size > 1 GiB`？** PR #20463 在会话加载阶段引入读侧自动压缩，放行首次尝试可让自动压缩自愈；仅当首次加载确实返回永久性超限错误时才熔断后续重复点击。
- **为何不修改 `session-transcript-reader.ts`？** 该文件既是 PR #20463 热区又贴近 TS 棘轮上限（`7336/7368`）。将 single-flight、回退备忘录和缓冲区复用落在 `session-transcript-turn-projection*`，实现零冲突正交。
- **为何保留持久化投影解码在 `acquireBuildPermit` 之内？** `session-transcript-reader.test.ts` 显式约束磁盘缓存正文解码必须与活跃索引构建共享 `transcriptBuildSemaphore` 以控制峰值堆内存；通过外层 single-flight 将并发调用方合并为单次许可与单次解码，可在不削弱内存安全边界的前提下消除重复排队与重复扫描。

## 风险与缓解

- **风险：误将瞬态错误当作永久错误缓存。** 缓解：采用严格白名单（仅 `-32011` 非 replay `transcript_too_large` 与 `-32012` 不可恢复 `transcript_page_too_large`），显式排除 `retryable === true`，且 `lstat` 失败或非普通文件一律 fail-open。
- **风险：过期回退备忘录遮蔽新写入的缓存。** 缓解：按精确 `(filePath, dev, ino, snapshotSize, lastUpdated)` 与运行期阈值/开关组合键控，在 `putCachedTurnProjection` / `clearTurnProjectionCache` 时立即失效，且 TTL 上限 60s。

## 验证计划与验收标准

1. 单元测试：
   - `session-restart-recovery-continue.parallel-circuit.test.ts`：覆盖有界并发（`<= 3`）、结果顺序确定性、部分失败隔离、批内重复 `sessionId` 串行化、客户端断连取消传播、`-32011` / `-32012` 同指纹短路、`retryable: true` / `dimension: 'replay'` / `session_not_found` 不缓存、预检指纹防并发压缩投毒、以及文件大小/mtime/inode 变更自动失效重放。
   - `session-transcript-turn-projection.flight-and-fast-path.test.ts`：覆盖并发 single-flight 去重（N 路并发只扫一次/只占一次许可，含持久化磁盘命中场景）、单等待者取消不影响兄弟 vs 全等待者取消传播中止、冻结调用方独立 `expectedLeafUuid` 校验、错峰回退备忘录与 `putCachedTurnProjection` 自动失效、以及 4 MiB 边界跨块分裂标记检出。
   - 既有 `session-restart-recovery-continue.test.ts`、`session-transcript-turn-projection*.test.ts`、`session-hook-history.test.ts` 与 `session-transcript-reader.test.ts` 全绿。
2. 真实隔离 `qwen serve` A/B 实测（交错运行顺序，基线 `d5c5d3df4627` vs 优化后）：
   - 测量 6 会话 `POST /sessions/recovery/continue` 首轮与次轮耗时（含永久 `-32011` 超限会话及瘦身后恢复）。
   - 测量大转录并发与错峰场景下 `GET /workspaces/:workspace/session/:id/turns/:promptId/hooks` 耗时（冷线性与冷回退）。
   - 执行变异见证，验证撤回并发上限、短路、失效、single-flight 或回退备忘录时测试能够准确击杀。
3. 仓库门禁：`npm run build`、`npm run typecheck`、`scripts/tests/ts-file-size-ratchet.test.js`、`eslint` 与 Prettier 全量通过。
