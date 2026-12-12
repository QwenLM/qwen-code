# 共享侧栏工作区分组（sidebar-core S2）

[English](shared-sidebar-workspace-group.md)

状态：已在 worktree `sidebar-core-workspace-1228ca`（base `2b7e9e899d7`）
本地实现，未提交。验证结果记录在「验证」一节。

## 问题

Daemon 侧栏（`components/sidebar/WorkspaceSection.tsx`）与 Managed 导航
（`components/managed/ManagedWorkspaceNavigation.tsx`）各自渲染一套工作区分
组：带名称与 tooltip 的文件夹标题、持久化到 `localStorage` 的展开/折叠、搜
索强制展开、会话正文、空状态提示，以及「显示更多」入口。两套实现重复了同
样的交互与可访问性接线，却只共享 CSS。任何一侧的修复（键盘语义、持久化、
空状态）都会与另一侧静默漂移。

这是 `sidebar-core` 统一工程的 S2 切片（S1 共享会话行、S2 工作区分组、S3 侧
栏外框、S4 Managed 接入、S5 搜索/归档、S6 后端能力）。S2 不依赖未提交的 S1
改动。

## 现状

- `WorkspaceSection.tsx`（Daemon，约 1700 行）承载目录查询、分组、会话树、
  正文搜索、git 轮询、概览 tooltip、多选模式与分组外壳。其展开状态机支持
  受控展开、展开请求、自动展开键，以及「临时折叠」——正文保持挂载但隐藏。
- `ManagedWorkspaceNavigation.tsx`（Managed）承载工作区游标分页、按 provider
  隔离的存储键、按能力门控的标题操作（新建任务、产物库），以及带「选中即展
  开」effect 的分组展开状态。
- 两者都经 `components/sidebar/workspaceExpansion.ts` 持久化展开偏好，并用
  `WorkspaceSection.module.css` 提供分组样式。

## 目标

- 在 `client/sidebar-core/` 下抽出一个中立工作区分组视图，让两个消费方真实
  共用：标题、展开折叠、搜索强制展开、空状态与「显示更多」展示。
- 会话行仍由宿主渲染，以 `children` 传入共享视图。
- 两个入口（Daemon Web Shell、Managed 独立/双轨/宿主嵌入）零预期行为变更。

## 范围边界

改动：

- `packages/web-shell/client/sidebar-core/WorkspaceGroup.tsx`（新增）
- `packages/web-shell/client/sidebar-core/ShowMoreButton.tsx`（新增）
- `packages/web-shell/client/sidebar-core/WorkspaceGroup.test.tsx`（新增）
- `packages/web-shell/client/sidebar-core/boundary.test.ts`（新增）
- `packages/web-shell/client/components/sidebar/WorkspaceSection.tsx`
- `packages/web-shell/client/components/managed/ManagedWorkspaceNavigation.tsx`
- 本双语设计文档。

不改：`WebShellSidebar.tsx`、`App.tsx`、`ManagedSessionsPage.tsx`、
`ManagedAgentWebShell.tsx`、Java 代码、公共 CSS、`workspaceExpansion.ts`、
chat-core 边界门禁。`WorkspaceSection` 的对外 props 不变，既有调用方（侧栏
live 视图、fan-out 宿主项目）契约保持。

## 方案

### `WorkspaceGroup`（中立视图）

渲染两个宿主此前重复的分组骨架：

- `div.section`（宿主数据属性经 `sectionProps`）→ `div.headerRow`（宿主
  class/事件经 `headerRowProps`）→ `button.header`，带 `aria-expanded`、可选
  `disabled` 与 `dragHandleProps`。
- 默认标题内容：文件夹开/合图标（14px、strokeWidth 1.4、`aria-hidden`）加
  `span.name`（label 与 tooltip title）。有自定义标题内容的宿主（Daemon 的
  chevron、远程徽标、执行/信任徽标、live 视图标题）传 `renderHeader(open)`。
- 正文 `div.sessions` 在展开时挂载，包含 `children`、空状态与「显示更多」按
  钮。`bodyHidden` 使其保持挂载但 `display: none`（Daemon 临时折叠）。
  `wrapHeader` 只包裹标题行，保证 Daemon 详情 tooltip 的触发范围不变。

展开契约：

- 非受控（Managed）：内部状态以 `readWorkspaceExpanded(storageKey)` 播种；
  切换时写 `writeWorkspaceExpanded(storageKey, next)`。存储键由宿主自行隔离
  （Managed 用 `JSON.stringify(['managed', provider.storageKey, id])`），存
  储隔离仍是宿主责任。
