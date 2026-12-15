# Daemon 状态轮询载荷瘦身与 Session Stats/Tasks 条件 ETag 设计

[English](2026-12-14-daemon-polling-payload-and-etag.md) | [简体中文](2026-12-14-daemon-polling-payload-and-etag.zh-CN.md)

状态：提案（2026-12-14）

## 1. 问题背景与实测现状

对本机运行 12.78 小时的 `qwen serve` v0.30.0 Daemon 进行画像分析后，定位到两类尚未被在途 PR 覆盖的高频轮询净缺口：

1. **`GET /daemon/status` 载荷过大且全量重传**
   - 12.78 小时内共调用 1,162 次（`p50 = 5,000 ms`），由于 `generatedAt` 和 `uptimeMs` 令 Express 默认弱 ETag 永远失效，全部返回 `200`。即使携带 `?metrics=0`，本机单次耗时仍可达 `22.5 ms`（日志峰值 `109 ms`）。
   - `useDaemonHealthSummary` 每 5 秒轮询 `GET /daemon/status?metrics=0`，每次序列化约 `11.7 KB`，其中约 `5.4 KB` 是静态不变的 200+ 项 `capabilities.features`、约 `1.4 KB` 是静态 `limits`、约 `1.0 KB` 是健康态 `diskSpace.mounts`、约 `0.6 KB` 是 `workspaces`，而健康轮询实际只消费 `status`、`issues`、`loadAdmission` 和 `diskSpace` 告警摘要。
   - 打开 `DaemonStatusDialog` 时，默认 `detail=summary` 每 5 秒传输约 `113.8 KB`，其中 `runtime.metrics.series`（180 个 5 秒桶）独吞约 `101 KB`（约 `90%`），每 5 秒重传全部 180 个桶而非仅传新增的 1 个桶（约 `560 B`）。

2. **`GET /session/:id/tasks` 与 `GET /session/:id/stats` 缺少条件 GET（`ETag` / `304`）**
   - `GET /session/:id/tasks`（1,774 次，每 4 秒）与 `GET /session/:id/stats`（903 次，每 5 秒，单次约 `6.7 KB`）每次都返回完整 `200` JSON 响应（关联 `#19597`）。
   - 两个接口响应中均包含随墙钟变化的字段（`/stats` 的 `durationMs`；`/tasks` 的 `now` 及运行中任务的 `runtimeMs`），且 `DaemonClient`（`sessionTasks`、`sessionWorkflowTasks`、`sessionStats`）尚未开启 `conditionalGet: true`。

## 2. 目标与范围边界

### 目标

- 将后台健康轮询载荷从约 `11 KB` 降至健康主机上约 `1 KB`（随告警数量与告警挂载点增长），同时完整保留全部健康告警汇总与磁盘告警上下文。
- 通过 `metricsSince` 增量拉取大幅降低 `DaemonStatusDialog` 稳态 5 秒轮询字节数，同时在客户端维持完整的 180 桶环形曲线缓存并正确处理 Daemon 重启。
- 为 `GET /session/:id/stats` 和 `GET /session/:id/tasks` 补齐确定性弱 ETag / `304 Not Modified` 条件响应及 `DaemonClient` 侧条件缓存，使 `access-log.ts` 自动聚合稳态 304 轮询日志。

### 非目标与范围边界

- `GET /usage/dashboard` 的 SWR 与缓存加速不在本设计范围内，已由 PR `#20583` 连同核心 CPU/缓存快速路径统一覆盖。
- 独立会话列表条件 GET（`#20586`）与 PR Watch I/O 裁剪（`#20587`）由独立 PR 处理。
- 对 `DaemonStatusDialog.tsx` 保持最小改动（仅传入单一开关选项；增量曲线缓存抽到 `daemon-metrics-series-buffer.ts` 与 `useDaemonStatusReport.ts` 中）。
- 通过将新增健康信封、ETag 与缓存逻辑拆入独立 `kebab-case.ts` 辅助模块，确保 `packages/cli/src/serve/routes/session.ts`、`DaemonClient.ts`、`run-qwen-serve.ts`、`daemon-status.ts`、`types.ts` 等大文件严格满足 `scripts/ts-file-size-ratchet.mjs` 棘轮约束。

## 3. 详细设计

### 3.1 `GET /daemon/status?detail=health` 与 `?metricsSince=<timestampMs>`

