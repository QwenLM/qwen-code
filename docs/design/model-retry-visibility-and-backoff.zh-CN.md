# 模型重试可见性与退避治理设计

[English](model-retry-visibility-and-backoff.md) | [简体中文](model-retry-visibility-and-backoff.zh-CN.md)

状态：已实现（S1–S4 已在本地集成分支 `feat/retry-ux-integration` 合流；基线 `origin/main @ 8c7e1097e5f7`，2026-12-16）

## 问题陈述

当模型服务商或代理网关持续返回 HTTP `429` 或 `503`（例如代理账号池耗尽 `503 auth_unavailable: no auth available`）时，daemon 托管的 Web Shell 会话会表现为长达数十分钟的静默“停顿”：

1. **双层重试乘法放大（`7 × 11 = 77` 次尝试）**：内层 `retryWithBackoff`（`DEFAULT_RETRY_OPTIONS.maxAttempts = 7`）先执行 7 次尝试再抛出 `429`/`503`；外层 `LlmChat` 通过 `isRateLimitError`（`RATE_LIMIT_ERROR_CODES` 包含 `429` 与 `503`）接住后执行最多 10 轮长退避（`60s → 120s → 240s → 300s`），且每次休眠结束后又重新进入内层 7 次循环。
2. **代理 `503 auth_unavailable` 被当作普通限流处理**：账号池枯竭型 503（常嵌套不可重试上游 4xx，如 `404 NOT_FOUND`）会让会话空等 20–40 分钟以上，而不是在短窗口内尽快暴露失败。
3. **ACP / daemon / Web Shell 链路重试静默**：TUI 与 headless 模式都会消费 `StreamEventType.RETRY`（`retryInfo`），但 ACP `Session.ts` 仅重置内部流状态，未向 `acp-bridge`、daemon SSE、`/status` 或 Web Shell 发送任何通知。
4. **退避期缺乏主动脱困能力**：在 1–5 分钟退避休眠期间，Web Shell 用户无法触发 `skipDelay`（“立即重试”），且通过 `POST /session/:id/model` 切换模型既不会唤醒休眠，也不会改变当前重试轮使用的旧渠道。侧栏与 Session Overview 等机群视图也将卡在重试中的会话渲染为与正常执行完全一致的图标。

## 目标与范围边界

### 目标

- **S1（核心退避治理与重试元数据）**：通过按错误类型区分的外层 `maxAttempts` 预算消除内层 × 外层重试乘法放大（`503` 单次探活、`429`/`529`/无状态限流给予有界 4 次短突发，且不向 `retryContext` 泄漏 `singleAttempt`）；收窄代理 `503 auth_unavailable` / 嵌套不可重试 4xx 与默认建连 HTTP `429`/`529` 的外层退避上限，同时保留普通瞬时 `503` 与 `429` 的完整恢复能力；为 `RetryInfo` 补充 `statusCode` 与 `phase`，并把内层 HTTP 重试等待（`delayMs >= 2000` 或 `attempt >= 2`）及可跳过等待句柄透出到事件流。
- **S2（全链路实时重试可见性）**：ACP `Session` 发出 `qwen/notify/session/retry-status`，`acp-bridge` 维护内存 live `retryStatus`（转发 SSE `retry_status` 并挂入 `GET /session/:id/status`），Web Shell 复用现有 `StreamingStatus` 单行展示倒计时与紧凑原因，不增加额外纵向卡片。
- **S3（退避期主动脱困）**：新增 `POST /session/:id/retry-now`（`_qwencode/skip_retry_delay`）与 `StreamingStatus` 内联「立即重试」按钮；在非 `modelOverride` 锁定回合的重试休眠期调用 `setModel` 时，立即刷新下一轮模型/渠道配置并唤醒等待。
- **S4（机群级重试状态投影）**：在工作区会话列表（`/workspaces/:ws/sessions`）透出内存瞬时 `retryStatus`，在侧栏与 Session Overview 复用既有单个状态圆点槽位（琥珀色脉冲 + 无障碍文案与 tooltip），便于一眼定位卡在坏渠道的会话并配合批量切模型。

### 非目标

- 不在 Web Shell 中新增独立的重试警告卡片或顶部横幅（守住移动端与桌面端纵向视口空间）。
- 不对所有 HTTP `503` 一刀切 fail-fast（普通瞬时 `503 UNAVAILABLE` / `overloaded` 仍须可重试自愈）。
- 不将瞬时 `retryStatus` 持久化写入 `chats/*.jsonl`。
- 不在本专题重复建设跨渠道自动 fallback 与模型路由健康度评分（由独立的模型路由健康度专题承接）。

