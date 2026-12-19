# Usage 仪表盘耗时优化、SWR 缓存与紧凑摘要缓存

[English](usage-dashboard-latency-and-compact-cache.md) | [简体中文](usage-dashboard-latency-and-compact-cache.zh-CN.md)

## 问题背景

在高强度使用的本地 `qwen serve` Daemon 上（上万个项目目录、数十 GB 会话转录、300+ MB 月度 token 账本及 30+ MB `usage_record.jsonl`），打开 Web Shell 的 **Daemon Status -> Usage** 标签页常耗时 26–30 秒以上，直接触发前端 30 秒超时（`DEFAULT_FETCH_TIMEOUT_MS` / `DEFAULT_ACTION_TIMEOUT_MS`），导致面板打不开且错误页没有重试入口。

在真实 0.30.0 Daemon（53 GB 转录、307 MB 账本、31 MB `usage_record.jsonl`、62.5 MB `usage-summary.v2.json`）上的 V8 CPU Profiler 剖析定位了六处叠加瓶颈：

1. **`buildUsageDashboard` 中的无效执行 ID 校验**：`ledgerCoversModel` 在检查 `isCompleteLedgerExecutionEvidence(scope.ledgerDaily)`（账本超 10,000 行后恒为 `false`）之前，无条件调用 `successfulRequestIds()` 并对数十万条执行 ID 构建 `Set`，每次请求在主线程同步消耗约 1.7–2.3 秒 CPU。
2. **重复的 UUID 排序/序列化与平方级去重**：`identityConflicts`、`deduplicateIdentifiedRootHistory`、`withoutFutureOwnedRebuilds` 和 `rebuildCoversRun` 对约 37 万个执行 ID（包含单条会话记录）反复排序、`JSON.stringify` 或执行 $O(N \times M)$ 的 `.includes()`。
3. **全量 `structuredClone` 与关键路径同步重写 62.5 MB 缓存**：`rebuildFromSessionJsonl` 每次调用都用 `structuredClone` 深拷贝全部缓存摘要（含约 2 万条 `supplements`，约 1.2 秒），并在任意活跃会话有追加写入时于 HTTP 请求关键路径上同步 `await` 全量写回 `usage-summary.v2.json`（约 1.15 秒）。
4. **磁盘缓存膨胀逼近 64 MiB 硬上限**：带 `afterMs` 或 `excludedRequestIdsKey` 的条目命中 `compact = false`，丢弃紧凑的 `rawRustData` 而落盘展开的 `summarized`（约 40 MB）和明文 JSON 数组 `excludedRequestIdsKey`（约 7.3 MB，单条最高 233 KB）。
5. **未复用已完成的历史月账本与单 root 冗余 `stat`**：`loadUsageDashboardSources` 未向 `loadLedgerOrEmpty` 传入 `TokenUsageCompletedMonthCache`（每 60 秒重扫不可变历史月账本），且在仅有单个历史 root 时仍对每条唯一持久化记录逐个 `stat`。
6. **TTL 过期同步阻塞与前端重复请求**：`GET /usage/dashboard` 过期后同步阻塞请求且未缓存 `(localDay, range, heatmapDays)` 聚合结果；`DaemonStatusDialog` 预取 `{ range: 'today' }`，而 `UsageDashboardTab` 请求 `{ range: 'today', heatmapDays: 365 }`，导致连续执行两遍 `buildUsageDashboard`；失败态缺少重试按钮。

## 目标与范围边界

- **目标**：
  - 在严格保持语义一致的前提下，消除 `usage-dashboard-service.ts` 与 `usageHistoryService.ts` 的主线程同步 CPU 热点。
  - 压低 `usage-summary.v2.json` 体积并将常规仪表盘写盘移出 HTTP 响应关键路径，同时保证从现有 v2 缓存升级时零 cache miss。
  - 为 `GET /usage/dashboard` 引入 stale-while-revalidate（SWR）与同快照结果缓存，并提供 `?refresh=1` 强刷出口。
  - 统一 Web Shell 预取与 Tab 参数并合并并发请求，由 SDK 为 Usage 请求提供 60 秒默认超时（不覆盖调用方或客户端的显式配置），并在错误态提供重试按钮。
