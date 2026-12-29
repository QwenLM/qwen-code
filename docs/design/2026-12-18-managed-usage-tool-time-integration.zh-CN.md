# Managed Usage & Time：工具执行耗时与子树汇总接入（S1）

[English](2026-12-18-managed-usage-tool-time-integration.md) | [简体中文](2026-12-18-managed-usage-tool-time-integration.zh-CN.md)

- **状态：** 已实现（S1 切片）
- **日期：** 2026-12-18
- **范围：** `@qwen-code/web-shell` Managed `Usage & Time` 面板（`ManagedUsageTab` → `TokenUsagePanel`）

## 问题陈述

Managed Agent 服务端已通过 `POST /api/agent/web-shell/v1/session-activity-stats/query` 以及 `session-stats/query`、`session-activity-stats/query` 上的 `includeChildren` 请求参数实现了持久化工具执行耗时与有界子树汇总（PR #20183 / PR #20317）。但此前 Web Shell 的 Managed `Usage & Time` 标签页（`ManagedUsageTab`）仅调用不带 `includeChildren` 的 `getStatistics`，且始终将 `SessionUsagePanelSnapshot.tools` 置为 `undefined`，导致共享的 `TokenUsagePanel` 只能显示“此后端不提供工具耗时。”，同时缺失工具榜与子代理按 agent 拆分。

## 当前状态

- `JavaManagedAgentClient.getDiagnosticStatistics` 与 `getActivityStatistics` 仅发送 `{ sessionId }`，未透传 `includeChildren`。
- `ManagedUsageTab` 仅查询 `diagnostics.getStatistics(sessionId, { clientId })`。
- `managedDiagnosticStatsToPanelSnapshot` 仅投影模型 Token/延迟/速度统计，`tools` 与 `sources` 始终为 `undefined`。
- `TokenUsagePanel` 默认将所有工具耗时视作 Daemon 口径（`tokenUsage.approvalTimeNote`：“工具耗时包含等待审批的时间。”），且缺少工具耗时部分覆盖提示。

## 目标

1. 在 `ManagedDiagnosticsProvider`、`JavaManagedAgentClient` 与 `JavaManagedAgentProvider` 中为 `getStatistics` 和 `getActivityStatistics` 透传可选的 `includeChildren?: boolean`，并在省略或为 `false` 时保持既有请求体与调用方 100% 兼容。
2. 在 `ManagedUsageTab` 中并行拉取 `getStatistics` 与可选的 `getActivityStatistics`，严格 fail-closed 优雅降级：当 `getActivityStatistics` 缺失、同步抛错、Promise 拒绝、跨会话、schemaVersion 不符、`unsupported`、`not_recorded` 或无已测量样本时，仅降级工具耗时为 `tools: undefined`，绝不阻塞模型统计展示。
3. 在 `managed-usage-stats.ts` 中将 `ManagedDiagnosticActivityStats`（兼容 self 口径 `toolBuckets` + `otherTools` 与子树 `rollup` 的 `attributedMs`/`overlapMs`）以及 `ManagedDiagnosticStats.rollup`（子树模型汇总与 `sources`）投影到 `SessionUsagePanelSnapshot`。
4. 在 `TokenUsagePanel` 中保持诚实语义：
   - `toolTimingScope: 'execution_only'` 用“仅统计执行阶段，不含等待审批时间”替代 Daemon 的审批等待说明。
   - `toolTimingPartial: true` 在存在覆盖缺口、省略/截断子会话、未测量调用或 `timingComplete: false` 时诚实展示部分覆盖提示。
5. 保持 Daemon 的 `TokenUsagePanel` 渲染逐字节不变，并保持 `@qwen-code/web-shell/transcript` 导出包不含 `tokenUsage.*` 文案。

## 范围边界

- **范围内（S1）：**
  - `packages/web-shell/client/components/managed/managed-agent-provider.ts`
  - `packages/web-shell/client/components/managed/java-managed-agent-client.ts`
  - `packages/web-shell/client/components/managed/java-managed-agent-provider.ts`
  - `packages/web-shell/client/components/managed/managed-usage-stats.ts`
  - `packages/web-shell/client/components/managed/ManagedUsageTab.tsx`
  - `packages/web-shell/client/components/artifacts/tokenUsageTotals.ts`
  - `packages/web-shell/client/components/artifacts/TokenUsagePanel.tsx`
  - `packages/web-shell/client/components/artifacts/token-usage-messages.ts`
  - `packages/web-shell/client/i18n-zh-tw.ts`
  - 上述模块的聚焦单元测试/topic 测试文件及本双语设计文档。
