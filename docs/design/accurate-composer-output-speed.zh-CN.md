# 改进 Web Shell 输入框输出速度与实时流式速率准确性

[English](accurate-composer-output-speed.md) | [简体中文](accurate-composer-output-speed.zh-CN.md)

## 状态与范围

已设计并实现。本次改动解决导致 Web Shell 对话界面速度读数明显偏离直观感受的五个叠加原因：

1. **输入框下方与用量面板主读数（`tok/s`）**：将主速度读数收敛到**当前模型的最近 10 次主对话请求**，沿用[按完整请求时间计算输出速度](output-speed-full-request.zh-CN.md)的含首 token 有效速度口径（`outputTokens / (ttftMs + generationMs)`），同时在 tooltip 中清晰展示对应模型、样本数、纯生成窗口速度与整场会话均值。
2. **剔除后台与非主对话请求干扰**：主对话速度计算过滤掉子代理与后台记忆代理（`sample.source !== undefined`）；在 `uiTelemetryService` 计时统计中排除 `generation:*`、手工 `compress-*` 以及自动/被动 `ChatCompressionService` 请求（其 `ApiResponseEvent` 通过辅助计时上下文打标 `timing_excluded: true`），同时保留它们的 token 总量、请求计数与生命周期记录。
3. **隔离 SDK 内部重试退避时间**：调整 `LoggingContentGenerator.generateContentStream`，在流建立前每次发包都刷新 `dispatchedAt` 锚点，并在存在 SDK 内部重试的 LLM HTTP 客户端（`OpenAI`、`DashScope`、`Anthropic`、`Qwen subscription`）的 `fetch` 边界触发发包打点（`OpenAI Responses` 的流式路径已在单次 `fetch` 前直接调用 `markRequestDispatched()`）。此项取代[从请求发出开始计算 TTFT](ttft-from-request-dispatch.zh-CN.md)中的 D2。
4. **同步对齐右侧「用量与耗时」面板**：`TokenUsagePanel` 复用同一套 `resolvePrimaryOutputSpeed` 逻辑，并在 Daemon 与 Managed 宿主中透传 `currentModel`，保证点击输入框下方 `tok/s` 打开面板后主卡片读数、格式化与首 token 口径一致。
5. **修复输入框上方 `StreamingStatus` 实时 `t/s`**：将 `thought` 思考块计入 token 估算、采用中英文感知的 token 估算、解除 50 字符/100ms（125 t/s）动画追赶硬封顶，并将实时速率改为主助手流式文本除以有效接收耗时（对齐分子与分母、剔除思考/工具/子 agent 时间、中途挂载按 `startedAt` 折算轮均值、并对块权重做增量缓存）。

## 问题

抽样本机 `0.30.0` daemon 最近 60 个真实会话（约 5.4 万次请求）验证了以下失真来源：

- **跨模型全会话累计稀释**：`ComposerUsageStats` 原本对整场会话所有模型的 `totalOutputSpeedTokens / totalOutputSpeedDurationMs` 无差别求和。在长会话中从慢模型切到 ~210–300 tok/s 的快模型后，输入框下方仍长期钉死在 ~`51 tok/s`。
- **后台任务与辅助请求污染**：后台记忆提取/整合（`managed-auto-memory-extractor` / `managed-auto-memory-dreamer`）、子代理、`generation:*` 辅助请求以及 `compress-*` 上下文压缩请求混入同一分母。
- **SDK 内部重试退避永久拖垮 TTFT**：`observeRequestDispatch` 原本只锁死第一次发包时刻，429/5xx 的 SDK 退避等待（线上实测单次可达 337 s）全部计入 `ttft_ms`，由于按总时长加权而永久拉低会话均值。
- **缺少口径说明**：输入框下方只展示裸 `XX tok/s`，tooltip 未解释是否含首 token、覆盖哪个模型或是否混入历史。
- **实时流式 `t/s` 失真**：开启 `ui.showResponseTokensPerSecond` 时，`useStreamingLoadingMetrics` 忽略 `thought` 块、中文按 `chars / 4` 低估 3–6 倍、动画每 100ms 最多追赶 50 字符（硬封顶 125 t/s）、分母 `elapsed` 把工具执行与等待全算在内。

## 设计

### D1 — 当前模型近期主对话有效速度（`resolvePrimaryOutputSpeed`）

在 `packages/web-shell/client/components/artifacts/tokenUsageTotals.ts` 新增 `resolvePrimaryOutputSpeed(status, totals, currentModel?)`，作为 `ComposerUsageStats` 与 `TokenUsagePanel` 的唯一口径来源：

