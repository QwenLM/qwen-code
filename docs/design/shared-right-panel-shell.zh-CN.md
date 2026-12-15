# Managed 与 Daemon Web Shell 共享右栏容器

[English](shared-right-panel-shell.md) | [简体中文](shared-right-panel-shell.zh-CN.md)

状态：已经 #20197 合入 `main`（squash `24ca329d1ad3`，2026-12-13）。Managed/Daemon
界面统一工程的 S1 切片；堆叠切片向 `main` rebase。

## 问题陈述与现状

Daemon Web Shell 的右栏由
`packages/web-shell/client/components/artifacts/ArtifactPanel.tsx` 渲染：带标签、
添加菜单、空态、停靠/抽屉/全屏布局的容器，会话级标签状态由 `App.tsx` 持有。
Managed 体验（统一 Web Shell 的 managed 模式与独立 `ManagedAgentWebShell`，两者
都渲染 `ManagedSessionsPage`）则把工具结果作为模态 `ManagedToolResultPanel`
对话框打开。两个界面没有任何容器代码共享，菜单、标签、空态、布局与移动交互要
维护两份，Managed 用户得到的交互模型也与 Daemon 不一致。

`ArtifactPanel` 无法直接在 Managed 里渲染：它在顶层调用 daemon React SDK 的
`useWorkspace()` / `useConnection()` 与 `useDaemonTargetOptional()`，而独立
Managed 入口刻意不创建 daemon workspace/session context。伪造这些 context 会让
Managed 耦合 Daemon 协议，为统一工程所禁止。

## 目标

- 一套与后端无关的右栏容器 UI，Daemon 与 Managed 共享：标签条、添加菜单、空态、
  停靠/抽屉/全屏布局、头部操作与移动端抽屉交互。
- 两个 Managed 入口以现有工具结果能力作为首个标签接入该容器。
- 给出成文的扩展契约，让 S3–S8（轨迹、用量与时间、上下文用量、工具结果与产物
  细化、任务与子 Agent、终端）各自通过独立模块接入，不改公共接线。
- 会话隔离：一个会话的标签绝不展示给另一个会话。

## 非目标与范围边界

- 不改变 Daemon 体验。`App.tsx` 接线、会话级状态、持久化、拖宽、分屏与全屏
  行为全部保留；`ArtifactPanel` 保留全部 daemon 特有行为，经由共享 shell 渲染
  出相同的 DOM。
- 不改 `ManagedToolResultPanel.tsx` 内部（S6 归属）。对话框组件留在树中；
  `ManagedArtifactContent` 与 `ManagedToolResultSummary` 保持导出并原样复用。
- 不动左栏、`ManagedTaskPanel`、`ManagedArtifactLibraryPage` 与任何 daemon
  API。Managed 保留中立 provider（`ManagedToolResultReader`）及其鉴权/租户
  隔离；不回退到 Daemon 端点。
- 不造假数据。标签只渲染 Managed reader 返回的内容。
- 不新增 i18n 键：容器复用 `common.rightPanel`、`rightPanel.add`、
  `artifact.closeTab`，标签复用各语言已有的 `managed.result.*` 条目。
- 本切片不做 Managed 标签的跨刷新持久化，也不做跨会话切换的标签携带；Managed
  保留现有「切会话即关闭」语义（见设计决策）。

## 方案

### 1. `components/right-panel/RightPanelShell.tsx`（新增）

容器外壳从 `ArtifactPanel` 抽取为共享、与后端无关的组件。它只依赖 `useI18n`、
共享 UI 原语（`DropdownMenu`、`Skeleton`）、`measureSessionTitleScroll` 与现有
`ArtifactPanel.module.css`（不复制 CSS），绝不调用 daemon hooks。

输入（全部通用）：

- `tabs: RightPanelTabDescriptor[]` — `{ id, title, icon?, iconClassName? }`；
  标题与图标由宿主解析。无图标的标签不渲染图标槽（即 Daemon `session` 标签的
  行为）。
