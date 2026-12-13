# Web Shell 多 Workspace 首屏加载去重、加载骨架与移动端侧栏导航体验优化

[English](web-shell-multi-workspace-loading-and-mobile-sidebar-ux.md) | [简体中文](web-shell-multi-workspace-loading-and-mobile-sidebar-ux.zh-CN.md)

状态：已实现（2026-12-11）

## 问题陈述

当 Web Shell 侧栏连接托管 24 个 workspace 的 daemon 时，即便在本地回环零延迟环境下，打开首页侧栏也会触发 **148–158 个 HTTP 请求风暴**，排在第 5 位的可见 workspace（`qwen-code`）要等待约 **9.4s**（iPhone SE 上 6.3s）才渲染出前 5 条会话，且加载期间 workspace 标题下方一片空白。在真实移动网络（尤其是受浏览器 HTTP/1.1 每域 6 并发连接限制的远程 HTTPS 场景）下，大量重复请求会严重饥饿首屏可见 workspace。

同时，移动端触屏侧栏导航存在四类体验缺陷：

1. `SessionSortMenu`（Display options）使用横向级联 Radix 子菜单（`w-56` + `w-48`/`w-56`），在 390px iPhone 上向右溢出屏幕 39px（`right: 429 > 390`）。
2. `WorkspaceMenu` 在触屏端仍是桌面 Dropdown，summary 加 14 个 `min-h-11` 项总高超过 700px，底部严重截断；路径展示使用 `break-all`，产生孤字母断行（例如 `/home/shaojin.wensj/git/qwen-cod` + `e`）。
3. 高频交互触控目标远小于 Apple HIG 建议（40–44px）：`Workspaces` 工具栏 4 个按钮仅 24×24px、间距 2px；`Show N more` 仅约 86×20px；`.sessionTreeToggle` 仅 14×14px 且紧贴行首；workspace 标题行高约 29.5px；`No-workspace` / `Recent` 的 `+` 按钮仅约 22×22px；`SessionDetailsTooltip` sheet 中的 PR 链接与 `Autofix` 按钮分别仅 16px 和 20px 高。
4. 在多 workspace 长列表滚动时容易丢失当前所处 workspace 上下文；`SessionSearchDialog` 在纯触屏设备上仍占据底部高度展示桌面快捷键提示栏。

## 现状与根因

### 请求风暴（单 Workspace 重复拉取 4 次 `/sessions`）

现代 daemon 开启 `workspace_session_live_state` 后，`useWorkspaceSessionLiveState` 轮询全部 workspace 的 `sessions/live-state`，并立刻通过 `Promise.all` 对全部 24 个 workspace 并行调用 `reconcile(state, live, true)`。每次 `reconcile` 都会执行 `catalogStore.stageWorkspaceRefresh(workspaceCwd)`，经由全局 `maxConcurrency = 2` 队列抓取该 workspace 在 `SessionCatalogStore` 中的**每一个**已订阅 entry，同时并行发 `listSessionGroups()`，随后再发一次确认 `readLiveState()`。

首页侧栏首次挂载时，每个非主（secondary）workspace 实际注册了 4 条彼此不同 query key 的订阅：

1. `useActivityCatalog`：即使 Activity 面板与按活动日期分组模式均未打开（`open === false`），仍对全部 workspace 以 `autoLoad: true` 订阅 `pageSize: 100, sortBy: 'recencyAt', view: 'organized', group: 'all'`。
2. `WebShellSidebar.tsx` 中的 `secondaryActiveQueries`：对每个非主 workspace 订阅 `pageSize: 1000`，但**漏传 `sortBy`**（规范化落回 `'updatedAt'`），无法命中 `WorkspaceSection` 的缓存键。
3. `WebShellSidebar.tsx` 中的 `secondaryPinnedQueries`：对每个非主 workspace 额外订阅 `pageSize: 1000, group: 'pinned'`，尽管未分页截断时 `view: 'organized', group: 'all'` 已返回包含 `isPinned: true` 在内的全部活跃会话。
4. `WorkspaceSection.tsx`：对每个展开的 workspace 订阅 `pageSize: 1000, sortBy: 'recencyAt', view: 'organized', group: 'all'`。

此外还存在三项放大因素：

