# Daemon 级模型路由性能监控增强（TTFT P95、重试率/缓存命中率、24h 基线持久化与 Daemon Status 横向对比面板）

[English](2026-12-19-daemon-model-performance-monitoring.md) | [简体中文](2026-12-19-daemon-model-performance-monitoring.zh-CN.md)

- **日期**：2026-12-19
- **状态**：已实现（Implemented）

## 1. 问题与现状

[Daemon 模型路由健康度](2026-12-16-daemon-model-route-health.zh-CN.md) 已落地进程级双源模型路由健康度（`GET /daemon/model-health`、`POST /daemon/model-health/provider`）以及选择器单行指标。但在高并发持续运行的 Daemon 场景下仍存在四处缺口：

1. **缺少尾延迟、重试压力与 Prompt 缓存命中可见性。** `ModelRouteHealthMetrics` 仅记录 `ttftP50Ms` 与 `errorRate`，尚未暴露 `ttftP95Ms`、`retryRate` 与 `cacheReadRate`，横向对比不同供应商路由时无法识别长尾首字延迟抖动、静默重试风暴与缓存失效问题。
2. **Daemon 重启或 15 分钟无流量后路由指标完全归零。** `ModelRouteHealthTracker` 仅在内存中保留 15 分钟滑动窗口，重启 Daemon 后所有历史速度与延迟参考都会清空，只能等新流量到来后再重新观察。
3. **Daemon Status 缺少跨路由横向对比总览面。** 运维人员打开 Daemon Status 的 `Metrics` 页签时只能看到聚合级 LLM 延迟与报错曲线，无法按模型/端点逐行对比吞吐、首字延迟、错误/重试率、缓存命中率与活跃会话数。
4. **与 Managed Agent 端监控契约对齐。** Managed Agent 性能监控（`S1`）与 Daemon 路由健康度（`S2`）需要共享同一套向后兼容的可选指标口径（`ttftP95Ms`、`retryRate`、`cacheReadRate`），不破坏现有调用方与协议兼容性。

## 2. 目标与范围边界

### 目标

- 为 `ModelRouteHealthEvent` 增加可选 `promptTokens` 与 `cachedTokens`，从 `LoggingContentGenerator`（遵循 `cachedInputTokensReported` 来源标记）经 `acp-bridge` 透传到 Daemon 聚合器。
- 在 `ModelRouteHealthMetrics`、`ProviderModelHealthReport` 与 SDK/Web Shell 类型上做向后兼容的可选字段扩展：
  - `ttftP95Ms?: number`（nearest-rank `Math.ceil(0.95 * n) - 1`，四舍五入整数毫秒）
  - `retryRate?: number`（`0..1`，保留 3 位小数；Provider 解析器防御性兼容比例与显式 `*Percent` 字段）
  - `cacheReadRate?: number`（`0..1`，保留 3 位小数，严格钳制 `cachedTokens <= promptTokens`；Provider 解析器兼容比例与显式 `*Percent` 字段）
- 新增 `ModelRouteHealthBaseline`（挂在 `DaemonModelRouteHealth.baseline`），由独立、有界、严格脱敏的 24 小时分桶持久化模块（`packages/cli/src/serve/model-route-health-store.ts`）支撑。
- 严守实时与历史基线的诚实语义：近 15 分钟无实时流量且无未过期 Provider 数据、但存在 24h 历史基线的路由，顶层 `status` 必须保持 `'unknown'`（绝不伪造实时 `healthy`）；实时故障始终主导顶层状态，绝不被历史基线掩盖。
- 增强 Web Shell 选择器详情与纯基线参考显示，同时保持 `ui.showModelHealth` 缺省关闭与模型下拉行严格单行铁律。
- 在 Daemon Status 的 `Metrics` 页签新增独立兄弟组件 `DaemonModelPerformanceSection`，仅在页签激活时按需拉取、提供手动刷新与列排序，并保持 `managed-host` 零 daemon 运行时依赖契约。

### 非目标

- 修改 Managed Agent Java 服务（`packages/managed-agent-server/**`）或 Managed UI（`packages/web-shell/client/components/managed/**`）。
- 自动路由池与动态故障转移（`S3`）或跨会话批量切换模型（`S4`）。
- 在 Daemon Status 模型性能面板中引入后台死循环轮询，或通过扫描历史聊天转录回填基线。

## 3. 设计方案

### 3.1 向后兼容的指标与基线契约（`packages/core`、`packages/acp-bridge`、`packages/sdk-typescript`）

- `packages/core/src/telemetry/model-route-health.ts`：
  - 在 `ModelRouteHealthEvent` 上新增可选字段 `promptTokens?: number` 与 `cachedTokens?: number`。
  - 在 `ModelRouteHealthMetrics` 与 `ProviderModelHealthReport` 上新增可选字段 `ttftP95Ms?: number`、`retryRate?: number`、`cacheReadRate?: number`。
  - 新增 `ModelRouteHealthBaseline`，包含 `windowMs`、`updatedAt`、`outputTokensPerSec`、`generationTokensPerSec`、`ttftP50Ms`、`ttftP95Ms`、`errorRate`、`retryRate`、`cacheReadRate`、`requests`、`sampleCount`。
  - 在 `parseProviderModelHealthEntry` 中统一比例（`[0, 1]`）与显式百分比（`[0, 100]` 除以 100）解析逻辑，覆盖 `errorRate`、`retryRate`、`cacheReadRate`，并解析 `ttftP95Ms` / `ttft_p95_ms`。
