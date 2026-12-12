# Managed 上下文用量面板对齐（右栏统一 S5）

[English](2026-12-12-managed-context-usage-panel-parity.md) |
[简体中文](2026-12-12-managed-context-usage-panel-parity.zh-CN.md)

状态：组件与适配器已实现；入口接线等待 S1 共享右栏组合模块。日期：2026-12-12。
基线：`2b7e9e899d7`；同日合并 `origin/main` `8fcfe21cff0`（与切片文件零重叠）
并在合并树上复验。

## 问题

Daemon 聊天面通过 `ContextUsagePanel`（右栏 `context_usage` 标签）与
`ContextUsageMessage`（用量条、分类占比、逐项明细、刷新与压缩交互）展示上下文
用量。Managed 的两个入口——统一 Web Shell 的 managed 模式与独立
`ManagedAgentWebShell`（两者都渲染 `ManagedSessionsPage`）——却改为打开
`ManagedDiagnosticsPanel` 的 `context` 标签：一份纯字段列表，没有用量条、分类
占比、逐项分组，也没有压缩交互。Managed 后端已经通过
`ManagedDiagnosticsProvider.getContextUsage`（`ManagedDiagnosticContextUsage`
包裹 `ManagedContextUsageSnapshot`）提供所需事实，因此差异仅在 UI。

S1–S8 右栏统一工程禁止把 daemon 组件复制成第二份 Managed 实现、禁止为缺项造
数、禁止回退 daemon API、禁止削弱 Managed 租户隔离。S1 独占 `App.tsx`、
`ArtifactPanel.tsx`、`ManagedSessionsPage.tsx`；S5 只负责上下文用量组件及其
Managed 适配器。S4 负责 token 用量面板；公共诊断弹窗保持不变。

## 现状

- `ContextUsagePanel` 经 `DaemonSessionActions.getContextUsage`
  （`detail: true, silent: true`，压缩结果后附加 `syncCounters`）读取，守卫
  `snapshot.sessionId === sessionId` 与 `usage.contextWindowSize > 0`，紧凑
  渲染 `ContextUsageMessage`。
- `ContextUsageMessage` 消费 `DaemonSessionContextUsageStatus`，渲染总览、
  用量条、分类行与逐项明细。其序列化/解析助手把 daemon `/context` 快照持久化
  进聊天消息。
- `ManagedSessionsPage` 已向 composer 传入 `contextUsageControls`
  （`useManagedContextCompression` 产出后端中立的
  `ContextCompressionControls`）与 `onOpenContextUsage`；后者打开诊断弹窗的
  `context` 标签。
- `ManagedDiagnosticContextUsage` 与 daemon 状态的差异：没有 `totalTokens`
  （只有可空的 `inputTokens`）、`contextWindowSize` 可空、没有
  `freeSpace`/`autocompactBuffer`、明细是扁平 `details` 列表
  （`{category, name, tokens}`）而非按分类的数组、skill 没有
  `loaded`/`bodyTokens`、没有 `absolutePath`，并多出诚实性字段
  （`availability`、`stale`、`coverageReasons`、`attributionComplete`、
  `detailsTruncated`、`observedAt`、常量 `estimated: true`）。
- Java ACP 试点已把同一快照投影成 daemon 形状
  （`ManagedAcpFrames.sessionContextUsageResult`），印证了预期映射：
  `totalTokens ← max(0, inputTokens)`、`isEstimated ← estimated`、
  memory/instruction 明细名即路径。S5 不改该后端路径。

## 目标

- 一个后端中立的结构化读取类型，`DaemonSessionContextUsageStatus` 无需适配器
  即可赋值，daemon 全部调用点与持久化聊天消息格式保持不变。
- `ContextUsagePanel` 接受可选的窄 `source`（及可选 `notices`），Managed 容器
  无需模拟 daemon actions 即可供数；两个 prop 都不传时行为与当前 daemon 行为
  逐字节一致，现有面板测试不改仍绿。
- 纯 fail-closed 适配器把 `ManagedDiagnosticContextUsage` 投影为中立视图：
  缺失的总量/窗口退化到既有未知/估算态（未知窗口省略分母、百分比、用量条、
  剩余数字与窗口行），缺失的分类与明细能力被隐藏，绝不造数。
