# Managed Local 基于 OpenTelemetry 的逐请求模型遥测收口（PR 2 / 2）

[English](2026-12-22-managed-otel-per-request-telemetry.md) | [简体中文](2026-12-22-managed-otel-per-request-telemetry.zh-CN.md)

- **状态：** 已实现（拆分方案 PR 2 / 2；承接已合入的 [PR #21300](2026-12-18-managed-per-request-telemetry-parity.zh-CN.md)）
- **日期：** 2026-12-22
- **影响范围：** `packages/core`（`telemetry`、`loggingContentGenerator`）、`packages/serve`（`managed-local`）、`packages/web-shell`（`managed` Usage & Time 与 Trajectory P4）
- **非目标范围：** 零改动 `packages/managed-agent-server`（Java 控制面/持久化）、零 OpenAPI 契约改动、零核心业务表（`ma_session_record` / `ma_resource` / `ma_resource_ref`）侵入。

## 1. 背景与设计目标

PR #21300 已交付云端多租户与 `managed-local` 共同受益的 O(1) 会话级遥测契约（`statistics.version = 2` 输出速度累加器与权威 `promptCount`）。按照 PR #21300 的架构评审结论，逐请求明细观测（`UsageHistory` 分钟/回合表、200 样本趋势图、50 条失败细分、Trajectory P4 逐请求 Token/Context 曲线与突增洞察）统一基于 OpenTelemetry 收口，不再向 Managed Agent 核心事务库双写：

1. **采集层单一真源（`packages/core`）：** 在现有 `qwen-code.llm_request` OTel Span 上补齐 4 个缺失属性（`execution_id`、`llm_request.source`、`generation_ms`、`first_visible_offset_ms`），并通过 `gen-ai-usage.ts` `outputTokenCount` 统一归一化 `gen_ai.usage.output_tokens`；同时保留原始 `candidates_token_count` 以对齐本地 Daemon 吞吐口径。
2. **`managed-local` 本地零核心库侵入：** 增加轻量本地 OTel `SpanProcessor`（`LocalSessionLlmSpanProcessor`），仅将 `qwen-code.llm_request` Span 按 `session.id` 分片写入 `<managedDataDir>/telemetry/sessions/<sessionId>.jsonl`；支持多 `SpanProcessor` 与远程 OTLP/outfile 并存；通过 `LocalLlmRecordingSampler` 实现本地全量采样（`SamplingDecision.RECORD`，不改写远程 `SAMPLED` 标志）；单会话有界压缩（1,000 条 / 2 MiB），并在 Turn 与压缩结束时主动刷盘（`forceFlushTraces`）。
3. **无状态 TS 聚合纯函数共用：** 抽离与 `UiTelemetryService` 共用的 `accumulateGenerationTiming` 和 `classifyRequestFailureKind`，并在纯无状态 `aggregatePerRequestTelemetry` 中直接复用 `UsageHistory`，让本地 Daemon、`managed-local` 与未来云端 OTel/SLS 读面共用同一份口径实现。
4. **本地读面与 Web Shell 消费：** 仅在本地 Managed 网关持有后端（`localOps && dataDirectory`）时挂载只读 `GET /managed/local/telemetry/sessions/:sessionId`，在 `/managed/boot` 下发 `localTelemetryAvailable: true`，Web Shell 通过可选 `ManagedDiagnosticsProvider.getModelTelemetry` 接入 `ManagedUsageTab` 与 `managed-trajectory`（云端保持无缝回退）。

## 2. Span 属性补齐与本地存储设计

### 2.1 `qwen-code.llm_request` 新增/统一属性

| 属性                         | 语义与来源                                                                                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execution_id`               | `LoggingContentGenerator` 为每次请求生成的唯一 UUID                                                                                                                   |
| `llm_request.source`         | 当前 `ModelObservationScope` 的来源（`main` / `compression` / `hook`）                                                                                                |
| `generation_ms`              | `loggingStreamWrapper` 计算的非负整数流式生成窗口时长                                                                                                                 |
| `first_visible_offset_ms`    | 请求开始至首个可见输出的非负整数偏移时长                                                                                                                              |
| `candidates_token_count`     | 归一化前的原始 provider 候选输出 token 数；生成吞吐取 `candidates_token_count ?? 0`（与 Daemon `output_token_count` 完全一致），绝不用归一化后的 `output_tokens` 兜底 |
| `gen_ai.usage.output_tokens` | 经 `gen-ai-usage.ts` `outputTokenCount` 归一化（消除 Gemini/OpenAI 统计分叉；输出速度）                                                                               |
| `timing_excluded`            | 辅助请求计时上下文内为 true，使输出速度指标与 Daemon 一样排除该请求                                                                                                   |
| `stream.interrupted`         | 消费方在流完成前提前关闭时为 true；不属于提供方失败，也不计入已完成请求                                                                                               |

`gen_ai.usage.cache_read.input_tokens` 仍仅在 `cachedInputTokensReported === true` 时落盘，完整保留「未上报缓存」与「显式上报 0」的语义区分。

### 2.2 本地分片 OTel Exporter 与多 `SpanProcessor` 共存

- **纯本地模式（`telemetry.enabled === false` 且 `managed-local-serve.ts` 传入 `QWEN_MANAGED_LOCAL_TELEMETRY_DIR`）：** 启动极简 `NodeSDK`，使用 `LocalLlmRecordingSampler(new AlwaysOffSampler())` 仅记录 `qwen-code.llm_request` Span、`instrumentations: []`（不注入 HTTP/Undici 补丁）、空日志/指标导出器，仅挂 `[SessionIdSpanProcessor, LocalSessionLlmSpanProcessor]`。
- **共存模式（`telemetry.enabled === true` 且设置了本地目录）：** 保持外部 OTLP/outfile 的 Span、Log、Metric 导出器与 Instrumentation 原样运行，向 `spanProcessors` 追加 `LocalSessionLlmSpanProcessor`，并用 `LocalLlmRecordingSampler` 包装环境变量配置的采样器（仅对 `qwen-code.llm_request` 将 `NOT_RECORD` 提升为 `RECORD`，不置 `TraceFlags.SAMPLED`，远程采样率完全不受影响）。只要存在任一外部导出器（Span、Log 或 Metric），HTTP/undici Instrumentation 保持启用；SDK 一旦启动即安装 daemon 的 W3C fallback propagator（含纯本地采集）。外部遥测已启用但无法构造任何外部导出器时，告警提示外部 OTLP 导出已跳过，本地采集继续使用 `AlwaysOffSampler` 与 `instrumentations: []`。
- **Turn 结束刷盘：** `hosted-harness-session/turn.ts`（在终态 `wake()` 之前）与 `hosted-context-compression.ts`（`finally`）调用有界且不抛错的 `forceFlushTraces(500)`。
- **截断前保留完整本地标识：** `session-tracing.ts` 在 SDK 属性长度限制（`OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT`）生效前，以 Span 为键的 WeakMap 保存完整的 `sessionId`、`executionId`、`promptId`、模型名、请求来源、取消状态、规范化后的失败原因与原始错误类型；外部 OTLP 导出仍遵守原有限制，本地分片、模型键哈希、来源分类、取消判定与失败原因分类保持精确。本地失败原因复用与 Span 属性一致的词表规范化（成功或消费方中断时省略）；当 SDK 截断使 `error_type` 变短时，本地记录保留截断前的完整原始错误类型，使失败分类与本地 Daemon 一致，同时仍保持 HTTP 状态码优先。
- **终态语义对齐：** 消费方在流完成前关闭它（包括首次读取前）时，保留非成功 Span（`stream.interrupted: true`）与轨迹里的 `interrupted` 尝试。与 Daemon 一致，它既不计入 `UsageHistory` 的已完成 API 调用，也不算作提供方失败或计时样本。取消和提供方错误仍分别处理；`interrupted` Span 也保持非错误 OTel 状态（不再设 `SpanStatusCode.ERROR` / `unknown error`）。子代理 Span（带 `subagent_name` 或 `llm_request.context === 'subagent'`）即使在 `'main'` 模型观测作用域内执行也归为 `source: 'subagent'`，因而不会伪造主会话回合、`modelChange` 标记或投影为主会话 depth-0 轨迹请求；显式 `'compression'`/`'hook'` 来源优先于该归类，使子代理内压缩仍保留压缩标记。托管 side-query Span（`qwen-code.side_query: true` 且缺少标准 LLM 请求属性的原始 tracer Span）不写入本地会话记录，避免变成幽灵失败。
- **模型标识与趋势：** 展示模型可以是上游返回的实际版本。它与请求模型不同时，记录同时携带原始请求模型的稳定键，与 Managed 统计一致。面板从快照回退的计时样本中排除已匹配的内部和辅助请求，不丢弃未匹配的历史样本。
- **安全与磁盘边界：** 严格校验 `sessionId` 符合 `^[A-Za-z0-9._-]{1,128}$`（拒绝 `.` / `..`）；目录 `0o700`、文件 `0o600`，读写均经共享 no-follow 助手打开（POSIX 用 `O_NOFOLLOW`；Windows 用 `lstat`→`open`→`fstat` 身份校验，inode 不可验证时按空读 fail-closed）；单会话行数（含留存行）达到 1,200 或大小超过留存预算的 1.25 倍（默认 2 MiB）时经临时文件原子重命名压缩，从最新记录向前同时按条数（1,000）与 UTF-8 字节预算（2 MiB）裁剪并保留完整行。持久化字符串字段设长度上限（512 字符，模型 1,024），超大的最新记录会被跳过而不清空既有历史；压缩临时文件在重命名前执行 `datasync`、close/rename 失败时清理临时文件，并在首次写入时仅清扫 mtime 超过 1 小时宽限期的孤儿临时文件（绝不误删其它写入方正在写入的临时文件）。
- **Fast-path 打包隔离：** 读侧 JSONL 解析置于零 OTel 依赖的 `local-session-llm-store.ts`，确保 `managed-local-telemetry.ts` 不会把 `@opentelemetry/*` 拉入 `qwen serve` fast-path bundle。

## 3. 路由归属与 Web Shell 消费

- **路由：** `GET /managed/local/telemetry/sessions/:sessionId`
  - **归属：** 进程级本地 Managed 网关只读路由（与 `/managed/local/ops/*` 同位挂载于 `managed-local-gateway.ts` 与 `server.ts`，受 bearer 鉴权、Host/CORS 与主监听器 `403` 守卫保护；外部 `--managed-web-config` 网关绝不挂载）。
  - **语义：** 非法 `sessionId` 返回 `400 invalid_session_id`；缺失文件或符号链接返回空聚合 `200`；响应头带 `Cache-Control: no-store`。
- **`/managed/boot`：** 仅当 `localOps && dataDirectory` 时下发 `localTelemetryAvailable: true`；`ManagedStandaloneApp` 将其透传给 `createJavaManagedAgentProvider({ enableLocalTelemetry })`。
- **Usage & Time（`managed-usage-stats.ts` / `ManagedUsageTab.tsx`）：** 在单会话场景（含 `childSessionsIncluded === 0` 的零子会话 rollup）下，用本地 OTel 聚合增强模型 `timingSamples`（上限 200）、`failures`（50 条最近失败与累计 `byKind`；近期失败样本携带 `executionId` 并在快照与 OTel 间按此去重，`byKind` 保留累计较大一侧，仅当胜出侧 `recent` 完整覆盖其累计总数时才补入另一侧 `executionId` 未覆盖的失败类型，防止快照窗口截断时重复计数，同时保留不重叠 legacy/OTel 混合并集；当仍可能存在未计入 `byKind` 的另一侧失败（如胜出侧 `recent` 窗口截断）时写入 `failures.truncated`，面板以 `≥` 前缀把分布呈现为下界而非完整分布）与 `usageHistory`（`minutes[]`、`turns[]`，复用 Daemon 的提示过滤口径：`isInternalPromptId` 将 side-query/forked/speculation 请求排除出分钟/回合/计时，`isAuxiliaryTimingPromptId` 与 `timing_excluded` 共同控制速度样本，非内部的 compression/hook 请求保留 Daemon 同款请求记录并将共享主回合 `promptId` 的回合内请求归入对应回合，且压缩标记按提示去重）。遥测映射采用与 `ManagedModelStatistics` 一致的稳定模型键，长模型名/截断标签也可匹配；趋势窗口大小按最终实际采用的样本行重算（合并总行截断也计入截断判断）并单独标记历史不完整；`usageHistory` 的工具次数仅由 `availability === 'available'` 且全部 span 无投影丢弃的完整时间线补齐，否则显示 `—`。读面载荷经严格运行时校验（时间戳限制在 `0 ≤ ms ≤ 8.64e15` 内以防日期格式化抛错，`byKind` 使用无原型字典避免 `constructor`/`__proto__` 键污染计数）。多子会话子树汇总（`childSessionsIncluded > 0`）绝不混入本会话独享的本地 OTel 数据。
- **Trajectory P4（`managed-trajectory-stats.ts` / `managed-trajectory.ts`）：** 跨旧页翻页按会话缓存 `getModelTelemetry`，将非内部的 `main` 逐请求 OTel 记录（过滤 `side-query:` / `forked_query` / `prompt_suggestion` / `speculation` 内部提示，并屏蔽对应的 `statistics.recent[]` 回退样本）投影为定位准确的 `_meta.timing` 与 `_meta.usage` 帧（含校验后的 `firstVisibleOffsetMs`，突破 20 条 `recent[]` 窗口，解锁逐请求 Token、`mostTokens` 排行与突增洞察）；云端或历史会话无数据时透明回退至 `statistics.recent[]`。

## 4. 验证与验收标准

- Core 单测覆盖 Span 属性补齐（含原始候选 token 数、以及流式/非流式/错误/空闲超时全路径的 `timing_excluded`）（`logging-content-generator.otel-attributes.test.ts` / `loggingContentGenerator.dispatch-timing.test.ts`）、无状态聚合器吞吐/输出速度与 `UiTelemetryService` / `UsageHistory` 对齐及内部/辅助提示过滤与回合内自动压缩对齐（`request-telemetry-aggregation.test.ts`）、本地 Exporter/采样器/SDK 共存（含真实 SDK 全链 `timing_excluded` 落盘、字节滞后、字符串上限、符号链接读/写拒绝、共享定义的孤儿临时文件清理、失败原因/错误类型截断、矛盾取消状态优先级与采样器环境变量映射，`local-session-llm-exporter.test.ts`）。
- Serve 单测覆盖同时要求 `localOps` 与 `dataDirectory` 的路由门禁、鉴权/主监听器放置、非法 `sessionId`、符号链接拒绝、JSONL 聚合（`managed-local-telemetry.test.ts`）、`/managed/boot`（`managed-local-web.test.ts`）、`process-env-guard.test.ts`、Harness 遥测目录环境注入（`managed-local-serve.test.ts`）、仅 `hosted-harness` 读取本地追踪目录（`run-qwen-serve.telemetry-config.test.ts` 及 `hosted-harness-listenerless.test.ts` 的真实 `runQwenServe` 落盘验证）与 `check-serve-fast-path-bundle.js`。
- Web Shell 单测覆盖 `enableLocalTelemetry` fail-closed 开关、Usage & Time 200 样本/50 失败/`UsageHistory` 增强、多子会话屏蔽、不重叠失败类型并集与截断快照防双计、Trajectory P4 25 请求投影与内部提示过滤及翻页缓存（`managed-otel-telemetry.test.tsx`）。
- 本机真实全栈 `qwen serve --managed` + 无头 Chromium 验证确认磁盘 JSONL 落盘、`/managed/local/telemetry/sessions/:sessionId` 聚合（含真实 429 重试与手动压缩）、Usage & Time 渲染 `Live history`、Trajectory P4 渲染逐请求 Token 与突增洞察，零 pageerror/5xx。