## 方案与设计决策

### S1：Core 重试层（`packages/core`）

- **按错误类型区分的外层探活预算（且不污染 `singleAttempt`）**：在 `LlmChat` 中，第 0 轮（`rateLimitRetryCount === 0`）保持完整内层 `retryWithBackoff` 重试（`maxAttempts = 7`），仅 `503 auth_unavailable` / 嵌套永久 4xx 在建连判定中直接跳过第 0 轮内层重试。进入 `rateLimitRetryCount > 0` 后，`makeApiCallAndProcessStream` 通过 `maxAttempts` 收紧内层尝试次数（同时维持 `boundedRetries: true` 以禁用 provider SDK 自带重试，而将 `singleAttempt: true` 严格保留给 `answerOnly`，避免外层重试意外关闭 OAuth 401 刷新或重定向处理）：
  - `503`（含 `503 auth_unavailable`、普通 `503 UNAVAILABLE` 以及响应体嵌套冲突错误码如 `429` 的 HTTP `503`）：每轮外层退避后 `maxAttempts = 1`（普通 `503` 最坏 `7 + 10 = 17` 次，`503 auth_unavailable` 含携带数字上游 401/403/404 码的响应在内最坏 `1 + 2 = 3` 次 / 45s，同时保留 `x-should-retry: false` 与 `maxRetries: 0` 即时失败）；内层预算与外层退避统一优先使用已解析的 HTTP 状态码，缺失时再回退响应体错误码。
  - 瞬时限流争用（`429`、`529` 或 `1302`/`1305` 等无状态限流）：每轮外层退避后给予有界短突发 `maxAttempts = 4`（`1.5s + 3s + 6s` 约 10.5s），既消除 `7 × 11 = 77` 放大，又避免持续 429/529 争用下单次探活频频撞车而直冲 120s/240s/300s 甚至耗尽全部 10 轮；短 `Retry-After`（<10s）在 `retryWithBackoff` 中对 `429`/`503`/`529` 一致生效，若外层轮次内响应携带 `Retry-After >= 10s`，则立即结束当前内层突发并交由外层统一安排等待，避免长 `Retry-After` 被 4 次尝试重复乘算。
  - 建连阶段 HTTP `529` 默认接入外层容量重试（无需显式配置 `retryErrorCodes: [529]`），而流中 SSE `529` 保持既有快速重放路径，`maxRetries: 0` 下的模型回退时机不变。
  - 在内层重试等待中热切模型时抛出 `RetryRouteSwitchedError` 为新路由重启干净的第 0 轮，确保新模型拥有独立完整的尝试预算、退避阶梯与 provider 配置，不继承旧模型已消耗的次数，同时在主循环与 `MAX_TOKENS` 恢复循环中保留已就绪的 `#9026` 合法空 `STOP` 接受标记。
- **收窄 `503 auth_unavailable` 与默认建连 HTTP `429`/`529` 的外层退避**：
  - `isAuthUnavailable503Error` 识别消息或 provider 消息包含 `auth_unavailable` / `no auth available` 或嵌套永久上游 4xx（`401`/`403`/`404`）的 HTTP `503`；`getStreamRateLimitRetryPolicy` 将其收紧至 `maxRetries <= 2`、`initialDelayMs <= 15_000`、`maxDelayMs <= 30_000`，且不放宽调用方原本更短的配置。
  - 对建连阶段 HTTP `429`/`529`（`streamEstablished === false`，第 0 轮内层已消耗约 76.5s）且路由未显式配置 `retryInitialDelayMs` / `retryMaxDelayMs` 的默认场景，`planStreamRateLimitRetry` 将外层退避收窄为带 `±25%` 抖动的 `15s → 30s → 60s`，避免并发任务齐步空等 5 分钟，同时仍按路由 `maxDelayMs`（300s）尊重服务端 `Retry-After`，并保持流中 SSE 限流（`streamEstablished === true`）与显式路由配置不变。
- **内层重试进度与可跳过等待**：`retry.ts` 通过 `createSkippableDelay` 在 `RetryAttemptInfo` 上暴露 `skipDelay`。`LlmChat.establishStreamWithRetryEvents` 将内层等待（`delayMs >= 2000 || attempt >= 2`）作为 `phase: 'http'` 且携带准确 `maxRetries`（`7`、`4` 或 `1`）与 `statusCode` 的 `StreamEventType.RETRY` 透出，并在消费队列前先检查流是否已成功或失败，避免流结束后补发过期重试事件。

### S2：ACP → `acp-bridge` → Daemon → Web Shell（`StreamingStatus`）