- `ManagedContextUsagePanel` 容器经
  `provider.diagnostics.getContextUsage` 携带 `clientId` 与 `AbortSignal`
  读取，校验身份，渲染共享面板并保留刷新与压缩交互，同时展示 Managed 诚实性
  注记（stale、estimated、观测时间、partial/not-recorded/unsupported、归因不
  完整、明细截断）。
- 入口接线（S1 组合模块中的一条组合项，按现有 `diagnosticsAvailable` 谓词门
  控）在两个 Managed 入口挂载该容器，并把 composer 的 `onOpenContextUsage`
  指向它。诊断弹窗仍经诊断按钮可达。

## 非目标

- 不改 `ManagedDiagnosticsPanel`（公共诊断弹窗）、
  `TokenUsagePanel`/`ComposerUsageStats`（S4）、`App.tsx`、
  `ArtifactPanel.tsx`、`ManagedSessionsPage.tsx`（S1）。
- 不改 Managed HTTP/SSE 路由、OpenAPI schema、存储键或 Java。
- Managed 不提供 memory 文件打开：明细行不带 `absolutePath`，容器不传
  `onOpenMemoryFile`，Managed 租户不可触达任何本地文件读取或 daemon 工作区
  解析。
- 不轮询上下文读数（与 daemon 面板及诊断弹窗 context 标签一致：手动刷新并在
  可见性变化时刷新）。
- 不在客户端从 `thresholds` 推导 `freeSpace`/`autocompactBuffer`；诊断契约不
  携带它们，因此隐藏对应行与用量条的缓冲段。

## 范围

- **`packages/web-shell/client/components/artifacts/contextUsageView.ts`
  （新增）：** 后端中立结构类型 `ContextUsageToolDetail`、
  `ContextUsageMemoryDetail`、`ContextUsageSkillDetail`、
  `ContextUsageBreakdown`（daemon 分类，`freeSpace`/`autocompactBuffer` 可
  选）、`ContextUsageView`（daemon usage 形状加可选
  `contextWindowKnown?: boolean`，默认 true）、`ContextUsageReading`
  （`usage` 加可选 `workspaceCwd`/`workspaceRoot`）。零 daemon 导入。
- **`packages/web-shell/client/components/messages/ContextUsageMessage.tsx`：**
  `status` prop 类型改为 `ContextUsageReading`；`contextWindowKnown === false`
  时隐藏总览百分比/剩余、用量条与分类占比；breakdown 缺省时省略 free/buffer
  行。序列化/解析助手与 daemon 聊天消息格式不动。
- **`packages/web-shell/client/components/artifacts/ContextUsagePanel.tsx`：**
  新增可选 `source?: ContextUsageSource`
  （`read({signal}) => Promise<ContextUsageReading | null>`）与
  `notices?: ReactNode`；`controls` 放宽为
  `ContextCompressionControls & Partial<Pick<ContextUsageControls, 'sessionId' | 'getContextUsage'>>`。
  daemon 读取路径（选项、身份/窗口守卫、在途去重、压缩结果对账）原样保留；
  source 读取只替换传输层。Managed 的 `compressed`/`noop` 压缩结果（无 usage
  载荷）触发 source 重读；daemon 携带 usage 的 `completed` 路径不变。
- **`packages/web-shell/client/components/managed/managed-context-usage.ts`
  （新增）：** 纯适配器 `managedDiagnosticContextToUsageView`。
- **`packages/web-shell/client/components/managed/ManagedContextUsagePanel.tsx`
  （新增）：** 上述 Managed 容器。
- **测试：** 适配器单测、容器测试（身份 fail-closed、会话切换中止、注记、刷
  新、压缩门控、压缩后重读、memory 行不可打开）、面板 source 路径新用例、
  message 未知窗口/缺省分类新用例；现有 `ContextUsagePanel.test.tsx`、
  `ContextUsageMessage.test.tsx` 与 managed-host 边界守卫不改仍绿。
- **入口接线：** S1 组合模块中的一条组合项（阻塞，见开放问题）。

## 关键设计决策

1. **结构化超类型，而非平行 UI。** `ContextUsageReading` 是
   `DaemonSessionContextUsageStatus` 的超类型，daemon 调用点原样传入状态，
   持久化 `/context` 消息格式保留 daemon 类型。沿用 Slice-5 先例
   （`tokenUsageTotals.ts` 的 `SessionUsageStatsSnapshot`），避免复制面板。
