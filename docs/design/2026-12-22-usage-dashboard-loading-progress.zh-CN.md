# Web Shell Daemon Status 用量看板加载进度

[English](2026-12-22-usage-dashboard-loading-progress.md)

## 背景与动机

在 Web Shell 的 **Daemon Status** 弹窗中打开 **用量（Usage）** 标签页时，在冷启动、缓存过期、跨午夜、工作区集合变化或强制刷新（`?refresh=1`）场景下，可能需要数秒甚至更长时间。在大规模历史场景下（如上万个项目目录、上万份会话转录与数十 MB 的 `usage_record.jsonl`），加载会走 Rust 原生 `--projects-dir` 目录发现路径。

此前存在以下问题：

- 首次加载仅显示一句静态文案「加载用量中…」，没有阶段、已扫描会话数、进度条或已耗时。
- 已有快照数据时切换范围或刷新几乎没有加载反馈。
- Rust `summarize-usage --projects-dir` 在目录分类完成、进入并行扫描前未输出待扫总数，导致真正慢的大盘冷扫描拿不到精确百分比分母。

## 目标与非目标

### 目标

1. 将真实、精确且单调递增的加载进度（包括大盘 Rust `--projects-dir` 路径下的精确 `已扫描 / 总数 (%)`）从 core 经由 daemon 与 SDK 透出至 Web Shell。
2. 保持传输层极简且快路径零开销：`GET /usage/dashboard` 保持纯 JSON 不动，仅在加载超过 300ms 时轮询轻量内存接口 `GET /usage/dashboard/progress`。
3. 通过 300ms 延迟阈值消除热缓存和日常 Today/7D/30D/选日期切换时的横幅闪烁与布局跳动。
4. 保持与旧版 daemon（`/usage/dashboard/progress` 返回 `404` 时静默停止轮询）和旧版辅助二进制（无 `plan` 帧时优雅降级为不确定进度条）100% 兼容。

### 非目标

- 不为用量加载新增 SSE 表面、SSE 准入限额或复杂前端流合并器。
- 不为 Managed Web Shell 诊断面板新增该进度接口（其不使用 `GET /usage/dashboard`）。

## 架构与设计

### 1. Rust 原生扫描器（`packages/core/vendor/session-scan/src/usage.rs`）

- 在 `cmd_summarize_usage_projects_dir_with_io` 发出全部 `disc` 帧并构建完 `scan_tasks` 后、启动并行扫描前，立即输出并刷新一条 `plan` 帧：
  ```json
  { "type": "plan", "discovered": 13261, "toScan": 420 }
  ```
- 既有帧顺序（`header` → `dir_err`/`disc` → `plan` → `file` → `done`）严格保持，且常驻 worker 模式复用同一实现。

### 2. Core 进度上报（`packages/core`）

- **`usage-scanner.ts`**：
  - `discoverAndSummarizeUsageWithRust` 解析 `plan` 帧（校验非负安全整数且 `toScan <= discovered`，经 `seenKeys` 去重），将阶段从 `'discovering'` 切到 `'scanning'` 并设置精确 `totalFiles = toScan`；同时严格区分 `cachedFiles`（`unchanged` 缓存命中）与 `skippedFiles`（`old` / `deferred` 超窗或延后跳过）。旧版二进制未发 `plan` 帧时完全兼容（`totalFiles` 保持 `undefined`）。
  - `summarizeUsageTranscriptsWithRust` 在每个非 `fallback` 的 `file` 帧递增上报 `{ scannedFiles, totalFiles }`。
- **`usage-dashboard-progress.ts`**：
  - 导出 `UsageDashboardProgressStage`（`'history' | 'ledgers' | 'discovering' | 'scanning' | 'aggregating'`）与 `UsageDashboardProgress`（`stage`、`scannedFiles?`、`totalFiles?`、`cachedFiles?`、`skippedFiles?`、`completedRoots?`、`totalRoots?`）。
  - 提供 `createHistoryScanProgressTracker`（统一衔接 Rust 目录发现、Rust 批量扫描与 JS fallback，绝不重复计数）与 `createMultiRootScanProgressTracker`（在全部工作区确知总数或完成前暂不输出合并后的 `totalFiles`）。
