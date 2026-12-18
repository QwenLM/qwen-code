# Daemon 模型路由健康度（双源：Model Provider 直供 + 本地观测）

[English](2026-12-16-daemon-model-route-health.md) | [简体中文](2026-12-16-daemon-model-route-health.zh-CN.md)

- **日期**：2026-12-16
- **状态**：已实现

## 1. 问题与现状

在 Qwen Code Daemon 中高并发运行多会话时，用户常为同一模型家族配置多个提供方（既有跨 `openai`/`anthropic`/自定义提供方的不同 `model.id`，也有完全相同的 `(authType, model.id)` 仅靠 `baseUrl` 区分的不透明 `qwen-route:v1:...` 路由）。当某个提供方变慢、频繁返回 `429` 限流或触发 `403` 额度耗尽时，运行中的会话已经观测到异常，但存在以下断层：

1. **速度与报错数据被锁在单会话内。** `LoggingContentGenerator` 虽已采集 `ttft_ms`、`generation_ms`、`output_token_count`、`status_code` 和展示安全的 `failure_reason`，但子进程回传 Daemon 的通道（挂在 `agent_message_chunk._meta` 上的 `apiActivityTracker`）只传递匿名进程级总计数，丢失了提供方路由维度。
2. **纯失败提供方无法实时上浮。** `apiActivityTracker.drain()` 依赖成功回复的 `usage` 帧搭便车；当提供方直接 `403` 秒败或持续 `429`/`5xx` 时，Daemon 侧收不到实时失败通知。
3. **缺少 Model Provider 直供健康信息的一等入口。** 许多聚合网关或模型提供方本身掌握更权威的全局速度、首字耗时与错误状态。架构必须同时支持 **Model Provider 直供**（权威源，无需本地估算）与 **Daemon 本地实时观测**（零配置兜底）。
4. **Web Shell 模型选择器仍是静态盲选。** 新建会话与存量会话切换共用输入框模型选择器，目前仅展示静态名称和上下文窗口，缺乏实时健康与速度依据。

## 2. 目标与范围边界

### 目标

- 定义统一的双源模型路由健康契约，显式区分数据来源（`source: 'provider' | 'local'`）。
- 在 `LoggingContentGenerator` 中按规范化路由键（`routeKey = getModelPreferenceKey(authType, modelId, baseUrl)`）实时发射成功与失败事件到 Daemon（排除内部后台请求、`timing_excluded` 调用与用户主动取消）。
- 在 Daemon 进程级 `ModelRouteHealthTracker` 中聚合跨所有 workspace 与子会话的本地滑动窗口指标（默认 15 分钟窗口、有界内存）及当前活跃会话并发数。
- 将 Model Provider 直供数据作为一等权威源接入：
  - `POST /daemon/model-health/provider`（受 Daemon 鉴权保护的推送接口，供 Model Provider/本地网关/监控探针上报）；
  - 可选的模型级 `healthUrl` 按需拉取（经 `fetchWithPolicy` 校验、带 TTL 缓存、绝不在后台盲目高频轮询）。
- 清晰的双源融合规则：存在未过期的 Provider 直供数据时，顶层速度/TTFT/错误率/状态直接采用 Provider 数据（`source: 'provider'`，不走本地估算）；但若本机近期刚发生硬性本地故障（HTTP `401`/`402`/`403`、鉴权/配额/计费失败，或晚于最近一次本地成功的连续 `>= 2` 次失败），顶层仍将状态置为 `unhealthy` 并透出本地错误，避免全局绿灯掩盖本机账号欠费/封禁。
- 暴露 `GET /daemon/model-health`（`process-global` 路由）及 SDK 方法（`DaemonClient.daemonModelHealth`、`DaemonClient.reportProviderModelHealth`）。
- 在 Web Shell 模型选择器（桌面 Popover + 移动端 Bottom Sheet）中内联紧凑的速度、TTFT、报错码与并发会话指标、明确区分来源的 tooltip、当前模型异常时的极小状态点，以及可选的「按状态与速度」排序切换，并严格保证 `managed-host` 产物零 daemon 运行时依赖。