- `useWorkspaceSessionLiveState` 通过 `[...new Set(workspaceCwds)].sort()` 将 workspace 按字典序重排，未遵循侧栏视觉顺序（当前 workspace → 展开的 workspace 自上而下 → 折叠的 workspace），且 24 路 `reconcile` 同步启动，屏外与折叠 workspace 及其 `listSessionGroups` 请求与顶部可见 workspace 争抢通道。
- `liveStateGroupWorkspaceCwds` 包含折叠状态的 workspace，即使折叠时不渲染任何分组。
- 当 `sessionsPage === undefined` 时，`WorkspaceSection` 与主 workspace 会话体返回 `null`，标题下呈现死寂空白。

## 目标与范围边界

### 目标

1. 在开启 `live-state` 的 daemon 上，将首屏单 workspace 的 `/sessions` 查询从 4 次降至 1 次，同时不破坏 Pinned 置顶区准确性、Activity 铃铛未读红点与用户既有的 `localStorage` 展开偏好。
2. 按侧栏视觉顺序优先加载当前与靠前展开的 workspace，避免屏外/折叠 workspace 抢占，使靠前可见 workspace 快速呈现。
3. 在首次会话页落定前渲染具备无障碍语义的轻量骨架占位，既不闪现 `"No sessions."`，也不留死寂空白。
4. 在触屏/移动端将 `SessionSortMenu` 与 `WorkspaceMenu` 改为复用 `ui/drawer` 的可滚动 Bottom Sheet（兼容 `App.tsx` 滚动与 Escape 防穿透规则），并消除 `WorkspaceMenu` 路径 `break-all` 孤字母换行。
5. 系统性放大移动端高频按钮热区（工具栏按钮、`Show N more`、`.sessionTreeToggle`、workspace 标题行、standalone/recent `+` 按钮、`SessionDetailsTooltip` sheet 内 PR 链接与 `Autofix` 按钮），确保 320px/390px 视口均不横向溢出。
6. 为展开的 workspace 标题增加滚动吸顶（Sticky Header），并在纯触屏设备上隐藏 `SessionSearchDialog` 底部桌面快捷键栏。

### 范围边界

- **与并行 PR 1 严格正交**：不触碰移动端两行会话行布局、标题省略号、PR 徽章点击改开 ActionSheet、Home tooltip 遮挡、多选 checkbox 重叠、`⋮` 10px 错位、窄屏 `SessionDetailsTooltip` 抑制、`ActionSheet` PR 重复行去重以及 `App.tsx` `preventScroll` 补全。
- **与在途 PR `#19852` / `#19905` 最小化重叠**：对 `.sessionTreeToggle` 与 `SessionSearchDialog` 仅做最小化样式调整，不重构其组件结构。
- **TS 文件行数棘轮红线**：保持 `WebShellSidebar.tsx` 不超过当前 12,088 行棘轮上限且不修改 `App.tsx`；新组件独立建文件（`WorkspaceSessionsSkeleton.tsx`、`SessionSortSheet.tsx`、`WorkspaceMenuSheet.tsx`）。

## 方案设计

### A. 多 Workspace 请求去重、优先调度与加载骨架

1. **`useActivityCatalog` 按需订阅（`use-activity-catalog.ts`）**：
   - 将查询订阅与 `autoLoad` 门控在 `const queriesActive = enabled && open`。
   - 当 `open === false`（Activity 面板与 Activity Date 分组均关闭）时，传 `EMPTY_QUERIES`（0 个 `/sessions?size=100` 请求）。
   - 当 `open` 切换为 `true` 时，`autoLoad: queriesActive` 立即按需拉取根页，即使 `live-state` 已完成首轮也不会空白。
   - 关闭 Activity 时的首页铃铛红点（`[data-activity-attention]`）由 `hasLoadedSidebarActivityAttention` 检查主与副 workspace 的已加载页面，并按当前侧栏展示的 workspace 集合（`allowedWorkspaceCwds`）过滤，避免跨 workspace live-merged 行误点红点后打开 Activity 却找不到对应项。在无 `workspace_session_live_state` 的旧 daemon 上，独立兼容订阅为每个 workspace 保留一份不带来源过滤的百条根页（30 秒轮询，不在关闭态延续分页链）。在支持 live-state 的现代 daemon（含开启 `session_source_metadata` 的宿主）上，`useClosedActivityAttention` 直接订阅 `SessionCatalogStore` 既有的 `liveSessionsByWorkspace`（已无过滤地覆盖全部来源与折叠工作区的 `isWaitingForPermission` / `isWaitingForUserQuestion` / `hasTurnError`），仅在某个具体 workspace 出现未落入当前已加载页的待关注会话且其活跃页已落定后，才按需仅为该单个 workspace 订阅无过滤 `pageSize: 100` 根页；空闲或已加载的 workspace 保持关闭态零 `/sessions?size=100` 请求。兼容根页同样过滤跨 workspace 与归档行，打开 Activity 时复用同一 `SessionCatalogStore` entry，并在打开面板或待关注态清除后自动卸载。
