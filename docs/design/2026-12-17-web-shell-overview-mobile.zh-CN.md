# Web Shell 会话总览移动端适配（切片 1–4）

[English](2026-12-17-web-shell-overview-mobile.md) | [简体中文](2026-12-17-web-shell-overview-mobile.zh-CN.md)

状态：已实现，2026-12-17。

## 1. 问题与基线

在手机上，Web Shell 的会话总览面板渲染完整的桌面端表格。表格的最小列宽合计约 900px（选择 40 + 标题 260 + 状态 144 + 模型 180 + 更新时间 96 + 操作 180），而 iPhone 的 CSS 视口宽度只有 375–440px。窄屏下只会取消右侧操作列的固定，选择与标题列仍然固定，因此用户必须在很窄的可视区域里横向滚动，才能看到状态、模型、时间和操作。

顶部控制区会折成多排：搜索、工作区筛选、刷新、8 个状态筛选按钮、父子分组、侧边面板开关、模型/渠道筛选以及模型刷新。后续再增加分组入口，首屏会被进一步挤压。

逐条处理队列时还有两处逻辑缺口：

- 平铺模式下 `buildOverviewDisplayRows()` 忽略了 `sortByTime`，而表格按 `updatedAt` 排序；可见列表顺序与侧边栏上一条/下一条导航顺序可能不一致。
- 正在处理的会话离开当前筛选结果（例如处理后不再“需要关注”）后，`resolveSideSessionNavigation()` 会回退到 `navigable[0]`，直接跳回队首，而不是继续到下一条仍在队列中的会话。

窄屏覆盖层模式下，侧边会话顶栏保留 5 个 44×44px 按钮和队列计数，390px 视口下留给标题的宽度只剩约 80–100px。

## 2. 目标与非目标

### 目标

- 桌面端（`>= 768px`）表格、排序、分页、选择与分栏保持不变；窄屏适配只按视口宽度断点实现，不按设备或 UA 检测。
- 768px 以下用紧凑纵向会话列表替代表格，列表与页面均无横向滚动，每条会话只有一个单行操作入口。
- 768px 以下用两排移动工具栏替代换行的桌面工具栏，把次级筛选、分组与排序统一收进底部筛选面板。
- 让平铺模式排序与侧边会话导航使用的显示顺序一致，并在当前会话离开筛选队列时保持队列连续性。
- 精简覆盖层顶栏，让标题独占一行，上一条/下一条保持一键可达，次级操作收进更多菜单。
- 所有新增文案统一落在总览专属消息目录，覆盖 EN、ZH、ZH_TW、RU、AR 五种语言。

### 非目标

- 统一的“需要我处理”任务收件箱（S5），以及显式多选模式与整合后的批量操作栏（S6）。
- 在现有分组开关与组徽标之外进一步改造父子与 Stack 分组的移动端行样式（S7）。
- 在保留筛选并返回最后处理行之外引入新的实时刷新或滚动稳定语义（S8）。
- 将分页改为无限滚动或加载更多（S9）。
- 修改 daemon API 或会话数据模型；本批仅为客户端改动。

## 3. 设计

### 3.1 S1：窄屏紧凑列表与单行操作菜单

`OverviewMobileList`（`client/components/overview/OverviewMobileList.tsx`）在 `useIsLargeScreen('(max-width: 767px)')` 匹配且 `!sideSession.sideBySideActive` 时渲染。它接收同一个 TanStack table 实例，因此排序、分页、行选择、重命名状态、组展开与操作资格均与桌面端表格共享。

每一行是紧凑列表项，而不是大卡片：

- 左侧：紧凑复选框，保留既有选择模型与 `aria-label`。
- 主内容区，普通空闲会话只占两行：
  - 第 1 行：适用时的分组展开/折叠按钮、子层缩进（第 1 层 12px、第 2 层 20px）、带 `data-web-shell-session-status-cue` 的非空闲状态提示、颜色点、最多两行截断的标题按钮（带 `data-web-shell-session-title`）、当前/子会话徽标。截断必须应用在按钮内部的 `span`（`.titleText`）上，而不是 `<button>` 上，因为 WebKit 会忽略按钮元素上的 `-webkit-line-clamp`。
  - 第 2 行：工作区、可打开的 PR 徽标、分支、模型（启用时）与右对齐的相对时间。
- 第 3 行只在存在非空闲信号时渲染：非空闲状态胶囊、排队提示数、后台任务、PR 摘要、子会话聚合徽标、已移除 worktree 的恢复操作，或组选择操作。
- 右侧：单个 `⋯` 按钮（`data-web-shell-overview-row-actions`，最小 44×44px），点击打开底部操作菜单。

