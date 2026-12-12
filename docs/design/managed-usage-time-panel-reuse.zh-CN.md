# Managed 用量与耗时面板复用（S4）

[English](managed-usage-time-panel-reuse.md) | [简体中文](managed-usage-time-panel-reuse.zh-CN.md)

状态：已在本 PR 实现（Managed/Daemon Web Shell 界面统一工程的 S4 切片）。挂载进 Managed 右栏依赖 S1 的 `ManagedRightPanel` 组合模块；本 PR 交付可复用的用量组件、中立面板契约与 Managed 统计适配器。

## 问题陈述与现状

Daemon Web Shell 有一个停靠的「用量与耗时」面板（`TokenUsagePanel`），包含头部摘要、Token 构成、耗时拆分、按模型的性能卡片、工具调用计数与速度趋势。Managed 的两个入口（统一 Web Shell 的 managed 模式与独立 `ManagedAgentWebShell`，二者都渲染 `ManagedSessionsPage`）没有对等面：只有 `ComposerUsageStats` 用量条，点开是 `ManagedDiagnosticsPanel` 弹窗的 statistics 页。两种面在交互模型（停靠面板 vs 弹窗）、信息密度（无趋势、无按模型性能卡片）与维护成本上都不一致。

`TokenUsagePanel` 目前无法用 Managed 数据渲染：

- 它的 `sessionActions` prop 类型是 `DaemonSessionActions`，内部消费 daemon SDK 的 `DaemonSessionStatsStatus`，其中 `tools` 聚合是必填字段，而 Managed 统计信封不携带它。
- Managed 统计（`ManagedDiagnosticStats.statistics`，即 `ManagedModelStatisticsSnapshot`）形状不同：请求/Token/`usageKnown` 桶、`recent` 样本窗口（≤ 20 条）、以不透明哈希为键且显示名独立的按模型条目、`overflow` 桶，以及 `modelBreakdownOmitted` / `samplesTruncated` 标志。Java 契约保证 `modelBreakdownOmitted ⇒ models 为空` 且模型键唯一。
- 现有 `managedDiagnosticStatsToUsageSnapshot` 适配器只把 `totals` 投影成单个 `totals` 模型条目供用量条使用；不携带趋势样本、失败明细或按模型行。

工程约束：一套 UI + 两套数据适配器、按能力展示、不复制 Daemon 组件、缺失字段不造假数据、不回退 Daemon API、保留 Managed 鉴权与租户隔离。

## 目标

- Managed 两个入口都能通过窄统计适配器渲染同一个 `TokenUsagePanel` UI 及其用量与时间交互（刷新、重试、折叠看板、趋势）。
- 缺失字段显示为不可用，绝不造零：统计信封不含工具耗时，缓存用量可能未知。
- Daemon 体验不变：DOM、轮询节奏、调用点全部不变，`App.tsx`、`ArtifactPanel.tsx`、`ManagedSessionsPage.tsx`（S1 独占）零改动。
- 既有 Managed 诊断能力原样保留：诊断弹窗及其 statistics/resources/agents/context 页、用量条行为都不变。

## 非目标与范围边界

- 本切片不接入 `session-activity-stats/query` 的工具耗时。其测量是仅执行段时长，带部分覆盖语义（`available` / `partial` / `not_recorded` / `unsupported`），与 daemon 含审批等待的全程时长语义不同；投影进耗时看板会过度声称或静默少报。诊断弹窗已完整展示活动统计，能力没有损失。耗时看板把工具耗时标为不可用。
- 不做上下文用量（S5）、工具结果（S6）、轨迹（S2/S3）、任务（S7）、终端（S8）。
- 不改 `ComposerUsageStats`、`managedDiagnosticStatsToUsageSnapshot`、`ManagedDiagnosticsPanel` 或任何 daemon 路由。
- 不新增 Managed 后端路由；适配器通过 `ManagedDiagnosticsProvider.getStatistics` 消费现有 `session-stats/query` 面。
- 挂载接线仅限一条 contribution 加第 6 节三项用户授权的契约扩展；不改其他 S1 独占代码，本切片不做用量条点击改向。