2. **对齐查询键（`WebShellSidebar.tsx`）**：
   - 在 `secondaryActiveQueries` 中补传 `...(sessionSortSupported ? { sortBy: sessionSort } : {})`，使其 `getSessionCatalogQueryKey` 与 `WorkspaceSection.sessionsQuery` 完全一致，两路消费者共享同一份 `SessionCatalogStore` 缓存页。
3. **从活跃会话页派生 Pinned 会话（`WebShellSidebar.tsx`）**：
   - 在 `pinnedSessions` 合并逻辑中纳入 `secondaryActiveSessions`（带 `{ requirePinned: true }`），与主 workspace 的 `sessions` 一致。
   - 覆盖判定**按单个 workspace**而非整批：位于 `liveStateWorkspaceCwdSet` 中的 workspace 默认不订阅 `group: 'pinned'`，仅当它自己的已加载活跃页出现分页截断（`nextCursor !== undefined || truncated === true`）时才按需启用（且带 `autoLoad: true`）；live-state 无法覆盖的 workspace 保留自己的置顶页。
   - 归属 cwd 一律取自活跃 **query** 本身，绝不取自平行的 workspace 数组，因此过滤后的 pinned 子集不可能被算到别的 workspace 头上。
   - 当 `primaryWorkspaceSessionLiveStateEnabled` 为真时，对 `primaryPinnedSessions` 应用同样的截断回退门控。
   - 保留旧版无 `live-state` daemon 的原有 `pinned` 订阅行为，100% 兼容既有非 `live-state` 契约与测试。

   真实 daemon 注记：曾采用「全有或全无」的覆盖判定，实测发现只要侧栏同时列出 live-state 无法覆盖的 Live Conversations，就会把**所有** workspace 的去重一并关闭。按 workspace 判定才是让收敛在真实 daemon 上成立的前提。

4. **视觉顺序优先调度与跳过折叠分组（`WebShellSidebar.tsx`、`workspace-session-live-state.ts`）**：
   - 按优先级构造 `liveStateWorkspaceCwds`：当前激活/选中 workspace 优先 → 按 `orderedProjectWorkspaces` 视觉顺序排列的展开 workspace → 折叠 workspace。
   - `liveStateGroupWorkspaceCwds` 仅包含展开状态的 workspace（折叠时不拉 `session-groups`）。在 `useWorkspaceSessionLiveState` 中记录上一次的 `groupTargets`，当单个 workspace 被展开时仅对新增的 cwd 请求刷新，避免误触发全部已展开 workspace 重刷。分组抓取 attempt 只归属于当前覆盖范围，折叠时清除，从而让已剪除分组目录的 workspace 重展时再抓一次，而不是把刷新误判为无工作可做；覆盖移除后才返回的旧响应也不能把分组目录重新写回。
   - 被 `maxAgeMs` 订阅判为过期的页面必须推进自己的目录 revision。早于该订阅开始的 staged read 不能作为新页提交；只有后续真正读回的新页才能清除刷新债务。
   - `useWorkspaceSessionLiveState` 保留基于集合的 `targetsKey` 稳定性（重排或折叠不重启轮询状态机），同时用 ref 持有最新优先顺序，并按该顺序排列每批轮询，使靠前 workspace 的请求先发出。
   - 不额外施加 `reconcile` 并发上限：网络并发仍由目录存储自身的队列与浏览器每域连接上限约束。实测否决了「上限 3」方案——在真实 24-workspace daemon 的默认 capabilities 顺序下，它把排位靠后的 workspace 首条会话拖慢（中位 8.1s，基线 6.7s）；去掉该上限后请求收敛保持不变，同一中位改善到 5.9s。

5. **加载骨架（`WorkspaceSessionsSkeleton.tsx`、`WorkspaceSection.tsx`、`WebShellSidebar.tsx`）**：
   - 当展开的 workspace 满足 `sessionsPage === undefined && !loadError && !pendingSession` 且处于加载中或等待 `live-state` 首次回填时，渲染轻量无障碍骨架组件（`role="status"`、`aria-busy="true"`、`aria-label={t('common.loading')}`、`data-web-shell-workspace-sessions-loading=""`，3 条柔和脉冲占位条，支持 `prefers-reduced-motion: reduce`，无可见文本节点）。