- **ACP 通知**：由独立的 `retry-status-notifier.ts` 负责清洗单行错误摘要（≤ 160 字符）并在缺少结构化状态码时兜底提取 HTTP 状态码；`Session.ts` 在 `StreamEventType.RETRY` 时发送 `qwen/notify/session/retry-status`（`active: true`），并在恢复内容/思考/工具输出、回合结束、报错或取消时发出经去重的 `active: false` 清除通知。
- **Bridge 与 REST 投影**：`acp-bridge` 校验会话归属（`ownsSession`），仅在内存 live session 上维护瞬时 `retryStatus`，广播 SSE `retry_status` 并在 `GET /session/:id/status` 透出可选 `retryStatus`，确保页面刷新或移动端切回标签页后立即恢复剩余倒计时。
- **Web Shell UI 与隔离约束**：`StreamingStatus` 只接收纯 `retryStatus` props（保持 `managed-host` 产物零 daemon 依赖），在原有单行状态条中按秒递减倒计时，确保移动端窄屏保留紧凑重试与倒计时信息，并补全 Web Shell 全量语言目录译文。

### S3：主动脱困控制

- **立即重试（`retry-now`）**：`Session.ts` 在重试休眠期间持有当前活跃的 `retryInfo.skipDelay` 句柄（恢复/结束/取消时清空），提供 ACP extMethod `_qwencode/skip_retry_delay`，经 `acp-bridge` 暴露为 `POST /session/:id/retry-now`，在 `StreamingStatus` 重试态内联渲染「立即重试」按钮。
- **退避期切模型热接管**：当非 `modelOverride` 锁定回合处于重试等待、且调用 `Session.setModel` 实际切换了模型、鉴权类型或渠道基址时，`LlmChat` 在下一轮重试前重新解析当前会话模型与 `ContentGenerator` 配置，并由 `Session` 立即触发 `skipDelay` 唤醒等待，免去“停止 → 切模型 → 重发/继续”三步操作；重复选择同一路由不会跳过当前退避等待。

### S4：机群状态投影

- **工作区会话列表**：`session-list.ts` 与 `session-list-live-fingerprint.ts` 将内存瞬时 `retryStatus` 投影至工作区会话摘要（纯内存态，零磁盘 I/O）。
- **侧栏与 Session Overview**：复用既有单个状态圆点槽位（`retryStatus` 活跃时切换为琥珀色脉冲，配无障碍标签与 tooltip 展示状态码及剩余时间）。重试中会话仍归属现有「运行中」筛选（不新增独立筛选按钮以防加宽筛选条），以琥珀圆点与重试文案做视觉区分并配合批量切模型统一迁移。

## 约束与风险

- **Managed-host 隔离**：`packages/web-shell` 的 `managed-host` 产物必须零 daemon 运行时导入（以 `npm run build:managed-host --workspace=@qwen-code/web-shell` 为门禁）。
- **超大文件净增行预算**：涉及 `Session.ts`、`llm-chat.ts`、`App.tsx`、`ChatPane.tsx`、`routes/session.ts` 时，纯逻辑抽到独立兄弟模块，控制超大文件净增行。
- **并发与竞态安全**：`skipDelay` 与退避期切模型热接管必须幂等，并在并发取消、流刚恢复或 `modelOverride` 锁定回合场景下安全退化。

## 验证计划与验收标准

- **S1**：`packages/core` 单测覆盖按错误类型区分的外层内探测上限（普通 `503` 为 `7 + N`、`503 auth_unavailable` 为 `1 + 2`、`429`/`529`/无状态限流为有界 4 次短突发且不污染 `singleAttempt`）、`503 auth_unavailable` 与默认建连 `429`/`529` 的外层退避收窄对比流中 SSE 及显式配置保持不变、内层进度与 `skipDelay`、abort 无定时器泄漏。
- **S2**：`acp-integration`、`acp-bridge`、`serve`、`sdk-typescript`、`web-shell` 单测覆盖通知发送与去重清除、归属守卫、`/status` 恢复、单行倒计时与非英语 locale 渲染，以及 `build:managed-host` 独立构建绿。
- **S3**：单测覆盖 `POST /session/:id/retry-now` 唤醒活跃等待（空闲时幂等返回 `200 { skipped: false }`），以及退避期 `setModel` 切渠道并立即唤醒且不干扰 `modelOverride` 锁定回合。
- **S4**：单测覆盖工作区会话列表指纹/投影 `retryStatus`，以及侧栏与 Session Overview 复用单圆点槽位展示重试态、零新增占宽。
- **端到端集成**：在 S1–S4 集成分支执行完整构建、类型检查与受影响测试集及真实运行态验证。
