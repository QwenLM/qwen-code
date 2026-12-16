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
- Daemon 体验不变：DOM、轮询节奏、调用点全部不变，`App.tsx`、`ArtifactPanel.tsx` 零改动；S1 独占的 `ManagedSessionsPage.tsx` / `ManagedRightPanel.tsx` 仅通过第 6 节两项用户授权扩展触碰。
- 既有 Managed 诊断能力原样保留：诊断弹窗及其 statistics/resources/agents/context 页、用量条行为都不变。

## 非目标与范围边界

- 本切片不接入 `session-activity-stats/query` 的工具耗时。其测量是仅执行段时长，带部分覆盖语义（`available` / `partial` / `not_recorded` / `unsupported`），与 daemon 含审批等待的全程时长语义不同；投影进耗时看板会过度声称或静默少报。诊断弹窗已完整展示活动统计，能力没有损失。耗时看板把工具耗时标为不可用。
- 不做上下文用量（S5）、工具结果（S6）、轨迹（S2/S3）、任务（S7）、终端（S8）。
- 保留 `ComposerUsageStats`、`ManagedDiagnosticsPanel` 与 daemon 路由的行为不变；`managedDiagnosticStatsToUsageSnapshot` 仅同步应用同样的 `timedRequests`（`ttftCount`）/ `generationWindowCount` 与 `totalErrors`（`total - success`）语义修正，使两份 Managed 投影保持一致。
- 不新增 Managed 后端路由；适配器通过 `ManagedDiagnosticsProvider.getStatistics` 消费现有 `session-stats/query` 面。
- 挂载接线仅限一条 contribution 加第 6 节两项用户授权的契约扩展；不改其他 S1 独占代码，本切片不做用量条点击改向。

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
- `cacheHitUnknown`（会话级或模型级）：无任何缓存用量上报时，头部缓存命中显示「不可用」而非 `0.0%`；Token 构成条以 `totals.prompt` 渲染未拆分的 `input` 段与 `output` 段，保持输入/输出比例而不伪造缓存/未缓存拆分；图例省略「未缓存输入」。混合会话中部分模型上报了缓存、部分未上报时，模型级 `cacheHitUnknown` 隐藏对应行的缓存率说明并在明细显示纯输入与 `缓存：不可用`，将该桶的输入排除出会话缓存命中率分母，并通过 `input` 段与 `tokenUsage.unknownCacheInput` 图例项诚实披露其输入量。
- `tools === undefined` 同时去掉 API 耗时图例的百分比（不含工具耗时的总量上的份额会声称工具占 0%）；折叠态耗时看板在进度条缺席时把构成标签作为 `role="img"` 的无障碍名称保留。
- `unavailable` 快照标记：后端从未测量用量时面板渲染不可用态，而非「暂无 API 调用」。
- `timingSamplesTruncated` / `timingWindowSize` / `trendUsesSampleCount`：当后端的 `timedRequests` 覆盖人口宽于已绘制的 `timingSamples`（Managed）时，速度看板摘要按已绘制样本数计数（同时保留 Daemon 的全会话计数），并声明被截断的尾窗口及保留观测数。

### 3. Managed 适配器（`components/managed/managed-usage-stats.ts`）

在现有用量条投影旁新增 `managedDiagnosticStatsToPanelSnapshot(stats, labels?)`，共享其 fail-closed 规则：