## 提议的改动

### 1. 中立面板契约（`components/artifacts/tokenUsageTotals.ts`）

该模块已承载 `ComposerUsageStats` 消费的后端中立 `SessionUsageStatsSnapshot`。做最小扩展：

- `SessionUsageModelMetrics` 增加可选 `timingSamples` 与 `failures` 字段（与 daemon 结构一致），以及可选 `label` 显示名。Daemon 指标仍可赋值；`label` 缺省时面板继续用记录键，Daemon 渲染不变。
- 新增 `SessionUsagePanelSnapshot extends SessionUsageStatsSnapshot`，带可选 `tools`（`totalCalls`、`totalFail`、`totalDurationMs`、可选 `byName`）与可选 `sources`（子 agent Token 归因）。Managed 投影中二者均缺省。
- 新增 `UsageStatsReader` 接口：`{ getStats(): Promise<SessionUsagePanelSnapshot> }`。`DaemonSessionActions` 结构上满足它，面板现有调用点零改动即可编译。

### 2. `TokenUsagePanel` 泛化

- `sessionActions` prop 类型从 `DaemonSessionActions` 放宽为 `UsageStatsReader`（保留 prop 名，S1 独占调用点无需改动）。内部类型全部换成中立快照。
- 新增可选 `pollIntervalMs` prop（默认 2000，即 daemon 节奏）。Managed 页签传 5000，与 Managed 诊断轮询节奏一致；Managed 读取是 POST 旁路查询，比 daemon 本地 GET 更重。
- `tools === undefined`（Managed）：耗时看板只显示 API 行，用明确的「工具耗时不可用」提示替代工具图例，不显示审批等待说明与未计入耗时明细；头部耗时数字改用「API 耗时」标签而非「累计耗时」。工具看板在没有 `byName` 时本就不渲染。
- `cacheHitUnknown`（Managed 无任何缓存用量上报）：头部缓存命中数字显示「不可用」而非 `0.0%`；Token 看板图例把缓存段标为未知，隐藏逐行缓存率说明，Token 明细显示不带缓存率的纯输入与未知缓存值。构成条本就会省略为零的缓存段。

### 3. Managed 适配器（`components/managed/managed-usage-stats.ts`）

在现有用量条投影旁新增 `managedDiagnosticStatsToPanelSnapshot(stats, labels?)`，共享其 fail-closed 规则：

- `unsupported` / `not_recorded` / statistics 为空 / 零请求 / 无任何已知 Token 计数 → 空快照（`promptCount` 0、无模型），面板渲染为「暂无数据」。接受 `partial` 可用性，这是用量条适配器已确立的约定。
- breakdown 存在时按模型投影：键 = `model.key`，`label` = 显示名（`nameTruncated` 时追加 `…`）或键的前 12 个字符，与诊断弹窗的约定一致。`overflow` 携带请求时追加一个条目。`models` 为空（breakdown 被省略）时，像用量条适配器一样投影单个聚合 `totals` 条目；其标签由调用方传入（`labels.aggregate`），适配器不碰 i18n。
- Token 字段沿用用量条约定：`usageKnown.cached` 为 0 时 `cached` 归零，`cacheHitUnknown` 由 `totals.usageKnown.cached <= 0` 判定。
- 生成计时映射生成窗口字段（`generationCount`、`totalTtftMs`、`totalGenerationMs`、`throughputOutputTokens`），省略 `totalOutputSpeedDurationMs`，选中用量条已在用的 legacy 生成窗口速度公式。
- `recent` 样本变成按模型 `timingSamples`：仅取 `main` 来源、成功、计时完整（TTFT、生成窗口、输出 Token 齐全）的条目，按时间升序——与 daemon「计时的非内部响应」语义一致；hook/compression 维护调用被排除。失败条目变成 `failures.recent`，kind 优先取 HTTP 状态码，其次失败类别，否则 `unknown`；`failures.byKind` 来自桶的失败计数器。样本挂到匹配的模型条目，回退模式下挂到聚合条目。
- `tools` 与 `sources` 保持缺省；`promptCount` 保持 0（Managed 记录 LLM 请求而非用户轮次）。

