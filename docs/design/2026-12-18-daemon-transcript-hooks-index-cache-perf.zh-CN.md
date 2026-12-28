# Daemon Turn-Hooks 紧凑投影防击穿、Telemetry 增量缓存与受限索引落盘

[English](2026-12-18-daemon-transcript-hooks-index-cache-perf.md) | [简体中文](2026-12-18-daemon-transcript-hooks-index-cache-perf.zh-CN.md)

状态：已实现并完成本地验证（基线 `812d5fc9092e`，切片提交 `eb56a7e6d96c`，集成 A/B `05ab03514824`）。

## 问题背景

对连续运行 4.9 小时的 `v0.30.6` Daemon 线上剖析发现四处相互放大的转录索引瓶颈：

1. `GET /workspaces/:ws/session/:id/turns/:promptId/hooks` 在 832 MiB 转录上耗时 **8,229ms**（另一大文件耗时 **5,445ms**）。根因在 `session-transcript-telemetry.ts` 的 `readProjectedHookTurn`：只要 `.telemetry.json` 中存在该 turn 的任意 `hook_lifecycle` 记录，就跳过且不写回投影缓存，并仅为了读 `deletedTelemetry` 与 `runtimeUuids` 强行调用 `loadFullIndex()`，彻底击穿 `.v4.proj.json` 紧凑投影。
2. 活跃 `.telemetry.json` 已膨胀至 1.4–3.5 MiB，每次请求都从 0 字节完整 `readline + JSON.parse`，没有任何增量缓存。
3. `configureSessionTranscriptIndexCacheLimits` 仅在 ACP 子进程调用（`16 MiB / 64 MiB`），主 Daemon 进程从未调用，默认按 `64 MiB / 256 MiB` 估算值放飞（实际 V8 堆可达 450–600 MiB；线上主进程 `heapUsed` 达 589–742 MiB，而 31 个活跃会话全部 `eventRing` 仅 30.5 MiB）。
4. `session-transcript-reader.ts` 每次增量更新都在 HTTP 读关键路径同步 `await` 全量覆写 1–11 MiB `.v4.json` 与 `.v4.proj.json`，造成 4.9 小时 **10.5 GiB** 写盘并推高 `/transcript`（P95 401ms）与 `/turn-index`（P95 515ms）延迟。

## 目标与非目标

### 目标

- 让含 sidecar `hook_lifecycle` 记录的 `readProjectedHookTurn` 直接基于 `CompactTurnHookProjection` 完成过滤与缓存，稳态 **0 次调用 `loadFullIndex()`**，且删除/活跃分支过滤语义 100% 等价。
- 为 `.telemetry.json` 增加有界 LRU `(dev, ino, parsedBytes)` 增量解析缓存，具备单文件串行化与半行免疫能力。
- 在主 Daemon 进程按内存预算选取两档预算档位显式封顶 `indexCache` 上限（非随宿主内存连续缩放），且不污染 pre-listen fast-path bundle。
- 将 `.v4.json` / `.v4.proj.json` 落盘改为按文件合并的去抖后台写，同时保持短生命周期 CLI 默认同步语义并在 Daemon 关闭时完整刷盘。

### 非目标

- 不更改 `.jsonl` 转录或 `.telemetry.json` 的落盘记录结构。
- 不弱化删除记录过滤与归档完整性校验。

## 方案设计

### 1. 紧凑投影内置 Telemetry 过滤器（`session-transcript-projection-telemetry-filter.ts`）

- 为 `CompactTurnHookProjection` 新增紧凑可选字段 `telemetryFilter`（磁盘键 `tf`，打包活跃 UUID 集、`deletedTelemetry`、`linearAllPhysicalActive` 与锚点 UUID）。旧版无 `tf` 的 `.v4.proj.json` 自动安全回退 `loadFullIndex()`。
- `hookTurns` 内存缓存键同时纳入转录身份与 sidecar stat 签名，两者均未变时直接命中缓存。
- **仅 bloom 的线性路径 fail-closed**：缺少 `activeUuids` 时（Rust 折叠冷构建或 >100k UUID 投影），`linearAllPhysicalActive` 下的 bloom 命中只是概率性证据、不能证明成员资格，因此 `tryFilterSidecarHooksWithProjection` 返回 `undefined` 交由调用方回退 `loadFullIndex()`，而非接受可能为幻影的锚点。此类投影在 sidecar hook 携带中间锚点时因此付一次全索引构建；该处正确性优先于快路径。

### 2. 有界增量 `.telemetry.json` 缓存（`session-telemetry-sidecar.ts`）