#### 能力声明（Capability）

- 在 `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`）新增常驻基础能力 `daemon_status_lightweight`（`since: 'v1'`），同步登记至 `capability-parity.ts`（`LEGACY_ONLY`，与 `daemon_status` 一致）与 `DAEMON_CHAT_CAPABILITY_MAP`（`[]`）。
- 常规 runtime 应用与冷启动 bootstrap 应用（`createBootstrapServeApp`）均支持 `detail=health`。bootstrap 应用同样会解析并校验 `metricsSince=<timestampMs>`，但没有 metrics ring，因此对合法值忽略且永不返回 `runtime.metrics`；其 health 信封携带 `runtime.loading`、可选 `error`、`activity` 与可选 `diskSpace`，不含 `memory.pressure` 或 `loadAdmission`。

#### 查询参数解析与严格校验

扩展 `packages/cli/src/serve/daemon-status.ts` 中的 `parseDaemonStatusQuery`（`metricsSince` 校验委托给 `packages/cli/src/serve/daemon-status-health.ts`，并在 `run-qwen-serve.ts` 的 bootstrap `/daemon/status` 路由中直接复用 `parseDaemonStatusQuery`，保证双路径契约完全一致）：

- `detail`：允许 `'health' | 'summary' | 'full'`（默认 `'summary'`）。非法值返回 `400` `{ code: 'invalid_detail', error: 'detail must be one of: health, summary, full' }`。
- `metrics`：保持不变（`0`、`1`、`false`、`true`；非法值返回 `400` `invalid_metrics`）。
- `metricsSince`：可选标量字符串，必须匹配 `/^\d+$/` 且转数值后满足 `Number.isSafeInteger(value) && value >= 0`。负数、小数、科学计数法、空白、空字符串、重复参数数组和超出安全整数范围的值均返回 `400` `{ code: 'invalid_metrics_since', error: 'metricsSince must be a non-negative finite integer' }`。

#### `detail=health` 响应契约

当 `detail === 'health'` 时，服务端执行与 `detail=summary` 完全一致的健康问题聚合（工作区可用性、会话/连接容量、待审批权限、ACP 通道健康/隔离状态、渠道 worker 状态、限流命中、日志健康、内存压力、负载准入、磁盘空间、原生扫描器与 bootstrap 启动/失败状态），确保顶层 `status` 与 `issues` 与 `detail=summary` 100% 等价。同时跳过 `getMetricsSeries` 与 `getSlowRoutes` 采集（无论是否同时传入 `metrics` 或 `metricsSince`）。

响应（由 `packages/cli/src/serve/daemon-status-health.ts` 构建）省略 `capabilities`、`limits`、`workspaces`、`security`、`runtime.sessions`、`runtime.permissions`、`runtime.channel`、`runtime.channelWorker`、`runtime.channelWorkers`、`runtime.transport`、`runtime.rateLimit`、`runtime.perf`、`runtime.metrics`、`runtime.nativeScanner` 与 `runtime.process`，仅返回：

```json
{
  "v": 1,
  "detail": "health",
  "generatedAt": "2026-12-14T14:00:00.000Z",
  "status": "ok",
  "issues": [],
  "daemon": {
    "pid": 12345,
    "uptimeMs": 46000000,
    "qwenCodeVersion": "0.30.0",
    "runId": "<uuid>"
  },
  "runtime": {
    "loading": false,
    "activity": {
      "activePrompts": 0,
      "pendingPrompts": 0,
      "queuedPrompts": 0,
      "lastActivityAt": null,
      "idleSinceMs": null
    },
    "memory": {
      "pressure": { "...": "..." }
    },
    "loadAdmission": { "...": "..." },
    "diskSpace": { "...": "..." }
  }
}
```

bootstrap 应用输出 `runtime.loading` 与可选 `error`，不输出 `runtime.memory` / `runtime.loadAdmission`；常规 runtime 下 `daemon.runId` 在不可用时省略，`runtime.memory`、`runtime.loadAdmission` 与 `runtime.diskSpace` 在不可用时省略（与 `detail=summary` 保持一致）。`runtime.diskSpace.mounts` 仅保留非 `ok` 的告警挂载点，使健康主机避免每次轮询序列化约 1 KB 的挂载路径与滞回阈值，同时在磁盘告警时完整保留侧栏健康条所需的逐挂载点告警上下文。健康主机典型载荷约 `1 KB`，随告警数量与告警挂载点增长（每个告警挂载点会增加完整挂载快照）。