### 4. `ManagedUsageTab`（`components/managed/ManagedUsageTab.tsx`，新增）

S1 组合模块将挂载的页签内容。Props：`diagnostics: ManagedDiagnosticsProvider`、`sessionId`、`clientId`。它构造一个稳定的 `UsageStatsReader`：带租户 `clientId` 调 `diagnostics.getStatistics`，校验 `schemaVersion === 1`（否则抛错，走面板的错误/重试路径），再把信封交给适配器。若统计信封属于另一个会话，投影保留其自身 `sessionId`，面板现有的会话不匹配守卫渲染「不可用」——页签永远不会借用别的会话的数据。它渲染 `TokenUsagePanel` 并传 `pollIntervalMs={5000}`。模块不导入 daemon SDK 代码、不调用 daemon API。

### 5. i18n

五个目录各加六个新键（`token-usage-messages.ts` 的 EN/ZH/RU/AR，以及 `i18n-zh-tw.ts`）：`tokenUsage.unknown`、`tokenUsage.apiTimeOnly`、`tokenUsage.toolTimeUnavailable`、`tokenUsage.allModels`、`tokenUsage.otherModels`、`tokenUsage.tokenCompositionNoCache`。

### 6. 组合集成（用户授权的最小跨切片接线）

本 PR 叠在 S1 的 `ManagedRightPanel`（PR #20197）之上，其中立 host 为 `{ reader?, provider, capabilities?, running, sessionId, clientId }`。S4 只加一个 contribution 条目——`kind: 'usage'`、标题 `tokenUsage.title`、提示 `tokenUsage.open`、GaugeIcon、`tabId: () => 'usage'`——用 `host.provider.diagnostics` 渲染 `ManagedUsageTab`。门控遵循 S1 契约惯用法：contributions 数组内条件 spread（`tool_results` 以 `reader !== undefined`、`usage` 以 `capabilities?.diagnostics && provider.diagnostics`），memo deps 含 `capabilities`/`provider`；缺席的贡献不渲染 tab、菜单项或空态动作，可见 tab 集合由当前 contributions 派生，能力在会话中途丢失时其已开 tab 随之移除。保留两项最小契约扩展，因落在 S1 独占文件内而经用户明确授权：

- 面板 props/host 的 `reader` 保持可选，使仅 diagnostics 能力的会话也能挂载面板。
- `ManagedSessionsPage` 派生 `rightPanelAvailable` =（artifacts 能力 && toolResults reader）OR（diagnostics 能力 && 无 session 信号 && diagnostics provider），镜像 `diagnosticsAvailable` 的信号条件，用于头部开关、面板挂载门控与能力丢失的重置 effect。Outputs 按钮保留仅 artifacts 的门控。

用量条继续打开诊断 statistics 页；改向用量页签仍是后续决策。诊断弹窗及其全部页签原样保留。

## 设计决策与理由