- 受控（Daemon）：`expanded` 优先；切换只调用 `onExpandedChange(next)`，绝
  不写存储。Daemon 保留自己的状态机（展开请求、自动展开键、存储重读、预览
  计数重置），因为这些概念是 Daemon 独有的。
- `searchActive` 强制正文展开但不持久化；切换仍翻转持久化的基础状态。
- `revealWhen` 为 true 时展开但不持久化；`revealKey` 在 `revealWhen` 保持
  true 期间重新触发展开（Managed 传 `sessionId`，保留原 effect 在组内选中迁
  移时重新展开的语义）。
- `headerOpen` 在标题开合状态与正文不一致时覆盖标题侧（aria/图标/
  renderHeader 参数）：Daemon 传 `expanded && !temporarilyCollapsed`，因此搜
  索强制展开不会翻转 Daemon 标题 aria；Managed 不传覆盖值，aria 与搜索强制
  展开保持同步——两者均与改动前一致。

空状态：`isEmpty` + `emptyLabel` 渲染标准 `div.empty` 段落；`emptyNode` 可替
换（Daemon `hideHeader` 的大图标 `Empty`）。`isEmpty` 由宿主计算（Daemon：
无可见会话、无分组成员、无 pending 会话、无首页加载闪烁、无加载错误）。

### `ShowMoreButton`（共享分页展示）

一个 `type="button"` 入口，带 `label`、`onClick`、`disabled`、`ariaLabel` 与
可选宿主 `className`。不传 className 时用共享 ghost 外观
（`buttonVariants({ variant: 'ghost' })`）；Daemon 传自己的 `showAllSessions`
类。分页逻辑留在各宿主：Daemon 是分组正文内的预览计数扩展，Managed 是导航
层的游标分页。

### 消费方接线

- `WorkspaceSection` 把默认标题内容作为 `renderHeader`、多选切换/标题操作节
  点作为 `headerActions`、hover/focus 处理与空白处点击切换作为
  `headerRowProps`、详情 tooltip 作为 `wrapHeader`，分组/频道/直列会话 JSX
  原样作为 `children`。空状态条件与「显示更多」配置在旧三元表达式所在位置
  计算；直列「显示更多」按钮移入 `showMore` prop，门控完全一致。
- `ManagedWorkspaceGroup` 把外壳、展开、持久化与空状态委托给
  `WorkspaceGroup`，原 `ManagedSessionNavigationRow` 会话行作为 children，按
  能力门控的操作按钮作为 `headerActions`。导航层「加载更多」按钮经
  `ShowMoreButton` 渲染。

## 设计决策与理由

- **受控/非受控拆分，而非合并状态机。** Daemon 的展开状态机（展开请求、按
  偏好门控的自动展开、临时折叠）与 Managed 的选中展开是真实差异；强行合并
  会引入某一宿主永远不设置的 prop。共享视图拥有交互机制与非受控持久化；
  Daemon 保留只有它需要的编排。
- **Daemon 标题走 `renderHeader` 逃生口。** Daemon 的 chevron、远程徽标与信
  任/执行徽标是宿主自定义；共享默认标题服务 Managed 形态。这与嵌入方已在
  使用的 `renderHeader` 契约一致。
- **不复制 UI。** 共享视图直接导入既有 `WorkspaceSection.module.css`；不新
  增 CSS，也不改公共 CSS。
- **边界。** `sidebar-core` 不导入任何 SDK/daemon 模块与 managed provider，
  也不按 `managedMode` 分支。新增 `sidebar-core/boundary.test.ts` 钉住零
  daemon 导入（静态、动态、纯类型）并带负对照，同时按解析后的导入路径钉住
  两个消费方都接到共享视图。既有 `chat-core/boundary.test.ts` 的 managed-host
  图遍历继续覆盖传递路径。

## 约束

- Managed 宿主零 daemon 依赖边界必须保持绿。
- 存储键、provider 隔离与能力门控不变。
- 可访问性不变：各宿主的 `aria-expanded` 语义、按钮语义、禁用态、tooltip 触
  发范围、拖拽把手转发。
- 不改 `WebShellSidebar`、`App`、`ManagedSessionsPage`、
  `ManagedAgentWebShell`、Java 或公共 CSS。

## 风险

- 共享视图 prop 面较宽，因为它要保真两个宿主的行为；每个 prop 都有真实消费
  方（Daemon 或 Managed），并由共享测试钉住。
- 两处有意的展示差异，均有覆盖：Managed 分组空状态从 `<p>` 变为共享
  `<div>`（同类名、同文案）；Managed「加载更多」按钮失去 ui `Button` 的
  `data-slot`/`data-variant`/`data-size` 属性（无 CSS 或测试消费它们；类名经
  `buttonVariants` 完全一致）。
