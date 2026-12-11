# Web Shell 移动端侧栏列表可读性与 iOS 缺陷修复

[English](web-shell-mobile-sidebar-readability.md) | [简体中文](web-shell-mobile-sidebar-readability.zh-CN.md)

**状态：** 已实现并验证（2026-12-11）

## 问题背景

基于 iPhone 13（`390px`）与 iPhone SE（`320px`）的真实设备与 WebKit 实测，
Web Shell 移动端侧栏抽屉存在 8 项影响可读性、视觉对齐与 iOS 触摸交互的具体缺陷：

1. **标题被压扁/硬切、运行态双指示器重复占用宽度、窄侧栏判据失效。**
   移动端抽屉宽 `85vw`（iPhone 13 为 `331.5px`，iPhone SE 为 `272px`），扣除左侧
   `56px` 导航 Rail 与 `24px` 主列内边距后，单行净宽仅 `250.5px`（iPhone 13）或
   `195px`（iPhone SE）。多 PR 徽章（`103–144px`）、右侧 spinner（`~32px`）与
   `⋮` 按钮（`36px`）把多 PR 会话标题挤至 `10.6px`（`"Fi"`，iPhone 13）乃至
   `0px` 并产生 `45px` 横向溢出（iPhone SE）。`isNarrowSidebar` 按整个视口/容器宽
   `<= 280` 判定而非按实际主列净宽，导致 `[data-narrow]` 在所有 iPhone 上从未激活。
   `.sessionText` 因桌面悬停跑马灯关闭了 `text-overflow: ellipsis`，iOS 无 hover
   测量导致溢出行硬切半字。运行中会话同时在左右渲染脉冲绿点与右侧 spinner。
2. **点击侧栏 PR 徽章误触外跳慢速 GitHub。**
   `SessionPrBadge` 在侧栏行内渲染 `<a href target="_blank">`，手机触摸极易误触
   新开标签页跳转缓慢的移动端 GitHub，离开 Web Shell 内的 daemon 决策视图。
3. **打开侧栏时 `Home` Tooltip 卡死遮挡顶部 `"Qwen Code"` 标题。**
   导航 Rail `<nav onFocusCapture>` 未判断 `mobileOpen`、`isTouchActions` 或
   `:focus-visible`，抽屉打开焦点落到 `Home` 即弹出黑色 tooltip 遮住 Logo 与标题。
4. **多选模式（Select sessions）复选圆圈与标题首字重叠。**
   移动端 `.sessionRow` 规则将左内边距覆盖为 `16px` 且未排除 `.selectionRow`，而
   `.selectionCircle` 位于 `4..22px`，造成 `-6px` 重叠压住首字。
5. **运行行与非运行行 `⋮`（More actions）按钮上下错位 `10px`。**
   桌面端 `.sessionMetaSlot:not(:has(.sessionLoading, ...))` 为绝对定位悬停对齐设置
   了 `padding-inline-end: 10px`，移动端改为静态定位后未清零，导致空闲普通行 `⋮`
   左移 `10px`。
6. **桌面 `SessionDetailsTooltip` 在窄屏弹出挤进右侧 `58px` 遮罩缝隙。**
   `SidebarHoverSuppressionContext` 未纳入 `mobileOpen` / `useActionSheet`，外接
   指针或合成 mouse 事件仍会在右侧窄缝弹出畸形单字宽竖条。
7. **`SessionActionSheet` PR 决策卡片重复渲染 `primaryItem` 文案。**
   `variant="sheet"` 时 `SessionDetailsTooltip` 先将 `primaryItem` 放进强调横幅，
   紧接着又将未过滤的 `described` 传给 `<PrAttentionDetailList />`，导致
   `"3 unresolved review threads"` 等主信号重复出现并拉高卡片挤出操作按钮。
