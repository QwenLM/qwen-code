# Usage Dashboard 失败分析与配额窗口倒计时

[English](usage-dashboard-errors-and-quota.md) | [简体中文](usage-dashboard-errors-and-quota.zh-CN.md)

状态：已实现

## 问题背景

Daemon 状态弹窗中的 **用量（Usage）** 标签页（`GET /usage/dashboard` 及 Web Shell `UsageDashboardTab`）目前已呈现 Token 消耗、缓存读取占比、模型份额、技能调用与每日趋势，但缺少用户在排查模型请求失败与配额限流时最关注的两类运行信号：

1. **失败可观测性缺失**：`logApiError` 已能通过 `ModelFailureReason` 将失败归类为结构化原因（如 `rate_limited`、`quota_exceeded`、`authentication_failed`、`timeout`、`network_error`、`context_length_exceeded`、`server_error`），但历史会话记录仅保留未分类的按模型 `errors` 整数，且按请求 Token 账本（`token-usage-YYYY-MM.jsonl`）只记录成功响应。用户无法按 `Today / 7D / 30D` 查看失败率、错误类型分布、每日失败趋势及按模型失败排行。
2. **配额与限流复位倒计时缺失**：当上游返回订阅额度耗尽（`subscription_quota.reset_at`）、错误信息中的配额重置时间、HTTP 限流响应头（`anthropic-ratelimit-*`、`x-ratelimit-*`）或 `Retry-After` 冷却时间时，这些真实复位时间在当前回合结束后即丢失，未在用量看板中以实时倒计时呈现。

## 目标与非目标

### 目标

- 按 runtime root 持久化结构化 API 失败事件，不落盘原始错误正文，不改动现有 `token-usage-YYYY-MM.jsonl`、`usage_record.jsonl` 与 Rust 扫描器协议。
- 在 `buildUsageDashboard` 中向后兼容地新增 `errors` 聚合，完整覆盖 `today`、`week`、`month` 及指定 `date` 单日查询，并在不双计的前提下兼容历史会话记录的 `errors` 计数。
- 提取并持久化真实观测到的配额与限流窗口信号（`quotaWindows`），标明来源并自动过滤已过期窗口。
- 在 Web Shell `UsageDashboardTab` 中提供克制的 `Overview | Errors` 分段视图切换，并在存在真实配额/限流信号时展示预警色与分钟级自动刷新（`document.hidden` 时暂停）的复位倒计时。

### 非目标

- 在上游未返回利用率、剩余额度或重置时间时编造百分比、余量或假倒计时。
- 修改预编译的 Rust 会话扫描器二进制或 `usage-summary.v2.json` 缓存结构。
- 面向第三方上游账号/计费接口发起额外后台轮询请求。

## 真实数据来源与边界

### 本次直接采集并持久化的数据

| 信号                   | 来源                                                                                                             | 落盘产物                                          | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 结构化模型失败事件     | `logApiError`（`ApiErrorEvent`，受 `getUsageStatisticsEnabled()` 控制）                                          | `<runtimeBaseDir>/usage/api-errors-YYYY-MM.jsonl` | 记录 `failureReason`、`model`、`authType`、`statusCode`、`errorType`、`durationMs`、`executionId`、`sessionId`、`localDate`；绝不落盘原始 `error_message`。                                                                                                                                                                                                                                                                                              |
| 历史旧记录失败数       | 既有 `UsageSummaryRecord.models[model].errors`                                                                   | `usage_record.jsonl` 及转录回放                   | 按单条运行记录与已加载账本行对账：优先用 `requestExecutionIds` 执行 ID 匹配，任一侧缺少 ID 证据时才回退到该记录的 `[startTime, timestamp]` 时间窗，每条账本行最多抵扣一次。账本行保留真实 `localDate`；未匹配的旧记录误差归入该运行结束日的 `unknown` 原因桶；请求分母用对账后的失败总数替换既有旧记录错误数。                                                                                                                                           |
| 订阅额度耗尽           | `LoggingContentGenerator._logApiError` 中的 `subscriptionQuotaFromError(error)`（HTTP 402 `insufficient_quota`） | `<runtimeBaseDir>/usage/quota-windows.json`       | 持久化 `tier`（`lite`/`plus`/`pro`）、`window`（`weekly`/`subscription`）、`utilization: 1`、`status: 'exhausted'` 与 `resetAt`。                                                                                                                                                                                                                                                                                                                        |
| 配额耗尽错误文案       | `isQuotaExhaustedError(error)` / `failureReason === 'quota_exceeded'`                                            | `<runtimeBaseDir>/usage/quota-windows.json`       | 解析显式重置时间（ISO 8601 或 `MM-DD HH:MM:SS UTC`）及窗口描述（`1-week`、`5-hour`、`daily`、`monthly`）；两者均缺失的模糊文案不生成伪窗口。                                                                                                                                                                                                                                                                                                             |
| 失败响应中的限流响应头 | 失败请求挂在 `error.headers` / `error.response.headers` 上的响应头                                               | `<runtimeBaseDir>/usage/quota-windows.json`       | 解析 `anthropic-ratelimit-unified-{5h,7d}-*`、`anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-*`、`x-ratelimit-*-{requests,tokens}`、通用 `x-ratelimit-*` 及 `retry-after` / `retry-after-ms`。仅当存在合法 `limit > 0` 且 `0 <= remaining <= limit` 时才计算 `utilization`；`retry-after` 记录独立的 `throttled` 冷却窗口与 `resetAt`（不填 `utilization`），仅当已有 `throttled`/`exhausted` 窗口的 `resetAt` 覆盖整段等待时才去重。 |