- **就地放宽 prop 类型，而不是加平行 prop。** 第二个 `source` prop 会复制读取路径并迫使改动 S1 独占调用点。`DaemonSessionStatsStatus` 与中立快照的结构兼容性由 typecheck 强制，现有 2000 行面板测试套件是 Daemon 回归门。
- **模型指标上的可选 `label`。** Managed 模型键是 64 字符不透明哈希，原样渲染不可读。中立可选字段让 daemon（不设置它）保持逐字节不变，同时让 Managed 显示可读名称。
- **v1 不接活动统计工具耗时。** 诚实优先于完整：仅执行段、部分测量的时长无法在不加语义标志与部分覆盖策略的情况下冒充 daemon 的全程耗时。诊断弹窗仍是全保真面；用量面板明示工具耗时不可用。后续切片可带明确语义接入。
- **fail-closed 规则与已发布的用量条适配器完全一致。** 两个 Managed 用量面共用一套约定；`partial` 接受与 `usageKnown` 门控已在 2026-11-27 的 managed 用量统计设计里记录。
- **Managed 5 秒轮询。** 与 `useManagedDiagnostics` 的 statistics 节奏一致；面板的可见性门控、在途去重、手动刷新、错误暂停/重试原样复用。
- **会话身份走面板现有的不匹配守卫。** reader 绝不把外来 `sessionId` 改写成期望值；不匹配路径渲染「不可用」，不引入新状态即保住租户隔离。

## 受影响文件

| 文件                                                                     | 改动                                                        |
| ------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `packages/web-shell/client/components/artifacts/tokenUsageTotals.ts`     | 中立面板快照、reader 接口、可选指标字段                     |
| `packages/web-shell/client/components/artifacts/TokenUsagePanel.tsx`     | 中立类型、缺失工具/未知缓存渲染、`pollIntervalMs`           |
| `packages/web-shell/client/components/artifacts/token-usage-messages.ts` | 新键（EN/ZH/RU/AR）                                         |
| `packages/web-shell/client/i18n-zh-tw.ts`                                | 新键（zh-TW）                                               |
| `packages/web-shell/client/components/managed/managed-usage-stats.ts`    | 面板投影适配器                                              |
| `packages/web-shell/client/components/managed/ManagedUsageTab.tsx`       | 新页签内容                                                  |
| `packages/web-shell/client/components/managed/ManagedRightPanel.tsx`     | 一条 usage contribution + 授权的 available 门控/可选 reader |
| `packages/web-shell/client/components/managed/ManagedSessionsPage.tsx`   | 授权的 rightPanelAvailable 派生与门控                       |
| 同目录测试                                                               | 适配器、页签、面板缺失数据、组合门控用例                    |
| `docs/design/managed-usage-time-panel-reuse{,.zh-CN}.md`                 | 本设计                                                      |

## 验证计划

- 单测：适配器投影（按模型、聚合回退、overflow、样本、失败、缓存未知、fail-closed 形态、外会话 id）；面板缺失数据渲染（tools 缺省的耗时看板、未知缓存的头部/图例/明细、`pollIntervalMs`）；页签 reader 接线（身份、schema 版本、租户选项）。现有 `TokenUsagePanel.test.tsx`、`managed-usage-stats.test.ts`、`ComposerUsageStats.test.tsx` 套件必须原样通过，作为 Daemon/用量条回归门。
- 仓库根 `npm run build && npm run typecheck && npm run bundle`。
- E2E（真实 Chromium，桌面 + 移动视口，私有 dev-server 端口）：用 mock diagnostics provider 挂载 `ManagedUsageTab` 的夹具；基线采集现有诊断 statistics 弹窗；Daemon 面板在同一夹具上做改动前后 DOM 对拍。截图随 PR 附上。

## 验收标准

- Managed 用量页签对统计信封携带的数据渲染与 Daemon 相同的 `TokenUsagePanel` 看板：Token 构成、带显示名的按模型行、API 耗时、性能卡片、来自真实 `recent` 样本的速度趋势。
- 工具耗时与未知缓存用量渲染明确的不可用状态；缺失字段不出现造假的零。
- Daemon 渲染、节奏、调用点不变（现有套件全绿；夹具 DOM 对拍一致）。
- 外会话统计信封绝不在页签中渲染数据。
- 不编辑 S1 独占文件；Managed 代码不调用 daemon API；诊断能力原样保留。

## 开放问题

- 用量条是否应改开用量页签而非诊断 statistics 页（S1 接线决定；两种情况下诊断入口都保留）。
- 后续是否以显式的「仅执行段」语义标志与部分覆盖策略投影活动统计的工具耗时。