- `unsupported` / `not_recorded` / statistics 为空 → 带 `unavailable: true` 的空快照，面板渲染不可用态（用量条投影保留其既有的 fail-closed 空形态）。零请求 → 空快照渲染为「暂无数据」。记录了请求但从未上报 Token 计数的会话保留请求数与失败分布、Token 为零且 `cacheHitUnknown`，不再声称「暂无 API 调用」。接受 `partial` 可用性，这是用量条适配器已确立的约定。
- breakdown 存在时按模型投影：键 = `model.key`，`label` = 显示名（`nameTruncated` 时追加 `…`）或键的前 12 个字符，与诊断弹窗的约定一致。`overflow` 携带请求时追加一个条目。`models` 为空（breakdown 被省略）时，像用量条适配器一样投影单个聚合 `totals` 条目；其标签由调用方传入（`labels.aggregate`），适配器不碰 i18n。
- Token 字段沿用用量条约定：`usageKnown.cached` 为 0 时 `cached` 归零；会话级 `cacheHitUnknown` 由 `totals.usageKnown.cached <= 0` 判定，每个模型/overflow/聚合桶在其自身 `usageKnown.cached <= 0` 时设置模型级 `cacheHitUnknown: true`。
- 非成功请求归因：两份投影统一按 `api.totalErrors = Math.max(0, requests.total - requests.success)` 计算，取消与中断调用不再被认证为成功。
- 生成计时映射生成窗口字段，省略 `totalOutputSpeedDurationMs`，选中用量条已在用的 legacy 生成窗口速度公式。`timedRequests` 投影 `ttftCount`——TTFT 累加所覆盖的人口，与中立字段的 daemon 语义一致——`generationWindowCount` 单独携带 `generationCount`，使生成均值除以自己的人口；不带该可选字段的后端回退到 `timedRequests`。
- `samplesTruncated` 以 `timingSamplesTruncated` 带上快照、`timingWindowSize` = 保留的 `recent` 长度，并设置 `trendUsesSampleCount: true`，使速度摘要按已绘制的主来源样本数计数而非覆盖更宽的 `ttftCount` 总数。
- `recent` 样本变成按模型 `timingSamples`：仅取 `main` 来源、成功、计时完整（TTFT、生成窗口、输出 Token 齐全）的条目，按时间升序——与 daemon「计时的非内部响应」语义一致；hook/compression 维护调用被排除。失败条目变成 `failures.recent`，kind 优先取 HTTP 状态码，其次失败类别，否则 `unknown`；`failures.byKind` 来自桶的失败计数器。样本挂到匹配的模型条目，回退模式下挂到聚合条目。
- `tools` 与 `sources` 保持缺省；`promptCount` 保持 0（Managed 记录 LLM 请求而非用户轮次）。

### 4. `ManagedUsageTab`（`components/managed/ManagedUsageTab.tsx`，新增）

S1 组合模块挂载的页签内容。Props：`diagnostics: ManagedDiagnosticsProvider`、`sessionId`、`clientId`。它构造一个稳定的 `UsageStatsReader`：带租户 `clientId` 调 `diagnostics.getStatistics`。跨会话信封或不受支持的 schema 版本——无论是被 `JavaManagedAgentProvider` 的 `requireDiagnosticSnapshot` 抢先以 `Managed diagnostics identity mismatch` 拒绝，还是由其他 provider 直接返回——均降级为 `{ sessionId, promptCount: 0, models: {}, unavailable: true }`，使面板渲染文档承诺的「不可用」态而非原始英文告警；传输/服务端错误仍沿可重试错误路径抛出。它渲染 `TokenUsagePanel` 并传 `pollIntervalMs={5000}`。模块不导入 daemon SDK 代码、不调用 daemon API。

### 5. i18n

五个目录各加八个新键（`token-usage-messages.ts` 的 EN/ZH/RU/AR，以及 `i18n-zh-tw.ts`）：`tokenUsage.unknown`、`tokenUsage.apiTimeOnly`、`tokenUsage.toolTimeUnavailable`、`tokenUsage.allModels`、`tokenUsage.otherModels`、`tokenUsage.tokenCompositionNoCache`、`tokenUsage.trendWindow`、`tokenUsage.unknownCacheInput`。

### 6. 组合集成（用户授权的最小跨切片接线）

本 PR 叠在 S1 的 `ManagedRightPanel`（PR #20197）之上，其中立 host 为 `{ reader?, provider, capabilities?, running, sessionId, clientId }`。S4 只加一个 contribution 条目——`kind: 'usage'`、标题 `tokenUsage.title`、提示 `tokenUsage.open`、GaugeIcon、`tabId: () => 'usage'`——用 `host.provider.diagnostics` 渲染 `ManagedUsageTab`。门控遵循 S1 契约惯用法：contributions 数组内条件 spread（`tool_results` 以 `reader !== undefined`、`usage` 以 `capabilities?.diagnostics && provider.diagnostics`），memo deps 含 `capabilities`/`provider`；缺席的贡献不渲染 tab、菜单项或空态动作，可见 tab 集合由当前 contributions 派生，能力在会话中途丢失时其已开 tab 随之移除。保留两项最小契约扩展，因落在 S1 独占文件内而经用户明确授权：