- `activeTabId`、`onSelectTab`、`onCloseTab`。
- `menuEntries: (RightPanelMenuItem | RightPanelMenuSeparator)[]` — 添加菜单；
  仅当存在活动标签且条目非空时渲染，与现有 `showAddMenu` 规则一致。
- `emptyActions: RightPanelEmptyAction[]` — `{ key, icon?, title?, hint?,
disabled?, busy?, testId?, chevronStrokeWidth?, onSelect?, node? }`；`node`
  允许宿主用自定义标记替换某一个动作（Daemon 侧任务的悬停下拉），其余动作仍共
  享统一按钮形态。
- `headerLeading?`、`banner?`、`explain?` 三个 ReactNode 槽，承载宿主特有的
  头部按钮、连接横幅（与现状一致，仅全屏/抽屉时渲染）与任务解释块。
- `variant`（`docked` | `drawer`）、`fullscreen`、`onToggleFullscreen`、
  `tabpanelAccessibility?`、`panelWidth`、`onClose`、`bodyClassName`、
  `restoring` 与 `children`（标签内容）。无标签时渲染恢复骨架屏或空态动作，
  与今天 `ArtifactPanel` 完全一致。

### 2. `ArtifactPanel.tsx` 委托外壳

aside/头部/标签条/添加菜单/空态的 JSX 替换为 `<RightPanelShell …>`。按 kind
选图标的链式逻辑变为本地 helper，产出描述符的 `icon`；菜单条目与空态动作由
现有 `show*` 标志按相同分隔符条件构建；侧任务悬停下拉作为其空态动作的 `node`
传入。所有标签内容渲染、daemon hooks 与回调留在 `ArtifactPanel`。渲染 DOM
不变。

### 3. `components/managed/ManagedRightPanel.tsx`（新组合模块）

shell 的 Managed 消费者。Props：`reader`、`provider`、`capabilities?`、
`running`、`sessionId`、`clientId`、`initialItemId?`、`openRequestId?`、
`onClose`、`restoreFocus?`、`floating?`、`interactive?`。

- 标签状态在组合模块内，按挂载的会话键控。S1 只注册一个标签贡献：工具结果。
  打开具体条目时打开按该条目作用域的标签（带作用域后缀以区分多个已开条目）；
  头部入口打开「全部输出」标签。在同一布局内，每个已开标签的内容保持挂载（非
  活动标签隐藏），切换标签不丢失分页与选中状态、不重发读取请求（停靠与抽屉变
  体切换或抽屉 `interactive` 暂降保留标签条并重挂内容体）。关闭最后一个标签后
  面板停留在共享空态（S1 Managed 刻意选择，方便用户直接从空态切换其它面板而
  无需重新打开；Daemon 则关闭面板）；头部关闭按钮关闭面板并归还焦点。
- 添加菜单与空态由已注册的贡献推导，未来切片新增贡献即自动获得菜单项与空态
  动作。
- 布局对齐 Daemon：`useIsLargeScreen('(min-width: 1001px)')`（与 `App.tsx`
  相同断点）以上停靠，以下用 vaul 抽屉，宽度相同
  （`min(520px, 100vw - 16px)`）、RTL 方向、全屏展开、IME 安全的 Escape、
  Escape 先缩全屏、焦点归还、sr-only 抽屉标题。全屏状态为组合模块本地状态，
  切回停靠时重置（停靠全屏开关是 Daemon App 级 portal 机制，不在 S1 范围；
  shell 已支持，留给后续切片）。`floating` prop 可在大屏强制抽屉；宽任务
  面板占用停靠位时页面会设置它，两个面板不会挤压聊天列（与 Daemon 分屏的
  选择一致）。
- 初始标签在挂载、请求作用域变化、或宿主递增 `openRequestId` 时打开（用户
  切走或关掉标签后再次点击同一条目/Outputs 能重新聚焦或重开），ref 守卫按
  `{ itemId, requestId }` 键控：懒加载 i18n catalog 重建（改变 `t` 从而改
  变开标签回调）不会把用户选中的标签拽回。