### 留待后续上游链路扩展的部分

- **成功响应（HTTP 200）的限流响应头**：OpenAI、Anthropic 与 Gemini SDK 在常规流式/非流式路径下默认丢弃 HTTP 响应头。本次已提供纯函数 `extractQuotaWindowSignalsFromHeaders`，后续可在各 provider 传输层接入成功响应头并调用 `recordQuotaWindowSignals`，在触发 429/402 前即提前展示正常区间利用率。
- **各 Provider 专用配额查询接口**：不在本次范围内，用量看板不主动发起额外外部网络请求。

## 架构与存储设计

### 1. API 失败账本（`packages/core/src/services/usage-error-ledger.ts`）

- 与 `token-usage-YYYY-MM.jsonl` 同目录存放于 `<runtimeBaseDir>/usage/api-errors-YYYY-MM.jsonl`，复用 `jsonl.writeLine` 的互斥锁追加写入。
- `logApiError` 在与 `recordTokenUsageFromApiResponseBestEffort` 相同的 `config.getUsageStatisticsEnabled()` 条件下调用 `recordApiErrorFromEventBestEffort(config, event, ownerSessionId)`（取记录失败时当前活跃的会话，与 UI 指标桶及持久化的运行记录保持一致，即使请求在流读取期间从会话 A 切换到了会话 B）。
- `loadApiErrorLedgerSince` 仅扫描覆盖 `[sinceLocalDate, today]` 的月份文件，自动跳过损坏行，并按 `(sessionId, executionId)` 去重（缺失 `executionId` 时回退到记录 `id`）。
- `loadApiErrorLedgerAcrossRoots` 仅从 `loadUsageDashboardSources` 已解析的受信任 runtime roots 中通过 `Storage.runWithResolvedRuntimeBaseDir` 读取，严格保持多工作区信任隔离。

### 2. 配额窗口追踪（`packages/core/src/services/quota-window-tracker.ts`）

- 存放于 `<runtimeBaseDir>/usage/quota-windows.json`，通过按路径串行化的写入链与 `atomicWriteJSON`（`0o600`）原子落盘，最多保留 64 条，并对过期超 24 小时的条目自动裁剪。
- `LoggingContentGenerator._logApiError` 调用 `recordQuotaWindowSignalsFromErrorBestEffort`（未提取到真实信号时零磁盘 I/O）。
- 活跃窗口过滤（`filterActiveQuotaWindows`）：
  - 带 `resetAt` 的窗口仅在 `Date.parse(resetAt) > nowMs` 且 `resetAt - observedAt <= 31 天` 时视为活跃；超过 31 天的未来 `resetAt` 在解析阶段即被拒绝，已过去的 `resetAt` 视为过期（活跃过滤时剔除）；
  - 不带 `resetAt` 的观测在 `observedAt` 后 24 小时内有效。