- 面板 props/host 的 `reader` 保持可选，使仅 diagnostics 能力的会话也能挂载面板。
- `ManagedSessionsPage` 从有效能力（`summary?.capabilities`，revision 变化重读摘要期间回退到 last-known ref）派生 `rightPanelAvailable` =（artifacts 能力 && toolResults reader）OR（diagnostics 能力 && diagnostics provider），用于 home 头部开关、嵌入式头部打开入口（有 artifacts 能力时标 Outputs，否则标 Usage & Time）、面板挂载门控与 reader/capabilities props。瞬时摘要读取失败不再卸载面板——用量页签自行呈现读取错误；重读窗口保留已开页签，而不是从 provider 级 reader 重新注册 Outputs。

用量条继续打开诊断 statistics 页；改向用量页签仍是后续决策。诊断弹窗及其全部页签原样保留。

### 7. 评审第 4 轮修订（R1 清单）

对 stacked head 的首轮完整评审提出 19 条发现，本修订全部处理：

- **TTFT 人口（R1-1）。** 两个投影的 `timedRequests` 改投影 `ttftCount`；可选 `generationWindowCount` 保持生成均值精确。面板每个均值除以自己的人口；记录了 TTFT 但没有达标生成窗口的会话仍显示首 token 数字。
- **不可用 vs 暂无数据（R1-5、R1-16）。** `unsupported` / `not_recorded` / statistics 为空携带 `unavailable: true`；全失败形态（有请求、无 Token 上报）保留请求/失败计数、Token 为零、缓存未知，不再断言「暂无 API 调用」。
- **未知缓存诚实（R1-4）。** `cacheHitUnknown` 下抑制「未缓存输入」图例项与进度条份额。
- **耗时看板诚实与无障碍（R1-18、R1-19）。** API-only 图例去掉造假的 100% 份额；折叠态看板在进度条缺席时把构成标签暴露为无障碍名称。
- **截断声明（R1-13）。** `timingSamplesTruncated` + `timingWindowSize` 带上快照；速度摘要说明保留窗口。
- **面板生命周期（R1-8、R1-15）。** `rightPanelAvailable` 不再挂瞬时 session 信号；last-known capabilities ref 随值携带属主 `provider` 与 `sessionId` 并在渲染期匹配（刻意不依赖 passive effect 清空，避免切换首帧读到旧会话能力），使 reader、capabilities 与已开页签在摘要重读窗口保持稳定。
- **嵌入式入口（R1-12）。** 嵌入式头部打开入口以 `rightPanelAvailable` 门控，仅 diagnostics 时标 Usage & Time，并通过 `openRightPanel` 传入 `kind: 'usage'`（有 artifacts 时为 `'tool_results'`），首次点击即直达页签而不停在空操作卡。
- **测试拓扑（R1-3、R1-7、R1-11）。** 页面级用量用例移入聚焦兄弟文件 `ManagedSessionsPage.usage.test.tsx`（超大页套件净缩小）；`renderLoaded` 接受中立快照使契约用例通过类型检查；能力丢失用例只改能力标志单一输入。
- **证据诚实（R1-9、R1-10、R1-14、R1-17）。** E2E 夹具在令牌作用域内挂载带主题的 portal 宿主；每个时间桶重平衡使 TTFT + 生成 ≤ 延迟（rich 用例断言该关系）；移动溢出断言测量真实滚动容器；新 spec 带 `@smoke`，冒烟车道与 WebKit 移动项目能收集到它们。
- **合并卫生（R1-2）。** 无关的 CLI 测试 import 改动撤销，该文件与 base 逐字节一致。

### 8. 评审第 5 轮修订（R2 清单 + S5/S1 集成）