8. **真机 iOS 抽屉下二级下拉子菜单（`dropdown-menu-sub-content`）触摸滚动被锁死。**
   `App.tsx` 的抽屉 `preventScroll` 与 Escape 白名单只含
   `[data-slot="dropdown-menu-content"]`，遗漏
   `[data-slot="dropdown-menu-sub-content"]`，导致 `Display options -> Workspace`
   等二级菜单在 iOS 上无法滑动滚动。

## 目标与范围边界

### 目标

- 在 `320px` 与 `390px` 视口下恢复清晰可读的会话标题、原生 `text-overflow: ellipsis`
  省略号与零横向溢出，同时保持桌面非触屏布局与行为完全不变。
- 移动端/触屏点击侧栏 PR 徽章直接打开 `SessionActionSheet`，卡片内与桌面端保留外链。
- 根除 `Home` tooltip 卡死、多选圆圈重叠、`⋮` 错位 `10px`、窄缝桌面 tooltip、
  ActionSheet 重复信号与 iOS 二级菜单锁死滚动问题。
- 严格遵守 TypeScript 文件行数棘轮（`scripts/tests/ts-file-size-ratchet.test.js`），
  保持 `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx` 与
  `packages/web-shell/client/App.tsx` 净行数变化 `<= 0`。

### 非目标（保持与并行 PR 正交）

- 多 Workspace 请求去重、加载骨架、`Display options` / `WorkspaceMenu` 改 Bottom
  Sheet、工具栏/`Show more`/子会话箭头触控目标放大、sticky header、搜索框隐藏底部
  快捷键（由并行 PR 2 负责）。
- 除新增可选点击激活回调外，不对 `SessionPrBadge` 内部 tooltip 推导做大改，尽量减少
  与在途 PR `#19922` 的重叠。

## 方案设计

### 1. 移动端/触屏两行会话行布局、省略号、单一运行指示器与主列宽窄判据

- 抽离纯函数模块
  `packages/web-shell/client/components/sidebar/mobile-sidebar-layout.ts`：
  - `computeEffectiveSidebarColumnWidth()` 忠实镜像样式表自身的抽屉约束
    `clamp(min(--web-shell-sidebar-min-width, 100%), container * 0.85,
--web-shell-sidebar-max-width)`——`0.85` 取自 `@media (pointer: coarse)`
    覆盖档，也正是 `data-narrow` 唯一消费者所在的媒体块。调用方传入已解析的两个
    自定义属性（`SIDEBAR_MIN_WIDTH` 加导航栏宽，以及 `getSidebarMaxWidth()`），
    因此 helper 不为抽屉边界引入第二套真值源；随后在启用 `railLayout` 时减去
    `SIDEBAR_RAIL_WIDTH`（`56px`），并扣除主列水平内边距（每侧 `12px`，共 `24px`）。
  - 当有效主列净宽 `<= 280px` 时激活 `isNarrowSidebar`：iPhone SE `320px`（抽屉被
    下限抬到 `276px`，主列 `196px`）与 iPhone 13 `390px`（抽屉 `331.5px`，主列
    `251.5px`）命中，而 `430px` 手机为 `285.5px` 保持宽列，桌面主列同样不受影响。
  - 保留独立的 `isUltraNarrowHost`（宿主宽度 `<= 280px`，对应 `data-ultra-narrow`）
    以兼容既有的 `200–280px` 极窄嵌入式宿主 `26px` 按钮契约，同时在 `320px+` 手机
    抽屉中保持 `36px × 36px` 舒适触控目标。
