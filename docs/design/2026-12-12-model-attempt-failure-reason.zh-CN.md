# 模型调用尝试的可展示安全失败原因

[English](2026-12-12-model-attempt-failure-reason.md) | [简体中文](2026-12-12-model-attempt-failure-reason.zh-CN.md)

状态：已实现（QwenLM/qwen-code#20045 PR 2），2026-12-12。

## 1. 问题与现状

在默认遥测配置（`telemetry.includeSensitiveSpanAttributes = false`）下，`LogToSpanProcessor`（`packages/core/src/telemetry/log-to-span-processor.ts`）会从桥接日志 Span 中移除 `SENSITIVE_ATTRIBUTE_KEYS`（`error`、`error.message`、`error_message`、`prompt`、`function_args`、`request_text`、`response_text`），以确保原始提供方报错文本、提示词与工具载荷不会出现在导出的链路中。同理，原生 `qwen-code.llm_request` Span 仅记录静态状态文案（`API call failed`、`API call aborted` 或 `Stream span timed out (idle)`）、`error_type` / `error.type` 以及 `error_status_code`。

这导致 Hosted Managed Agent（以及 CLI / ACP）会话中的模型调用失败或受控重试存在以下诊断缺口：

1. 导出的 `qwen-code.llm_request` Span 缺少与 `error_type` / `error.type` 和 `error_status_code` 并列的、稳定且可安全展示的失败原因码（例如在 HTTP 429 下区分临时限流与配额耗尽，在 HTTP 400 下区分上下文超长、内容审核拦截与普通无效请求，或描述无 HTTP 状态码的流空闲超时与传输失败）。
2. 桥接后的 `qwen-code.api_error` 与 `qwen-code.api_retry` Span 在默认配置下会剥离 `error_message` / `error.message`，消费端仅能看到原始异常类名（如 `Error`、`APIError`）和可选状态码，缺少文档化、可本地化的原因码。
3. Core 已有受控的重试与错误分类工具（`packages/core/src/utils/retryErrorClassification.ts`、`quotaErrorDetection.ts`、`contextLengthError.ts` 及 `InvalidStreamError`），但尚无面向遥测边界、基于封闭白名单且 fail-closed 的模型失败原因分类器。

## 2. 目标与范围边界

### 目标

- 在 `packages/core/src/telemetry/constants.ts` 中定义统一且文档化的低基数属性名（`failure_reason`）与封闭的 `ModelFailureReason` 词表，供调用方安全展示与本地化。
- 实现纯函数、fail-closed 的分类器（`packages/core/src/telemetry/model-failure-reason.ts`），复用现有错误检测能力（`classifyRetryError` + `toRetryDiagnostics`、`isQuotaExhaustedError`、`isContextLengthExceededError`、`InvalidStreamError`、`getRateLimitErrorDetails`），确保绝不输出原始提供方报错文本或任意上游错误码。
- 在所有模型调用尝试的追踪信号上，与错误类型和状态码并列上报 `failure_reason`：
  - 原生 `qwen-code.llm_request` Span（`endLLMRequestSpan` / `LoggingContentGenerator`，覆盖非流式失败、流建立失败、流中失败、流空闲超时与取消）。
  - `qwen-code.api_error` 日志事件（`ApiErrorEvent` / `logApiError` / `LoggingContentGenerator._logApiError`）。
  - `qwen-code.api_retry` 日志事件（`ApiRetryEvent` / `logApiRetry`）。
- 保持默认敏感属性过滤策略不变（`telemetry.includeSensitiveSpanAttributes` 默认仍为 `false`；`LogToSpanProcessor` 继续过滤 `SENSITIVE_ATTRIBUTE_KEYS`，同时保留 `failure_reason`、错误类型与状态码）。
- 在 `docs/developers/development/telemetry.md` 中完整文档化该属性与封闭词表。

### 非目标（不在 PR 2 范围内）

- 扩展 `managed-agent-server` / WebShell 的 `getWebShellToolDetails` 读取能力（由 #20045 PR 3 处理）。
- 修改重试决策、重试次数、退避延迟、模型回退逻辑或 UI/WebShell 错误展示。
- 将 `failure_reason` 加入指标标签（避免指标高基数风险），或改动 `QwenLogger` RUM 载荷。
- 放宽默认敏感属性排除规则（`error`、`error.message`、`error_message`、`prompt`、`function_args`、`request_text`、`response_text` 默认仍排除）。

## 3. 设计方案

### 3.1 属性名与封闭词表（`packages/core/src/telemetry/constants.ts`）