#### `metricsSince=<timestampMs>` 过滤契约

- 仅当 `detail !== 'health'`、`includeMetrics !== false` 且 `metricsSince !== undefined` 时生效。
- 仅返回 `runtime.metrics.series` 中 `bucket.t > metricsSince` 的桶。
- 只要指标采集器处于启用状态（存在 `getMetricsSeries` 或 `getSlowRoutes`），即使过滤后 `series` 为空数组 `[]`，仍保留 `runtime.metrics` 对象，以便客户端区分「暂无新桶」与「服务端未启用 metrics」。
- `runtime.metrics.slowRoutes` 继续在每次轮询返回当前慢路由热点摘要。

#### SDK 与 Web Shell 集成

- **SDK（`DaemonClient` / `query-suffixes.ts` / `types.ts` / `daemon-status-health-types.ts`）**：
  - 将 `DaemonStatusReportDetail` 扩展为 `'health' | 'summary' | 'full'`，新增 `DaemonStatusHealthReport`，并在 `DaemonStatusRequestOptions` 新增 `metricsSince?: number`。
  - 对 `DaemonClient.daemonStatus` 提供类型重载：`'health'` 返回 `Promise<DaemonStatusHealthReport>`，而 `'summary'` / `'full'` / 默认调用仍返回 `Promise<DaemonStatusReport>`（对现有调用方零破坏）。
  - 在 `daemonStatusQuerySuffix` 中支持输出 `detail=health` 以及合法非负安全整数 `metricsSince=<n>`（当 `detail === 'health'` 或 `includeMetrics === false` 时省略 `metricsSince`）。
- **后台健康轮询（`useDaemonHealthSummary.ts`）**：
  - 通过 `workspace.capabilities?.features.includes('daemon_status_lightweight')` 探测能力。
  - 若支持且当前 `client` 未触发降级锁存，则调用 `loadDaemonStatus('health')`。
  - 否则（能力未知或旧版 Daemon）自动回退至 `loadDaemonStatus('summary', { includeMetrics: false })`。
  - 防御性降级：若 `'health'` 请求因旧服务端返回 HTTP `400` 且错误码为 `'invalid_detail'`，则针对当前 client 实例锁存降级标记并立即使用 `'summary', { includeMetrics: false }` 重试一次。
- **弹窗增量曲线缓存（`daemon-metrics-series-buffer.ts` + `useDaemonStatusReport.ts` + `DaemonStatusDialog.tsx`）**：
  - 新增纯辅助模块 `daemon-metrics-series-buffer.ts`，维护 `{ instanceKey?: string; buckets: DaemonMetricsSeriesBucket[]; lastTimestamp?: number; seeded: boolean }`（`instanceKey` 优先使用 `daemon.runId`，缺少 `runId` 时退化为 `daemon.pid`）。
  - 缓存上限固定为 `MAX_DAEMON_METRICS_SERIES_BUCKETS = 180`（与服务端 `DaemonMetricsRing` 对齐）。
  - 合并语义：
    - 全量拉取（未携带 `metricsSince`）：按 `t` 去重（同时间戳保留新桶）、升序排序并裁剪保留最新 `180` 桶，覆盖本地缓存并记录 `instanceKey` 与 `lastTimestamp`。
    - 增量拉取（携带 `metricsSince`）：
      - 若缓存已初始化后 `instanceKey` 发生变化（Daemon 重启），立即丢弃旧进程缓存并通知 hook 发起一次无 `metricsSince` 的全量补偿拉取，以补齐新 Daemon 已产生的早期桶。
      - 若响应中省略了 `runtime.metrics`，则清空本地缓存且不拼接过期数据。
      - 否则将增量桶与本地缓存按时间戳 `t` 合并去重、升序排序（兼容时间戳乱序），裁剪至最新 `180` 桶，更新 `lastTimestamp`，并合成为完整的 `report.runtime.metrics.series`。
  - 在 `useDaemonStatusReport` 中新增可选开关 `incrementalMetrics?: boolean`（仅在 `detail === 'summary'` 且支持 `daemon_status_lightweight` 时生效），并在 `DaemonClient` 实例变化或关闭增量模式时自动重置缓存并递增序号令牌。
  - 在 `DaemonStatusDialog.tsx` 中仅为 `summary` 的 `useStatusReport` 传入 `incrementalMetrics: true`（单行改动）。