底部操作菜单复用既有 `ui/drawer` 与 portal root。它展示会话标题与工作区/分支元数据，并按实时资格只展示可用操作及禁用态：详情、停止当前任务、释放资源、重命名、绑定 PR、导出、归档，以及隔离在 destructive 分组里的删除。选择“详情”会切换到底部详情抽屉并渲染 `SessionDetailsContent`。菜单关闭时焦点回到触发的行操作按钮（除非已被其它对话框接管），操作交接到既有确认对话框时关闭中的抽屉不会挡住点击。

行支持点击整行或点击标题打开，保留文本选择守卫与行内重命名（输入框 16px 下限避免 iOS 聚焦放大），并带有 `data-web-shell-overview-row-id`，供返回定位逻辑精准找到目标行。

### 3.2 S2：两排工具栏与统一筛选面板

`OverviewMobileToolbar`（`client/components/overview/OverviewMobileToolbar.tsx`）在 768px 以下替代桌面端搜索/状态/分组控件：

- 第 1 排：不折行的搜索框（16px 字号下限，有内容时显示清除按钮）、可选的紧凑宿主机资源告警入口、带激活筛选数量角标的“筛选”按钮（`data-web-shell-overview-mobile-filter-trigger`、`data-web-shell-overview-mobile-filter-count`）与刷新按钮。
- 第 2 排：单行快捷状态筛选（`all`、`attention`、`running`），加一个“更多”按钮；若当前选中的是其它次级状态，该按钮直接回显该状态名并高亮。该行可在自身内部横向轻滑，但绝不折成多排。
- 桌面端的侧边面板开关在窄屏隐藏，因为窄屏侧边会话是覆盖层。模型/渠道筛选与刷新模型移入筛选面板，不再占用首屏。
- 保留批量切换模型能力：当 `modelEnabled`、已选中会话且来源筛选不是 managed-only 时，`OverviewModelControls` 以 `switchOnly` 模式渲染，只显示“切换模型”按钮与弹窗。

`OverviewFilterSheet`（底部抽屉）包含五个分区：带计数的全部 8 个状态筛选；多工作区时的勾选列表；模型和渠道下拉框（16px 字号、≥44px 高度）与刷新模型；平铺/父子分组分段控件；优先级/最近更新/最久未更新排序分段控件。重置只作用于非默认项，因此只重置分组或排序不会清掉工作区排除项。底部主按钮报告当前筛选后的会话数并关闭面板。导出的纯函数 `countActiveOverviewFilters`、`getOverviewSortMode` 与 `sortingStateForMode` 用于单测。

`OverviewDesktopFilterBar` 从 `SessionOverviewPanel` 中抽出，用于让这个超大生产文件保持在仓库的净增行数告警线以内，同时保持桌面端 DOM 与类名完全一致。

### 3.3 S3：排序/导航对齐与带锚点的队列续接

- `compareCardsByTime()` 由 `buildOverviewDisplayRows()` 的分组与平铺分支共用，使平铺模式也稳定遵循 `sortByTime` 且不修改入参数组；所有模式下表格使用 `manualSorting: true`，保证可见行顺序等于 `displayRows`。
- `OverviewSideSessionQueueAnchor` 记录当前身份与有序的前置、后继身份列表（`buildSideSessionQueueAnchor`）。`resolveSideSessionNavigation()` 返回 `departed: boolean`。当前会话仍在列表内时，即便队首插入新会话，锚点仍会更新且不会自动跳转。当前会话离开筛选结果时，`next` 优先取 `followingIds` 中第一个仍存在的身份，`previous` 取 `precedingIds` 中第一个仍存在的身份；边界场景回退到首个存活的相邻项（没有剩余后继锚点时回退到 `navigable[0]`）。切换当前身份时会重置锚点，避免旧邻接关系串台。
- 当筛选队列清空（`total === 0`、`departed: true`）时，覆盖层/分栏面板保持打开，并显示非阻断的队列完成提示条与手动“返回总览”按钮（`data-web-shell-overview-side-queue-done`），绝不自动关闭或跳转。

### 3.4 S4：精简覆盖层顶栏与返回定位

覆盖层模式（`overlay === true`）下，侧边会话顶栏保留返回按钮和三个 44×44px 按钮：上一条、下一条、更多 `⋯` 菜单。队列为空时只保留返回与更多。标题独占身份区第 1 行；第 2 行按优先级展示工作区、可打开的 PR 徽标、紧凑队列计数（`position/total`，位置为空时为 `–/total`）与分支名。有可打开 PR 徽标且宽度受限时，容器查询会隐藏次要的分支名。完整打开与在新标签页打开移入更多菜单，经 `useWebShellPortalRoot()` 渲染。桌面分栏模式保持原有顶栏不变。