### 非目标（留待后续切片）

- 逻辑模型路由池 / 自动选最优提供方与运行中自动故障转移（`S3`）。
- 异常渠道的一键跨会话批量迁移（`S4`）。
- Daemon 重启时全盘扫描历史会话 JSONL 回填健康度。

## 3. 方案设计

### 3.1 统一路由键与双源契约（`packages/core`）

- 新增 `packages/core/src/telemetry/model-route-health.ts`：
  - 复用 `getModelPreferenceKey(authType, modelId, baseUrl)` 作为规范化 `routeKey`，与 `ServeWorkspaceProviderModel.preferenceKey` 完全对齐，确保同名不同 `baseUrl` 的多提供方精确隔离不串台。
  - 通过 URL 解析提取脱敏 `endpointHost`（仅保留 `url.host`，绝不携带凭证、路径密钥或查询参数）。
  - 定义展示安全类型：`ModelRouteHealthSource`、`ModelRouteHealthStatus`、`ModelRouteHealthError`、`ModelRouteHealthMetrics`、`ModelRouteHealthEvent`、`ProviderModelHealthReport`。
  - 提供进程内轻订阅机制（`subscribeModelRouteHealth` / `emitModelRouteHealthEvent`），无订阅者时（普通 CLI）零额外开销。
  - 提供防御性解析器（`parseProviderModelHealthPayload`），统一解析 `POST /daemon/model-health/provider`、Provider `healthUrl` 响应或 `/v1/models` 风格条目中附带的 `health`/`metrics` 字段。`lastError.message` 仅作为 Provider 提供的限长（160 字符）展示文本接受；本机事件发射从不携带原始 Provider 错误正文。
- `ModelConfig`（`packages/core/src/models/types.ts`）新增可选字段 `healthUrl?: string`。
- `LoggingContentGenerator` 在非内部（`!isInternalPromptId(userPromptId)`）、非主动取消的请求完成与失败时即时发射 `ModelRouteHealthEvent`：
  - 带 `timing_excluded` 的成功请求不计入对话速度统计。
  - 失败请求在 `safelyLogApiError` 中立即发射，仅携带 `statusCode`、展示安全的 `failureReason` 与 `errorType`（绝不外泄原始错误正文）。

### 3.2 ACP 子进程 → Bridge → Daemon 通道（`packages/acp-bridge`、`packages/cli`）

- `packages/acp-bridge/src/status.ts` 定义 `MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD = 'qwen/notify/daemon/model-route-health'` 与运行时校验器。
- `acpAgent.ts` 仅在 Daemon 于初始化 `_meta[MODEL_ROUTE_HEALTH_META_KEY]`（`qwen.daemon.modelRouteHealth`）声明能力时订阅 `subscribeModelRouteHealth`，收到事件后以 fire-and-forget 方式发送 `connection.extNotification(...)`，销毁或重新初始化时取消订阅。
- `BridgeClient.extNotification` 校验并转发至 `onModelRouteHealth`，经 `SessionControlPlane` 汇入 `BridgeTelemetry.metrics.modelRouteHealth`。
- `run-qwen-serve.ts` 持有单一 Daemon 进程级 `ModelRouteHealthTracker`，通过 `createRuntimeBridgeTelemetry` 统一汇集主 workspace 与全部次级 workspace 的运行态观测。

### 3.3 Daemon 聚合、Provider 接入与路由（`packages/cli`）

