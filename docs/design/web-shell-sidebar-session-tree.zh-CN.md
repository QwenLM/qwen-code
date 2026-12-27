# Web Shell 侧栏按父子关系展示派生会话

[English](web-shell-sidebar-session-tree.md) | [简体中文](web-shell-sidebar-session-tree.zh-CN.md)

## 问题与现状

会话可以通过 `create_sub_session` 派生新会话（`agent` 工具的后台路径、side
task、隔离的定时任务派发）。每个派生会话都是一个完整的顶层会话：拥有自己的转录、
出现在 daemon 的会话列表中，并在 `parentSessionId` 中记录派生者。嵌套被限制为一级，
因此族谱始终是一棵两层树。

侧栏没有呈现这层关系，三个区域的现状各不相同：

| 区域                  | 派生会话 | 形态                                               |
| --------------------- | -------- | -------------------------------------------------- |
| 项目/工作区列表       | 显示     | 与父会话平铺混排                                   |
| 分组视图（organized） | 显示     | 平铺，`groupId: null` 归入「未分组」               |
| 最近会话              | 隐藏     | `sortRecentSessions` 跳过带 `parentSessionId` 的行 |

针对运行中的 daemon（`/Users/wenshao/git/qwen-code`，396 个持久化会话）实测：
一个父会话下有 8 个派生会话（`🧵 codex-tools`、`🧵 codex-ide-research` 等），
它们作为 8 个兄弟行渲染。父会话的标题无法提示这些行是它的子会话；而一旦派生会话
集中出现，还会把无关会话挤出五行预览（`SIDEBAR_SESSION_PREVIEW_LIMIT`）。

## 目标

- 在工作区列表中把派生会话挂在父会话之下，缩进一级，默认收起。
- 父行自身的操作（打开、重命名、固定、归档、删除）保持不变。
- 收起的子会话不再占用十行预览配额。

## 范围边界

范围内：侧栏渲染的全部会话列表——由 `WebShellSidebar` 自行渲染的主工作区列表及其分组视图，
以及由 `WorkspaceSection` 渲染的二级工作区列表，含其分组视图（「未分组」）与渠道会话分组。

范围外：最近会话区（它刻意排除派生会话）、固定区（固定行是独立引用，不是树节点）、
归档区、standalone 会话列表。本次改动不给它们加树，派生会话在这些区域维持现状。
不需要 daemon、SDK、存储或协议改动：列表响应已携带 `parentSessionId`，本设计也不使用
父过滤参数 `?parentSessionId=`。

## 方案

在渲染层、用侧栏已持有的分页数据建树。

新增纯函数模块 `sessionTree.ts`，输入一页会话数组与「已展开的父会话 id 集合」，
输出渲染序列：

- 不带 `parentSessionId` 的行是深度 0 的根。
- `parentSessionId` 命中同页某个根时，该行成为深度 1 的子行；仅在父展开时出现。
- 深度最大为 1；daemon 拒绝嵌套派生，因此不存在更深的父 id。
- 子行紧跟其父行，根之间保持原有的活动时间顺序。

父行增加展开箭头，其无障碍标签携带「当前页内已知的子会话数」。点击只切换该父会话；
状态按「工作区 + 父会话 id」持久化，重渲染与刷新后仍然有效。

截断与计数按顶层根会话（`depth === 0`）计算，而不按原始分页或扁平渲染行计算：预览上限、
「显示更多」剩余数与各分组标题计数都只统计根节点；已展开可见父行下的所有子行随之展示，
不占用根预算，也不改变分组标题计数。当当前激活会话（或其自动展开的父会话）位于持久预览
上限之后时，有效切片上限临时放宽至包含该根节点，但不覆盖用户原有的预览计数。

只有一种情况退回平铺行：父会话根本不在列表中——已归档而离开活动页、被固定到固定区、
被分到另一个分组，或不在已加载页内。此时子会话保留自己的行，因为侧栏其它列表不会显示它：
归档查询只返回已归档会话，最近会话区排除派生会话。隐藏它会让一个仍然存在的会话无法从
侧栏打开。

