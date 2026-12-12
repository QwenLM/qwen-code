# Web Shell 移动端侧栏列表可读性与 iOS 缺陷修复

[English](web-shell-mobile-sidebar-readability.md) | [简体中文](web-shell-mobile-sidebar-readability.zh-CN.md)

**状态：** 已实现并验证（2026-12-12）

## 问题背景

基于 iPhone 13（`390px`）与 iPhone SE（`320px`）的真实设备与 WebKit 实测，
Web Shell 移动端侧栏抽屉存在 8 项影响可读性、视觉对齐与 iOS 触摸交互的具体缺陷：

1. **标题被压扁/硬切、运行态双指示器重复占用宽度、窄侧栏判据失效。**
   移动端抽屉宽 `85vw`（iPhone 13 为 `331.5px`；iPhone SE 的 `272px` 被下限抬到
   `276px`），扣除左侧 `56px` 导航 Rail 与 `24px` 主列内边距后，单行净宽仅
   `251.5px`（iPhone 13）或 `196px`（iPhone SE）。多 PR 徽章（`103–144px`）、右侧 spinner（`~32px`）与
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
5. **运行行与非运行行 `⋮`（More actions）按钮 inline-end 方向错位 `10px`。**
   桌面端 `.sessionMetaSlot:not(:has(.sessionLoading, ...))` 为绝对定位悬停对齐设置
   了 `padding-inline-end: 10px`，移动端改为静态定位后未清零，导致空闲普通行 `⋮`
   向起始边方向偏移 `10px`，各行按钮右缘不再对齐成一列。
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
- **归档会话行保留外部 PR 链接。** 归档列表自带行内导出/恢复/删除控件，且没有
  `SessionActionSheet` 模型——sheet 的操作项只为活动、recent 与 standalone 会话构建。
  为归档行接入 sheet 需要在这 8 项缺陷之外的界面上新增一条操作分支，因此该处点击徽章
  仍会打开 GitHub。只有活动会话行把点击路由进 sheet。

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
    `SIDEBAR_RAIL_WIDTH`（`56px`），并在**两种布局**下都扣除主列水平内边距
    （每侧 `12px`，共 `24px`）：普通布局由 `.sidebar` 自身承担，`railLayout` 把
    aside 内边距清零后移到 `.homeColumn` 上。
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
- button 分支保留 anchor 的「在新标签页打开」手势：中键（`auxclick` 且
  `button === 1`）与任何修饰键点击（Cmd/Ctrl/Shift/Alt）经桌面 shell opener 打开 PR，
  在打包 shell 之外回退到 `window.open(url, '_blank', 'noopener,noreferrer')`；
  普通点击打开 sheet。
- 在 `WebShellSidebar.tsx` 中，仅当
  `useActionSheet && touchActionSheetAvailable && sessionActionItems.has('details')`
  时传入 `onActivate={openRowActionSheet}`。sheet 的 PR 卡片在 `showDetails` 下才渲染，
  因此把 `sessionActions.items` 收窄为如 `['pin', 'archive']` 的宿主必须保留外部 anchor，
  而不是得到一个打开后无法触达 PR 的死按钮；桌面端不传该属性，保留原有外链行为。

### 3. 移动/触屏禁用 Rail `navigationHint` 且桌面限定 `:focus-visible`

- 在 `mobile-sidebar-layout.ts` 抽离 `shouldShowRailNavigationHint()`，作为该判定的
  唯一所有者。指针能力刻意**不作为**输入：粗指针宿主在 rail 停靠时仍有鼠标与键盘用户，
  而 `pointerType !== 'touch'` 与 `:focus-visible` 已把他们与触摸点按区分开。只有抽屉
  打开才彻底抑制提示。
- 因此 `railHintDisabled` 为 `Boolean(mobileOpen)`，用于清除残留状态与门控 `Popover`
  展示面；事件处理器改为委托 helper，不再重复同一谓词——包括指针类型判定，
  因此 pen 悬停由 helper 的 `pointerType !== 'touch'` 分支决定，而不是被调用方过滤掉。