- `packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts`：
  - 从 `usageMetadata.promptTokenCount` 透传非负整数 `promptTokens`，仅当 `getGenAiUsageProvenance(usageMetadata)?.cachedInputTokensReported` 不为 `false` 时从 `usageMetadata.cachedContentTokenCount` 透传并钳制 `cachedTokens <= promptTokens`，避免未上报缓存明细的 OpenAI 兼容网关被误判为 `0%` 缓存命中。
- `packages/acp-bridge/src/model-route-health-notification.ts`：
  - 校验并透传可选非负整数 `promptTokens` 与 `cachedTokens`（两者同在时钳制 `cachedTokens <= promptTokens`）。
- `packages/sdk-typescript/src/daemon/model-health-types.ts` 与 `index.ts`：
  - 同步导出 `ttftP95Ms`、`retryRate`、`cacheReadRate` 与 `DaemonModelRouteHealthBaseline`。

### 3.2 有界 24 小时基线持久化（`packages/cli/src/serve/model-route-health-store.ts`）

- 将全部磁盘持久化逻辑抽离到独立兄弟模块 `ModelRouteHealthBaselineStore`：
  - **存储路径**：默认 `<globalQwenDir>/daemon-model-health-baseline.json`（通过 `defaultModelRouteHealthBaselinePath(core.Storage.getGlobalQwenDir())` 计算），支持通过 `baselineStorePath` 注入以在单测中完全隔离宿主 HOME。
  - **严格脱敏 Schema（`v: 1`）**：最多保留 `MAX_TRACKED_ROUTES`（256）条路由的 24h 小时桶（含 `hourStart`、`requests`、`errors`、`retries`、`effectiveTokens`、`effectiveDurationMs`、`genTokens`、`genDurationMs`、`promptTokens`、`cachedTokens`、`cacheObserved`、`sampleCount`，以及每路由确定性抽样上限 60 个整数 `ttfts` 样本）。绝不落盘原始 `baseUrl`、API Key、`sessionId` 或原始错误正文。
  - **文件体积硬上限（`MAX_BASELINE_FILE_BYTES = 256 KiB`）**：`serializeBounded()` 先裁剪过期小时桶，若仍超 256 KiB 则分阶段压缩每路由 TTFT 样本上限（`16 -> 8 -> 4 -> 0`），仍超则按 `updatedAt` 淘汰最旧路由直至严格不超过 256 KiB。
  - **安全读盘与原子落盘**：
    - 启动同步读取 `loadSync()` 使用 `O_NOFOLLOW`（Windows 使用 `lstat` 检查 symlink），校验普通文件与 `size <= 256 KiB` 并严格清洗字段（钳制计数、合并重复小时桶、归一化整数时间戳）；对文件不存在、JSON 损坏、版本不匹配、超大文件或符号链接均静默忽略，绝不阻塞 Daemon 启动。
    - 事件驱动防抖异步落盘（默认 `5_000 ms`，计时器调用 `.unref()` 避免拖住进程退出），经 `atomicWriteFile(..., { mode: 0o600, forceMode: true, noFollow: true, flush: true })` 单飞串行写入；写入失败时保留脏标记以便后续 flush 重试。
    - Daemon 退出路径与运行时重建替换 tracker 之前均通过显式 `flush()` 等待进行中的写盘并落盘脏数据。

### 3.3 聚合器计算与实时/基线融合（`packages/cli/src/serve/model-route-health.ts`）

- `ModelRouteHealthTracker` 在 15 分钟实时滑窗与 24 小时基线存储中均计算 `ttftP95Ms`（nearest-rank `Math.ceil(0.95 * n) - 1`）、`retryRate` 与 `cacheReadRate`，并同步透传 Provider 上报的对应指标（若 Provider 提供 `retries` 与 `requests` 但未给 `retryRate`，自动派生 `retries / requests`）。
- `snapshot()` 输出「15 分钟活跃本地路由 ∪ 未过期 Provider 路由 ∪ 24 小时基线路由」的融合视图：
  - 有实时 Provider 或实时本地观测的路由保持既有优先级与 `localFaultOverride` 保护，并在基线存在时附带 `baseline` 字段。
  - 仅剩 24 小时基线的路由输出顶层 `source: 'local'`、`status: 'unknown'`、不填充顶层实时速度/TTFT/错误率，历史参考数据完整置于 `baseline` 子对象中。
- `run-qwen-serve.ts` 仅做最小接线（传入 `baselineStorePath`，运行时重建替换 tracker 前先等待 `flushBaseline()` + `dispose()`，退出清理同样落盘并释放），严守文件体积门禁。

### 3.4 Web Shell 选择器指标与 Daemon Status 横向对比总览（`packages/web-shell`）