搜索会强制展开命中的父会话：子会话命中而父会话也在过滤结果中时，无论持久化的展开状态
如何都展示其子行，保证命中行不会藏在收起的父行后面。

搜索期间手动收起被强制展开的父行只对当前命中集生效：该收起只对**未持久展开**的父行生效，
命中集变化就重新强制展开，搜索结束后即失效；收起意图的点击绝不会把父会话**加入**持久展开
集合。若父行此前已被持久展开，该点击只删除其既有条目；即使其子会话当前正在打开、但被过滤在
搜索命中集之外，搜索结束后也仍保持收起。这次人工收起会持续抑制当前子会话的自动展开，直到切换
活动会话。未持久展开的父行被纯搜索强制展开后只记录当前命中集的收起状态，不会写入会话级 dismiss；
命中集变化或搜索结束时该状态失效。搜索结束后，若当前打开的子会话及其父行都在未过滤树中，父行
可以恢复自动展开；其它未持久展开的父行则回到默认收起状态。

有活动会话时，会话级 dismiss 按活动会话保存父行 ID 集合，而非单个槽位。无论在搜索内外，收起
一个已持久展开的父行都只加入其 ID，不覆盖此前其它父行的收起意图；用户重新展开某父行时仅删除
该 ID。切换活动会话时清空该集合。

当前主侧栏的会话搜索由独立对话框承载，没有生产宿主向 `WorkspaceSection` 传入
`searchQuery`，因此这条搜索态契约目前由 `useSessionTree` 及其单测承载。

## 设计决策与理由

**在渲染层建树，不改 daemon。** 分页数据已携带族谱字段，daemon 的列表契约在每条路径
上都暴露它。服务端增加聚合会为纯视觉分组重复实现分页、排序与 live 合并规则。

**按页建树，不做按需拉取。** 派生会话通常比其派生者更新，父会话因此多半就在已加载的
预览范围内。按父逐个请求会让一个每十秒轮询的列表多出每行一次请求。按页建树的代价即上文
的无锚点情形，已用回退规则显式说明。

**只做一层，因为 daemon 只允许一层。** `create-sub-session` 会拒绝「调用者本身已有父
会话」的派生请求（"nesting is capped at one level"），因此不需要递归渲染路径。

**默认收起。** 派生会话往往成批出现（实测一次 8 个）。默认展开等于用缩进的形式重现
今天的问题。

## 涉及文件

- `packages/web-shell/client/components/sidebar/sessionTree.ts`（新增）及其同目录测试：
  建树、展开状态持久化、搜索覆盖规则。
- `packages/web-shell/client/components/sidebar/useSessionTree.ts`（新增）：两处列表渲染共用的
  展开状态、持久化与搜索覆盖规则。
- `packages/web-shell/client/components/sidebar/WorkspaceSection.tsx`：为二级工作区各渲染路径
  构建渲染序列，向 `renderSession` 传递树选项，按渲染行计数。
- `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`：为主工作区的平铺列表、
  分组视图与渠道分组构建渲染序列；在 `renderSessionRow` 中接受树选项，渲染箭头与缩进。
- `packages/web-shell/client/components/sidebar/WebShellSidebar.module.css`：箭头槽与
  子行缩进。
- `packages/web-shell/client/i18n.tsx`：箭头的无障碍标签（中英双语）。

## 风险与约束

- 父行上的子会话数只反映已加载页。若父会话有更早的子会话落在页外，数字会小于转录中的
  实际数量。这是可接受的：计数标注的是「该行展开后能看到多少」。
- `SessionGroupSection` 通过 `Children.toArray` 做截断，因此收起的树不能把隐藏子行作为
  元素产出。本设计只产出实际渲染的行。
- `view=organized` 会拒绝 `parentSessionId`（HTTP 400），这也是本设计不做独立子会话
  拉取的原因之一。
- 归档父会话不会连带归档子会话。已归档的父会话离开活动页，其仍未归档的子会话在该列表
  退回平铺行，仍然可以打开；归档区只包含已归档会话，因此不会显示它。
