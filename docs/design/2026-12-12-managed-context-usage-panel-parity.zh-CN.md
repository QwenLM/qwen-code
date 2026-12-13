# Managed 上下文用量面板对齐（右栏统一 S5）

[English](2026-12-12-managed-context-usage-panel-parity.md) |
[简体中文](2026-12-12-managed-context-usage-panel-parity.zh-CN.md)

状态：组件、适配器与入口接线已实现，接线堆叠于 S1/S4 合规线（#20197 /
#20203，未合并）。日期：2026-12-12，接线 2026-12-13。基线：`2b7e9e899d7`；
rebase 到 `feat/panel-s4` `276a917d882`（S4 合规线，基于 S1 `cf866a45566`），
并在该树复验。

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
  `ArtifactPanel.tsx`。`ManagedSessionsPage.tsx` 仅为本切片入口接线而改
  （open-request 身份、环路由、焦点恢复、透传容器 props）；共享容器的
  reader/门控/`rightPanelAvailable`/`visibleTabs` 演进归 S1/S4，不在本切片
  重做。
- 不改 Managed HTTP/SSE 路由、OpenAPI schema、存储键或 Java。
- Managed 不提供 memory 文件打开：明细行不带 `absolutePath`，容器不传
  `onOpenMemoryFile`，Managed 租户不可触达任何本地文件读取或 daemon 工作区
  解析。
- 不轮询上下文读数（与 daemon 面板一致：手动刷新与压缩结果触发重读；两个
  面板都不在可见性变化时轮询）。
- 不在客户端从 `thresholds` 推导 `freeSpace`/`autocompactBuffer`。快照携带
  `thresholds.auto` 但不携带 daemon 的 `freeSpace`/`autocompactBuffer` 字段；
  客户端推导会凭空造出后端未报告的预留量，因此隐藏对应行、用量条缓冲段渲染
  为 0%。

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
- **入口接线：** S1 组合模块中的一条组合项，加页面侧 open-request 身份、环
  路由与焦点恢复（已实现，见入口接线节）。

## 关键设计决策

1. **结构化超类型，而非平行 UI。** `ContextUsageReading` 是
   `DaemonSessionContextUsageStatus` 的超类型，daemon 调用点原样传入状态，
   持久化 `/context` 消息格式保留 daemon 类型。沿用 Slice-5 先例
   （`tokenUsageTotals.ts` 的 `SessionUsageStatsSnapshot`），避免复制面板。
2. **每个缺失事实都 fail closed。** `inputTokens: null` 映射为
   `totalTokens: 0`，复用既有估算/不可用分支；`contextWindowSize: null` 映射
   为 `0` 加 `contextWindowKnown: false`，抑制百分比、用量条、剩余数字与窗口
   分母/行，而不是打印 `0.0%`；缺省 `freeSpace`/`autocompactBuffer` 隐藏对应
   行；`availability` 非 `available`/`partial`、`context` 为 null 产出空读数；
   schema/身份不匹配在容器抛错，面板渲染硬加载错误与 Retry。明细行绝不添加
   后端未报告的 `absolutePath`、`loaded`、`bodyTokens`。
3. **快照存在即 `isEstimated: false`、`showDetails: true`。** Managed 总量是
   最近一次已提交请求观测到的 `inputTokens`，即已收到的 provider 用量，故
   daemon 的「估算直至收到 provider 用量」提示会承诺一个永不到来的状态；
   容器 `estimated` 注记改述 Managed 精确语义（分类为本地估算、缓存 token
   已包含在输入总量中）。`showDetails: true` 因快照总是携带 `details` 数组。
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
  （`capabilities.diagnostics && !detail.signals?.session &&
provider.diagnostics`）；ACP 试点（`ManagedAcpConversation`，
  `diagnostics: false`）被其天然排除。

## 入口接线（S1/S4 集成，2026-12-13）

S1 以 draft PR #20197（`feat/panel-s1`）落地；S4 合规线（`feat/panel-s4` head
`276a917d882`，基于 S1 `cf866a45566`）已承载共享容器演进：可选 `reader`、
注册处条件 spread（`tool_results` 按 `reader !== undefined` + render 守卫；
`usage` 按 `capabilities?.diagnostics && provider.diagnostics`）、页面
`rightPanelAvailable` 派生、Outputs 仅 toolResults 门控、以及能力掉落时收起
已开标签的 `visibleTabs` 派生。本切片 rebase 到该合规线，按 S1 2026-12-13
契约更新只加自己的窄 delta：

- `ManagedRightPanelHost`/`Props` 增可选 `compression`、`contextRevision`、
  `initialKind`；`context` contribution 为一条 import 加一条条件数组项，按
  `capabilities?.diagnostics && provider.diagnostics` 门控，经
  `host.provider.diagnostics` 读诊断（render 守卫）：kind `context`、标签 id
  `context:usage`、与 daemon 一致的 `LayersIcon`，渲染
  `ManagedContextUsagePanel`。`useMemo` deps 扩为
  `[t, diagnosticsText, reader, capabilities, provider]`。