- 维护有界 LRU 缓存（最多 64 项、单文件 ≤8 MiB、单条目 ≤16 MiB、总估算 ≤24 MiB），按 `(dev, ino, size, mtimeMs, ctimeMs)` 快命中 0 I/O。
- 仅追加增长时先校验首尾 64B 指纹，再只读新增尾部字节并将 `parsedBytes` 推进至最后完整 `\n`；截断、换 inode、mtime 回退或就地覆写自动全量重读；等长但 `mtimeMs`/`ctimeMs` 变化的改写即使首尾指纹仍匹配也强制全量重读。残留（超出约定，仓库内写入方均只追加）：同一粗粒度时间 tick 内的等长中段改写、或伴随追加的中段改写，在锚点/inode/size 变化或进程重启前不会被发现。
- 通过 `inFlightSidecarLoads` 串行化同文件并发增量加载，同步维护按 `promptId` 的 O(1) hook 索引，并在写/删/移时主动失效缓存。

### 3. 主 Daemon 显式 `indexCache` 限额（`run-qwen-serve.ts`）

- 在延迟加载路径 `loadServeRuntimeModules` 调用 `configureSessionTranscriptIndexCacheLimits`，按内存预算取两档阶梯档位：`effectiveBudgetMb <= 1024` 或 `insufficientMemory` 时为 `16 MiB / 32 MiB`，否则为 `32 MiB / 64 MiB`；未提供 `daemonMemoryBudget` 时无论实际宿主内存多大，一律取宽松的 `32 MiB / 64 MiB` 档。去抖 `persistedWriteDebounceMs: 5_000`，并在退出阶段并发调用 `flushPersistedTranscriptIndexWrites()`。

### 4. 按文件去抖合并异步落盘（`session-transcript-persist-scheduler.ts`）

- 按 `(runtimeBaseDir, filePath)` 槽位合并 `.v4.json` 与 `.v4.proj.json` 后台写，仅保留最新/最大快照、单飞串行写、带 `maxWait = 4 * debounceMs` 防饿死、定时器 `.unref()`、写失败静默降级；默认 `debounceMs = 0` 保持 CLI 同步语义。

## 设计决策、约束与风险

- **向后兼容**：旧版磁盘 `.v4.proj.json` 缺少 `tf` 时自动回退 `loadFullIndex()`，不发生误过滤。
- **锚点计数不变量**：磁盘投影的 `ad`（锚点深度）与 `tf` 锚点列表不一致时在解析期拒收；同级夹具钉死该拒收。早前的 `(anchorUuids?.length ?? 0)` 改动在行为上是死代码（头部校验先拒 `ad < 1`，且该检查仅在锚点基叶存在时执行），已回退为普通长度比较。
- **Fast-path 打包洁净**：限额注入位于 `loadServeRuntimeModules`，`scripts/tests/serve-fast-path-bundle-check.test.js` 全绿通过。
- **行数棘轮约束**：`session-transcript-reader.ts`（+26 < +30 硬限）与 `run-qwen-serve.ts`（+19 < +30 硬限）均过线；`session-transcript-turn-projection.ts`（+96）仅 1 条非阻断 Advisory。

## 验证计划与验收标准

- 单元测试（收口头）：8 个受影响 `packages/core` 套件（58/58 通过）+ `packages/cli` `run-qwen-serve.transcript-cache-limits.test.ts`（2/2 通过），覆盖含 sidecar hook 时 0 次 `loadFullIndex()` 与删除语义一致、`.telemetry.json` 追加/截断/替换/等长改写、仅 bloom 线性路径 fail-closed、锚点计数解析拒收、去抖合并与关闭刷盘及 Daemon 限额配置。变异见证：移除等长改写围栏、恢复 bloom-only 线性接受、删除锚点计数检查均使新夹具变红；重新加回死代码 `?? 0` 仍全绿（行为死改动）。
- 打包 Daemon 真机 A/B（集成提交 `05ab03514824` vs 基线 `812d5fc9092e`，35 MiB `.jsonl` + 2 MiB `.telemetry.json` 冷重启仅 `.v4.proj.json` 在盘）：`GET .../turns/:id/hooks` `200 OK` 首请求由 `435.4ms` 降至 `72.8ms`（6.0×），暖请求由 `23.6/16.2ms` 降至 `6.9/7.1ms`（3.4×），`.v4.json` 全索引重建由 `1` 次归零为 `0` 次。

## 后续工作

- 若后续需继续改动 `session-transcript-turn-projection.ts`，可顺手抽离内聚 helper 以消除非阻断 Advisory。