- 未受信任的二级工作区保持只读平铺列表：这些行走独立渲染路径，没有悬停操作，也没有箭头。

## 验证计划

纯函数模块的定向单元测试覆盖：无族谱的平铺输入、父子归组、展开与收起、默认列表中的
无锚点子会话、搜索态下的无锚点子会话、分组归属分裂、行数对截断的影响。组件测试覆盖
箭头渲染、缩进、无障碍标签，以及父行自身操作仍然可用。

浏览器验证针对本地 `qwen serve` 使用实测工作区：改动前 8 个 `🧵 ...` 行与其父会话
并列；改动后父会话显示一个箭头、8 个子会话收起，展开后显示 8 个缩进行。E2E 计划与
结果存放在 `.qwen/e2e-tests/`。

## 验收标准

- 派生会话在工作区列表、分组视图、渠道分组中都不再与其父会话并列为兄弟行。
- 收起的父会话只占一个预览位；其后代不消耗预览上限。
- 展开父会话后，只显示已加载页内存在的子会话，缩进一级，按活动时间排序。
- 仅命中子会话的内容搜索仍能看到该子会话。
- 只归档父会话后，其仍未归档的子会话仍可从侧栏列表打开。
- 最近会话、固定区、归档区维持现有行为。

## 待决问题

无阻塞项。若将来 daemon 在摘要中暴露子会话总数，可把「按页计数」升级为精确计数。

## 后续增强：视觉层级、按根截断、折叠态状态聚合与父会话导航

### 落地后暴露的缺口

1. **展开后父子行视觉齐平。** 父行与子行共用同一条 `.sessionTreeRow` 规则
   （`padding-inline-start: 40px`），没有针对 `depth = 1` 的额外缩进、引导线或状态点右移；
   展开后子行标题与父行及相邻父行完全左对齐，难以辨识边界。
2. **预览上限裁剪会吞掉刚展开的子会话。** 平铺列表与 `SessionGroupSection` 都在建树后
   按渲染行数截断（`SIDEBAR_SESSION_PREVIEW_LIMIT = 5`）。排在第 5 位的父会话点击展开后
   箭头翻转但子行被全部裁掉；展开父会话也会导致分组标题计数跳动。
3. **折叠态计数不可见且子会话告警被隐藏。** 子会话数只放在 `title` / `aria-label` 里
   （移动端不可见）；父行收起时不聚合子会话的审批/提问/错误/运行/未读状态；同时 Activity
   铃铛默认排除所有未置顶子会话，即使子会话正卡在等待审批、提问或报错也不会提醒。
4. **查看子会话时缺乏定位与返回路径。** 通过链接、输入框 Chip 或 URL 打开子会话时，侧栏
   不会自动展开其父节点；`ChatContextHeader` 与 `SessionDetailsTooltip` /
   `SessionActionSheet` 也都没有提供父会话信息或返回入口。
5. **移动端展开箭头热区过小。** 在粗指针 / 移动端抽屉下，普通行操作按钮放大到了
   `36px × 36px`，但 `.sessionTreeToggle` 仍停留在 `14px × 14px`，容易误触打开父会话。

### 后续增强方案

- **顶层左缘齐平与清晰的二级视觉层级。** 将展开/收起箭头并入标题后的内联计数胶囊按钮
  （`[N ▸]` / `[● N ▸]` / `[N ▾]`），不再在父会话标题前单独占位。桌面端与移动端的所有顶层
  会话（无论是否含子会话）及同级 `Show more` / 提示行统一对齐到与工作区文件夹名称相同的
  **`30px` 文字主轴**（`8px` 内边距 + `16px` 文件夹图标 + `6px` 间距），`.sessionStatusSlot`
  居中落在 `8..24px` 图标列内；父行纳入 `reserveActionsWidth` 确保桌面悬停展开操作区时切
  换胶囊不漂移，并在粗指针/移动抽屉下清零 `.sessionMetaSlot` 尾部内边距，使普通行、父行、
  子行及带标记行的右侧「更多（⋮）」按钮严格落于同一纵线。仅 `depth = 1` 子行进一步缩进
  （`44px`），通过 `::after` 绘制对齐父标题左缘（`31px`）的细竖向引导线（使
  `.currentSession::before` 在选中子行上完整保留 2px 主色激活竖条；末位子行通过
  `data-session-tree-last-child='true'` 收口）、右移 `.sessionStatusSlot`，并在静止态略微
  弱化子行字色（`:hover` / `:focus-visible` / `.currentSession` 恢复高亮）。全部使用 CSS
  逻辑属性以保证 RTL 镜像一致。