- `packages/cli/src/serve/model-route-health.ts`（`ModelRouteHealthTracker`）：
  - **本地滑动窗口**：15 分钟（`900_000 ms`），每条路由最多保留 60 条样本，本地路由桶上限 256（按 `lastEventAt` 淘汰最久未用）；Provider 快照另行限制为 256 条，最多追踪 4096 个会话用于活跃会话归属。
  - **有效速度口径**：对齐 `tokenUsageTotals.ts`（有计时样本时按 `outputTokens / ((ttftMs + generationMs) / 1000)`，无计时字段时回退 `outputTokens / (durationMs / 1000)`），同时输出 `generationTokensPerSec` 与 `ttftP50Ms`。
  - **活跃会话数**：统计最近 5 分钟（`300_000 ms`）内最新一次模型请求落在该 `routeKey` 上的去重 `sessionId` 数量；会话切换模型并发出新请求后立刻从旧路由迁出。
  - **本地四态健康分级**：
    - `unknown`：`requests === 0`
    - `unhealthy`：连续失败 `consecutiveErrors >= 2`，或晚于 `lastSuccessAt` 的最新失败属于 `401`/`402`/`403` / `authentication_failed` / `permission_denied` / `payment_required` / `quota_exceeded`，或（`requests >= 3` 且 `errorRate >= 0.5`）
    - `degraded`：`errors >= 1`，或 `ttftP50Ms >= 6000`，或 `outputTokensPerSec < 12`
    - `healthy`：其余有样本路由
  - **Provider 数据接入与双源融合**：
    - 按 `routeKey`（以及未指定 `baseUrl` 时的 `(authType, modelId)` 兜底键）保存 Provider 直供快照，带有限 TTL（默认 `5 * 60_000 ms`，上限 `30 * 60_000 ms`）。
    - 当当前配置中存在模型 `healthUrl` 时，`refreshConfiguredProviderHealthUrls()` 先按 `allow-private` 网络策略解析目标（阻断元数据/链路本地/CGNAT/NAT64 地址并固定 DNS 解析结果），再按唯一 URL 缓存（默认 `30_000 ms`，`?refresh=1` 可强制刷新）经 `fetchWithPolicy` 3 秒超时拉取；单个 URL 不可达不影响其余路由与本地观测。
    - 融合视图：存在未过期 Provider 快照时顶层采用 `source: 'provider'`；仅含说明文本或显式 `unknown` 状态的 Provider 条目会让位于本机观测，避免遮蔽有用的本地指标。若本机近 5 分钟内刚出现硬性账号故障（401/402/403/鉴权/配额/计费失败，或晚于最近一次本地成功的连续 `>= 2` 次失败），顶层 `status` 降为 `'unhealthy'` 并展示本地 `lastError`，同时完整保留 `provider` 与 `local` 子对象。
- 路由（`packages/cli/src/serve/routes/daemon-model-health.ts`，归属分类：**process-global**）：
  - `GET /daemon/model-health`（支持 `?refresh=1` 强制刷新配置的 `healthUrl`）。
  - `POST /daemon/model-health/provider` 接收单条或 `{ routes: [...] }` 批量 Provider 健康上报（单次上限 128 条）。
  - 两条路由均走标准 Daemon 鉴权中间件并要求主 Daemon 连接/运行时凭据（`createPrimaryRuntimeCredentialGate`）；POST 路由还要求严格变更门禁。两条路由均在 `packages/cli/src/serve/server/telemetry.ts` 完成路由归一化。

### 3.4 SDK 与 Web Shell 交互（`packages/sdk-typescript`、`packages/web-shell`）

- `packages/sdk-typescript/src/daemon/model-health-types.ts` + `DaemonClient`：暴露 `daemonModelHealth({ refresh, signal })` 与 `reportProviderModelHealth(payload)`。
- **Managed-host 产物隔离**：
  - `packages/web-shell/client/components/model-health.ts` 与 `model-health-messages.ts` 为纯前端无 daemon 依赖模块，负责类型定义、紧凑指标格式化、区分来源的 tooltip 以及健康/速度排序。
  - `packages/web-shell/client/daemon/session/mappers.ts` 将 `preferenceKey`、`registryRouteKey` 与 `endpointHost` 透传至 `DaemonModelInfo`。
  - `packages/web-shell/client/daemon/workspace/hooks/useDaemonModelHealth.ts` 按需拉取 `/daemon/model-health`（展开选择器时触发并做并发去重），优先按 `preferenceKey`/`registryRouteKey` 精确映射至 `availableModels[i].id`，仅当 `(authType, baseModelId)` 在配置中唯一时兜底，杜绝同名多提供方串台。
