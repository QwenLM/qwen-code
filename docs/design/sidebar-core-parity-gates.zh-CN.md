# sidebar-core 一致性门禁（S6）

[English](sidebar-core-parity-gates.md) | [简体中文](sidebar-core-parity-gates.zh-CN.md)

状态：已实施（纯测试切片）。基线提交 `2b7e9e899d7`。该基线上
`packages/web-shell/client/sidebar-core/` **尚无生产文件**——共享会话行切片
（PR1）在另一工作树开发、尚未合入。因此本设计明确区分「当前已验证的内容」与
「生产切片合入后自动生效的内容」。

## 问题

Daemon 侧栏（`components/sidebar/WebShellSidebar.tsx`）与 Managed 会话导航
（`components/managed/ManagedSessionNavigationRow.tsx`，由宿主槽位形态的
`ManagedSessionsPage` 渲染）是两套实现，只共享部分表面。sidebar-core 统一提案
（一套共享 UI + 两个 controller + capability 门控）需要在生产切片之前或同时
落地防再分叉门禁，使任何一端的改动都无法静默偏离另一端。

## 基线提交上的现状

- 今天的共享表面：`WebShellSidebar.module.css` 的行词汇（`sessionRow`、
  `sessionText`、`sessionTextInner`、`sessionStatusSlot`、`sessionStatusDot`、
  `sessionStatusDotRunning`、带 `--session-actions-width` 的
  `sessionMetaSlot`、`sessionLoading`、`currentSession`、`runningSession`）、
  `SessionDetailsTooltip`、`measureSessionTitleScroll`。
- 硬约束：`managed-host.tsx` 必须保持零传递 daemon 值导入。该门禁位于
  `chat-core/boundary.test.ts`（自 managed-host 入口的 BFS），**本切片不修改
  它**。
- `chat-core/boundary.test.ts` 同时钉住 `chat-core/**` 内零 daemon 导入
  （值或类型），并提供此处复用的分析形状：AST 导入抽取、按 tsconfig 的模块
  解析、对计算式导入 fail-closed、合成负对照。

## 目标与范围边界

目标：

1. 为 `client/sidebar-core/**` 建立依赖边界门禁，禁止 Daemon SDK 与 Managed
   功能/后端层，且在尚无生产文件时也具备已证明的区分力。
2. 针对两个**真实**消费方执行共享交互一致性门禁，既钉住共享契约，也显式钉住
   尚存的差异。
3. 真实浏览器几何/视觉回归，覆盖桌面/移动视口与深浅主题，只比较类自有几何，
   并记录合理的外壳差异。
4. 原样保留 managed-host 零 daemon 门禁。

不在范围内（本切片不得触碰）：产品代码、CI 工作流定义、其他切片的测试、
`chat-core/boundary.test.ts` 本身。只新增测试、测试专用夹具/工具与本双语文档。

## 设计

### 1. 依赖边界门禁 — `client/sidebar-core/boundary.test.ts`

对 sidebar-core 生产文件（排除测试文件）的规则：

- 零 Daemon 导入：`@qwen-code/sdk`（任意子路径）、
  `@qwen-code/web-shell/daemon-react-sdk`、任何 `daemon/` 模块——**值或
  类型**，静态、动态 `import()`、`require()`、`import=`、内联 `import()`
  类型均算。判定式与 chat-core 相同。
- 零 `components/managed/**` 导入（后端客户端、provider、数据 hooks 及
  Managed 专属 UI）——值或类型。Managed 专属行为留在 Managed 调用方；共享 UI
  放在 sidebar-core 自身。
- 无法解析的 specifier 与计算式动态导入/require 一律 fail-closed。

空扫描防护。生产扫描自动生效，绝不把空扫描宣称为通过：

- 扫描器的文件清单与一个**独立**遍历器（`fs.readdirSync` 递归）交叉核对，
  「零文件」必须是真实缺席，而不是遍历器缺陷。
- 集成后扫描必须包含 `SessionRow.tsx`，并拒绝 `managedMode` 分支。
- 扫描必须抽取到至少一个 specifier（sidebar-core 内部的
  真实正向见证），且违规为零。

区分力证明（与生产状态无关）：

- 合成负对照：夹具覆盖每一类违规（SDK 根/子路径、daemon-react-sdk、相对
  `daemon/`、经绝对 specifier 走真实模块解析的 Managed provider、内联
  `import()` 类型、计算式 `import()`/`require()`、未建模别名），断言精确的
  违规清单；带违规的 `.test.tsx` 兄弟文件证明测试文件被排除；干净夹具证明
  非空扫描零误报。