- 抽离行次要元信息渲染组件
  `packages/web-shell/client/components/sidebar/SessionRowMeta.tsx`（同步降低
  `WebShellSidebar.tsx` 行数）：
  - `!useActionSheet`（桌面非触屏）保持原有单行 DOM 结构一字不变。
  - `useActionSheet`（移动端抽屉或粗指针触屏）采用两行结构：
    - **第 1 行**：仅含左侧状态点/树箭头、占满剩余宽度的 `.sessionText`
      （`flex: 1 1 0%; min-width: 0`，对 `.sessionText` 与 `.sessionTextInner`
      启用原生 `text-overflow: ellipsis` 并禁用跑马灯动画与 mask），以及右侧
      `.sessionMetaSlot`（仅放 `⋮` 按钮）。
    - **第 2 行**（`.sessionSecondaryMeta`，仅存在次要元信息时渲染）：`flex: 1 0 100%`，
      左缘与标题起点对齐，承载 PR 徽章、worktree 徽章（`session.worktree`）、Goal、
      定时任务标记、待处理（Approval/Question）与 Continue 标记。无次要元信息的普通
      会话保持紧凑单行。
    - **单一运行指示器**：当左侧 `.sessionStatusSlot` 已显示运行/活跃/后台点（或
      `liveStarting` 旋转图标）时，省略右侧重复 `.sessionLoading`，并将无障碍
      `role="img" aria-label` 承载于左侧状态点；仅当左侧被 `completedUnread` 占用时
      保留 `.sessionLoading`。
    - 两行模式下将 `.sessionStatusSlot` 与 `.sessionTreeToggle` 锚定到第 1 行垂直
      中心，避免图标漂浮在两行之间。

### 2. 移动端点击侧栏 PR 徽章打开 `SessionActionSheet`

- 为 `SessionPrBadge` 增加可选属性 `onActivate?: (triggerEl: HTMLElement) => void`。
- 传入 `onActivate` 时渲染
  `<button type="button" aria-haspopup="dialog" data-web-shell-pr-badge="">`
  替代 `<a href target="_blank">`，杜绝误跳外链及 iOS Safari 链接预览劫持；点击时
  阻止冒泡并调用 `onActivate(event.currentTarget)`。
- 在 `WebShellSidebar.tsx` 中，当 `useActionSheet && touchActionSheetAvailable` 时传入
  `onActivate={openRowActionSheet}`；桌面端不传该属性，保留原有外链行为。

### 3. 移动/触屏禁用 Rail `navigationHint` 且桌面限定 `:focus-visible`

- 在 `mobile-sidebar-layout.ts` 抽离 `shouldShowRailNavigationHint()`。
- 当 `mobileOpen || isTouchActions` 时完全禁用 `navigationHint`（在 `useLayoutEffect`
  清零并在 `Popover` `open` 上兜底）。
- 桌面 `onFocusCapture` 仅在按钮匹配 `:focus-visible` 时显示提示（对不支持该伪类的测试
  环境做好降级保护）。

### 4. 修复多选模式复选圆圈与标题重叠

- 在移动/触屏 `.sessionRow` 左内边距覆盖规则中排除 `:not(.selectionRow)`，并显式确保
  `.sessionRow.selectionRow` 保持 `padding-inline-start: 32px`（圆圈右缘在 `22px`，
  留出 `10px` 清晰间距，零重叠）；同时在移动/触屏下为多选行标题启用省略号。

### 5. 修复运行行与非运行行 `⋮` 按钮 `10px` 错位

- 在 `.sidebar.mobileOpen` 与 `@media (hover: none) and (pointer: coarse)` 下显式将
  `.sessionRow:not(.archivedRow) .sessionMetaSlot` 的 `padding-inline-end` 设为 `0`
  （特异性高于桌面 `:not(:has(...))` 规则），使所有行 `⋮` 严格右对齐。

### 6. 移动端/触屏侧栏抑制桌面悬停 Tooltip

- 在 `WebShellSidebar.tsx` 提供给 `SidebarHoverSuppressionContext.Provider` 的
  `sidebarHoverSuppressed` 中纳入 `Boolean(mobileOpen) || useActionSheet`，同步抑制
  `SessionDetailsTooltip`、`WorkspaceDetailsTooltip` 与 `SessionPrBadge` 悬停弹层。

### 7. 去重 `SessionActionSheet` PR 卡片 `primaryItem` 并收紧间距