- **按顶层会话（depth 0）截断与计数。** 在 `sessionTree.ts` 新增纯函数
  `countSessionTreeRoots`、`sliceSessionTreeRows`、`findSessionTreeRootIndex`、
  `resolveSessionTreeVisibleRootCount` 与 `resolveSessionTreePreview`，让预览上限、
  「显示更多」、重命名越界展开、当前会话越界展开、多选可见集合以及分组标题计数统一按顶层
  会话计算，同时完整保留已展开可见父行下的全部子行。
- **可见子会话计数角标与折叠态状态冒泡。** 在 `sessionTree.ts` 按优先级
  （`approval > input > error > running > unread > null`）汇总每个父行下直接子会话的最高
  优先级状态。父行标题旁展示紧凑计数角标；收起且存在上述状态时高亮角标与状态圆点，并在
  展开按钮的 `aria-label` / `title` 中补充状态说明。在 `activity-model.ts` 中对需要人工介入
  或报错的未置顶子会话（`isWaitingForPermission` / `isWaitingForUserQuestion` /
  `hasTurnError`）放行，保持空闲/运行/未读子会话的既有过滤语义不变。
- **自动展开当前子会话的父节点且不污染持久化偏好。** `useSessionTree` 接收可选
  `activeSessionId`：当前会话为列表内某父行的子会话时临时展开该父行而不写入
  `localStorage`；若用户停留在同一子会话时手动收起该父行，则尊重手动收起直到切换会话。
- **扩大移动端触控热区并统一右侧操作列。** 在 `@media (pointer: coarse)` 与
  `.sidebar.mobileOpen` 下将内联 `.sessionTreeToggle` 胶囊放大至舒适的拇指热区
  （`min-height: 28px; min-width: 38px`），同时保持所有行的右侧「更多」按钮垂直对齐。
- **会话页内返回父会话面包屑与详情族谱信息。** 在 `ChatContextHeader` 新增可选
  `parentSession` 面包屑按钮（基于 `currentSessionSummary.parentSessionId` 与
  `peekSessionCatalogSummary` 解析，支持跨工作区已缓存目录查找），并在桌面
  `SessionDetailsTooltip` 与移动端 `SessionActionSheet` 共用的 `SessionDetailsContent` 中
  展示父会话（可点击跳转）与子会话数量。
- **父会话缓存查找按 sessionId 索引。** `SessionCatalogStore.peekSessionSummary` 不再为每次
  查找读取各分页内的会话列表：store 维护按 sessionId 的索引，并在每次 peek 时按快照对象
  身份自校验——任何替换快照或增删条目的代码路径都会自动使其失效，无需维护版本号。单次
  peek 对分页内的会话行读取数为 0，但仍要遍历**每个缓存分页条目**各做一次条目身份与快照
  身份比较来验证索引新鲜度，因此开销与缓存分页条目数成线性，与条目内的会话总数无关。