- Daemon 标题 aria 在搜索期间有意不包含强制展开，Managed 则包含；
  `headerOpen` 覆盖值保真两者。该不对称的统一属于后续切片，不在本次范围。

## 验证计划

1. 共享视图单测（`sidebar-core/WorkspaceGroup.test.tsx`）：持久化、存储隔
   离、搜索强制展开、受控模式、reveal/重触发、headerOpen 覆盖、禁用、
   hideHeader、renderHeader、空状态、显示更多、headerRowProps/sectionProps/
   wrapHeader、bodyHidden、拖拽把手、renderBody。
2. 既有消费方套件：`WorkspaceSection.test.tsx`、
   `WorkspaceSection.session-tree.test.tsx`、
   `ManagedWorkspaceNavigation.test.tsx`、`WorkspaceHostProjects.test.tsx`、
   `ManagedSessionsPage.test.tsx`、侧栏 workspace-removal 套件。
3. 边界门禁：`sidebar-core/boundary.test.ts` 与
   `chat-core/boundary.test.ts`（managed-host 图）。
4. 全仓 build + typecheck；`build:managed-host`。
5. 真实浏览器 Chromium 验证（私有端口 dev server）：Daemon 多工作区场景
   （标题/tooltip、折叠持久化、空工作区、五行预览 +「Show 2 more」、详情
   tooltip）与 Managed 夹具（分组标题、会话行 children、空状态、游标加载更
   多、按 provider 隔离的折叠持久化）。证据截图存
   `.qwen/e2e-tests/sidebar-core-workspace-group-evidence/`。

## 验收标准

- 两个消费方都经 `WorkspaceGroup` 渲染；Managed「加载更多」与 Daemon 会话
  「显示更多」都经 `ShowMoreButton` 渲染。
- 上述套件全绿；边界门禁绿；build/typecheck 绿。
- 真实浏览器运行确认两个入口交互不变。
- 声明范围之外无文件被修改。

## 开放问题

- 搜索期间 Daemon/Managed 标题 aria 的不对称是否应在后续切片（S3/S4）统
  一——本次刻意不决定。

## 验证结果

以下计数均于 2026-12-12 在本 worktree 以 Node v22.23.4（`.nvmrc` 基线）产出；
宿主默认 Node 26 会复现已知的 jsdom `localStorage` 基线失败，未用于任何计数。

- 单测第一批：7 文件 / 155 用例，0 失败——`WorkspaceGroup.test.tsx` 19、
  `sidebar-core/boundary.test.ts` 3、`WorkspaceSection.test.tsx` 87、
  `WorkspaceSection.session-tree.test.tsx` 4、
  `ManagedWorkspaceNavigation.test.tsx` 23、`WorkspaceHostProjects.test.tsx`
  13、`chat-core/boundary.test.ts` 6。逐文件计数已按 junit 核对。
- 单测第二批：3 文件 / 469 用例，0 失败——`ManagedSessionsPage`、
  `WebShellSidebar.workspace-removal`、`rtl-title-marquee.css`。累计 10 文件 /
  624 用例。
- Lint：`oxlint packages/web-shell` 0 警告 / 0 错误；六个改动/新增源文件的定
  向 ESLint 通过。Typecheck：web-shell `tsconfig.json`、`tsconfig.e2e.json`、
  `tsconfig.type-tests.json` 通过；最终构建完成后全仓 `npm run typecheck` 通过。
- 构建：全仓 `npm run build` 退出 0；`build:managed-host` 退出 0。（一次与构建
  并行的 typecheck 曾报兄弟包 `dist/` 尚未产出的错误——`web-templates` 导出与
  web-shell 自引用类型；构建完成后两者均消失，确认为构建竞态而非代码缺陷。）
- 真实浏览器（Chromium，私有端口 5197，归属按服务内容验明）：Daemon 臂通
  过——标题 label/title、五行预览加 `Show 2 more`、按工作区 id 的折叠/展开持
  久化、空工作区提示、hover 详情 tooltip。Managed 臂通过——分组标题以原会话
  行为 children、`Load more Workspace` 游标分页到第二个工作区并显示空提示、
  按 provider 隔离的折叠持久化。六张证据截图存
  `.qwen/e2e-tests/sidebar-core-workspace-group-evidence/`；计划与夹具说明见
  `.qwen/e2e-tests/shared-sidebar-workspace-group.md`。
- 搜索强制展开在两个宿主均由单测覆盖（Daemon live 分区不接收侧栏搜索词，
  Managed home 布局无标题搜索框）；移动端/WebKit 腿留给 CI。