- 真实正向见证：同一扫描器读取真实 `chat-core/` 生产代码（非空文件清单、
  抽取 >10 个 specifier、零违规——真实共享代码上零误报），并在真实消费方上
  抓到真实违规：`WebShellSidebar.tsx`（daemon-react-sdk、
  `@qwen-code/sdk/daemon`、`daemon/availability-context.js` 及 Managed 类型
  导入）与 `ManagedSessionNavigationRow.tsx`（它的两个 `components/managed`
  导入，而共享侧栏 UI 边**不**被标记）。

传递覆盖：`chat-core/boundary.test.ts` 现有的 managed-host BFS 会在切片把
sidebar-core 接进 Managed 入口（PR4）后自动覆盖它。此处不重复实现 BFS。

### 2. 共享交互一致性门禁 — `client/sidebar-core/parity.test.tsx`

在 jsdom 中并排挂载真实 `WebShellSidebar`（共享 `test/sidebarHarness` 的
mocked-daemon 骨架，`currentSessionActive`）与真实
`ManagedSessionNavigationRow`。对两个消费方钉住的共享契约：

- 行是 `role="button"`、`tabIndex=0`；仅活动行带 `aria-current="page"`。
- 点击与 Enter 激活会话。
- 标题经 `sessionText`/`sessionTextInner` 渲染，行携带 `sessionRow`；
  活动/运行中行携带 `currentSession`/`runningSession`。
- 运行中行在 `sessionStatusSlot` 内绘制带 `sessionStatusDot` +
  `sessionStatusDotRunning` 的 `[data-web-shell-session-running]`；空闲行
  保持安静。
- 两端都经 `sessionMetaSlot` 的 `--session-actions-width` 预留尾部操作宽度，
  运行时都显示共享 `sessionLoading` spinner。
- 悬停打开共享 `SessionDetailsTooltip` 对话框，内容含行标题。

作为显式集成前测试钉住的已记录差异（收敛它们的切片必须在同一改动中更新本
文件）：

- **D1** 键盘：Managed 接受 Space；Daemon 行只处理 Enter。收敛归属：共享行
  切片（PR1）。
- **D2** 共享行集成后，两端桌面行均将 `aria-hidden="true"` 用于装饰性运行圆点，而非整个状态槽。

jsdom 不做布局；此处刻意不断言像素几何。

### 3. 真实浏览器几何/视觉回归 —

`client/e2e/visuals/sidebar-core-parity.spec.ts` +
`client/e2e/fixtures/sidebar-parity-managed.{html,tsx}`

矩阵：{dark, light} × {桌面 1280×800, 移动 390×844（iPhone 13 模拟）} ×
{Daemon, Managed}。Daemon 腿用共享 `mockDaemon` 场景驱动真实应用入口；
Managed 腿以宿主槽位（`navigationTarget`）形态挂载真实
`ManagedAgentWebShell`——其导航正是渲染 `ManagedSessionNavigationRow` 的
入口形态——后端用 `page.route` mock Java API。测试专用宿主外壳给导航一个
300px 列（手机 85vw），与 Daemon 侧栏默认宽度/抽屉带宽相当，并绘制与主题
一致的宿主列背景——真实嵌入宿主自有其导航列背景，故夹具建模一个，而不是让
行落在无主题页面背景上。

断言的一致性（仅类自有几何，在同一主题/视口下对运行中+活动行测量）：
padding-block/inline-start、border-radius、gap、活动行背景、标题
font-size/line-height/overflow、状态槽盒/定位、运行点盒/颜色，以及桌面行高。
移动行高是内容相关的（D5），改用结构下限钉住，并把两端测量值作为附件逐格
记录。另加共享行为：运行点存在/空闲行安静、含标题的悬停 tooltip、桌面标题
溢出测量（`data-web-shell-title-overflow`）、选中（桌面：两端 `aria-current`
翻转；移动：Daemon 导航、Managed 原地翻转）。每个单元格截图留证
（`sidebar-parity-{daemon,managed}-{desktop,mobile}-{dark,light}.png`）。

套件级预热在测量格之前以重载重试先启动一次应用：冷 dev server 上首次导航要
转译整个应用图，在宿主并行负载下可能跑赢应用自身的 15s boot 看门狗。看门狗
是产品行为，不予修改。

Managed 腿还在会话列表仍处于加载态时推进被冻结的采集时钟：Java provider 用
`setTimeout` sleep 重试失败的读取，固定时钟下这些 sleep 永不流逝，首试瞬时
失败会把列表永久钉在「Loading…」（宿主负载下实测出现过一次；隔离复跑绿）。
推进假时钟仅属测试夹具行为。