- **窗口大小**：`RECENT_SPEED_SAMPLE_COUNT = 10`（最近 10 次主对话计时样本，满足 `!sample.source && sample.outputTokens > 0`），并先按 `at` 排序再取最后 10 条。
- **模型匹配**：使用 `client/utils/modelEncoding.ts` 的 `extractBareModelId` 归一化 `currentModel`（保留原始裁剪串为第一候选），再依次匹配精确 `key` / `metrics.label`、去后缀裸 id 对 `key`/`metrics.label`、以及 `key.startsWith(`${base}::`)`。
- **回退链**：
  1. 匹配到的当前模型有主对话 `timingSamples` → 按 `at` 排序取最后 10 条（`isRecent: true`）。
  2. 匹配到的当前模型无主对话 `timingSamples`（仅有子代理样本、旧版 daemon 或测试夹具）但存在累计 `generation` → 取 `outputSpeed(matchedGeneration, matchedLegacy)`（`isRecent: false`）。
  3. 未传 `currentModel`，或刚切换到尚无请求的模型 → 选取最近一次有主对话 `timingSamples` 的模型，取其最近 10 条主对话样本（`isRecent: true`，标出模型名并抑制内部 `totals` 标签）。
  4. 全部模型均无主对话 `timingSamples` → 回退至会话级 `outputSpeed(totals.generation, totals.legacySpeed)`（`isRecent: false`）。
- **速度公式**：非 legacy 路径沿用含首 token 的有效速度 `Σ outputTokens / (Σ (ttftMs + generationMs) / 1000)`；legacy 路径保持纯生成窗口口径（导出常量 `LEGACY_MIN_GENERATION_WINDOW_MS = 100`，`TokenUsageTrend` 复用同一常量）。Managed 桶在具备近期样本或成对的 TTFT/生成耗时汇总时同样计算完整请求有效速度，否则回退到生成窗口口径。
- **透明拆解**：同时返回同窗口纯生成速度 `generationSpeed`（窗口内 `generationMs >= 100` 样本）、整场会话累计均值 `sessionAverageSpeed`、同口径首 token 均值 `firstTokenMs`、`modelLabel` 与 `sampleCount`；按模型限定的非 recent 累计读数同样生成口径提示，`totals` 回退桶不暴露内部标签。输入框下方与右侧面板均通过多语言 tooltip 与可访问名称（`aria-label`）暴露明细，recent 与按模型限定的读数共用 `formatSpeed` 格式化（legacy 及未限定模型的累计面板读数保留原一位小数输出）。`managedDiagnosticStatsToUsageSnapshot` 与面板一致输出带标签的按模型桶与 overflow 桶，仅在明细缺失时回退完整 `totals` 聚合桶。

### D2 — 不改变 prompt id 与生命周期记录的辅助计时打标

- `packages/core/src/utils/internalPromptIds.ts` 的 `isAuxiliaryTimingPromptId(promptId)` 覆盖 `isInternalPromptId(promptId)` 以及导出的 `GENERATION_PROMPT_PREFIX = 'generation:'` 与 `COMPRESS_PROMPT_PREFIX = 'compress-'`；CLI 生产点（`acp-integration/generation.ts` 与 `ui/commands/compressCommand.ts`）导入同一常量。
- 自动/被动压缩保留会话轮次 id 作为归因键：`ChatCompressionService.compress` 用 `withAuxiliaryRequestTiming`（`packages/core/src/utils/auxiliary-request-context.ts`）包裹执行，`LoggingContentGenerator._logApiResponse` 给 `ApiResponseEvent` 设置可选新增字段 `timing_excluded = true`。
- `uiTelemetry.ts` 在 `event.timing_excluded === true || isAuxiliaryTimingPromptId(event.prompt_id)` 时跳过 `generation` / `timingSamples` 累加，而 token 总量、请求计数、API 日志与压缩生命周期记录均保持不变。
- 子代理与后台记忆代理继续在 `timingSamples` 上保留 `source = event.subagent_name`，前端主对话速度将其过滤，同时右侧面板的单模型详情卡片仍如实展示该模型统计。

### D3 — 流建立前以最后一次真实发包为准