- 排序规则：严重程度降序（`exhausted` > `critical` > `throttled` > `warning` > `normal`），其次按 `resetAt` 升序，再次按 `observedAt` 降序。
- 同一窗口 ID 的信号会先合并再去重冷却窗口，保留更高严重级别、更高利用率（传入窗口胜出时同时采用其 remaining/limit）与较晚的明确 `resetAt`，不再丢弃较早信号给出的重置时间。正文中明确写出的 `5-hour`/`5h` 与 `7-day`/`7d` 配额与统一响应头共用模型级 `5h`/`7d` ID（订阅级 `weekly` 保持独立），Anthropic 与 `x-ratelimit` 两组响应头产生的重复利用率桶也全部进入同一合并逻辑。落盘合并时，较新同 ID 观测优先保留自己的显式 `resetAt`（更短的冷却窗口可覆盖旧的长截止时间），仅在省略时才沿用存储中仍处于未来的 `resetAt`，同时保留较新的状态/利用率/观测时间。若存储窗口的重置时间已经过去，则直接采用新观测，不再继承旧周期的利用率、remaining 或 limit。
- `Retry-After` 冷却提取独立于利用率桶窗口：正常利用率桶（如 20%、5 秒重置）不会屏蔽 429 的 `Retry-After: 120` 冷却窗口；仅当合并后的最终 `throttled`/`exhausted` 窗口（额度桶、订阅配额或配额错误文案）的 `resetAt >= retryAfterResetAt` 时才去重。

### 3. Dashboard 聚合与路由（`usage-dashboard-service.ts`、`usage-dashboard-errors.ts` & `usage-stats.ts`）

- `UsageDashboard` 新增两个向后兼容的可选字段：
  - `errors?: UsageDashboardErrors`（`totalRequests`、`totalFailed`、`errorRate`、`byReason`、`daily`、`byModel`）
  - `quotaWindows?: UsageQuotaWindow[]`（无活跃窗口时省略）
- `buildUsageDashboardErrors` 独立存放于兄弟模块 `usage-dashboard-errors.ts`；`buildUsageDashboard` 通过 options bag（`BuildUsageDashboardOptions`）接收 `errorRecords` 与 `quotaWindows`，不再追加尾部位置参数。
- `buildUsageDashboard` 按单条运行记录（而非按会话）先在全部已结束运行上对账失败账本，再按查询范围统计：
  - 匹配分为两阶段：先对所有账本行按 `requestExecutionIds` 执行 ID 精确归属，再让剩余行在双方至少一侧缺少 ID 证据时回退到记录的 `[startTime, timestamp]` 时间窗，并按每条运行未匹配失败容量（`matched < count`）做带容量的最大二分匹配与增广路径重分配：只有一个候选的账本行就地占用容量（无法改派），运行仍有余量时直接分配，单次搜索中每条运行至多访问一次。因此只能落入某一条运行的后续账本行可以把先前歧义匹配改派出去，结果不依赖账本行顺序，且单个运行对应大量未匹配失败（含账本行数超过其失败容量）时也保持线性而不会退化为三次方。账本行归属在全部已结束运行上确定，因此单日查询也知道其对应运行位于范围外，而不会把该账本行错配给范围内的另一条运行；只有日期落入查询范围的失败与旧记录盈余才计入统计；
  - 范围之内的账本行按真实 `localDate` 计入；范围之外的账本行仍参与运行匹配，使跨午夜单次运行不双计，同时同一会话早期运行的失败不会被后续运行的账本行抹掉；
  - 仅未匹配的旧记录盈余（`unit.count - unit.matched`）归入该运行结束日的 `unknown`（在 `byReason` 中可见）；
  - 总请求、按日与按模型分母用对账后的失败总数替换请求总数中已包含的旧记录错误数，确保 `errorRate` 始终落在 `[0, 1]`；
  - `summary.requests` 与 `errors.totalRequests` 保持一致；小时聚合器把错误账本失败按本地时间戳补入对应小时的请求桶与会话桶，概览及按日会话数也纳入错误账本会话，使仅有失败的会话在概览、按日与小时视图保持一致；存在无法定位到小时的历史运行汇总失败时仍保留 `partial=true` 提示；
  - 概览 `summary.requests` 返回与 `errors.totalRequests` 相同的对账后请求总数，避免两个视图不一致（如仅有错误账本时请求数不小于失败数）。
- `GET /usage/dashboard` 将 `entry.sources.errorRecords` 与 `entry.sources.quotaWindows` 放入 `buildUsageDashboard` 的 options bag，并在返回响应前按 `Date.now()` 再次过滤缓存中的 `quotaWindows`，确保 SWR 缓存命中时不会返回已过期的冷却窗口。

### 4. SDK 与 Web Shell UI