- 在 `SessionDetailsTooltip.tsx` 的 `isSheet && primaryItem` 分支，将过滤掉
  `primaryItem` 后的 `{ ...described, items: described.items.filter((item) => item !== primaryItem) }`
  传给 `<PrAttentionDetailList />`。`PrAttentionDetailList` 在 `items` 与 `metaLines`
  均空时不渲染容器，仅剩 `metaLines` 时只渲染元信息行。
- 适当收紧 `isSheet` 详情卡片内边距与间距（`gap-1.5 px-2.5 py-2`）及 sheet 头部下边距
  （`pb-1.5`），同时保持 `Refresh` 与 `Merged / closed PRs` 折叠按钮 `>= 44px` 触控高度。

### 8. 补齐 `dropdown-menu-sub-content` 触摸滚动与 Escape 白名单

- 抽离共享抽屉浮层选择器常量至
  `packages/web-shell/client/components/sidebar/sidebar-drawer-overlays.ts`（同步减少
  `App.tsx` 行数），在展开子菜单检测、Escape 目标白名单与 `preventScroll` `touchmove`
  白名单中补入 `[data-slot="dropdown-menu-sub-content"]`。
- 同步在 `WebShellSidebar.tsx` 的嵌套浮层指针判定中补入
  `[data-slot="dropdown-menu-sub-content"]`。

## 约束与风险

- **文件行数棘轮**：`WebShellSidebar.tsx`（`12122 / 12124` 上限）与 `App.tsx`
  （`31377 / 31414` 上限）不得净增行；通过抽离 `mobile-sidebar-layout.ts`、
  `SessionRowMeta.tsx`、`SelectableSessionRow.tsx` 与
  `sidebar-drawer-overlays.ts`，`App.tsx` 净变化 `+0` 行，
  `WebShellSidebar.tsx` 净减 `4` 行（`12118` vs `12122`）。
- **既有测试契约更新**：部分旧移动端 E2E 钉住了旧桌面移植行为（如移动端 PR 徽章为
  `a[data-web-shell-pr-badge]`、`[data-web-shell-pr-attention-details]` 内重复渲染
  `primaryItem`、移动端运行行同时出现左右双指示器）。需同步更新为新契约断言，同时保留
  防重叠、焦点恢复与命中校验不变量。
- **Linux Playwright WebKit 与真机 iOS Safari 边界差异**：Linux Playwright WebKit
  （`devices['iPhone 13']`）下实测 `maxTouchPoints: 0` 且
  `CSS.supports('-webkit-touch-callout', 'none') === false`。布局、省略号、触控目标
  尺寸、ActionSheet 行为与 WebKit 渲染可直接实测验证，而依赖 `-webkit-touch-callout`
  或真机 Safari 惯性滚动的细节存在模拟边界，需在验证报告中如实披露。

## 验证计划与验收口径

1. **Vitest 单元测试**：
   - `mobile-sidebar-layout.test.ts`：覆盖 `320px`/`390px`/`430px`/`260px`/`280px`/
     `1280px` 在不同 `railLayout`/`mobileOpen` 下的主列宽度计算与 `shouldShowRailNavigationHint()`。
   - `SessionPrBadge.test.tsx`：`onActivate` 渲染 `<button>`、阻止冒泡、传回触发节点、
     不触发外链；未传 `onActivate` 保持 `<a href>`。
   - `SessionDetailsTooltip.test.tsx`：`variant="sheet"` 去重 `primaryItem`（含其余信号、
     仅剩 `metaLines`、全空三种情况）；`variant="tooltip"` 保持不变。
   - `WebShellSidebar.touch-actions.test.tsx` 与 `WebShellSidebar.css.test.ts`：覆盖
     `390px`/`320px` 窄侧栏判定、单一运行指示器、点击 PR 徽章打开 `SessionActionSheet`、
     移动/触屏及非 `:focus-visible` 焦点抑制 `navigationHint`、移动/触屏抑制桌面
     `SessionDetailsTooltip`、省略号/多选间距/`padding-inline-end: 0` CSS 规则。
   - `AppRuntimeAndPanels.test.tsx`：覆盖 `[data-slot="dropdown-menu-sub-content"]`
     允许 `touchmove` 滚动且 `Escape` 不关闭侧栏抽屉。