### B. 移动端菜单、触控目标、吸顶标题与搜索快捷键隐藏

1. **移动端 Bottom Sheet（`SessionSortSheet.tsx`、`WorkspaceMenuSheet.tsx`）**：
   - 在 `<SessionSortMenu>` 调用处传入 `touchFriendly={isTouchActions}`（桌面端 `DropdownMenu` 保持原样）。
   - `touchFriendly` 为真时，`SessionSortMenu` 委托渲染基于 `ui/drawer` 的 `SessionSortSheet`（`max-h-[85dvh]`、`pb-[max(1rem,env(safe-area-inset-bottom))]`、`touch-action: pan-y`、内部 `overflow-y-auto overscroll-contain` 与 `data-vaul-no-drag`）。主视图直接提供 `min-h-11` 的 Group by 与 Sort by 单选组、可页内切换的 Workspace 筛选子页以及重置按钮。
   - `touchFriendly` 为真时，`WorkspaceMenu` 委托渲染同规范的 `WorkspaceMenuSheet`，展示 summary 卡片（保留 `data-web-shell-workspace-menu-summary`，路径改为单行 `min-w-0 truncate` 消除 `break-all` 孤字母换行）与全部可滚动的 `min-h-11` `[role="menuitem"]` 操作项，并在触发弹窗操作前安全关闭抽屉。
   - 两个抽屉关闭时显式将键盘焦点归还给自身触发按钮（避免 Vaul 因 `triggerRef` 为空而将焦点落回 `document.body`），触发菜单操作后不抢回新弹窗/输入框焦点，转发 `contentStyle` 与 `onCloseAutoFocus`，并在 `WorkspaceMenuSheet` 程序化恢复焦点时标记抑制 `WorkspaceDetailsTooltip` 的焦点打开，防止关闭抽屉 300ms 后详情浮层自行重开。
   - 两个抽屉同时挂上专属标识（`data-web-shell-session-sort-sheet=""` / `data-web-shell-workspace-menu-sheet=""`）与既有 `data-web-shell-session-action-sheet=""`，零改动 `App.tsx` 即可兼容其 Escape 与 `preventScroll` 守卫。
   - 桌面与移动端 `WorkspaceMenu` 路径统一改为单行 `min-w-0 truncate`（完整路径保留在 `title`）。
2. **触控目标放大（`WebShellSidebar.module.css`、`WorkspaceSection.module.css`、`SessionDetailsTooltip.tsx`）**：
   - 在 `@media (pointer: coarse)` / `.sidebar.mobileOpen` 下：
     - `Workspaces` 工具栏按钮（`.projectsHeaderAction`）与 `No-workspace` / `Recent` 的 `+` 按钮（`.projectsHeaderActions .workspaceHeaderAction`）统一放大至 `40×40px`（`flex: 0 0 40px`）、间距 `4px`；`.projectsHeader` 设为 `height: auto; flex-wrap: wrap` 且 `.projectsHeaderToggle` 设 `flex: 1 0 auto; white-space: nowrap`，使 4 个工具栏按钮在 320px/390px 下优雅换至第二行零重叠零溢出，而单个 `+` 按钮（如 `No-workspace +`）仍保持单行。
     - `.showAllSessions` 保留与真实会话行一致的 30px 逻辑起始缩进，宽度扣除该缩进（`width: calc(100% - 30px); align-self: stretch`），并设 `min-height: 40px`、13px 字体及不含左右内边距的舒适行内留白，触控热区放大但文案轴不偏移。
     - `.sessionTreeToggle` 保留上游标题后的 inline pill，在 `:not([data-ultra-narrow])` 宽带（320px/390px 手机抽屉与粗指针平板）上自身命中盒至少 40×40px，与其它目标共用同一自定义属性，同时保持超窄抽屉（`<=280px`）的 24px 紧凑高度。按上游树对齐后的既有高特异度移动选择器直接给定尺寸，不用伪元素向左覆盖标题。双视口实测点击标题仍打开会话、点击 pill 仍展开/折叠子会话。
     - Workspace 标题行与标题按钮（`.headerRow`、`.header`）统一 `min-height: 44px`，右侧操作按钮 `40×40px`。
     - `SessionDetailsTooltip` 的 sheet 变体（`isSheet`）增加外层样式类 `styles.sessionDetailsSheet`，向 `AutofixPrActionButton` 传入 `compact={!isSheet}`，并将 sheet 内 PR/Issue 链接与行内操作按钮（Autofix / 刷新，排除方形复制按钮）放大至 `min-height: 44px`，保持桌面 hover tooltip 尺寸不变。