- `onFocusCapture` 仅在按钮匹配 `:focus-visible` 时显示提示（对不支持该伪类的测试环境
  做好降级保护）。**实测边界：** 真实 daemon 上，**Chromium** 在两种指针类型下都不会因
  键盘聚焦显示 rail 标签；**WebKit 则会渲染**（最新一次真实跑 `keyboardTooltip: 1`），
  故该缺口是引擎相关而非普遍。更早一次 WebKit 也记为 0，两个方向都不宜当作保证。在真实 daemon 上的三臂探针（coarse 键盘、coarse 指针、fine-pointer 桌面
  键盘）显示：谓词判定为 `true` 且事件时刻 `:focus-visible` 已匹配，但弹层始终不渲染
  ——这是与本次改动无关的既有限制。本次改动可证明恢复的是 coarse 停靠宿主上的**指针**
  路径：鼠标悬停 rail 按钮重新显示标签，Chromium 与 WebKit 双引擎均实测通过。谓词本身由
  单测见证；键盘渲染缺口如实记录，不宣称已修复。

### 4. 修复多选模式复选圆圈与标题重叠

- 在移动/触屏 `.sessionRow` 左内边距覆盖规则中排除 `:not(.selectionRow)`，并显式确保
  `.sessionRow.selectionRow` 保持 `padding-inline-start: 32px`（圆圈右缘在 `22px`，
  留出 `10px` 清晰间距，零重叠）；同时在移动/触屏下为多选行标题启用省略号。

### 5. 修复运行行与非运行行 `⋮` 按钮 `10px` 错位

- 显式将 `.sessionRow:not(.archivedRow) .sessionMetaSlot` 的 `padding-inline-end`
  设为 `0`（特异性高于桌面 `:not(:has(...))` 规则），使所有行 `⋮` 严格右对齐。
- 触屏布局常量现在只存在于**一套**根级规则中，以 `.sidebar[data-action-sheet]` 为条件；
  该属性由组件按 `useActionSheet` 设置，而它恰好等于 `mobileOpen || (pointer: coarse)`。
  此前同一批声明在 `@media (pointer: coarse)` 块与 `.sidebar.mobileOpen` 块中各存一份，
  后者按特异性胜出，导致改 coarse 副本在该块本应服务的设备上完全不生效。coarse 媒体块
  现在只保留真正与 coarse 相关的部分（`0.85` 抽屉约束、in-flow 操作层、`data-narrow`
  字形隐藏与树缩进，以及 workspace/group 头部控件）。

### 6. 移动端/触屏侧栏抑制桌面悬停 Tooltip

- 在 `WebShellSidebar.tsx` 提供给 `SidebarHoverSuppressionContext.Provider` 的
  `sidebarHoverSuppressed` 中纳入 `Boolean(mobileOpen)`，与真实打开的竞争层（会话菜单、
  分组菜单、action sheet）并列，在抽屉遮挡屏幕期间抑制 `SessionDetailsTooltip`、
  `WorkspaceDetailsTooltip` 与 `SessionPrBadge` 悬停弹层。
- 指针能力本身**不得**抑制它们：iPad 配触控板或 Surface 平板模式下，整个会话的主指针都是
  coarse，而 `WorkspaceDetailsTooltip` 没有 action sheet 等价物，按 `useActionSheet`
  抑制会让其仅存在于弹层中的内容对鼠标与键盘用户彻底不可达。各 tooltip 自身已在
  `pointerType === 'touch'` 时早退，那才是按输入模态区分的门。
- `WorkspaceDetailsTooltip` **只抑制 hover**。它的弹层承载无 action-sheet 等价物的操作
  （打开目录、终端、会话分类），而抽屉打开是桌面键盘用户缩小窗口也会进入的布局状态，
  因此其焦点路径无视该标志照常开启，且焦点开启的弹层不会被该标志拆除。
- `.sessionAttention` / `.sessionContinuation` 的行悬停隐藏规则限定为 `.sessionMetaSlot`
  后代。两行布局下这两个药丸位于 `.sessionSecondaryMeta` 兄弟节点，抽屉的 `opacity: 1`
  保护无法覆盖到那里；不限定的后代隐藏会在桌面窄窗打开抽屉时抹掉唯一的
  「需要继续 / 等待审批」提示。

### 7. 去重 `SessionActionSheet` PR 卡片 `primaryItem` 并收紧间距

- 在 `SessionDetailsTooltip.tsx` 的 `isSheet && primaryItem` 分支，将
  `{ ...described, items: described.items.filter((item) => item.kind !== primaryItem.kind),
ariaLabels: described.ariaLabels.filter((label) => label !== primaryItem.label) }`
  传给 `<PrAttentionDetailList />`，并用同一个已过滤对象拼 PR 链接的 sr-only 后缀。
  只过滤可见条目会让被提升的主信号在相邻链接里被再播报一次，读屏用户仍会听到两遍。
  `PrAttentionDetailList` 在 `items` 与 `metaLines` 均空时不渲染容器，仅剩 `metaLines`
  时只渲染元信息行。popover 变体原样透传 `described`，桌面输出完全不变。