- **范围外：** `packages/managed-agent-server/**`、`packages/cli/**`、`ManagedDiagnosticsPanel.tsx`、`ManagedRightPanel.tsx`、`ManagedSessionsPage.tsx` 与 `UsageTimeline.tsx`（由并行切片 S2/S3/S4 负责）。

## 方案设计

### 1. 传输层与 Provider 透传

- 在 `ManagedDiagnosticsProvider` 的 `getStatistics` 和 `getActivityStatistics` 参数中增加可选 `includeChildren?: boolean`，并导出 `ManagedDiagnosticActivityStats` 类型别名。
- 在 `JavaManagedAgentClient` 中为 `getDiagnosticStatistics` 与 `getActivityStatistics` 增加可选第 3 参数 `options?: { includeChildren?: boolean }`；仅当 `options?.includeChildren === true` 时在 JSON 请求体附带 `includeChildren: true`，其余情况保持 `{ sessionId }` 不变。
- 在 `JavaManagedAgentProvider` 中将 `request.includeChildren ? { includeChildren: true } : undefined` 透传给 client，同时保留 `requireDiagnosticSnapshot` 身份校验。

### 2. 安全投影（`managed-usage-stats.ts`）

- 将 `managedDiagnosticStatsToPanelSnapshot(stats, labels?, options?)` 扩展为支持 `options?: { activityStats?: ManagedDiagnosticActivityStats | null; includeChildren?: boolean }` 与 `labels.otherTools?: string`。
- **子树与自身口径选择：** 当 `includeChildren === true` 且 `stats.rollup` 满足 `scope === 'subtree'`、可用状态为 `'available' | 'partial'` 且 `statistics` 非空时，使用 `stats.rollup.statistics` 投影模型桶，并将可用子会话投影到 `SessionUsagePanelSnapshot.sources`（若无可用子会话则保持 `sources: undefined`，避免无子会话时出现冗余“按 agent”切换）。
- **活动统计身份与资格校验：** 仅当 `activityStats` 为对象且 `schemaVersion === 1`、`sessionId === stats.sessionId` 时参与投影。当 `includeChildren === true` 且 `stats.rollup` 未显式不可用时，优先投影可用的 `activityStats.rollup`；否则回退到 `activityStats.statistics`（若模型 rollup 包含或省略了子会话，则强制置 `toolTimingPartial: true`）。
- **零伪造原则：** 统计所有候选桶的已测量样本数（self 口径取 `executionDurationSamples`，rollup 口径取 `measuredCount`）；若总样本数 `<= 0`，返回 `tools: undefined`，绝不伪造 `0s`。
- **计数解析与防溢出：** 使用严格 `/^\d+$/` + `BigInt` 解析 `ManagedDiagnosticDecimalCounter` 字符串，超过 `Number.MAX_SAFE_INTEGER` 时饱和截断，总计使用饱和加法。非法字符串绝不产出 `NaN`，仅将该桶耗时降级为未测量并置 `toolTimingPartial: true`。同时钳制 `overlapMs <= durationMs` 与 `attributedMs <= durationMs - overlapMs`。
- **工具名归一化与稳定 key：** 去掉 `hosted: `、`builtin: `、`mcp: ` 前缀以获得清晰展示与 `TOOL_DISPLAY_NAMES` 本地化。若去前缀后名称唯一、非原型危险键（`__proto__`/`constructor`/`prototype`），且不属于与 `NESTED_RUN_TOOLS`（`agent`、`task`、`workflow`、`advisor`、`exec`）撞名的 MCP 工具，则直接使用去前缀名作为 `byName` key；否则保留唯一稳定的 bucket key 并通过 `label` 承载清晰展示名。`otherTools` 使用本地化的 `labels.otherTools`。
- **诚实部分覆盖：** 只要投影了 Managed 工具耗时即设置 `toolTimingScope: 'execution_only'`；凡遇 `availability === 'partial'`、`coverageReasons` 非空、`rollup.truncated`、`rollup.childSessionsOmitted > 0`、任一 rollup 工具 `timingComplete === false`、任一 self 桶 `executionDurationSamples < expectedTimed`（排除 `not_started`），或存在非法计数字段，即设置 `toolTimingPartial: true`。

### 3. 共享面板与五语种文案

- 在 `SessionUsageToolMetrics` 增加可选 `label?: string`，在 `SessionUsagePanelSnapshot` 增加可选 `toolTimingScope?: 'execution_only'` 与 `toolTimingPartial?: boolean`（`DaemonSessionStatsStatus` 100% 兼容无需改动）。
- 在 `TokenUsagePanel` 中：
  - `TimeSection` 与 `ToolSection` 展示 `tool.label ?? name`，同时保留 `title={name}` 与 `key={name}`。
  - 当 `toolTimingScope === 'execution_only'` 时渲染 `tokenUsage.executionOnlyTimeNote` 替代 `tokenUsage.approvalTimeNote`。
  - 当 `toolTimingPartial` 为真时追加渲染 `tokenUsage.toolTimingPartialNote`。
  - 当这两个字段缺省（Daemon）时，DOM 输出与改动前逐字节一致。