- 在 `packages/core/src/core/loggingContentGenerator/request-dispatch.ts` 导出 `wrapFetchForRequestDispatch(fetchFn)`，在每次实际 HTTP 请求发出前调用 `markRequestDispatched()`。
- 在存在 SDK 内部重试的 `OpenAI`（`default.ts`）、`DashScope`（`dashscope.ts`）与 `Anthropic`（`anthropicContentGenerator.ts`）客户端 `fetch` 边界挂载打点；`Qwen subscription` 在 `send()` 内每次实际 `baseFetch` 之前（`getToken()` 之后、401 token 刷新之后）调用 `markRequestDispatched()`，使取 token 与刷新耗时不计入 TTFT；`OpenAI Responses`（`responses-pipeline.ts`）本身已是单次 `fetch` 前直接调用 `markRequestDispatched()`。保留原有调用 SDK 前的 `markRequestDispatched()` 作为单测桩回退。
- `LoggingContentGenerator.generateContentStream` 去掉“仅首次有效”的锁存判断，在 `this.wrapped.generateContentStream(...)` 尚未返回流之前，每次尝试发包都刷新 `dispatchedAt` 与 `requestIssuedAtMs`。
- 嵌套的非流式请求、嵌套流式请求以及流读取阶段继续通过 `observeRequestDispatch(undefined, ...)` 清除监听，并用 `withStreamContext` / `bindAsyncGeneratorToContext` 隔离流上下文，因此嵌套请求（包括晚于外层打点的嵌套发包）不会干扰外层计时。
- 由于 `requestBuildMs = dispatchedAt - startTime`，span 中的 `sampling_ms`、`RESPONSE_PROCESSING`（`durationMs - requestBuildMs - ttftMs`）以及 `first_visible_offset_ms`（`firstVisibleAt - startTime`）数学恒等式保持不变。

### D4 — 右侧「用量与耗时」面板主卡片对齐

- 为 `TokenUsagePanel` 增加可选 `currentModel` 属性（Daemon 经 `App.tsx` → `ArtifactPanel.tsx` 传入并校验 tab 的 `sessionId` 与当前会话一致；Managed 经 `ManagedSessionsPage.tsx` → `ManagedRightPanel.tsx` → `ManagedUsageTab.tsx` 传入）。
- `TokenUsageBody` 使用 `resolvePrimaryOutputSpeed(status, totals, currentModel)` 计算顶部主速度指标，并将相邻「首 token」卡片限定到 `reading.firstTokenMs`（与速度相同的模型/近期窗口口径；Managed 按模型桶以自己的 `ttftCount` 为分母）。recent 与按模型限定的读数在输入框与面板间共用 `formatSpeed` 输出同一字符串，legacy 及未限定模型的累计面板读数保留既有面板一位小数输出；按模型限定的非 recent 累计读数同样生成 tooltip，并通过 `aria-label` / `role="group"` / `tabIndex={0}` 暴露而非仅 hover。
- `managedDiagnosticStatsToUsageSnapshot` 与面板一致输出带标签的按模型桶与 overflow 桶，使 Managed 输入框读数响应 `currentModel`；明细缺失时保留完整总量的 `totals` 聚合桶作为回退。

### D5 — 修复 `StreamingStatus` 实时 `t/s`

- 在 `packages/web-shell/client/hooks/useStreamingLoadingMetrics.ts`：
  - 新增中英文感知权重函数 `estimateStreamingWeightedChars(text)`（ASCII 记 1 单位、非 ASCII 记 6 单位，除以 4 等价于 `asciiChars / 4 + nonAsciiChars * 1.5`，与 `packages/core/src/services/tokenEstimation.ts` 的 `estimateContextTextTokens` 对齐，纯 ASCII 结果仍严格等于 `chars / 4`）。
  - 将 `block.kind === 'thought'` 及其 `streaming` 状态纳入展示用 token 估算；按块 id / 长度 / `updatedAt` 缓存各块加权字符数并增量计算追加后缀，轮次锚点变化时重置。
  - 放开 `gap > 200` 时的动画追赶步长（`Math.max(50, Math.round(gap * 0.35))`），解除 125 t/s 上限。
  - 使速率分子与分母覆盖同一口径：`actualOutputTokens` 仅统计未节流的主助手流式文本（不含思考、工具参数 JSON 与子 agent token 数），`receivingElapsedMs` 仅在 `streamingState === 'responding' && isAssistantStreaming` 期间累计（思考与工具等待暂停，整轮结束或新用户轮次清零；中途挂载且已有助手文本时以 `startedAt` 折算初始耗时，输出轮均值而非 tokens / 挂载后秒数）。同一活跃轮次内 `startedAt` 因工具静默间隙掉为 `undefined` 后恢复，或因重试切换锚点，都不会重置已累计的接收时长；只有重新激活、新轮次锚点，或激活后才首次出现已定义 `startedAt`（静默间隙期间挂载）时才补种。