从覆盖层返回总览时，`OverviewWithSideSession` 仍先恢复记录的列表滚动位置。只有在本次覆盖层访问期间切换过会话，且最后打开的会话仍在 `displayRows` 中时，才会按行查找目标（优先 `data-web-shell-overview-row-id`，其次 `aria-current="true"`，最后按记录的行索引加标题匹配），并且仅当目标行不在可见视口内时调用 `scrollIntoView({ block: 'nearest' })`。搜索、筛选、分页与分组状态保持不变。

## 4. 约束与兼容性

- 唯一窄屏触发条件是视口断点 `(max-width: 767px)`，不做设备/UA 嗅探。
- `>= 768px` 桌面端保持 DataTable、桌面筛选条、侧边面板开关与分栏顶栏不变。既有桌面测试与默认 jsdom 行为均走桌面分支。
- React 18/19 兼容：只复用既有 `ui/` 基元（Drawer、DropdownMenu、Button、Checkbox）与 portal root，不引入 React 19 专属 ref 语义。
- Managed-host 产物必须保持零 daemon 运行时依赖；新增 UI 全部位于 `client/components/overview`。
- 字体：非输入框字号经 `--web-shell-font-scale` 缩放且 ≥12px；文本输入框与下拉框使用 16px 下限防止 iOS Safari 聚焦缩放。
- 所有新增 UI 文案集中在 `overview-messages.ts`，覆盖 EN、ZH、ZH_TW、RU、AR，且繁体不含仅简体字形。
- 安全区由外层 `.app` 容器统一承担；覆盖层顶栏与抽屉只在自身创建滚动容器处补充底部安全区，避免上下双重留白。
- 通过抽离桌面筛选条，`SessionOverviewPanel.tsx` 保持在文件体积告警预算内（净增 +61 行）。

## 5. 验证

集成分支上的已执行检查（Node 22.23.4）：

- 单测：`client/components/overview`、`SessionOverviewPanel.test.tsx`、`SessionOverviewPanel.resource-headroom.test.tsx` 与 `secondary-typography.test.ts` 共 16 个文件、309 条用例全部通过。
- 类型检查：`npm run typecheck --workspace=@qwen-code/web-shell` 通过（应用、e2e 与类型测试三份 tsconfig）。
- 格式与 Lint：所有改动/新增文件的 Prettier、Oxlint、ESLint 均通过。
- 构建：`npm run build --workspace=@qwen-code/web-shell` 通过。
- 对 Vite dev server 的 E2E：`web-shell.session-overview.spec.ts`（18 条，Chromium 桌面/窄屏）与 `web-shell.session-overview.mobile.spec.ts`（4 条，mobile-chromium）全部通过；在容器 `hooks19964-wk:r6` 内以 `webkit-2311` 跑 mobile-webkit 4/4 通过。
- Chromium 对生产预览包（`vite preview`）：17 条非 shadow harness 用例通过；shadow DOM harness 用例必须走 dev server，因为预览包无法转译其 TSX 夹具模块。

已知验证边界：Linux Playwright WebKit 的 iPhone 13 模拟中 `maxTouchPoints` 为 0 且不支持 `-webkit-touch-callout`；真实 iPhone Safari / 主屏幕 PWA 行为（动态工具栏、visual viewport、原生键盘）未在此验证。16px 输入框下限与安全区样式只通过计算样式与渲染盒验证，未验证原生 iOS 聚焦行为。

## 6. 验收标准

- 375/390/393/430/440px 视口显示紧凑列表，面板与文档均无横向溢出，且不再存在 DataTable 的 `table-container`。
- 768px 以下移动工具栏占两排；搜索与筛选入口在第 1 排，快捷筛选绝不折成多排。
- 390×844 下普通列表首屏至少完整展示 6 条会话；空闲行占两行，有信号的行只增加第 3 行。
- 行操作按钮与覆盖层返回/上一条/下一条/更多按钮的渲染盒至少 44×44px（留亚像素容差）。
- 平铺模式切换时间排序会同时改变可见行与上一条/下一条队列顺序；处理一条会话使其离开筛选后继续定位到仍在队列的下一条；队列清空时显示完成提示条且不自动关闭。
- 覆盖层内切换到另一条会话后返回总览，最后处理的会话行保持可见，同时保留搜索、筛选、分组与分页状态。
- 桌面端 `>= 768px` 的表格与分栏行为保持不变。

## 7. 后续工作

本批未包含：统一的人工待处理视图（S5）、显式选择模式与紧凑批量栏及整合的模型切换入口（S6）、父子与 Stack 分组的移动端适配（S7）、实时列表重排与滚动稳定（S8）、以及分页/加载更多调整（S9）。Stack 分组（本地分支 S1/S2）尚未合入；筛选面板的分组控件已按数组化分段结构预留后续追加 Stack 选项的位置。