- **`usage-dashboard-service.ts`**：
  - 在 `loadPersistedUsageHistory()` 及多工作区归属 `stat` 前即上报 `'history'`，逐根目录上报 `'ledgers'`，再跨工作区上报 `'discovering'` → `'scanning'`。

### 3. Daemon 进度接口（`packages/serve`）

- **路由归属**：`GET /usage/dashboard` 与 `GET /usage/dashboard/progress` 均为只读的进程全局 + 已注册受信任工作区聚合路由，不改变信任过滤边界。
- `packages/serve/src/server.ts` 扩展懒挂载匹配为 `/^\/usage\/dashboard(?:\/progress)?\/?$/i`。
- `packages/serve/src/routes/usage-stats.ts`：
  - `GET /usage/dashboard` 保持原有纯 JSON 实现、请求合并、60s 内存缓存与 10m SWR 不变。
  - `InFlightRefresh` 记录 `startedAt` 与 `progress`（经 `onProgress` 原地更新），`loadUsageHourly` 维护 `activeHourlyCount` / `activeHourlyStartedAt`。
  - 新增 `GET /usage/dashboard/progress`（`Cache-Control: no-store`），纯内存 O(1) 返回：加载或小时聚合进行中返回 `{ active: true, progress: { ...progress, elapsedMs } }`，空闲返回 `{ active: false }`。Overview 后台预热与 Usage 页天然共享同一 `InFlightRefresh`。

### 4. SDK（`packages/sdk-typescript`）

- 导出 `DaemonUsageDashboardProgressStage`、`DaemonUsageDashboardProgress` 与 `DaemonUsageDashboardProgressResponse`。
- 新增 `DaemonClient.usageDashboardProgress({ signal?, timeoutMs? })` 请求 `GET /usage/dashboard/progress`（默认超时 5s）；`DaemonClient.usageDashboard` 保持原样。

### 5. Web Shell（`packages/web-shell`）

- `DaemonWorkspaceActions` 新增可选 `loadUsageDashboardProgress`。
- `useDaemonUsageDashboard`：
  - 原有 `loadUsageDashboard` 调用与合并逻辑一字不改。
  - 仅在 `loading === true` 时延迟 **300ms** 后启动串行 **500ms** 轮询；热缓存（<300ms）零额外请求。
  - 对返回 `404` 的 `workspaceActions` 用 `WeakSet` 记为不支持并静默停止轮询（切换 daemon 实例后自动恢复）。
- `UsageDashboardTab` 与 `usage-dashboard-messages.ts`（六语：`en`、`zh-CN`、`zh-TW`、`ru`、`ar`、`ja`）：
  - 首次加载：展示紧凑进度卡片，含阶段标签、确定或不确定 ARIA `progressbar`、扫描数/总数百分比、独立分开的「缓存命中」与「已跳过」计数、工作区数及已耗时（`>= 1s`）。
  - 已有数据时刷新或切换：内联进度横幅延迟 **300ms** 出现（除非已收到真实进度），彻底消除快路径下的闪烁和布局跳动。

## 跨平台原生辅助程序说明

本次改动了 `packages/core/vendor/session-scan/src/usage.rs`。本机已通过 `scripts/build_session_scan.mjs` 重编 `x64-linux` 与 `riscv64-linux` 二进制；`arm64-linux`、`arm64-darwin`、`x64-darwin`、`x64-win32` 四个目标需在创建 PR 后通过 `Verify Session Scan helper` 工作流同步产物。

## 验证

- Rust 单元测试（`181/181`，含 `projects_dir_emits_plan_frame_before_scan_results`）及 `x64-linux` parity 脚本校验。
- Core 单测（`usage-dashboard-progress.test.ts`），显式构造 34 个项目目录跨过 32 目录阈值，真实验证 Rust `--projects-dir` `plan` 帧输出精确 `totalFiles`、独立 `cachedFiles` / `skippedFiles` 及完整四阶段顺序。
- Serve（`usage-stats.progress.test.ts`）、SDK（`DaemonClient.usage-dashboard-progress.test.ts`）、Web Shell（`useDaemonUsageDashboard.test.tsx`、`UsageDashboardTab.progress.test.tsx`）单测，及 80 项目目录 / 20,000 份会话转录真实端到端实测。