2. **每个缺失事实都 fail closed。** `inputTokens: null` 映射为
   `totalTokens: 0`，复用既有估算/不可用分支；`contextWindowSize: null` 映射
   为 `0` 加 `contextWindowKnown: false`，抑制百分比、用量条、剩余数字与窗口
   分母/行，而不是打印 `0.0%`；缺省 `freeSpace`/`autocompactBuffer` 隐藏对应
   行；`availability` 非 `available`/`partial`、`context` 为 null、schema/身份
   不匹配都产出空读数。明细行绝不添加后端未报告的 `absolutePath`、`loaded`、
   `bodyTokens`。
3. **快照存在即 `isEstimated: true`、`showDetails: true`。** 与后端自身的 ACP
   投影一致（`estimated` 恒为 `true`；快照总是携带 `details` 数组）。容器的
   `estimated` 注记陈述 Managed 的精确语义：分类为本地估算，缓存 token 已包含
   在输入总量中。
4. **诚实性注记留在 Managed 容器。** 共享面板只认识 `notices?: ReactNode`；
   stale/estimated/observedAt/availability/归因/截断文案来自
   `useManagedDiagnosticsText`，Managed 概念不渗入中立 UI，诊断弹窗保留完整
   覆盖原因列表。
5. **压缩后重读按 source 门控。** 仅当存在 `source` 时 `compressed`/`noop`
   结果触发刷新；daemon 的 `completed` 结果仍直接应用其携带的 usage，daemon
   `noop` 路径保持既有计数同步行为。
6. **构造上保证租户隔离。** 读取走
   `provider.diagnostics.getContextUsage(sessionId, {clientId, signal})`——
   与诊断弹窗相同的租户作用域路由。容器在适配前校验
   `sessionId`/`schemaVersion`，会话切换/卸载时中止在途读取，不提供任何文件
   打开能力。无归属的压缩控件被打上本会话标记；携带外来 `sessionId` 的控件
   原样透传，由面板归属守卫禁用压缩，绝不借用权限。

## 约束

- `ContextUsagePanel`、`ContextUsageMessage`、`contextUsageView.ts` 与
  Managed 适配器/容器零 daemon 值导入；managed-host 传递图守卫
  （`chat-core/boundary.test.ts`）保持绿。
- 现有 daemon 测试不改仍绿；`contextWindowKnown !== false` 读数的 daemon 渲染
  不变。
- 不新增 i18n 键：容器复用 `managed-diagnostics-messages` 键；中立面板复用
  `contextUsage.*` 键。
- 能力门控沿用调用方现有 `diagnosticsAvailable` 谓词
  （`capabilities.diagnostics && provider.diagnostics`）；ACP 试点
  （`ManagedAcpConversation`，`diagnostics: false`）被其天然排除。

## 风险

- 面板重构触及 daemon 读取状态机；以保持 daemon 路径选项、守卫、去重逐字节不
  变及不改动的现有面板/message 套件缓解。
- 入口接线依赖 S1 组合模块，该模块在本基线尚不存在；组件切片先提交本地，接线
  作为阻塞上报，而不是以未挂载的死表面发布。

## 验证与验收标准

- 仓库根 `npm run build && npm run typecheck && npm run bundle`。
- 定向 vitest 文件：`ContextUsagePanel.test.tsx`、
  `ContextUsageMessage.test.tsx`、`managed-context-usage.test.ts`、
  `ManagedContextUsagePanel.test.tsx`、`chat-core/boundary.test.ts`、
  `ContextUsagePopover.test.tsx`、`ManagedDiagnosticsPanel.test.tsx`——全绿，
  前两者不改。
- 改动文件 ESLint/Prettier。
- 真实浏览器验证（Vite + Chromium，桌面与移动视口）：Managed 容器以桩诊断
  provider 提供真实形状快照（available、stale、partial、未知窗口、空 input、
  not_recorded、unsupported）渲染共享面板，刷新与压缩交互可用，daemon 面板在
  重构前后渲染一致。经 `ManagedSessionsPage` 的入口级 E2E 待 S1 组合模块落地
  后补做。
- 自审：对完整 diff 连续两轮干净通过。

## 开放问题

- S1 组合模块的路径/形态与落地时间。S5 组合项是一次按能力门控的
  `ManagedContextUsagePanel` 挂载加把 `onOpenContextUsage` 指向它；已尝试经
  `send_message` 协调，但本运行时不可达 S1 会话。模块落地前，本切片保持本地
  提交，不开 PR。