- **工作区事实统一由单一辅助函数推导。** `resolveParentNavigationWorkspaceFacts` 在
  `SessionTreeControls.tsx` 内按同一份完整工作区清单（含 `kind: 'live'`）、连接/workspace
  capability 与当前 cwd 计算 `workspaceCatalogAdvertised` 和 `primaryWorkspaceCwd`，供聊天
  顶栏、侧栏与总览面板共同调用。各 caller 仍负责自己的来源：顶栏与侧栏的父导航界面使用当前
  workspace 的完整清单，总览则为其自身 scope 与动作保留 connection-first 清单；共用推导不意味着
  所有入口都改读 connection capability 目录。侧栏与总览各有保留原辅助函数、只记录其调用的真实挂载
  测试；聊天顶栏路径由 App 的真实挂载测试断言传给 `useHeaderParentSession` 的原始 workspace 与
  connection 上下文，该 hook 的 raw-context 解析由指向本辅助函数的用例覆盖。任一处回退为私有推导
  必须使对应测试变红。除既有的 `client/utils/inputHistoryTypes.test.ts` 与
  `client/components/dialogs/daemon-status-export.freshness.test.ts` 外，
  `tsconfig.type-tests.json` 显式纳入五个聚焦夹具：
  `SessionTreeControls.header-scope.test.tsx`、`useSessionTree.search-dismissal.test.tsx`、
  `SessionTreeControls.caller-wiring.test.tsx`、
  `SessionTreeControls.connection-cwd-fallback.test.tsx` 与
  `SessionTreeControls.parent-catalog.test.tsx`。`AppSessionPrHeader.test.tsx` 有意不纳入：它导入的
  共享 `app-fixture.tsx` 带有与本变更无关的历史 transcript、模型、分栏及对话框 mock 类型错误。
  App 调用方以真实挂载测试和运行时私有推导变异见证，不声称其完整夹具已通过类型检查。

### 补充验收标准

- LTR 与 RTL 下，depth 1 子行相对父行有明确额外缩进、左侧引导线与右移后的状态点。
- 第 5 个预览位的父会话点击展开后可立即看到全部子行，分组标题计数在展开/收起时保持稳定。
- 父行展示可见的子会话计数角标；父行收起且子会话处于审批/提问/报错/运行/未读状态时，
  角标样式与按钮无障碍标签反映最高优先级子会话状态。
- 等待审批、等待输入或报错的未置顶子会话进入 Activity 提醒；空闲/运行/未读的未置顶子会话
  维持原有过滤行为。
- 打开子会话时侧栏自动展开其父节点且不写入持久展开存储，用户仍可手动收起。
- 收起意图的点击从不把父会话加入持久展开集合：纯因搜索强制的父行只在当前命中集内收起，
  命中集变化后重新强制展开、搜索结束后失效；此前已被持久展开的父行只失去该既有条目。即使
  其子会话正在打开但未进入搜索命中集，搜索结束后也仍保持收起。纯搜索收起不会延续为会话级
  dismiss；若当前打开的子会话及其未持久展开的父行都在未过滤树中，父行可以恢复自动展开。
- 预览内的父行展开时，全选批次包含其已展开的子会话，且不包含 `Show more` 之后的根会话，
  覆盖主侧栏独立的 `sessionsOverride` 选择路径。
- 重复的父会话缓存查找对分页内的会话行读取数为 0，只按缓存分页条目数遍历校验索引；
  快照被替换后返回最新行，未变更工作区的缓存行仍保持正确查找；保留清理淘汰条目时先释放旧索引，
  之后的查找不再返回该条目的会话；
  某工作区首次缓存后也能正确解析父会话。
- 查看子会话时，`ChatContextHeader` 展示可点击的父会话面包屑（会话详情与移动端操作抽屉
  同步展示父子信息），点击即可返回父会话。
- 移动端抽屉中 `.sessionTreeToggle` 具备放大后的触控热区，且不与状态点或标题重叠。

## 后续增强：两个界面共用同一套父会话导航工作区边界

首版落地时，各界面对「父会话是否可打开」的判定并不一致。聊天顶栏在侧栏锁定到其它工作区时
会隐藏面包屑，但详情悬浮卡片与移动端操作抽屉只拒绝 `untrusted`，因此侧栏锁定在别处时，
处于 `restricted` 或 `unknown` 工作区的父会话仍会渲染可点击链接。顶栏还会接受「cwd 不在已
advertise 工作区目录中」的父会话，因为它的守卫只在目录里存在匹配项时才生效。

现在两个界面共用同一条判定：

- 目标 cwd 缺失时一律不可导航。
- 侧栏锁定到某工作区时，只有该工作区可导航。
- `unknown`（cwd 不在已 advertise 目录中）仅在它就是子会话当前所在工作区时可导航——
  这样保留了「未 advertise 目录的主工作区」场景，而不是把可达的父会话藏起来。