### 3.2 `GET /session/:id/stats` 与 `GET /session/:id/tasks` 条件 ETag / `304`

#### 服务端辅助模块（`packages/cli/src/serve/server/session-status-etag.ts`）

新建独立辅助模块（控制 `routes/session.ts` 净增行数），导出：

- `computeSessionStatsEtag(stats: ServeSessionStatsStatus): string`
  - 排除墙钟衍生的 `durationMs`，保留全部稳定业务字段（`v`、`sessionId`、`workspaceCwd`、`sessionStartTimeMs`、`promptCount`、`models`、`sources`、`tools`、`files`、`skills`、`usageHistory`、`usageHistoryTruncated`、`executionSpans`、`executionSpansTruncated` 及后续新增字段）。
  - 输出弱 ETag `W/"ss-<22 位 base64url sha256>"`。
- `sendSessionStatsConditional(req: Request, res: Response, stats: ServeSessionStatsStatus): void`
  - 设置 `ETag` 与 `Cache-Control: private, no-cache`。
  - 使用 `matchesIfNoneMatch(req.header('if-none-match'), etag)` 校验：命中则 `res.status(304).end()`；未命中则 `res.status(200).json(stats)`（含最新 `durationMs`）。
- `computeSessionTasksEtag(payload: SessionTasksConditionalPayload): string`
  - 排除顶层 `now`。
  - 对 `tasks` 与可选 `subSessions` 中的每一项：若 `endTime === undefined`（运行中/未结束），排除墙钟衍生的 `runtimeMs`，保留 `startTime`、`status`、`stats`、`recentActivities`、`eventCount`、`lastEventTime`、`droppedLines`、`recentLogs`、`events`、`dispatches`、`phaseVisits`、`pendingApprovals`、`error` 等全部状态字段；若 `endTime !== undefined`，保留终态 `runtimeMs` 与 `endTime`。
  - 原样保留 `scheduledTasks`（含 `nextRunAt`、`lastFiredAt`、`enabled`、`gate`）。
  - 输出弱 ETag `W/"st-<22 位 base64url sha256>"`。
- `sendSessionTasksConditional(req: Request, res: Response, payload: SessionTasksConditionalPayload): void`
  - 设置 `ETag` 与 `Cache-Control: private, no-cache`。
  - 命中 `If-None-Match` 返回空体 `304`，否则返回完整 `200` JSON（含最新 `now` 与 `runtimeMs`）。

错误路径（`403`、`404`、`500` 等）沿用既有错误处理，不设置 `ETag` 或 `private, no-cache`。

#### 路由接入（`packages/cli/src/serve/routes/session.ts`）

- `GET /session/:id/stats`：将 `res.status(200).set('Cache-Control', 'no-store').json(...)` 改为调用 `sendSessionStatsConditional(req, res, await runtime.bridge.getSessionStatsStatus(sessionId))`。
- `GET /session/:id/tasks`：将构造后的响应体（无论是否带 `includeSubSessions=true`）交给 `sendSessionTasksConditional(req, res, payload)`。

#### 客户端接入（`packages/sdk-typescript/src/daemon/DaemonClient.ts`）

为以下三个方法开启 `conditionalGet: true`：

- `sessionTasks`
- `sessionWorkflowTasks`
- `sessionStats`

`DaemonClient.fetchConditionalJson` 以 `${effectiveMode}:${url}` 作为 `DaemonEtagCache` 缓存键，天然按会话 ID 与查询参数变体（`includeWorkflows`、`includeSubSessions`、`includeRemoteSubSessions`）隔离缓存。命中 `304` 时直接返回缓存对象，服务端 `access-log.ts` 会自动聚合这些 `304` 轮询日志。

## 4. 设计决策与权衡

1. **单一能力标签 `daemon_status_lightweight` 而非拆成多个标签**
   - 理由：`detail=health` 与常规 runtime 的 `metricsSince` 在 `/daemon/status` 上原子化同步上线，单标签可避免进一步膨胀本就庞大的 `capabilities.features` 列表。