- **选择器内指标（`model-health.ts`、`model-health-messages.ts`、`ModelHealthBadge.tsx`）**：
  - 保持零 daemon 依赖、`ui.showModelHealth` 缺省关闭、以及模型下拉行严格单行铁律。
  - 桌面悬停与手机点击展开详情中增量展示 `TTFT P50 / P95`（当 P95 与 P50 不同或样本数 ≥ 2 时）、重试率（有重试时）与缓存命中率（有数据时）。
  - 纯基线路由在单行槽位呈现柔和的历史参考（如 `~45 tok/s` 与空心柔和圆点，绝不显示绿点），详情明确提示「历史基线 (24h)，暂无近 15 分钟实时流量」。按健康度排序时，纯基线路由留在 `unknown` 梯队（排在实时 `healthy` 之后），梯队内按历史速度降序。
- **Daemon Status 横向对比总览（`DaemonModelPerformanceSection.tsx`、`.module.css`、`daemon-model-performance-messages.ts`）**：
  - 仅挂载于 `DaemonStatusDialog.tsx` 的 `activeTab === 'metrics'` 分支内，不被 `managed-host` 静态可达；页签激活时按需调用一次 `client.daemonModelHealth()`（无后台死循环轮询），且不依赖 `ui.showModelHealth`。
  - 表格包裹在 `overflow-x: auto` 容器内一行展示一条模型路由，包含 7 列：模型 / 端点主机（`modelId` + 脱敏 `endpointHost` + `Provider` / `本地` / `24h 基线` / `本机故障` 徽章）、状态（含最近错误码/原因提示）、速度（`tok/s`）、`TTFT P50 / P95`、`错误 / 重试率`、`缓存命中`、`活跃会话`。
  - 支持按「状态与速度」（默认）、「速度」、「首字延迟」、「错误率」、「活跃会话」切换排序与手动刷新（`refresh: true`），内置三语文案（`en` / `zh-CN` / `zh-TW`），全部字号使用 `--web-shell-text-*` 变量（0 条 raw `px` 字号）。状态排序、TPS 取整与本地化错误提示复用 `model-health.ts` 共享助手；返回但结构非法的 Daemon 响应展示加载失败告警，仅合法且零路由的快照才展示空态提示。

## 4. 约束、风险与缓解

- **重启后绝不伪造实时健康态**：纯基线路由顶层严格输出 `status: 'unknown'` 且不向顶层写入实时吞吐/延迟字段，防止任何消费方误判为实时绿灯。
- **安全与隐私**：基线落盘严格执行 `0o600` 权限、原子 `noFollow` 替换、`O_NOFOLLOW` 读取、256 KiB 硬体积上限与字段清洗，绝不保存原始 URL、凭据、会话 ID 或原始错误正文。
- **体积与包边界门禁**：持久化与对比面板均抽离至独立兄弟模块，确保 `run-qwen-serve.ts` 与 `DaemonStatusDialog.tsx` 远低于 `ts-file-size-ratchet.mjs` 阈值，并保持 `managed-host` 零 daemon 导入边界。
- **未上报缓存零值隔离**：`LoggingContentGenerator` 尊重 `cachedInputTokensReported` 来源标记，避免不支持缓存统计的兼容网关产生误导性的 `0%` 缓存命中率。

## 5. 验证计划与验收标准

1. **Core 与 ACP Bridge 单测**：
   - `packages/core/src/telemetry/model-route-health.test.ts`：覆盖 `ttftP95Ms`、`retryRate`、`cacheReadRate` 的比例/百分比解析与越界拒绝。
   - `packages/core/src/core/loggingContentGenerator/loggingContentGenerator.route-health.test.ts`：覆盖 `promptTokens`、`cachedTokens` 透传钳制以及未上报默认零值过滤。
   - `packages/acp-bridge/src/model-route-health.test.ts`：覆盖通知校验、钳制与经 `BridgeClient` 完整透传。
2. **Daemon 持久化存储、聚合器与路由单测**：
   - `packages/cli/src/serve/model-route-health-store.test.ts`：覆盖 nearest-rank P95、`0o600` 原子持久化与重启回读、无敏感信息落盘、损坏/超大/符号链接容错、256 路由 × 24 桶 256 KiB 硬上限及防抖写盘。
   - `packages/cli/src/serve/model-route-health.test.ts` 与 `packages/cli/src/serve/routes/daemon-model-health.test.ts`：覆盖实时 P95/重试率/缓存命中率聚合、15 分钟过期降为 `unknown` + `baseline`、24 小时过期清除、跨重启加载以及实时故障优先于历史基线。
3. **Web Shell UI 与边界守卫测试**：
   - `model-health.test.ts`、`ChatEditor.model-health.test.tsx`、`DaemonModelPerformanceSection.test.tsx`、`DaemonStatusDialog.test.tsx`、`raw-px-font-size-ratchet.test.ts` 与 `chat-core/boundary.test.ts`。
4. **构建、类型检查、Lint 与体积门禁**：
   - 受影响工作区 build 与 typecheck、`node scripts/ts-file-size-ratchet.mjs`、ESLint/Oxlint 与 Prettier 检查全部通过。