S5（#20207）合入 `feat/panel-s4` 且 `feat/panel-s1` 推进到 `3d1addb78676` 后，第二轮完整评审的全部 21 条发现（含 verify 第 3 轮 Finding #1）全部闭环：

- **非成功请求归因（R2-1，Critical）。** 两份投影统一按 `api.totalErrors = Math.max(0, requests.total - requests.success)` 计算，取消与中断调用不再被认证为成功。
- **未知缓存构成条与模型级诚实（R2-2、R2-3、verify Finding #1）。** 会话级未知缓存渲染未拆分 `input` 段（`data-kind="input"`）与 `output` 段，output 不再占满 100%；模型级 `cacheHitUnknown` 隐藏伪造的 `cache 0.0%` 行说明与明细，将未知桶排除出会话缓存命中率分母，并通过 `tokenUsage.unknownCacheInput` 披露其输入量。
- **嵌入式入口一击直达（R1-12）。** 嵌入式表头按钮通过 `openRightPanel` 传入 `kind: 'tool_results' | 'usage'`，首次点击即打开 Usage & Time；通用的 home 切换开关保留操作卡（现并列提供 Usage & Time 与 S5 的 Context Usage）。
- **身份不匹配降级（R2-4）。** `ManagedUsageTab` 将 `JavaManagedAgentProvider` 的 `Managed diagnostics identity mismatch` 拒绝与直接异常信封统一映射为 `{ sessionId, promptCount: 0, models: {}, unavailable: true }`，生产线稳定呈现文档承诺的不可用态。
- **趋势已绘制样本计数（R2-9）。** Managed 投影设置 `trendUsesSampleCount: true` 使速度摘要按已绘制样本数显示，同时 Daemon 保持全会话计数（DOM 逐字节一致且既有测试全绿）。
- **见证加固（R2-5、R2-6、R1-14、R2-7、R2-8）。** 页面刷新用例改用嵌入式页面级 Refresh 让 `summary` 真正回落 `undefined`，并在刷新在途切换 `provider` 验证 `provider` 键守卫；适配器/面板/右栏单测补齐零请求 `unavailable === undefined`、独立 `totals` 与行桶、两模型 + overflow 过滤、`partial` 可用性、非样本 `timingWindowSize`、未知缓存 `aria-label` 与 `?? visibleTabs[0]` 回退；夹具 `r5` 与 `bucketO` 对齐且 E2E 校验全部卡片；移动抽屉溢出改测抽屉内部壳层与 `[role="tabpanel"]`（排除 vaul `::after` 延伸伪元素）；关闭右栏程序化归还焦点时设置 `data-focus-restore="1"`，避免上下文圆环等聚焦弹层在按 Escape 关闭后重新弹出；中英文设计文档与实现完全对齐。

## 设计决策与理由

- **就地放宽 prop 类型，而不是加平行 prop。** 第二个 `source` prop 会复制读取路径并迫使改动 S1 独占调用点。`DaemonSessionStatsStatus` 与中立快照的结构兼容性由 typecheck 强制，现有 2000 行面板测试套件是 Daemon 回归门。
- **模型指标上的可选 `label`。** Managed 模型键是 64 字符不透明哈希，原样渲染不可读。中立可选字段让 daemon（不设置它）保持逐字节不变，同时让 Managed 显示可读名称。
- **v1 不接活动统计工具耗时。** 诚实优先于完整：仅执行段、部分测量的时长无法在不加语义标志与部分覆盖策略的情况下冒充 daemon 的全程耗时。诊断弹窗仍是全保真面；用量面板明示工具耗时不可用。后续切片可带明确语义接入。
- **fail-closed 规则与已发布的用量条适配器共享，面板投影另有两项诚实性细化。** `partial` 接受与 `usageKnown` 门控沿用 2026-11-27 的 managed 用量统计设计。面板投影额外把 `unsupported` / `not_recorded` / statistics 为空标为不可用（R1-5），并在全失败形态保留请求/失败计数、Token 为零（R1-16）；用量条投影保留其既有的空 fail-closed 形态。
- **Managed 5 秒轮询。** 与 `useManagedDiagnostics` 的 statistics 节奏一致；面板的可见性门控、在途去重、手动刷新、错误暂停/重试原样复用。
- **会话身份与 schema 不匹配统一降级为不可用态。** `JavaManagedAgentProvider` 的 `requireDiagnosticSnapshot` 对跨会话信封和不受支持的 schema 版本抛出 `Managed diagnostics identity mismatch`；`ManagedUsageTab` 将该拒绝以及其他 provider 直接返回的不匹配信封统一映射为 `{ sessionId, promptCount: 0, models: {}, unavailable: true }`，既保住租户隔离，又稳定呈现文档承诺的不可用态而非原始英文错误告警。