- 在 5 种语言补齐 `tokenUsage.executionOnlyTimeNote`、`tokenUsage.toolTimingPartialNote`、`tokenUsage.otherTools`（`token-usage-messages.ts` 覆盖 `en`/`zh-CN`/`ru`/`ar`，`i18n-zh-tw.ts` 覆盖 `zh-TW`），保持 transcript 导出 stub 隔离。

### 4. `ManagedUsageTab` 并行拉取与空闲缓存

- 首屏加载（或存在进行中的 Turn / 审批等待时），并行发起 `diagnostics.getStatistics(sessionId, { clientId, includeChildren: true })`、可选的 `diagnostics.getActivityStatistics(sessionId, { clientId, includeChildren: true })` 与可选的 `diagnostics.getTurnTimeline(sessionId, { clientId })`。
- 当会话空闲且模型与活动统计签名未变化时，复用已校验的时间线缓存，避免每 5 秒重复请求 `getTurnTimeline`；统计变化或切换会话时立即重新查询。
- 对 `getActivityStatistics` 与 `getTurnTimeline` 调用采用同步 `try/catch` + `.catch(() => null)` 包裹，确保方法缺失、返回 `undefined` 的测试桩、同步抛错或异步拒绝均不会阻塞 `getStatistics`，也不产生未处理 Promise 拒绝。

## 设计决策与理由

- **有子树数据时自动采用 `rollup`（不新增口径切换器）：** 与 Daemon `TokenUsagePanel` 交互一致（整体展示会话树，通过 Tokens 区的“按模型 / 按 agent”与 Time 区的“未计入的工具耗时”呈现子树明细与重叠），避免无必要的界面复杂度，同时在投影层保留 `includeChildren: false` 能力。
- **使用 `BigInt` 饱和解析而非 `Number()`：** 服务端以 `BigInteger.toString()` 序列化无符号整型毫秒，可能超出 IEEE-754 安全整数精度；严格数字校验加饱和截断可彻底避免精度丢失与 `NaN` 传播。
- **隔离撞名 `NESTED_RUN_TOOLS` 的 MCP 工具：** `TokenUsagePanel` 按 `byName` key 识别嵌套包装工具；为 `mcp: agent` 等保留原始 key 并挂 `label` 可避免把普通 MCP 工具误判为子代理包装器。

## 约束与风险

- **跨口径混用风险：** 若将 self-only 模型统计与子树工具统计混排会导致重叠扣除口径失真；已在 `stats.rollup` 显式不可用时禁止启用 `activityStats.rollup`，并在模型为子树而工具退回 self 时强制标 `toolTimingPartial: true`。
- **Transcript 导出包隔离：** 新增文案全部落在 `token-usage-messages.ts`（transcript 构建走空 stub）与 `i18n-zh-tw.ts`（transcript 构建不包含），由 `build-artifact.test.ts` 验证。
- **与 S2/S3/S4 的集成（已在本 PR 中完成）：** `ManagedUsageTab` 将 `getTurnTimeline` 返回的持久化区间合并进 `SessionUsagePanelSnapshot.executionSpans`（由共享 `UsageTimeline` 渲染），并仅在 `capabilities.componentTimings === true` 时通过 `TokenUsagePanel` 的 `footer` 插槽挂载 `ManagedComponentTimingsSection`。

## 验证计划与验收标准

1. 聚焦单测全部通过：
   - `TokenUsagePanel*.test.tsx`（含 Daemon 与中立契约测试）
   - `managed-usage-stats*.test.ts`（含新增 `managed-usage-stats.tool-time.test.ts`）
   - `ManagedUsageTab.test.tsx`
   - `java-managed-agent-client*.test.ts` 与 `java-managed-agent-provider*.test.ts`
   - `managed-usage-polling-parity.test.tsx` 与 `ManagedRightPanel.usage.test.tsx`
   - 重建 `@qwen-code/web-shell` `dist/` 后通过 `build-artifact.test.ts`
2. 受影响文件的 `oxlint`、`eslint`、`prettier --check` 与 `@qwen-code/web-shell` `typecheck` 全部通过。
3. 对全量 diff 完成至少两轮连续无问题的自审与对抗审查，确认无跨会话污染、无部分覆盖误报完整、无溢出/`NaN`、无 Daemon 回归。