- 适当收紧 `isSheet` 详情卡片内边距与间距（`gap-1.5 px-2.5 py-2`）及 sheet 头部下边距
  （`pb-1.5`），同时保持 `Refresh` 与 `Merged / closed PRs` 折叠按钮 `>= 44px` 触控高度。

### 8. 补齐 `dropdown-menu-sub-content` 触摸滚动与 Escape 白名单

- 抽离共享抽屉浮层选择器常量至
  `packages/web-shell/client/components/sidebar/sidebar-drawer-overlays.ts`（同步减少
  `App.tsx` 行数），在展开子菜单检测、Escape 目标白名单与 `preventScroll` `touchmove`
  白名单中补入 `[data-slot="dropdown-menu-sub-content"]`。
- 同步在 `WebShellSidebar.tsx` 的嵌套浮层指针判定中补入
  `[data-slot="dropdown-menu-sub-content"]`。
- Escape 守卫的展开浮层查找还会查询 `[data-web-shell-shadow-host="portals"]` 的
  shadow root。在 `shadowDom: { portals: true }` 下浮层挂进该 shadow root，而侧栏仍在
  light DOM，`document.querySelector` 与 `sidebarRoot instanceof ShadowRoot` 兜底都看不到
  它们。默认嵌入方式没有该宿主，已由 document 查询覆盖。

## 约束与风险

- **文件行数棘轮**：按本 head 相对 `origin/main` 实测，`WebShellSidebar.tsx` 为
  `12118` 行、上限 `12124`（相对 main 的 `12118` 净变化 `0`，余量 `6` 行）；
  `App.tsx` 为 `31196` 行、上限 `31354`（相对 main 的 `31238` 净减 `42` 行）。
  抽离 `mobile-sidebar-layout.ts`、`SessionRowMeta.tsx`、`SelectableSessionRow.tsx` 与
  `sidebar-drawer-overlays.ts` 正是新增行为的行数来源，使两个文件都不净增。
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
   - `SessionPrBadge.activation.test.tsx`：`onActivate` 渲染 `<button>`、阻止冒泡、传回
     触发节点、不触发外链；未传 `onActivate` 保持 `<a href>` 且确实调用 shell opener。
     中键与各修饰键点击在新标签页打开 PR（先 shell opener，再 `window.open` 回退）；
     普通点击打开 sheet。
   - `SessionDetailsTooltip.sheet-dedup.test.tsx`：`variant="sheet"` 从
     `<PrAttentionDetailList />` 与 PR 链接 sr-only 后缀中同时去重 `primaryItem`
     （含其余信号、仅剩 `metaLines`、全空三种情况）；`variant="popover"` 两处都保留全部信号。
   - `WebShellSidebar.touch-actions.test.tsx` 与 `WebShellSidebar.css.test.ts`：覆盖
     `390px`/`320px` 窄侧栏判定、单一运行指示器（含 unread 行恢复活跃工作）、点击 PR 徽章
     打开 `SessionActionSheet`、收窄 `sessionActions.items` 时保留 anchor、抽屉内抑制
     `navigationHint` 但粗指针停靠宿主上鼠标与键盘仍可用、非 `:focus-visible` 焦点、
     抽屉内抑制桌面 `SessionDetailsTooltip`、省略号/多选间距/`padding-inline-end: 0`
     CSS 规则，以及 attention/continuation 悬停隐藏的 meta-slot 限定。
   - `WebShellSidebar.rtl.css.test.ts`：抽屉、极窄与窄树规则的逻辑属性取值，外加一次
     全量扫描断言整套触屏布局不含任何物理方向属性。
   - `AppRuntimeAndPanels.drawer-overlays.test.tsx`：覆盖
     `[data-slot="dropdown-menu-sub-content"]` 允许 `touchmove` 滚动且 `Escape` 不关闭
     侧栏抽屉，包含真实 Radix 子菜单与 portal 进 shadow root 两种形态。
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

该轮 head 验证：16 个套件共 639 条单测通过（含新增普通分支字形用例）、
Chromium 可读性 spec 3/3、单文件改动后 `git status` 干净。