## 受影响文件

| 文件                                                                        | 改动                                                            |
| --------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `packages/web-shell/client/components/artifacts/tokenUsageTotals.ts`        | 中立面板快照、reader 接口、可选指标字段                         |
| `packages/web-shell/client/components/artifacts/TokenUsagePanel.tsx`        | 中立类型、缺失工具/未知缓存渲染、`pollIntervalMs`、样本趋势计数 |
| `packages/web-shell/client/components/artifacts/TokenUsagePanel.module.css` | 中立 `--usage-input` 令牌与 `[data-kind='input']` 构成条/图例色 |
| `packages/web-shell/client/components/artifacts/token-usage-messages.ts`    | 新键（EN/ZH/RU/AR）                                             |
| `packages/web-shell/client/i18n-zh-tw.ts`                                   | 新键（zh-TW）                                                   |
| `packages/web-shell/client/components/managed/managed-usage-stats.ts`       | 面板投影适配器                                                  |
| `packages/web-shell/client/components/managed/ManagedUsageTab.tsx`          | 新页签内容                                                      |
| `packages/web-shell/client/components/managed/ManagedRightPanel.tsx`        | 条件 spread 的一条 usage contribution；可选 reader              |
| `packages/web-shell/client/components/managed/ManagedSessionsPage.tsx`      | 授权的 rightPanelAvailable 派生、嵌入式入口、重读窗口能力保留   |
| 同目录测试                                                                  | 适配器、页签、面板缺失数据、组合门控用例                        |
| `docs/design/managed-usage-time-panel-reuse{,.zh-CN}.md`                    | 本设计                                                          |

## 验证计划

- 单测：适配器投影（按模型、聚合回退、overflow、样本、失败、缓存未知、fail-closed 形态、外会话 id）；面板缺失数据渲染（tools 缺省的耗时看板、未知缓存的头部/图例/明细、`pollIntervalMs`）；页签 reader 接线（身份、schema 版本、租户选项）。现有 `TokenUsagePanel.test.tsx`、`managed-usage-stats.test.ts`、`ComposerUsageStats.test.tsx` 套件必须原样通过，作为 Daemon/用量条回归门。
- 仓库根 `npm run build && npm run typecheck && npm run bundle`。
- E2E（真实 Chromium，桌面 + 移动视口，私有 dev-server 端口）：用 mock diagnostics provider 挂载 `ManagedUsageTab` 的夹具；基线采集现有诊断 statistics 弹窗；Daemon 面板在同一夹具上做改动前后 DOM 对拍。截图随 PR 附上。

## 验收标准

- Managed 用量页签对统计信封携带的数据渲染与 Daemon 相同的 `TokenUsagePanel` 看板：Token 构成、带显示名的按模型行、API 耗时、性能卡片、来自真实 `recent` 样本的速度趋势。
- 工具耗时与未知缓存用量渲染明确的不可用状态；缺失字段不出现造假的零。
- Daemon 渲染、节奏、调用点不变（现有套件全绿；夹具 DOM 对拍一致）。
- 外会话统计信封绝不在页签中渲染数据。
- S1 独占文件仅通过第 6 节两项授权扩展编辑；Managed 代码不调用 daemon API；诊断能力原样保留。

## 开放问题

- 用量条是否应改开用量页签而非诊断 statistics 页（S1 接线决定；两种情况下诊断入口都保留）。
- 后续是否以显式的「仅执行段」语义标志与部分覆盖策略投影活动统计的工具耗时。