- `initialKind` 默认 `tool_results`；请求的 kind 未注册时（diagnostics-only
  会话）初始标签回退首个已注册贡献。会话/provider 重置 effect 与 S4 的
  `visibleTabs` 派生不动。
- `ManagedSessionsPage`：`outputTarget` 携带 `kind`；composer 的
  `onOpenContextUsage` 改开面板 context 标签（诊断按钮保留弹窗）；
  `compression` 与 `contextRevision` 透传页面现有 state。挂载门控、
  `rightPanelAvailable`、能力丧失清理 effect 均为 S4 现有，不改。
- **已披露偏差（报 S1 待确认）**：页面仅在 artifacts 能力成立时传 `reader`
  （`!summary || summary.capabilities.artifacts ? provider.toolResults :
undefined`）。S4 合规线无条件传 `provider.toolResults`，而 Java provider
  恒提供它，故 diagnostics-only 会话否则会注册 `tool_results` 并列表
  Outputs，违反契约 Outputs 门控与 S1 复验要求。该一行页面侧门控由本切片
  承载，而非重复 S4 的容器/派生 delta。

## 风险

- 面板重构触及 daemon 读取状态机；以保持 daemon 路径选项、守卫、去重逐字节不
  变及不改动的现有面板/message 套件缓解。
- 堆叠于未合并 #20197/#20203：合入顺序 S1→S4→S5（用户可调）；S4/S5 任一方
  先合，另一方 rebase 收敛。reader 传参偏差待 S1 确认。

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
  重构前后渲染一致。入口级 E2E：composer 环开停靠 context 标签、
  diagnostics-only 会话挂右栏且无 Outputs 按钮、能力关闭会话隐藏该
  contribution、诊断弹窗仍可达、切会话关闭面板、移动端渲染抽屉；S1/S4 右栏
  与 daemon artifact-layout 用例作回归。
- 自审：对完整 diff 连续两轮干净通过。

## 开放问题

- S1 对 reader 传参偏差的确认（见入口接线）。合入顺序 S1→S4→S5 用户可调；
  前置合入后 retarget 到 `main` 并在合并树复跑入口 E2E。

## 2026-12-13 收敛到 S4 `6437199ca0d5`

S4 已前进过合规线：合入 S1 `bdbefac67ab0` 并落地其 R1 修复
（`34a4ff7fb4b4`、`6437199ca0d5`），`rightPanelAvailable`、`reader`、
`capabilities` 改由 `panelCapabilities`（`summary?.capabilities ??
lastCapabilitiesRef`，渲染期按归属匹配）派生。本切片 rebase 到该 head
并收敛到容器较新的契约：

- **采纳 empty-state UX，移除自动回退。** S4 的 R1 轮以空态 + 显式
  empty-actions 钉死交互，取代早先「回退首注册 contribution」的形状。
  `initialKind` 对应 contribution 未注册时不再自动打开任何标签；空态
  actions 提供已注册 contribution（diagnostics-only 会话提供
  `Usage & Time` + `Context Usage`）。`initialKind` 仍服务显式请求，
  composer 环依旧直开 context 标签。
- **open-request 身份统一。** 撤掉本切片单独的 `openRequest` 计数，改用
  S4 的 `outputRequestSeq`/`openRequestId`；`openRightPanel` 保留 opener
  焦点捕获并打上单调 `requestId`，环重开身份与停靠关闭焦点恢复不变。
- **reader 偏差闭环。** S4 合规线承载规范 reader 门控；本切片对 S4 head
  的 diff 零 `reader=` 行（早先披露的偏差已被取代）。
- **联合期望更新。** S4 的 usage 页面/spec 钉现在包含 context
  contribution（diagnostics-only 两个空态 action、双能力时 add-menu 三项）；
  R1-13 见证（打开标签旁不得渲染空态 action 列表）随迁移后的页面用例落位；
  daemon popover/压缩 e2e 钉跟随 R1-11 过去时文案。

本轮收敛验证（Node v22.23.4、净化 serve 会话 env）：单测批 16 文件
**630/630**；联合 E2E **26/26**（chromium + mobile-chromium；
mobile-WebKit 留 CI）零页面错误，含真实回环后端腿；真实构建探针
**37/37**；收敛变异 M1–M4（requestId 守卫、initialKind 打开、trigger
捕获、停靠 restoreFocus）全 KILLED，字节级还原、基线臂绿；web-shell
包级 typecheck 0；ESLint/Prettier 净；全量 `npm run build` 后 root
typecheck **0**（本 worktree 首遍红为兄弟包 dist 过期所致的
`packages/cli` 错误；重建全部包后清零——该 base 无继承红）。

**跟进——沙箱 verify 第 3 轮 F1。** verify 车道实测新 `@smoke` mobile
spec 的 `.tap()` 在原生 Playwright WebKit（`maxTouchPoints` 0）下不落地
（`<html>` 拦截指针事件）。本机 `node:22-bookworm` 容器装 WebKit 复现
（60s 超时、同签名）；按实测改环交互为 `.click()`（后续断言不变）：
mobile-webkit 1/1 绿，宿主 chromium + mobile-chromium S5 批 7/7；全量
联合批复跑 **26/26** 零页面错误。仅用例交互缺陷，产品路径在 WebKit 下
健康。