### 4. `components/managed/ManagedToolResultsTab.tsx`（新增，首个消费者）

工具结果贡献的标签内容。编排现有 `ManagedToolResultReader`（列产物/取结果/
分页/刷新/错误呈现），原样渲染现有导出展示组件 `ManagedToolResultSummary` 与
`ManagedArtifactContent`。复用对话框的 i18n 键与信息架构（摘要、预览、产物
选择、分页内容、加载更多），以纵向面板布局呈现。`ManagedToolResultPanel.tsx`
本身不修改；其演进归 S6。

### 5. `ManagedSessionsPage.tsx` 接线

对话框渲染替换为 `ManagedRightPanel`。保留现有触发点：聊天头部右栏开关、
Outputs 按钮、工具调用的 `openResult(itemId)`。`outputTarget` 仍是开关与初始
条目的载体；现有重置 effect（provider/会话变化、能力丢失）不变，因此切会话
即关面板，标签绝不借用别的会话的数据。停靠时面板是带独立列的 grid 兄弟节点
（仅在停靠断点加列）；断点以下由组合模块自渲染抽屉。本页移除
`ManagedToolResultPanel` 导入；组件文件为 S6 保留，其 `ManagedArtifactContent`
导出仍服务 `ManagedTaskPanel` 与 `ManagedArtifactLibraryPage`。宽任务面板打开
期间页面传入 `floating`，右栏以覆盖层呈现而不加第四个 grid 列。

`App.tsx` 仅导入 `RightPanelShell.tsx` 导出的两项共享抽屉类名常量
（`RIGHT_PANEL_DRAWER_WIDTH_CLASSES` 与
`RIGHT_PANEL_DRAWER_FULLSCREEN_CLASSES`），避免 Daemon 与 Managed 抽屉几何
漂移；Daemon 接线、渲染类名与行为完全不变，managed 模式经由
`ManagedSessionsPage` 获得面板。

## S3–S8 扩展契约

每个切片在自己的模块里拥有数据层与标签内容，并向 `ManagedRightPanel.tsx` 的
列表添加恰好一个贡献（一个 import 加一个数组条目——每切片唯一允许的共享文件
改动）：

```ts
// 从 ManagedRightPanel.tsx 导出，切片可在自己模块里给贡献对象标类型后导入。
export interface ManagedRightPanelContribution {
  kind: string; // 稳定的标签 kind，如 'trajectory'
  title: string; // 已解析的 i18n 标题
  hint: string; // 已解析的 i18n 空态提示
  icon: ReactNode; // 标签图标节点
  tabId: (itemId?: string) => string; // 命名空间化的标签 id 工厂
  render: (tab: ManagedRightPanelTab, host: ManagedRightPanelHost) => ReactNode;
}

export interface ManagedRightPanelHost {
  reader: ManagedToolResultReader; // 工具结果 reader（S1 消费者）
  provider: ManagedAgentProvider; // 供其它切片使用的中立 Managed provider
  capabilities?: ManagedAgentSessionSummary['capabilities']; // 会话能力标志
  running: boolean; // 会话运行态，供贡献轮询节奏
  sessionId: string;
  clientId: string;
}
```

门控通过在贡献列表里条件性加入条目表达，如
`...(provider.getTranscript ? [trajectoryContribution] : [])` 或
`...(capabilities?.diagnostics && provider.diagnostics ? [usageContribution] : [])`；
门控输入必须加入列表 `useMemo` 的依赖。规则：

- 按 capability/provider 字段门控，绝不按 `managedMode` 之类的宿主判断；不可用
  的贡献不新增标签、菜单项或空态动作（贡献中途离开列表时退休已开标签由堆叠
  S4 经 `visibleTabs` 承接，见「开放问题」）。沿用现有惯例：可选 provider
  reader（如 `provider.toolResults`）加后端广告时的会话 capability 标志（如
  `capabilities.artifacts`）。
- 标签 id 按 kind 命名空间化且会话作用域；组合模块按会话重挂载，贡献永远看不到
  别的会话的状态。