该平价的适用范围：它恢复的是**非窄**触屏行的字形。
`.sidebar.mobileOpen[data-narrow] .sessionGitIcon { display: none }` 仍在 coarse 块内生效，
因此 `390px` 与 `320px` 抽屉是刻意隐藏该装饰以把宽度让给标题；`430px` 抽屉才是显示字形的宽列
情形。见证之所以渲染在 `430px` 正因为此——jsdom 无法求值媒体查询与 `data-narrow` 层叠，
窄列隐藏改由样式表断言钉住。

## 第 6 轮 —— 评审闭环（2026-12-12）

本轮闭合 12 条评审发现，其中两条是已交付 diff 中的正确性缺陷：

- **R2-1（Critical）。** 两行布局把 attention/continuation 药丸移进
  `.sessionSecondaryMeta`，但 fine-pointer 的行悬停隐藏仍是不限定的后代选择器，
  于是在窄窗桌面抽屉里悬停非运行行会抹掉它唯一的状态提示。两条隐藏选择器现在都要求
  `.sessionMetaSlot` 祖先。`.sessionGitIcon` 与 `.sessionLoading` 已核查不受影响：
  两种布局下它们都渲染在 meta slot 内。
- **R2-2（Critical）。** 只要 sheet 存在就传入 `onActivate`，而不是以「sheet 能展示 PR
  详情」为条件，使收窄 `sessionActions.items` 的宿主得到一个死按钮。该条件现在同时要求
  `sessionActionItems.has('details')`。

其余十条为行为回归、去重与测试/文档漂移：悬停抑制与 rail 提示不再按指针能力判定
（R2-5、R2-10）；button 徽章保留中键/修饰键点击（R2-7）；列宽模型在两种布局都扣内边距，
闭合 `330–357px` 的误判带（R2-8）；sheet 去重同时过滤 `ariaLabels`（R2-11）；Escape 守卫
能看到 shadow portal 的子菜单（R2-12）；14 对精确重复规则合并为一套 `[data-action-sheet]`
规则（R2-9）；11 处弱断言收紧（R2-4）；双语文档的设计与验证陈述订正（R2-3）。归档行保留
外部 anchor，现已作为显式范围边界记录（R2-6）。

有两处断言加强被证明是结构上不可能而非单纯缺失，处理方式是迁移见证而不是放宽检查：

- 徽章的双击排除在触屏行上无法被见证：`isTouchActions` 完全禁用双击重命名，而徽章只有在
  `useActionSheet`（等于 `isTouchActions`）为真时才变成 button。移动端 spec 改为钉住它能钉的
  ——该手势打开 sheet 且不发生会话跳转——排除本身仍由
  `WebShellSidebar.session-pinning.test.tsx` 在 fine-pointer anchor 分支上见证，
  那里带有正对照（标题双击确实进入重命名）。
- 分支字形平价见证必须渲染在 `430px`；见第 3 轮小节中的范围说明。

`[data-action-sheet]` 统一与它替换的并集精确等价：`useActionSheet` 为
`mobileOpen || matchesTouchMedia`，而 `matchesTouchMedia` 是
`(pointer: coarse) || ((hover: none) and (pointer: coarse))`，后者是前者的子集。
对样式表的结构对账确认被删除的规则只有那 14 条 coarse 副本
（规则 `459 → 445`，声明 `1791 → 1747`），没有其他声明块丢失。真实浏览器在 7 种
视口/指针/抽屉组合下逐属性对拍 707 个值，**0 差异**，其中包含抽屉 spec 覆盖不到的
coarse 停靠臂；两臂采集前都已验证服务端代码确实不同。

本轮 head 的验证：13 条定向变异全部 KILLED 且字节还原（其中 4 条在断言为满足
`vitest/valid-expect` 被改写后重验）；根 `typecheck`、TS 行数棘轮、Prettier、ESLint
全部干净；测试文件体积门禁 0 red / 1 advisory；web-shell 全量 20166 条，9 条竞争
失败落在本 PR 未触及的三个文件，隔离后全绿；移动端 Chromium 8/8，Docker WebKit
7 通过 + 1 条 CDP 专属跳过；零 mock 的真实 daemon 终门在**双引擎**各 4/4，且已包含
coarse 停靠臂。

有一处测量订正值得记录：本轮早期一次跑用的 dev server 实际属于另一个 worktree
——Playwright 的 `reuseExistingServer` 会静默复用配置端口上任何应答者。两臂对拍
因此产出逐字节相同的采集，一次 60s 超时也被误看成预算问题。上面所有 E2E 与 A/B
结果都在「已验证服务端模块含本 PR 代码」的 server 上重取；由那次误判引出的超时
上调，也在该用例于正确 server 上实测 37.6s 后撤回。