- `@qwen-code/sdk/daemon` 在 `packages/sdk-typescript/src/daemon/usage-types.ts` 中定义新增的 `DaemonUsageErrors`、`DaemonUsageErrorReason`、`DaemonUsageErrorDay`、`DaemonUsageErrorModel`、`DaemonUsageFailureReason`、`DaemonUsageQuotaWindow`、`DaemonUsageQuotaWindowStatus` 与 `DaemonUsageQuotaWindowSource` 类型，并由 `types.ts` 与 `index.ts` 重新导出；Web Shell daemon React SDK 同步导出。
- `UsageDashboardTab` 在既有 `[role="group"]`（`Today / 7D / 30D`）时间范围控件旁为 `Overview | Errors` 视图切换实现完整 WAI-ARIA tabs 模式（`role="tablist"`、带 `id`/`aria-controls`/roving `tabIndex` 与 Arrow/Home/End 键盘导航的 `role="tab"`，以及通过 `aria-labelledby` 关联的 `role="tabpanel"`）；仅当 `totalFailed > 0` 时在 `Errors` 标签旁展示克制的计数数字。旧版 daemon 响应省略 `errors` 时隐藏该切换入口，避免误报零失败。
- `UsageErrorsView` 呈现：
  - 活跃配额窗口（`UsageQuotaWindows`，无信号时静默隐藏）；
  - `errors` 缺失时显示明确的不可用提示（绝不显示零失败文案），仅在明确返回 `totalFailed === 0` 时展示干净空态；
  - 3 格 KPI（失败请求数、失败率、主要原因）、按日失败趋势（`daily.length > 1` 时复用 `SvgLineChart`）、按错误类型分布条及按模型失败明细表。
- `UsageQuotaWindows` 在无活跃窗口时返回 `null` 不占屏；存在活跃信号时渲染预警色标签（`normal`、`warning`、`critical`、`exhausted`、`throttled`），仅在存在真实 `utilization` 时展示进度条，并以分钟级定时器刷新复位倒计时——页面隐藏（`document.hidden`）时暂停，恢复可见时立即重算并重启定时器，归零后自动隐藏。客户端活跃过滤与服务端一致（无 `resetAt` 观测 24 小时过期，未来 `resetAt` 上限 31 天），倒计时单位后缀来自各语言字典；无 `resetAt` 窗口同样运行分钟定时器与可见性校准，页面持续打开也会在 `observedAt + 24h` 到期隐藏；定时器/监听门控仅在至少一个窗口活跃时开启，全部过期后自动清理。切到 Errors 面板时也会保留宿主传入的 notice 与紧凑加载进度。
- 图表日键按 UTC 解析与格式化，避免夏令时切换缩短多日跨度标签；配额倒计时与剩余额度不再给整段本地化句子强加 `dir="ltr"`。
- 全部新增文案集中在 `usage-errors-messages.ts`，覆盖 Web Shell 全部 6 种语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`、`ja`）。

## 约束与风险

- **时钟偏差**：倒计时基于上游 `resetAt` 与本地时钟差值计算；超过 31 天的未来 `resetAt` 会在解析阶段被拒绝（已落盘的超上限窗口也视为非活跃），已过去的 `resetAt` 视为过期并在活跃过滤时剔除。
- **SWR 缓存时效**：失败计数复用既有 `/usage/dashboard` 的 60 秒 SWR 缓存（支持 `?refresh=1` 强制刷新），已过期的 `quotaWindows` 会在每次响应时即时过滤。
- **未信任工作区隔离**：多 root 加载仅读取 `uniqueLedgerRoots` 下的 `api-errors-*.jsonl` 与 `quota-windows.json`，与 Token 账本保持同一信任边界。

## 验证计划与验收标准

- Core 单元测试（`usage-error-ledger.test.ts`、`quota-window-tracker.test.ts`、`usage-dashboard-errors-quota.test.ts`）：覆盖落盘、不持久化 `error_message`、去重、多 root 隔离、响应头/错误消息/订阅配额解析、旧记录无双计对账及活跃窗口过滤。
- CLI Serve 路由测试（`usage-stats.errors-quota.test.ts` 及既有 `usage-stats*.test.ts`）：验证 `GET /usage/dashboard` 返回 `errors`，并在 SWR 缓存命中期间自动滤除过期 `quotaWindows`。
- Web Shell 单元测试（`UsageDashboardTab.errors-quota.test.tsx` 及既有 `UsageDashboardTab.test.tsx`）：验证视图切换与 ARIA tab/tabpanel 关联及 Arrow/Home/End 键盘导航、趋势图/分布条/模型表渲染、空态、真实利用率与纯冷却窗口区分展示、分钟级倒计时刷新 + `document.hidden` 暂停 + 过期自动隐藏（含无 `resetAt` 窗口持续打开到期）、旧版 daemon 省略 `errors` 处理，以及全语言（含 `ja`）完备性与 `zh-TW` 无简体独有字形校验。
- `packages/core`、`packages/sdk-typescript`、`packages/serve`、`packages/web-shell` 按依赖链完成构建、类型检查与 lint 校验。