- 贡献不得调用 daemon API 或导入 daemon React SDK hooks；数据经 `host.provider`
  / `host.reader` 获取。
- 不提前加占位条目；列表只包含已落地的消费者（S1：工具结果）。每切片随自己的
  模块落地自己那一项。

## 设计决策与理由

- **抽取而非复制。** shell 是容器外壳的唯一实现；`ArtifactPanel` 委托它，
  Daemon 与 Managed 不会漂移。导入现有 CSS 模块避免第二份样式。
- **shell 保持无 daemon 依赖。** 所有 daemon hooks 留在 `ArtifactPanel`；
  shell 以 ReactNode 槽接收横幅/解释/头部前导操作。这正是独立 Managed 入口
  无需 daemon context 即可渲染它的原因。
- **通用菜单/空态描述符 + `node` 逃生口。** Daemon 侧任务悬停下拉结构复杂；
  作为宿主渲染节点保留可逐字节保留其行为，其余标准动作共享 shell 按钮。
- **Managed 保留切会话即关闭。** Daemon 跨切换携带会话级标签状态（LRU 20、
  持久化）。在 Managed 复刻会改动超出 S1 所需的行为；现有重置已保证隔离。
  携带/持久化是统一工程的后续项，不是回归。
- **Managed 会话内保活标签上限 20（LRU）。** 每个打开的标签体都保持挂载，长会话
  否则会在会话内无界累积产物列表与分页字节。超过 20 个打开标签时淘汰最久未使用的
  非活动标签；活动标签永不淘汰。打开（含宿主对已打开标签的再次打开）、选中、以及
  关闭活动标签后落到邻标签时都更新最近使用序。最近使用序存于 `setBoundedMapEntry`
  map（插入序即使用序），淘汰在 state updater 之外执行以保持 updater 纯净。这是
  Daemon 跨会话 LRU 20 的会话内对应物，不引入跨会话携带。
- **停靠 grid 在 home/gateway 下省去侧栏轨。** 侧栏 grid 子节点在 home 与 gateway
  模式渲染 null，故停靠右栏模板在这两种模式用两轨——与 floating 分支既有规则一致。
  三轨模板会把对话挤进 180–240px 侧栏轨（standalone gateway 入口）。
- **按作用域一个标签，而非按产物一个标签。** S1 按作用域（`all` 或条目 id）
  开工具结果标签，对齐对话框语义；更细的按产物标签行为归 S6。
- **空态动作加 `min-width: 0`。** grid 子项默认 `min-width: auto`，长 nowrap
  提示（Managed 输出描述）会把 chevron 推出面板而不是省略号截断。共享
  `.emptyAction` 规则现在允许收缩；本就放得下的 Daemon 提示渲染不变。E2E
  断言空态行留在面板内、chevron 留在视口内作为见证。

## 约束

- Managed 鉴权与租户隔离不动：reader 与对话框一样携带 `clientId`/凭证。
- Daemon 的 DOM、类名、test id、键盘行为不变；现有 `ArtifactPanel` 测试套件
  是回归门禁。
- Managed 停靠列仅在 ≥1001px 存在；以下只有抽屉一个界面，窄布局不会多出第三
  个常驻列。

## 风险

- 外壳抽取可能细微改变 Daemon DOM。缓解：现有 `ArtifactPanel.test.tsx` 套件
  加 E2E harness 中面板渲染的前后 DOM 对比。
- 新标签编排与对话框相似，S6 统一前可能分叉。缓解：共享展示导出与共享 i18n
  键；对话框仍是 S6 的参照。
- Managed 的抽屉焦点/Escape 处理是重新实现的（Daemon 包装与 daemon 状态
  纠缠）。缓解：镜像通用部分（IME 守卫、全屏收缩、首次抽屉打开自动聚焦、仅
  关闭时归还焦点）并在单测与移动 E2E 覆盖。

## 验证计划