- **非目标**：
  - 不修改内置的 Rust `qwen-session-scan` 二进制（避免跨平台原生二进制重编）。
  - 不改变权威账本 `usage_record.jsonl` 结构或 `usage-summary.v2.json` 版本号（保持 `v2` 前向/后向兼容）。

## 方案设计

### 1. Core 计算与 I/O 快路径（`packages/core`）

- **`ledgerCoversModel` / `hasScopedExecutionEvidence` / `buildUsageDayTable`**（`usage-dashboard-service.ts`）：在无任何表具备完整执行证据时先于 `successfulRequestIds` 短路，并在单次 `buildUsageDayTable` 中按 `(root, project)` 复用 `SessionService`。
- **单 root 跳过 `stat` 与历史月账本 LRU 缓存**（`usage-dashboard-service.ts`、`tokenUsageService.ts`）：`historyRoots.length === 1` 时直接归属唯一 root；引入有界 LRU 模块级 `TokenUsageCompletedMonthCache`（基线 512 文件，随根目录数按 `min(2048, max(512, roots * 14))` 伸缩，命中与重建均刷新顺序，并在加载完成后连同签名表一并裁剪）传给 `loadLedgerOrEmpty`。
- **身份校验与去重快路径**（`usageHistoryService.ts`、`usage-dashboard-service.ts`）：拆分免排序/免序列化的 `hasValidIdentifiedConsumption()`；`deduplicateIdentifiedRootHistory` 与 `identityConflicts` 先按 `(sessionId, project, ids.length)` 预分桶，单条桶跳过排序和 `JSON.stringify`；`rebuildCoversRun` 改用 `Set.has` 替代 `Array.prototype.includes`。
- **专用克隆与按根串行后台落盘**（`usageHistoryService.ts`、`usage-dashboard-service.ts`）：用类型化 `cloneUsageSummaryRecord` 替换 `structuredClone`（保持对调用方的完整写隔离）；新增 `persistCacheInBackground?: boolean`（直接调用与单测默认 `false`，由 `usage-stats.ts` 的 `GET /usage/dashboard` 显式开启），按根串行合并写盘并配 epoch 与驻留守卫，确保已被淘汰的 root 不会在写盘完成后复活进 `lastPersistedSnapshotByRoot`。

### 2. 紧凑 v2 摘要缓存与零 miss 升级迁移（`packages/core`）

- **`computeExcludedRequestIdsKey`**（`usage-scanner.ts`）：将排序后的明文 JSON ID 数组替换为长度前缀编码后的固定 71 字节 `sha256:<64-hex>` 摘要，且在 `rebuildFromSessionJsonl` 内按 `projectKey` 仅计算一次。
- **带 `afterMs` / `excludedRequestIdsKey` 条目紧凑落盘 `rawRustData`**（`usage-summary-cache.ts`、`usageHistoryService.ts`）：当 `beforeMs` 与 `futureOwnedRequestIdsKey` 为空且 `projectKey` / `executionIdsOmitted` 一致时以紧凑 `rawRustData` 落盘。读盘水合时，带 `excludedRequestIdsKey` 的条目保留 `rawRustData` 并延迟到首次命中缓存拿到实时 `knownRequestIdsBySession` 后再水合 `summarized`。
- **零 miss 迁移与磁盘写回**（`usage-summary-cache.ts`、`usageHistoryService.ts`）：读取旧版以 JSON 数组字符串（`[...]`）保存 `excludedRequestIdsKey` 的 v2 条目时，水合阶段当场归一化为对应 `sha256:` 摘要并标记该 root 在下一次加载后强制重写一次 `mergedDisk`，既避免升级后触发几十 GB 冷重扫，又保证空闲 root 的旧文件也能落盘瘦身。

### 3. Daemon SWR 路由与快照级结果缓存（`packages/cli`）

- **`registerUsageStatsRoutes`**（`packages/cli/src/serve/routes/usage-stats.ts`）：
  - 保留最近一次成功的源快照；超过 `cacheTtlMs` 但在随后的 `staleWhileRevalidateMs` 持续时间内（即 `age < ttlMs + staleTtlMs`，默认 `max(ttlMs * 10, 10m)`，`cacheTtlMs <= 0` 时关闭）立即返回旧快照并触发单路后台刷新。后台刷新失败只记日志，不覆盖已有快照。
  - 每次加载记录 `getLedgerRuntimeBaseDirs` 解析出的受信根目录集合，一旦根集合发生变化（如中途撤销工作区信任）立即视为快照过期并重新加载，避免继续在陈旧窗口内暴露已撤销工作区的数据。
  - 支持 `?refresh=1`（或 `true`）绕过 SWR 并等待新鲜加载完成。
  - 在每个源快照上按 `(localDateKey, range, heatmapDays)` 缓存已构建的 `UsageDashboard`（上限 32 条，跨本地午夜自动失效）。