- **选择器 UI（`ChatEditor.tsx`，桌面 Popover + 移动端 Sheet）**：
  - 输入框触发按钮默认零宽度增量；仅当当前选中模型处于 `degraded` 或 `unhealthy` 时显示 6px 状态点与悬浮提示。
  - Web Shell 设置 → 界面提供 `ui.showModelHealth`（默认关闭）。关闭时各窗格不查询健康度、不展示状态点、指标或排序按钮，Daemon 继续被动观测。修改设置无需刷新。
  - 开启后展开选择器时刷新健康度。保留桌面自适应列表，同行显示速度或错误码，不新增第二行。桌面悬停或手机点击指标即可查看来源、耗时、错误与活跃会话，不切换模型。没有数据时不占位。
  - 仅当至少 1 条模型存在健康数据时，在搜索栏旁显示轻量排序开关（`默认` / `按状态与速度`），默认不打乱原有肌肉记忆，切换后自动将健康且最快的提供方置顶、异常路由沉底。

## 4. 约束、风险与缓解

- **Managed-host 零 daemon 运行时约束**：全部 daemon 请求逻辑隔离在 `client/daemon/` 与 `App.tsx`；原本即耦合 daemon 的 `ChatPane` 调用健康 hook 并向 `ChatEditor` 下传可选 props，`ChatEditor` 仅接收可选 props 且保持零 daemon 运行时导入，通过既有 managed-host 守卫测试验证。
- **防密钥与敏感文本泄露**：`baseUrl` 哈希进 `routeKey`，对外仅暴露 `URL.host`；错误摘要仅含状态码与闭集 `ModelFailureReason`。本机发射绝不携带原始 Provider 错误正文；Provider 提供的 `lastError.message` 限长 160 字符并作为不可信展示文本渲染。
- **内存与请求边界**：本地路由 256、Provider 条目 256、追踪会话 4096、每路由样本 60、单次推送批量 128 均有明确上限；`healthUrl` 目标先按 `allow-private` DNS 固定策略解析再经 `fetchWithPolicy` 拉取，并具备去重、TTL 缓存与 3 秒超时。
- **既有回调参数兼容**：为 `BridgeClient` 新增 `onModelRouteHealth` 不改变既有回调（尤其是 `onTokenUsage`）的调用参数形状。

## 5. 验证计划与验收标准

1. **单元测试**：
   - Core：路由键一致性、host 脱敏、订阅/发射、内部与取消请求排除、Provider 载荷解析。
   - ACP Bridge：`MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD` 校验与 `BridgeClient` → `SessionControlPlane` → `BridgeTelemetry.metrics` 透传。
   - Daemon：滑窗速度（tok/s、TTFT P50）、四态分级、无成功帧时纯失败路由实时可见、跨切模型的活跃会话迁移、Provider 优先于本地估算、本地 403/连败保护、`GET /daemon/model-health` 与 `POST /daemon/model-health/provider` 鉴权与路由行为、`healthUrl` 缓存与超时容错。
   - SDK 与 Web Shell：同名多提供方精确映射不串台、紧凑徽章与双源 tooltip 文案、排序开关、触发器异常状态点，以及 managed-host 零 daemon 依赖检查。
2. **构建、类型检查与真实环境验证**：
   - 全仓 `npm run build` 与 `npm run typecheck` 通过。
   - 起隔离真实 `qwen serve` + 回环假模型网关，验证：(a) 本地多提供方速度与 403/429 即时归因，(b) Provider 推送与 `healthUrl` 作为 `source: 'provider'` 权威优先展示及本地 403 覆盖保护，(c) 真实 Chromium 桌面与移动端截图验证 Web Shell 选择器视觉与交互。