- 其余情况 scope 必须是 `primary`、`locked` 或 `restricted`；`untrusted` 始终拒绝。

在 `unknown` 下，如果已匹配到当前子会话摘要，则顶栏用该子会话自身 cwd 判定当前工作区，
优先于连接 cwd。未缓存父会话继承该 cwd 之前，顶栏先通过与详情面相同的 scope resolver 归一化；
空 cwd 因而沿用详情面的当前 primary scope，而不是留下不可导航的空目标。details 的 `readOnly`
是独立的禁用动作条件，不是父会话工作区自身的可信判定。父会话归属另外区分“真实缓存记录”与
“子会话 cwd 兜底”：restricted 工作区里，尚未解析出父会话记录时保留通用族谱文案，但不提供
打开动作，直到真实父会话归属已知；明确的 primary/current-workspace 与无 catalog client 的
详情后备场景，在顶栏和详情面都保留原有语义。

顶栏订阅整个目录提交的页面变化，而不只是当前工作区或当前会话属性。这是被动通知，不会为每个
父会话新增请求，也不会启动轮询。即便新页面属于另一个工作区，初次渲染后才到达的真实父摘要也会
更新顶栏名称与导航归属。订阅与组件外部存储生命周期一致，store 销毁会一并释放新增页面监听器。已提交页面的
计数仅用于使顶栏的缓存解析失效，不替代 peek 索引自身的条目身份与快照身份校验。

顶栏不再内联重实现这条规则：它与详情面共用同一个 `resolveSessionPrWorkspaceScope` 与
`canOpenParentWorkspace`，并使用同一份完整工作区清单（含 `kind: 'live'` 条目）以及相同的
`workspaceCatalogAdvertised` / `primaryWorkspaceCwd` 事实。因此受信任 `live` 工作区中的父会话、
以及无目录 daemon 上 primary 工作区中的父会话，在顶栏与详情面上得到一致的导航判定。被拒绝
的父会话仍展示其名称（或本地化的通用「父会话」兜底文案），让族谱信息保持可读，只是不提供
导航。

### 补充验收标准

- 侧栏锁定在工作区 A 时，顶栏面包屑与详情/操作抽屉的父会话行都不提供跳转到工作区 B 的
  导航，而 A 内的父会话在两个界面都仍可导航。
- 未受信任的父会话工作区在两个界面都被拒绝。
- 受信任 `kind: 'live'` 工作区中的父会话，以及无目录 daemon 上 primary 工作区中的父会话
  （即使子会话位于另一个 cwd），在顶栏与详情面上同样可导航。
- 未 advertise 工作区中的父会话被拒绝，除非它就是当前连接的工作区；未 advertise 目录的
  主工作区保留父会话导航。
- 子会话位于 restricted 工作区且父会话记录尚未解析时，顶栏与详情面保留族谱文案，但不再把
  子 cwd 当作可打开的父会话后备目标。任意工作区提交包含真实父记录的页面后，挂载中的顶栏
  会同步显示真实父会话名称和归属工作区。
- 顶栏的目录订阅不自动触发目录获取。已提交的后续页面才使相应 memo 失效，普通重渲染和 inline
  回调引用变化不会使缓存查找反复执行，卸载后的监听器也不会再收到页面更新。
- 无目录 daemon 的子会话摘要 cwd 为空时，未缓存父会话在顶栏与详情面都归一化到相同的
  primary 导航目标。
- 可选的当前 summary 未到达、但目录中带有有效 lineage 的 child 存在时，挂载真实生产 hook 会把
  `connection.workspaceCwd` 传给 resolver，为未缓存父会话保留该 cwd。SDK 子会话摘要仍要求
  `workspaceCwd` 必需；这不是伪造缺失该字段的记录。
- 真实会话行悬停详情浮层会把空 cwd 归一化并显示为当前 primary。真实侧栏 `Session details`
  对话框也会把未缓存父会话导航到该 primary，无需伪造父会话摘要。