## 第 8–9 轮 —— 剩余评审闭环与上游会话树对齐收口（2026-12-12）

第 8–9 轮闭合了全部剩余第 3 轮评审线程与维护者对 rail 预览的跟进意见，并修复了由
兄弟移动端 spec 暴露出的两处布局回归：

- **树折叠按钮级联（R2-9）。** 将紧凑 toggle 规则改为键在 `[data-ultra-narrow]`，
  与靠后的 `[data-action-sheet]:not([data-ultra-narrow])`（28px）按构造互斥，消除
  320/390px 抽屉上的特异性打平，同时在 `<=280px` 嵌入式宿主上保留 24px 紧凑规则。
  双引擎相对 merge base 比对 90 个计算/盒值零差异，并配级联唯一性单测。
- **RTL 方向修复（R3-3）。** 删除 `.sessionSecondaryMeta [data-web-shell-pr-badge]`
  上多余的物理属性 `margin-left: 0`，并将 RTL 样式表测试扩为覆盖整个触摸行布局族的
  方向 fail-closed 扫描（含非对称盒简写）。
- **Rail Home 预览触摸尺寸（R3-45 / 维护者 P2）。** 通过 `SidebarSessionSurface` 的
  `home` prop 透传 `useActionSheet`，使 Home 预览弹层的 `.sidebar` 根同样带
  `data-action-sheet`，恢复预览内的 36px More 控件与两行行高匹配，同时保持
  `WebShellSidebar.tsx` 相对 `main` 净增行数为 0。
- **零重叠的 36px PR 徽标命中盒（R3-39）。** 在
  `.sidebar[data-action-sheet]:not([data-ultra-narrow])` 下使用透明块边框
  （`border-block: 8px solid transparent`）配合 `background-clip: padding-box` 与
  `height: 36px` 提供 36px 命中盒。此前采用的负外边距方案（`margin-block: -10px -6px`）
  在 `web-shell.session-list.mobile.spec.ts` 中暴露出两处真实重叠——在 260px 超窄宿主上
  撞上 26px More 按钮，并在多行换行的第二行元数据间相互重叠；改为透明块边框后，Flexbox
  按真实 36px 布局（零重叠），同时药丸绘制高度仍保持 20px 且保留 5px 左右内边距。
- **30px 工作区名称轴对齐（`web-shell.session-tree.mobile.spec.ts`）。** 删除在合并
  #19852 后残留的旧触摸覆写（`padding-inline-start: 16px` 与状态槽
  `inset-inline-start: 1px`），该规则把顶层标题拉偏到工作区文件夹名左侧 13px。顶层
  触摸行现沿用基础 30px 逻辑主轴（`padding-inline: 30px 0`，状态槽
  `inset-inline-start: 8px; width: 16px`），`.selectionRow` 保持
  `padding-inline-start: 32px` 多选间距；`web-shell.session-tree.mobile.spec.ts` 与
  390px/320px 标题宽度门槛在双引擎均通过。
- **测试文件按主题拆分与其余见证闭合（R3-2、R3-5、R3-8、R3-9、R3-17、R3-23–32、
  R3-35、R3-38、R3-43、R3-48）。** 将本 PR 新增用例从
  `WebShellSidebar.touch-actions.test.tsx`（1822 → 1081 行，相对 `main` 净 +4；测试
  体积门禁现 0 red / 0 yellow）拆入三个主题文件
  （`WebShellSidebar.mobile-readability.test.tsx`、
  `WebShellSidebar.rail-hint.test.tsx`、`WebShellSidebar.pr-badge.test.tsx`），并补齐
  全部剩余见证：停靠 coarse 下 `actionSheetTarget` 悬停抑制（R3-2）、`pointermove` 与
  `onInteractOutside` 双子菜单守卫（R3-8）、视口 resize 监听（R3-9）、未读/后台态互斥
  与不凭空造未读（R3-17）、折叠预览下以 `offsetWidth` 度量的 `<360px` 可用宽度夹紧
  （R3-25）、单行基线行数与高度省略号见证（R3-32）、Escape 关闭抽屉后的残留 tooltip
  检查与停靠 coarse 悬停正对照（R3-38）及 shadow-root Escape 守卫（R3-48）。