演练但不比较的合理差异：

- 容器外壳：Daemon 侧栏/抽屉 vs Managed 宿主槽位；宽度与 x 坐标不参与一致性
  比较。
- **D3** Daemon 移动 action-sheet 形态按设计跳过标题测量；Managed 行在所有
  形态都测量。spec 对差异两侧都断言。
- **D4** Daemon 移动选中即导航（抽屉外壳）；Managed 宿主槽位选中就地翻转
  `aria-current`。
- **D5** 移动行高内容相关：两行都带尾随操作触发器，但 Daemon action-sheet
  形态把「More actions」按钮定为 36px（实测行高 40px），而 Managed 行的共享
  `sessionActionButton` 下拉触发器实测 26px（行高 34px）。spec 断言差异见证
  （每行一个触发器、两端高度均测量）与行高结构下限，并附上两端测量值。
- Daemon 专属能力（树、置顶、重命名、PR 徽标、移动双行次级元信息）与
  Managed 专属 phase/worktree 语义不进入一致性夹具，使共享行轴的比较不受
  噪声干扰。

车道说明：visuals Playwright 车道在 CI 中是 `continue-on-error`，且不被门禁
vitest 运行收集（`vitest.config.ts` 排除 `e2e/**`）。因此门禁断言放在两个
vitest 文件中；浏览器腿由本切片本地实跑、并由 visuals 车道执行，其几何结论
是证据而非合并门禁。

### 4. managed-host 零 daemon 门禁原样保留

`chat-core/boundary.test.ts` 不被修改，并作为验证的一部分重跑。其 BFS 断言
自 `managed-host.tsx` 零传递 daemon 值边、零未解析导入；PR4 把 sidebar-core
接进 Managed 入口后，同一 BFS 无需任何改动即覆盖新子树。

## 待集成验收项

为集成验收记录；因生产切片尚未合入，这些项在本基线上均无法验证：

1. **PR1（共享会话行）**：生产边界扫描必须自动生效（非空文件清单、抽取 >0
   个 specifier、零违规）；若 PR1 收敛 D1/D2，必须在同一改动中更新
   `parity.test.tsx` 的差异钉；共享行回归必须保持两个消费方全绿。
2. **PR2（工作区分组）/ PR3（侧栏外框）**：重跑浏览器几何矩阵；任何类自有行
   几何的变化必须有意识地更新一致性期望，不得静默。
3. **PR4（Managed 接入）**：sidebar-core 进入依赖图后
   `chat-core/boundary.test.ts` 的 managed-host BFS 必须保持绿；宿主槽位夹具
   必须仍渲染共享行（不得另写 Managed 分行）。
4. **PR5（搜索/归档）**：这些表面成为共享后把一致性矩阵扩展到搜索/归档；
   在此之前它们是 Daemon 专属，不在一致性范围内。
5. **D3 收敛**（移动标题测量）是外框/共享行切片的产品决策；收敛前 spec 持续
   显式断言该差异。

## 验证计划与结果

环境：Node 22（`.nvmrc`），工作树
`.qwen/worktrees/sidebar-core-parity-1228ca`，独立 Playwright 端口（不复用
其他会话的 dev server），测试运行剥除 serve 会话环境变量。

- `npm run build`（全仓）——结果记录于会话报告。
- `packages/web-shell` 下 `npm run typecheck`——结果记录于会话报告。
- 定向 vitest：`sidebar-core/boundary.test.ts`、
  `sidebar-core/parity.test.tsx`、`chat-core/boundary.test.ts`（保留的门禁）、
  `visual-capture-contracts.test.ts`（夹具日期与 harness 契约）——结果记录于
  会话报告。
- 定向 Playwright visuals：独立端口 + 本机 Chromium 库前缀下跑
  `sidebar-core-parity.spec.ts`——结果与截图路径记录于会话报告。本机无法运行
  WebKit；移动腿用 Chromium 设备模拟，WebKit 单元格留给 CI。

## 风险与开放问题

- 边界规则整体禁止 `components/managed/**`（亮线规则）。未来切片若确需某个
  真正共享的 Managed 模块，必须先把它提升出 `components/managed/` 进入共享
  层，而不是临时豁免。
- 一致性钉有意冻结今天的差异；切片收敛它们时会变红。这是棘轮在起作用，不是
  回归——切片必须在同一改动中更新钉与本台账。
- 浏览器几何相等假设两端持续消费同一 CSS 模块；fork CSS 的切片必须重新界定
  一致性 spec 的范围。