- 单测：新增 `RightPanelShell.test.tsx`（标签条、菜单、空态、骨架、槽、
  variant）；新增 `ManagedRightPanel.test.tsx`（标签生命周期、会话隔离、
  菜单/空态推导）；新增 `ManagedToolResultsTab.test.tsx`（列表/选择/分页/
  刷新/错误形态）。现有 `ArtifactPanel.test.tsx` 与
  `ManagedSessionsPage.test.tsx` 必须通过。
- 仓库根 build/typecheck/bundle；web-shell typecheck。
- E2E（真实 Chromium，桌面 + 移动视口，私有 dev-server 端口）：先在基线提交
  抓对话框形态，再抓改动后形态（桌面停靠带标签、移动抽屉），截图进 PR。同一
  harness 里做 Daemon 右栏回归检查。

已验证结果（Node 22.23.4，worktree 基线 `2b7e9e899d7` 加本改动）：

- 单测：`RightPanelShell`、`ManagedRightPanel`、`ManagedToolResultsTab`、
  `ArtifactPanel`、`ManagedSessionsPage` 五套件 517/517（含 25 条新用例；
  ArtifactPanel 套件是 Daemon 门禁）。
- 浏览器：还原页面后基线对话框 2/2；改动后桌面停靠 + 空态 + 会话隔离 2/2、
  移动抽屉 1/1（Pixel 7 模拟；宿主 WebKit 跑不了，留给 CI）；Daemon
  `web-shell.artifact-layout` 2/2（en、zh-CN）。
- 仓库根 `build`、`bundle`、`typecheck` 与 web-shell 三套 tsconfig 通过；
  oxlint 与定向 ESLint 干净。

## 验收标准

- Daemon 右栏渲染与行为完全一致（现有测试绿、DOM 不变）。
- 两个 Managed 入口在共享容器打开工具结果：桌面停靠带标签条、移动抽屉；关闭
  最后一个标签后出现空态；空态动作可重新打开。
- 切会话绝不展示别的会话的标签或数据。
- `ManagedToolResultPanel.tsx` 与左栏零改动；`App.tsx` 仅导入两项共享抽屉类名
  常量，输出完全一致。
- 双语设计文档与 E2E 报告随 PR 提交。

## 开放问题

- Managed 是否最终要像 Daemon 一样跨会话切换携带标签（统一工程后续项，非
  S1）。
- S6 可能在标签达到对等后退役对话框；未再使用的 `ManagedToolResultPanel`
  导出留给该切片决定。
- 集成期后续项（S6 合入后，按 S1→S6 合入分批顺序）：把
  `ManagedToolResultsTab` 的 reader 编排替换为 S6 的可内嵌
  `ManagedToolResultContent`（props 相同，省略 `onClose` 使 shell 的标签关闭
  成为唯一关闭入口），删除重复的列表/选择/分页/刷新逻辑。S6 合入前 S1 保留
  自己的标签体，使本 PR 不依赖未合入切片。已对 S6 head `889b096b7f8` 核：
  内容组件保留刷新行、摘要与 E2E 断言的 `data-managed-output-bytes` 锚点；
  S1 现有 import（`ManagedArtifactContent`、`ManagedToolResultSummary`）
  在其上仍成立。
- 容器演进经堆叠消费者 PR 落地，不在本 PR：S4 #20203（合规线
  `276a917d882`，已 rebase 到本 head）承载 reader 可选、tool-results/usage
  注册处门控、页面 rightPanelAvailable 派生（artifacts/toolResults 或
  diagnostics 含 signals parity）、以及 visibleTabs 派生（贡献中途离列表时
  收起已开标签）；S5 #20207 随后只加 initialKind、compression、
  contextRevision、outputTarget.kind、context 贡献与 composer 上下文用量
  改线。各切片依次 rebase 保证容器 delta 单一来源；available?(host) 谓词
  被拒绝，改用注册处条件 spread + visibleTabs。S4 过期 PR head
  `a9b2a342a56`（缺 capabilities/running 基线、删 running 测试 prop）
  合入前须替换为合规线。
