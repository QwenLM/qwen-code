# 改进 Web Shell 输入框输出速度与实时流式速率准确性

[English](accurate-composer-output-speed.md) | [简体中文](accurate-composer-output-speed.zh-CN.md)

## 状态与范围

已设计并实现。本次改动解决导致 Web Shell 对话界面速度读数明显偏离直观感受的五个叠加原因：

1. **输入框下方与用量面板主读数（`tok/s`）**：将主速度读数收敛到**当前模型的最近 10 次主对话请求**，沿用[按完整请求时间计算输出速度](output-speed-full-request.zh-CN.md)的含首 token 有效速度口径（`outputTokens / (ttftMs + generationMs)`），同时在 tooltip 中清晰展示对应模型、样本数、纯生成窗口速度与整场会话均值。
2. **剔除后台与非主对话请求干扰**：主对话速度计算过滤掉子代理与后台记忆代理（`sample.source !== undefined`）；在 `uiTelemetryService` 计时统计中排除 `compress-*` 压缩请求与 `generation:*` 辅助生成请求（保留其 token 与请求计数不变）。
3. **隔离 SDK 内部重试退避时间**：调整 `LoggingContentGenerator.generateContentStream`，在流建立前每次发包都刷新 `dispatchedAt` 锚点，并在存在 SDK 内部重试的 LLM HTTP 客户端（`OpenAI`、`DashScope`、`Anthropic`）的 `fetch` 边界触发发包打点（`OpenAI Responses` 的流式路径已在单次 `fetch` 前直接调用 `markRequestDispatched()`）。此项取代[从请求发出开始计算 TTFT](ttft-from-request-dispatch.zh-CN.md)中的 D2。
4. **同步对齐右侧「用量与耗时」面板**：`TokenUsagePanel` 复用同一套 `resolvePrimaryOutputSpeed` 逻辑，并在 Daemon 与 Managed 宿主中透传 `currentModel`，保证点击输入框下方 `tok/s` 打开面板后主卡片读数一致。
5. **修复输入框上方 `StreamingStatus` 实时 `t/s`**：计入 `thought` 思考块、采用中英文感知的 token 估算、解除 50 字符/100ms（125 t/s）动画追赶硬封顶，并将分母改为仅累计流式接收耗时（剔除工具执行与审批等待时间）。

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

- **窗口大小**：`RECENT_SPEED_SAMPLE_COUNT = 10`（最近 10 次主对话计时样本，满足 `!sample.source && sample.outputTokens > 0`）。
- **模型匹配**：先精确匹配 `key` 或 `metrics.label`；若带提供商后缀（如 `model(openai)`），再剥离末尾括号后缀匹配 `key`、`metrics.label` 或 `key.startsWith(`${base}::`)`。
- **回退链**：
  1. 匹配到的当前模型有主对话 `timingSamples` → 按 `at` 排序取最后 10 条（`isRecent: true`）。
  2. 匹配到的当前模型仅有累计 `generation`、无 `timingSamples`（旧版 daemon 或测试夹具）→ 取该模型的 `outputSpeed(matchedGeneration, matchedLegacy)`（`isRecent: false`）。
  3. 未传 `currentModel`，或刚切换到尚无请求的模型 → 选取最近一次有主对话 `timingSamples` 的模型，取其最近 10 条主对话样本（`isRecent: true`，并在 tooltip 标出模型名）。
  4. 全部模型均无主对话 `timingSamples` → 回退至会话级 `outputSpeed(totals.generation, totals.legacySpeed)`（`isRecent: false`）。
- **速度公式**：非 legacy 路径沿用含首 token 的有效速度 `Σ outputTokens / (Σ (ttftMs + generationMs) / 1000)`；legacy / Managed 路径保持纯生成窗口口径（`generationMs >= 100`），与 `TokenUsageTrend` 保持自洽。
- **透明拆解**：同时返回同窗口纯生成速度 `generationSpeed`（窗口内 `generationMs >= 100` 样本）、整场会话累计均值 `sessionAverageSpeed`、`modelLabel` 与 `sampleCount`，供输入框下方与右侧面板 tooltip 统一展示。

### D2 — 计时统计排除辅助类 `prompt_id`

在 `packages/core/src/utils/internalPromptIds.ts` 新增 `isAuxiliaryTimingPromptId(promptId)`：

- 覆盖 `isInternalPromptId(promptId)` 以及 `generation:`、`compress-` 前缀。
- 仅在 `uiTelemetry.ts` 的计时与 `timingSamples` 累加处生效，不影响 token 总量、请求计数、API 日志或压缩生命周期记录。
- 子代理与后台记忆代理继续在 `timingSamples` 上保留 `source = event.subagent_name`，前端主对话速度将其过滤，同时右侧面板的单模型详情卡片仍如实展示该模型统计。

### D3 — 流建立前以最后一次真实发包为准