2. **移动端 E2E 与双引擎 Before/After 截图取证**：
   - 在宿主机 `mobile-chromium` 与 Docker `mobile-webkit` 实跑 `390×844`（iPhone 13）
     与 `320×568`（iPhone SE）。
   - 验收：`0px` 横向溢出、标题宽度充足且 `text-overflow: ellipsis`、`maxMoreSpread <= 0.5px`、
     多选圆圈与标题间距 `>= 8px`、无 `Home` tooltip 遮挡、点击 PR 徽章打开
     `SessionActionSheet`、`primaryItem` 仅出现 1 次。
3. **仓库门禁**：
   - `npm run build`、`npm run typecheck`、ESLint、Prettier、相关 Vitest 套件，以及
     `ts-file-size-ratchet` 门禁测试全部通过。

## 实测验证结果（2026-12-11）

基于同一套 mock daemon 语料在宿主机 Chromium（`Pixel 7` 移动模拟）与 Docker
WebKit（`qwen-pr19862-webkit:f6db90d`，`iPhone 13` 模拟）实测对比：

| 指标                                        | 修复前（Chromium / WebKit）    | 修复后（Chromium / WebKit） |
| ------------------------------------------- | ------------------------------ | --------------------------- |
| iPhone 13（`390px`）多 PR 运行行标题宽度    | `21.9px` / `10.6px`            | `192.5px` / `192.5px`       |
| iPhone SE（`320px`）多 PR 运行行标题宽度    | `0px` / `0px`                  | `137px` / `137px`           |
| iPhone SE（`320px`）多 PR 行横向溢出        | `34px` / `45px`                | `0px` / `0px`               |
| iPhone 13（`390px`）`More actions` 右缘极差 | `10px` / `10px`                | `0px` / `0px`               |
| iPhone SE（`320px`）`More actions` 右缘极差 | `43.6px` / `54.9px`            | `0px` / `0px`               |
| 移动抽屉聚焦 `Home` 时残留 Tooltip          | `"Home: Waiting for approval"` | `null`                      |
| 多选模式复选圆圈与标题间距（`390px`）       | `-6px`（重叠）                 | `+10px`                     |
| 侧栏 PR 徽章元素 / 点击直接打开 ActionSheet | `<a>` / `false`                | `<button>` / `true`         |
| ActionSheet PR 卡片高度 / 列表重复主信号数  | `359px` / `1` 条重复           | `314px` / `0` 条重复        |

## 第 3 轮 —— 分支字形平价修正（2026-12-11）

对最初抽离做无方向平价复核时发现：两行布局分支（`SessionRowMeta`）在触屏下
**完全丢弃了 `.sessionGitIcon`**，而 base 对无其他元信息的行无论指针类型都会显示它。
这超出了文档「窄抽屉隐藏尾部 git 装饰」的初衷。现把回退表达式与桌面分支共享
（`loadingSpinner ?? branchIconNode`），使仅有分支的普通会话在触屏抽屉中同样保留字形；
运行/待处理/继续执行行仍按桌面同一条件让位于各自承载指示器。修正流程为先复现
（430px 触屏普通行无字形）、再修复、再仅撤销该回退做变异验证
（`mobile-branch-glyph-revert: KILLED`，源码逐字节还原）。同轮还补齐徽章打开
ActionSheet 的焦点断言：由 PR 徽章打开的 sheet 在 Escape 关闭后焦点回到该徽章，
与 `More actions` 触发器契约一致。

本 head 验证：16 个套件共 639 条单测通过（含新增普通分支字形用例）、
Chromium 可读性 spec 3/3、单文件改动后 `git status` 干净。