- 在 `packages/web-shell/client/components/StreamingStatus.tsx`：
  - 向 `useStreamingLoadingMetrics(isActive, startedAt)` 传入 `isActive` 与 `startedAt`，避免工具静默间隙（`hasActivePrompt === true`）误清零。
  - 当 `actualOutputTokens > 0` 且 `receivingElapsedMs >= 500` 时按 `actualOutputTokens / (receivingElapsedMs / 1000)` 计算实时 `t/s`。

## 兼容性与约束

- 网络协议只做向后兼容的新增：`ApiResponseEvent` 在持久化 `ui_telemetry` 中增加可选字段 `timing_excluded?: boolean`；旧读取方忽略该字段，缺少该字段的旧记录回退到 `prompt_id` 前缀规则。旧会话与未提供 `timingSamples` / `totalOutputSpeedDurationMs` 的旧 daemon 自动回退到原有累计口径。
- Managed 模式在 `ComposerUsageStats`、`TokenUsagePanel` 与 `TokenUsageTrend` 三处保持一致的完整请求有效速度口径（具备近期样本或成对 TTFT/生成耗时时），缺失时回退到生成窗口（`legacySpeed: true`）速率；并保留按模型桶与明细缺失时的完整 `totals` 回退。
- 所有新增用户可见文案同步补齐 Web Shell 全量语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`），含俄语与阿拉伯语的按数量变格。
- 既有不含 `timingSamples` 的单元测试夹具保持原有一位小数面板输出，完全向后兼容。

## 验证计划

- **Core 单元测试**：
  - `request-dispatch.test.ts`、`loggingContentGenerator.test.ts`、`loggingContentGenerator.dispatch-timing.test.ts`、`default.test.ts`、`dashscope.test.ts`、`anthropic-fetch-dispatch.test.ts` 与 `subscription-content-generator.test.ts`：验证 SDK 重试发包刷新 `dispatchedAt` 与 `requestIssuedAtMs`，退避等待不计入 `ttft_ms` 和 `TTFC`，`sampling_ms`、`first_visible_offset_ms`、各提供商 `fetch` 边界接线（每次实际外发尝试都在取 token 之后、实际 fetch 之前打点，含订阅 401 刷新重发）以及嵌套请求/晚到嵌套打点隔离均成立。
  - `internalPromptIds.test.ts`、`uiTelemetry.test.ts` 与 `chatCompressionService.test.ts`：验证 `generation:*`/`compress-*` 与带会话轮次 id 的 `timing_excluded` 自动压缩事件仍保留 token/请求计数但不进入 `generation` 与 `timingSamples`，且压缩确实运行在辅助计时上下文内。
- **Web Shell 单元测试**：
  - `tokenUsageTotals.output-speed.test.ts`：验证当前模型匹配（含 `model(openai)`、`model::variant`）、最近 10 次主对话窗口与 `at` 排序、零输出与子代理过滤、100ms 纯生成门槛、匹配模型累计速度与最近活跃主模型回退、`totals` 标签抑制、`firstTokenMs`、可访问/5 语言 tooltip（含俄/阿按数量变格）及 legacy 回退。
  - `ComposerUsageStats.test.tsx`、`TokenUsagePanel.output-speed.test.tsx`、`ArtifactPanel.token-usage-model.test.tsx`、`ManagedRightPanel.usage.test.tsx` 与 `managed-usage-stats.test.ts`：验证输入框与面板同一格式化字符串、多模型+后台任务（含子代理-only 累计读数披露）、同口径首 token、`ArtifactPanel` 会话守卫、`ManagedUsageTab`/`ManagedRightPanel` 模型透传，以及无 `timingSamples` 夹具兼容。
  - `StreamingStatus.test.tsx` 与 `StreamingStatus.response-speed.test.tsx`：验证 `thought` 块计入、中文估算、超过 125 t/s 不截顶与比例追赶、思考+回答/中途挂载/500ms 与零 token 守卫、生产 `responding` 状态下工具等待剔除、静默间隙 `startedAt` 掉失/恢复与重试锚点切换保留累计接收时长、静默间隙挂载后首次出现已定义 `startedAt` 的补种、非 `responding` 状态不累计、失活重试重置、连续排队轮次重置与块权重增量更新。
- **真实浏览器验证与 PR 配图**：
  - 在构建后的 Web Shell 产物上运行 Playwright Chromium E2E（`web-shell.composer-usage.spec.ts` 与 `web-shell.token-usage.spec.ts`），并生成覆盖多模型近期速度、tooltip、右侧面板对齐与实时流式速率的前后对比真实截图。