- 在 `packages/core/src/core/loggingContentGenerator/request-dispatch.ts` 导出 `wrapFetchForRequestDispatch(fetchFn)`，在每次实际 HTTP 请求发出前调用 `markRequestDispatched()`。
- 在存在 SDK 内部重试的 `OpenAI`（`default.ts`）、`DashScope`（`dashscope.ts`）与 `Anthropic`（`anthropicContentGenerator.ts`）客户端 `fetch` 边界挂载打点；`OpenAI Responses`（`responses-pipeline.ts`）本身已是单次 `fetch` 前直接调用 `markRequestDispatched()`。保留原有调用 SDK 前的 `markRequestDispatched()` 作为单测桩回退。
- `LoggingContentGenerator.generateContentStream` 去掉“仅首次有效”的锁存判断，在 `this.wrapped.generateContentStream(...)` 尚未返回流之前，每次尝试发包都刷新 `dispatchedAt` 与 `requestIssuedAtMs`。
- 嵌套的非流式请求、嵌套流式请求以及流读取阶段继续通过 `observeRequestDispatch(undefined, ...)` 与 `runWithDetachedStreamContext` 隔离，不会干扰外层计时。
- 由于 `requestBuildMs = dispatchedAt - startTime`，span 中的 `sampling_ms`、`RESPONSE_PROCESSING`（`durationMs - requestBuildMs - ttftMs`）以及 `first_visible_offset_ms`（`firstVisibleAt - startTime`）数学恒等式保持不变。

### D4 — 右侧「用量与耗时」面板主卡片对齐

- 为 `TokenUsagePanel` 增加可选 `currentModel` 属性（Daemon 经 `App.tsx` → `ArtifactPanel.tsx` 传入，Managed 经 `ManagedSessionsPage.tsx` → `ManagedRightPanel.tsx` → `ManagedUsageTab.tsx` 传入）。
- `TokenUsageBody` 使用 `resolvePrimaryOutputSpeed(status, totals, currentModel)` 计算顶部主速度指标，确保点击输入框下方 `tok/s` 打开面板时读数一致，并在主指标上附带一致的多语言口径说明 tooltip。

### D5 — 修复 `StreamingStatus` 实时 `t/s`

- 在 `packages/web-shell/client/hooks/useStreamingLoadingMetrics.ts`：
  - 新增中英文感知权重函数 `estimateStreamingWeightedChars(text)`（ASCII 记 1 单位、非 ASCII 记 6 单位，除以 4 等价于 `asciiChars / 4 + nonAsciiChars * 1.5`，与 `packages/core/src/services/tokenEstimation.ts` 的 `estimateContextTextTokens` 对齐，纯 ASCII 结果仍严格等于 `chars / 4`）。
  - 将 `block.kind === 'thought'` 纳入字符/token 累计及 `streaming` 状态判断。
  - 放开 `gap > 200` 时的动画追赶步长（`Math.max(50, Math.round(gap * 0.35))`），解除 125 t/s 上限，并直接暴露未节流的 `actualOutputTokens` 用于实时速率计算。
  - 新增 `receivingElapsedMs`，仅在 `streamingState === 'responding' && isReceivingContent` 期间累计，工具执行与等待审批期间暂停，在整轮结束（`!isActive`）或新用户轮次开始时清零。
- 在 `packages/web-shell/client/components/StreamingStatus.tsx`：
  - 向 `useStreamingLoadingMetrics(isActive)` 传入 `isActive`，避免工具静默间隙（`hasActivePrompt === true`）误清零。
  - 当 `receivingElapsedMs >= 500` 时按 `actualOutputTokens / (receivingElapsedMs / 1000)` 计算实时 `t/s`。

## 兼容性与约束

- 不改变任何网络协议或持久化 JSONL 字段格式；旧会话与未提供 `timingSamples` / `totalOutputSpeedDurationMs` 的旧 daemon 自动回退到原有累计口径。
- Managed 模式在 `ComposerUsageStats`、`TokenUsagePanel` 与 `TokenUsageTrend` 三处保持一致的生成窗口（`legacySpeed: true`）口径。
- 所有新增用户可见文案同步补齐 Web Shell 全量语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。
- 既有不含 `timingSamples` 的单元测试夹具行为保持完全向后兼容。

## 验证计划

- **Core 单元测试**：
  - `request-dispatch.test.ts`、`loggingContentGenerator.test.ts`、`default.test.ts`、`dashscope.test.ts` 与 `anthropic-fetch-dispatch.test.ts`：验证 SDK 重试发包刷新 `dispatchedAt` 与 `requestIssuedAtMs`，退避等待不计入 `ttft_ms` 和 `TTFC`，同时 `sampling_ms`、`first_visible_offset_ms`、各提供商 `fetch` 边界接线以及嵌套请求隔离均成立。
  - `internalPromptIds.test.ts` 与 `uiTelemetry.test.ts`：验证 `generation:*` 与 `compress-*` 保留 token/请求计数但不再污染 `generation` 与 `timingSamples`。
- **Web Shell 单元测试**：
  - `tokenUsageTotals.output-speed.test.ts`：验证当前模型匹配（含 `model(openai)`、`model::variant`）、最近 10 次主对话窗口、过滤 `source` 子代理/后台任务、无样本回退至最近活跃主模型、纯生成速度与会话均值拆解、legacy 回退及 5 种语言 tooltip。
  - `ComposerUsageStats.test.tsx`、`TokenUsagePanel.output-speed.test.tsx` 与 `managed-usage-stats.test.ts`：验证多模型+后台任务场景下输入框下方与右侧面板主卡片一致、`ManagedUsageTab` 透传 `currentModel`、多语言 tooltip 精确输出，以及无 `timingSamples` 夹具兼容。
  - `StreamingStatus.test.tsx`：验证 `thought` 块计入、中文估算、超过 125 t/s 不截顶、工具等待时间不进入分母，以及连续排队轮次重置。
- **真实浏览器验证与 PR 配图**：
  - 在构建后的 Web Shell 产物上运行 Playwright Chromium E2E（含 `web-shell.composer-usage.spec.ts` 与前后对比真实截图：多模型切模后近期速度、tooltip 明细、右侧面板对齐与实时流式速率）。