### 4. SDK 与 Web Shell（`packages/sdk-typescript`、`packages/web-shell`）

- **`DaemonClient.usageDashboard`**：支持 `refresh?: boolean`（透传 `?refresh=1`）与 `timeoutMs?: number`；仅在调用方与客户端（`fetchTimeoutMs`）均未显式设定超时时才应用 60 秒默认值。
- **`createDaemonWorkspaceActions.loadUsageDashboard`**：按 `DaemonClient` 实例（`WeakMap`）合并相同 `(range, heatmapDays, refresh)` 的在途并发请求，不再用前端硬编码超时覆盖 SDK 超时策略。
- **`DaemonStatusDialog` / `UsageDashboardTab` / `useDaemonUsageDashboard`**：
  - 将弹窗预取参数统一为 `{ range: 'today', heatmapDays: USAGE_DASHBOARD_HEATMAP_DAYS }`（365），使预取与打开 Usage 标签共享同一请求。
  - 统一包装 `reload()` 与 `reloadWithOutcome()`（显式刷新默认 `refresh: true`，同时支持传 `{ refresh: false }`）。
  - 在 `UsageDashboardTab` 加载失败态展示重试按钮（复用全语言 `common.retry`），点击时调用 `reload({ refresh: false })` 以直接复用守护进程刚算好的快照，避免客户端超时后点击重试再次触发整轮冷扫。

## 约束与风险

- **升级、降级与混跑兼容**：读盘自动归一化旧版明文 `excludedRequestIdsKey` 并触发一次强制写回，既防止升级时缓存雪崩，又确保空闲目录的磁盘文件完成瘦身。保留 v2 格式可让所有非 `afterMs` 条目平滑复用，但存在已知的降级/混跑权衡：旧版 Daemon 读取新版 `usage-summary.v2.json` 时会逐条跳过带 `afterMs` 或 `excludedRequestIdsKey` 的紧凑 `rawRustData` 行（不会丢弃整个文件），导致旧版重新扫描这些会话并以展开形式写回，使文件再次膨胀逼近 64 MiB 上限。因此应避免不同版本 Daemon 共用同一份 `~/.qwen/cache/usage-summary/usage-summary.v2.json`；若需永久回滚到旧版，该文件属可丢弃派生缓存，可直接删除或由旧版单次重写。
- **测试确定性**：`loadUsageHistoryWithLive` 默认仍同步落盘（`persistCacheInBackground` 默认 `false`），`usage-stats` 在 `cacheTtlMs === 0` 时自动关闭 SWR。
- **SWR 语义权衡**：在 60 秒 TTL 后的 10 分钟 SWR 窗口内，打开 Usage 会立即展示上一份快照并后台静默更新；需要立等最新数值时可点击「刷新」（`?refresh=1`）。

## 验证计划与验收标准

- 单元测试覆盖：core 紧凑持久化 + 惰性水合 + 旧键迁移 + 后台落盘 + 单 root/历史月缓存（`packages/core/src/services/usage-dashboard-performance.test.ts`）、路由 SWR / `?refresh=1` / 本地午夜失效（`packages/cli/src/serve/routes/usage-stats.swr.test.ts`）、SDK 参数编码、60 秒默认超时与调用级超时优先级（`packages/sdk-typescript/test/unit/DaemonClient.usage-dashboard.test.ts`）、Web Shell 并发合并、`useDaemonUsageDashboard` 刷新隔离及 `UsageDashboardTab` 重试按钮。
- 全仓 `npm run build`、`npm run typecheck`、ESLint、Prettier 及 `scripts/ts-file-size-ratchet.mjs` 全部通过。
- 在本机真实 53 GB 转录 / 307 MB 账本语料上完成改前/改后基准对拍，并在隔离真实 `qwen serve` + 无头 Chromium 中端到端验证 `Daemon Status -> Usage`。