3. **长列表 Sticky Workspace Header（`WorkspaceSection.tsx`、`WorkspaceSection.module.css`）**：
   - 为展开状态的 workspace 标题应用 `position: sticky; top: 0; z-index: 2; background: var(--sidebar-background)`：`renderSessions` 为真（非主 workspace）时挂在 `.headerRow`；`renderSessions` 为假（主 workspace，会话体作为兄弟节点渲染在 `[data-sidebar-workspace]` 内）时挂在 `.section`。
   - 已核实标题到 `.body` 滚动容器之间无 `overflow: hidden` 祖先；`.selectionHeader` 位于 `.body` 外部上方，Portal 弹层处于 `z-50+`，不会互相遮挡。
4. **纯触屏隐藏搜索弹窗桌面快捷键栏（`SessionSearchDialog.tsx`、`WebShellSidebar.module.css`）**：
   - 为 `SessionSearchDialog.tsx` 底部快捷键栏增加样式类 `styles.searchDialogKeyboardHints`，并在 `@media (hover: none) and (pointer: coarse)` 下设 `display: none`。

## 设计决策与理由

- **集合稳定性与优先级分离**：若直接把有序数组串进 `targetsKey`，每次用户重排或折叠都会销毁重建 `WorkspacePollState` 并清空 `acceptedVersion`，反向诱发全量重刷。用集合作为 `targetsKey`、用 ref 保存最新优先级顺序兼顾两者。
- **按分页截断回退 `group: 'pinned'`**：现代 daemon 上 `view: 'organized', group: 'all'`（`pageSize: 1000`）已包含全部置顶会话；仅当单页返回 `nextCursor || truncated` 时才按需补拉 `group: 'pinned'`，常态零冗余且大 workspace 不丢置顶。
- **复用既有 `App.tsx` 弹层守卫标记**：通过 `data-web-shell-session-action-sheet=""` + 专属标记同时接入 Escape 和 iOS `touchmove` 白名单，免改 `App.tsx`，与 PR 1 零冲突。

## 约束与风险

- **TS 行数棘轮**：`WebShellSidebar.tsx` 必须保持当前 12,088 行棘轮上限内，通过抽取新组件和 helper 降低侧栏接线，而不是抬高阈值。兼容目录独立放在自身 hook 中，通过现有 Activity controller 接入。
- **非 `live-state` 旧测试契约**：部分既有单测在不开启 `workspace_session_live_state` 时仅 mock 了 `group: 'pinned'` 响应；对 `liveStateEnabled === false` 保留原逻辑可避免回归。
- **Linux Playwright WebKit 与真机 iOS Safari 的边界差异**：容器内 Linux WebKit 可实跑 iPhone 13/SE 视口、`pointer: coarse`、`hover: none` 与 vaul 抽屉，但 `maxTouchPoints` 为 `0`、`-webkit-touch-callout` 为 `false`，且无真机硬件安全区；所有视觉验证报告需如实披露该边界。

## 验证计划与验收标准

1. **单元测试**：补齐/更新 vitest 用例，覆盖 `use-activity-catalog` 关闭零请求与打开即拉、`WebShellSidebar` query key 对齐 / pinned 派生 / 截断回退 / 优先排序 / 折叠跳过分组、`WorkspaceSection` 骨架占位与无障碍属性、`SessionSortSheet` 与 `WorkspaceMenuSheet` 移动端抽屉与单行路径截断、触控目标 CSS / sticky header / 触屏隐藏快捷键栏。
2. **24-Workspace 性能 A/B 实测**：在贴近真实的 24-workspace 夹具中对比当前 `origin/main` 基线臂与本分支，多轮取中位数，输出首屏总请求数、单 workspace `/sessions` 重复查询数、响应总字节数与第 5 个 workspace（`qwen-code`）首次会话渲染耗时，并明确注明本地回环测量口径限制。
3. **双引擎视觉取证（Chromium + WebKit）**：在 iPhone 13（390×844）与 iPhone SE（320×568）视口采集 Before/After 截图，覆盖加载骨架、`SessionSortSheet`、`WorkspaceMenuSheet`（无孤字母断行且项完整）、放大触控目标、Sticky Workspace Header 与无快捷键栏的 `SessionSearchDialog`。
4. **仓库门禁**：`npm run build`、`npm run typecheck`、ESLint/Prettier、受影响的 `packages/web-shell` vitest 套件以及 `ts-file-size-ratchet` 全部通过。