2. **在 `detail=health` 中过滤 `diskSpace.mounts` 仅保留告警挂载点**
   - 理由：侧栏健康条仅在 `diskSpace.level !== 'ok'` 时消费 `mounts`，而健康主机上完整的挂载点数组会额外消耗约 1 KB 路径与滞回阈值；过滤后既让健康态载荷保持约 `1 KB`，又完整保留 `DiskSpaceSnapshot` 类型结构与告警时的逐挂载点文案（每个告警挂载点都会增加其挂载快照）。
3. **弱 ETag 排除墙钟衍生字段（`durationMs`、`now`、运行中任务的 `runtimeMs`）**
   - 理由：符合 RFC 9110 弱验证器（`W/"..."`）对语义等价表示的定义；保留不可变的 `sessionStartTimeMs` / `startTime` 让实时 UI（`ComposerTaskChips`、`AgentWorkflow`）继续本地计时，同时任何真实业务变化（轮次、工具调用、日志、监控事件、任务结束/取消、定时任务触发）均立即使哈希变化并返回 `200`。
   - 权衡：仅直接渲染响应 `task.runtimeMs` 且未本地 tick 的视图，在运行中任务无任何日志/事件推进时不会每 4 秒刷新耗时文本。
4. **将增量曲线缓存封装进 `useDaemonStatusReport`**
   - 理由：`DaemonStatusDialog.tsx` 仅需一行改动，且不破坏所有 mock `useStatusReport` 的弹窗测试。

## 5. 风险与缓解措施

- **旧版 Daemon 收到 `detail=health` 返回 400**：通过 `daemon_status_lightweight` 能力探测门控，并增加单连接运行时 `400 invalid_detail` 降级锁存与即时重试兜底。
- **弹窗打开期间 Daemon 重启导致 `metricsSince` 超前或混入旧进程曲线**：通过跟踪 `daemon.runId`（缺省时退化至 `daemon.pid`），一旦变更即清空旧缓存并触发一次无 `metricsSince` 的全量补偿拉取。
- **时钟回拨或桶乱序**：客户端按时间戳 `t` 归并去重、升序排序并严格裁剪至最新 180 桶。
- **大文件触发 TS 体积棘轮**：新增逻辑全部抽入独立 `kebab-case.ts` 模块，并跑 `node scripts/ts-file-size-ratchet.mjs` 守卫验证。

## 6. 验证计划与验收标准

### 自动化验证

- `npm run build && npm run typecheck`
- `node scripts/ts-file-size-ratchet.mjs`
- `process-env-guard.test.ts`、`rest-integration-docs-contract.test.ts`、`capabilities-docs-contract.test.ts`、`capability-parity.test.ts`
- `packages/cli`、`packages/sdk-typescript`、`packages/web-shell` 聚焦 Vitest 单测：
  - `GET /daemon/status?detail=health` 载荷字段、告警挂载点过滤、与 `summary` 等价的告警汇总、bootstrap 一致性及 `metricsSince` 严格校验与过滤
  - `useDaemonHealthSummary` 能力探测、旧版回退、`client === undefined` 兼容与 `400 invalid_detail` 运行时回退
  - `daemon-metrics-series-buffer` 与 `useDaemonStatusReport` 增量合并、180 桶上限裁剪、乱序处理及 `runId`/`pid` 变化全量重置
  - `/session/:id/stats` 与 `/session/:id/tasks` 跨墙钟弱 ETag 稳定、`If-None-Match` 命中 `304`、业务状态变更立即 `200`、`Cache-Control: private, no-cache` 及 `DaemonClient` `conditionalGet` 缓存复用

### 本地真实环境端到端实测（隔离 `HOME`）

在隔离临时 `HOME` 下启动本 worktree 构建出的真实 `qwen serve`，定量实测前后对比：

1. `GET /daemon/status?detail=health` 对比 `GET /daemon/status?metrics=0`：健康主机响应字节数约 `1 KB`（对比 `~10.9 KB`，随告警与告警挂载点增长）及响应延迟。
2. `GET /daemon/status?metricsSince=<ts>` 对比全量 `detail=summary`：验证增量单桶载荷 `< 1 KB` 及非法值返回 `400 invalid_metrics_since`。
3. 通过 `DaemonClient` 连续请求 `GET /session/:id/tasks` 与 `GET /session/:id/stats`：验证首轮 `200` → 跨墙钟次轮 `304`（响应体 `0 B`，含运行中后台 shell 任务）→ 会话状态变更后立即回 `200`。
4. 实测完成后确认清理全部临时 daemon 进程与临时目录。