在 `qwen-code.llm_request`、`qwen-code.api_error` 和 `qwen-code.api_retry` 上统一使用规范属性名 `MODEL_FAILURE_REASON_ATTRIBUTE = 'failure_reason'`，与 `error_type` / `error.type` 及 `error_status_code` / `status_code` / `http.status_code` 并列，消费端只需读取同一个属性键。

导出封闭集合 `MODEL_FAILURE_REASONS`、联合类型 `ModelFailureReason`、类型守卫 `isModelFailureReason(value)` 以及 `sanitizeModelFailureReason(value)`（对白名单外的任意值一律 fail-closed 降级为 `'unknown'`）：

| 原因码                    | 含义                                                                                                                                                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cancelled`               | 调用方中止/取消该次模型调用（`AbortError`、`APIUserAbortError`、`CanceledError`，或 `endLLMRequestSpan` 传入 `cancelled: true`）。                                                                                               |
| `authentication_failed`   | HTTP `401`，或提供方鉴权错误码/类型（`invalid_api_key`、`authentication_error`、`unauthorized`）。                                                                                                                               |
| `permission_denied`       | HTTP `403`，或提供方权限/授权错误码/类型（`permission_error`、`model_access_denied`、`forbidden`、`access_denied`）。                                                                                                            |
| `payment_required`        | HTTP `402`，或提供方计费/欠费错误码/类型（`billing_error`、`arrearage`、`payment_required`）。                                                                                                                                   |
| `quota_exceeded`          | 永久/分配额度耗尽（`qwen-oauth-free-tier-quota`、`allocated-quota-exceeded`、`isQuotaExhaustedError`、`insufficient_quota`）。                                                                                                   |
| `rate_limited`            | 临时限流（非配额耗尽的 HTTP `429`、提供方 `rate_limit_error`/`rate_limit_exceeded`、DashScope/Z.AI 1302/1305）。                                                                                                                 |
| `context_length_exceeded` | 输入/提示词超过上下文窗口（HTTP `413`、`context_length_exceeded`、`request_too_large`，或无状态码/400/413/422 下命中 `isContextLengthExceededError`）。                                                                          |
| `content_filtered`        | 内容安全或合规审核拦截（`content_filter`、`data_inspection_failed`、`response_data_inspection_failed`）。                                                                                                                        |
| `not_found`               | HTTP `404`（排除空体/网络包裹型瞬态 4xx）或提供方 `not_found_error` / `model_not_found`。                                                                                                                                        |
| `invalid_request`         | 其余 HTTP `4xx` 客户端拒绝或永久性无效请求提供方错误码（`invalid_request_error`、`invalid_parameter`）。                                                                                                                         |
| `timeout`                 | HTTP `408`/`504`、超时传输码（`ETIMEDOUT`、`UND_ERR_*_TIMEOUT`）、超时异常类（`APIConnectionTimeoutError`、`TimeoutError`、`StreamInactivityTimeoutError`、`StreamLifetimeExceededError`）或流空闲看门狗（`stream.timed_out`）。 |
| `overloaded`              | HTTP `529` 或提供方 `overloaded_error` / `overloaded`。                                                                                                                                                                          |
| `service_unavailable`     | HTTP `503`。                                                                                                                                                                                                                     |
| `server_error`            | 其余 HTTP `5xx`（`500`、`502` 等）或携带上游请求 ID 的无状态码网关错误（`upstream-error-without-status`）。                                                                                                                      |
| `network_error`           | 非超时的套接字/DNS/连接传输失败（`ECONNRESET`、`ECONNREFUSED`、`ENOTFOUND`、`UND_ERR_SOCKET`、`network-error`、`APIConnectionError`）。                                                                                          |
| `invalid_response`        | 畸形/空响应/降级流（`InvalidStreamError` 或瞬态空体 4xx `empty-body-4xx`）。                                                                                                                                                     |
| `unknown`                 | 无规则匹配或出口校验遇到白名单外值时的 fail-closed 兜底值。                                                                                                                                                                      |

### 3.2 纯函数分类器（`packages/core/src/telemetry/model-failure-reason.ts`）

`classifyModelFailureReason(error: unknown, context?: { authType?: string; statusCode?: number }): ModelFailureReason`：

- 顶层由 `try/catch` 保护并通过 `sanitizeModelFailureReason` 返回，确保异常 getter、循环引用或非 Error 对象不会抛出异常，也绝不会泄露原始字符串。
- 采用明确的优先级顺序以消除常见重叠误判：
  1. `InvalidStreamError` → `invalid_response`。
  2. 调用 `classifyRetryError(error, { authType })` + `toRetryDiagnostics(classification)`（并结合 `getRateLimitErrorDetails(error)` 与直接的 `.code`/`.type`/`.error` 字符串字段，仅用于匹配固定模式，绝不回显原值）。有效 `statusCode` 优先取 `diagnostics.statusCode`，缺失时回退到合法 HTTP `100..599` 的 `context.statusCode`。
  3. `diagnostics.reason === 'aborted'` → `cancelled`。
  4. 超时：命中 `TIMEOUT_TRANSPORT_CODES`（`ETIMEDOUT`、`UND_ERR_BODY_TIMEOUT`、`UND_ERR_CONNECT_TIMEOUT`、`UND_ERR_HEADERS_TIMEOUT`）、HTTP `408`/`504`、`timeout_error`/`request_timeout` 令牌，或在无状态码或 `408`/`504` 下命中超时异常类（`TimeoutError`、`APIConnectionTimeoutError`、`StreamInactivityTimeoutError`、`StreamLifetimeExceededError`、`/TimeoutError$/`）→ `timeout`。
  5. 配额耗尽（`qwen-oauth-free-tier-quota`、`allocated-quota-exceeded`、`isQuotaExhaustedError`、`insufficient_quota`/`quota_exceeded`）→ `quota_exceeded`（先于 `rate_limited`，避免 429 额度耗尽被误标为临时限流）。
  6. 非超时传输/网络（`transport-error`、`network-error`）→ `network_error`；瞬态 `empty-body-4xx` → `invalid_response`。
  7. 过载/不可用/限流：`capacity-overload` / HTTP `529` / `overloaded_error` → `overloaded`；HTTP `503` → `service_unavailable`；`rate-limit` / HTTP `429` / `rate_limit*` → `rate_limited`。
  8. 鉴权/权限/计费：HTTP `401` 或鉴权令牌 → `authentication_failed`；HTTP `403` 或权限令牌 → `permission_denied`；HTTP `402` 或计费/欠费令牌 → `payment_required`。
  9. 内容审核与上下文超长：内容审核令牌 → `content_filtered`；HTTP `413`、上下文超长令牌或在无状态码/400/413/422 下命中 `isContextLengthExceededError(error)` → `context_length_exceeded`。
  10. 未找到：HTTP `404` 或 `not_found_error`/`model_not_found` → `not_found`。
  11. 客户端请求无效：`client-error`、`permanent-provider-code` 或其余 HTTP `4xx` → `invalid_request`。
  12. 服务端错误：`server-error`、`upstream-error-without-status` 或其余 HTTP `5xx` → `server_error`。
  13. 无套接字错误码的连接异常类（`APIConnectionError`）→ `network_error`。
  14. 兜底 → `unknown`。

### 3.3 遥测信号传播

1. **`qwen-code.llm_request`（`packages/core/src/telemetry/session-tracing.ts` + `packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts`）**：
   - 在 `LLMRequestMetadata` 增加可选字段 `failureReason?: ModelFailureReason`。
   - 在 `endLLMRequestSpan` 中：
     - 当 `metadata.cancelled` 为 `true` 时，写入 `failure_reason = 'cancelled'`（与 `endToolSpan` 的 `tool.failure_kind = 'cancelled'` 对齐；Span 状态维持 `UNSET`，不写 `error_type` / `error.type`）。
     - 当 `!metadata.success && !metadata.cancelled` 时，写入 `failure_reason = sanitizeModelFailureReason(metadata.failureReason)`（未传或非法值统一降级为 `'unknown'`，与 `error.type = 'llm_error'` 对齐）。
     - 当 `metadata.success && !metadata.cancelled` 时，不输出 `failure_reason`。
   - 在 `LoggingContentGenerator` 中：
     - `generateContent` catch、`generateContentStream` 建流 catch 与 `loggingStreamWrapper` `finally` 错误分支均传入 `failureReason: cancelled ? undefined : classifyModelFailureReason(error, { authType: this.generatorAuthType })`。
     - `loggingStreamWrapper` 空闲超时回调传入 `failureReason: cancelled ? undefined : lastError !== undefined ? classifyModelFailureReason(lastError, { authType: this.generatorAuthType }) : MODEL_FAILURE_REASON_TIMEOUT`。

2. **`qwen-code.api_error`（`packages/core/src/telemetry/types.ts`、`loggers.ts`、`loggingContentGenerator.ts`）**：
   - 在 `ApiErrorEvent` 新增可选属性 `failure_reason?: ModelFailureReason`（构造函数接受可选 `failureReason?: ModelFailureReason` 并经 `sanitizeModelFailureReason` 校验）。
   - `LoggingContentGenerator._logApiError` 计算 `failureReason: classifyModelFailureReason(error, { authType: this.generatorAuthType })` 并传入 `new ApiErrorEvent(...)`。
   - `logApiError` 在 OTel 日志导出边界再次对非空 `event.failure_reason` 执行 `sanitizeModelFailureReason`。

3. **`qwen-code.api_retry`（`packages/core/src/telemetry/types.ts`、`loggers.ts`）**：
   - 在 `ApiRetryEvent` 新增 `failure_reason: ModelFailureReason`，在构造函数中统一由 `classifyModelFailureReason(opts.error, { statusCode })` 推导（兼容数字与 3 位数字字符串 `statusCode`），从而自动覆盖 `llm-chat.ts`、`client.ts` 与 `baseLlmClient.ts` 中的全部 4 处重试上报点，且无需改动行数棘轮锁定文件。
   - `logApiRetry` 在 OTel 日志导出边界再次执行 `sanitizeModelFailureReason`。

4. **默认脱敏边界（`packages/core/src/telemetry/log-to-span-processor.ts`）**：
   - 不放宽 `SENSITIVE_ATTRIBUTE_KEYS`。在默认 `includeSensitiveSpanAttributes = false` 下，继续移除 `error`、`error.message`、`error_message`、`prompt`、`function_args`、`request_text`、`response_text`，同时透传 `failure_reason`、`error_type`、`error.type`、`status_code`、`http.status_code`。

## 4. 约束与风险

- **纵深白名单校验**：所有 OTel 导出边界（`endLLMRequestSpan`、`logApiError`、`logApiRetry`）均通过 `sanitizeModelFailureReason` 校验，即使外部直接构造或篡改事件对象，也绝不可能把原始提供方错误文本、API Key 或任意上游错误码写入导出链路。
- **无循环依赖**：`constants.ts` 零依赖；`model-failure-reason.ts` 仅依赖 `constants.ts`、`utils/*` 和 `core/invalid-stream-error.ts`，均不反向依赖 `telemetry/*`。
- **不改变既有运行行为**：重试策略、回退规则、Span 状态语义（取消保持 `UNSET`、失败标记 `ERROR`）以及默认敏感属性过滤均保持不变。
- **文件行数棘轮合规**：不触碰 `scripts/ts-file-size-ratchet.json` 中任何锁定文件。

## 5. 验证计划与验收标准

- `npm run build && npm run typecheck`、`node scripts/ts-file-size-ratchet.mjs`、`prettier`、`oxlint`、`eslint --max-warnings=0` 全部通过。
- 单元测试覆盖：
  - `packages/core/src/telemetry/model-failure-reason.test.ts`：覆盖 HTTP 状态码（`401`、`402`、`403`、`404`、`408`、`413`、`429`、`4xx`、`500`、`502`、`503`、`504`、`529`）、429 配额耗尽与限流区分、上下文超长与内容审核拦截（含 HTTP 400 与无状态码 SSE 体）、传输与超时错误（`ETIMEDOUT`、`UND_ERR_*_TIMEOUT`、`ECONNRESET`、`APIConnectionTimeoutError`、`APIConnectionError`、`StreamInactivityTimeoutError`、`StreamLifetimeExceededError`）、`ResponsesHttpError`、`InvalidStreamError`、取消/中止、异常 getter 容错，以及证明原始错误文本/密钥/上游码绝不会出现在 `failure_reason` 中的 fail-closed 测试。
  - `packages/core/src/telemetry/session-tracing.model-failure.test.ts`：验证 `endLLMRequestSpan` 在失败时连同 `error_type`/`error.type`/`error_status_code` 输出白名单 `failure_reason`，缺省或非法值降级为 `'unknown'`，取消时输出 `'cancelled'` 且保持 `UNSET` 状态，成功时省略 `failure_reason`。
  - `packages/core/src/telemetry/log-to-span-processor.model-failure.test.ts`：在默认配置（`includeSensitiveSpanAttributes: false`）下端到端验证 `logApiError` 与 `logApiRetry` 经由 `LogToSpanProcessor` 桥接后，原始 `error`、`error.message`、`error_message`、`prompt`、`function_args`、`request_text`、`response_text` 仍被排除，而 `failure_reason`、错误类型与状态码正常导出，且被篡改的非法 `failure_reason` 会 fail-closed 降级为 `'unknown'`。
  - `packages/core/src/core/loggingContentGenerator/logging-content-generator.failure-reason.test.ts`：通过 `retryWithBackoff` 构造受控模型重试（第 1 次尝试 HTTP 429 失败并产生 `ApiRetryEvent` → 第 2 次尝试成功），以及流建立失败（HTTP 401）、流中失败（HTTP 503）、流空闲超时（`failure_reason: 'timeout'`）和用户取消（`failure_reason: 'cancelled'`），验证在默认遥测配置下导出的 `qwen-code.llm_request`、`qwen-code.api_error` 与 `qwen-code.api_retry` 均携带安全 `failure_reason`、错误类型和状态码，且 Span 中不包含任何原始提供方错误文本或用户提示词。
