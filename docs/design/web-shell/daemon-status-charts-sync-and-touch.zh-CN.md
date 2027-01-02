# Daemon 状态指标图表联动、时间刻度与触屏体验设计

[English](daemon-status-charts-sync-and-touch.md) | [简体中文](daemon-status-charts-sync-and-touch.zh-CN.md)

- **状态**：已实现
- **日期**：2026-12-10
- **范围**：`packages/web-shell`（`SvgLineChart`、`DaemonStatusDialog`、多语言词条）

## 问题描述

Daemon 状态面板的 **Metrics** 页签会基于同一份按时间桶采样的 `runtime.metrics.series` 渲染 12 张折线图（并发、HTTP 请求、HTTP 延迟、LLM API 延迟、模型 API 健康、Prompt 延迟、事件循环延迟、CPU、内存、IPC 管道、连接数、Token 消耗）。尽管这 12 张图共享同一时间轴，但现状存在四处交互与布局缺陷，在手机和触屏设备上尤为明显：

1. **图表游标彼此孤立**：`SvgLineChart` 将 `hoverIdx` 存在各实例内部。悬停某张图的波峰时，其余 11 张图不会同步对齐，排障人员只能目测猜测并发、事件循环延迟、内存与模型 API 延迟在同一时刻的对应关系。
2. **缺少 X 轴时间刻度**：图表底部只有一条基线，没有起止时间与窗口跨度，必须把鼠标移进曲线才能知道当前图覆盖的是几十秒、几十分钟还是数小时。
3. **触屏与移动端交互失效**：
   - `SvgLineChart.module.css` 在 `.svg` 上设置了 `touch-action: none`，在手机竖屏浏览 12 张 `140px` 高的图表时，手指落在图表区域会直接拦截页面纵向滚动。
   - 触屏轻点后抬手会立即派发 `pointerleave` 关闭 tooltip，移动端几乎无法读取数据点。
   - `InfoHint`（`ⓘ`）仅依赖 CSS `:hover` / `:focus-within` 且带 `pointer-events: none`，定位固定从 `inset-inline-start: 0` 展开；在 WebKit 触屏轻点时无法可靠打开，且在窄屏下会超出视口右边缘被裁切（`390px` 视口实测 `right: 408px`）。
4. **窄屏 Tab 栏无滚动保护**：`.tabs` 缺少横向滚动容器，`.tab` 未禁止折行与压缩，在窄屏手机或较长译文下容易折行或挤坏布局。

## 目标

1. 在 12 张 Metrics 图表间共享竖向联动时间线、高亮数据点与图例聚焦读数，同时仅在当前直接交互的那张图上弹出唯一浮动 tooltip。
2. 当 `SvgLineChart` 收到 `timestamps` 时，在曲线底部渲染轻量的起止时间刻度与紧凑窗口跨度标识。
3. 恢复图表区域上的原生纵向滚屏与双指缩放（`touch-action: pan-y pinch-zoom`），并为触屏提供「轻点锁点 / 再次轻点或外部解除」的交互，同时完全保留桌面鼠标的悬停跟随与移出收起体验。
4. 改造 `InfoHint` 以支持触屏、鼠标与键盘切换（同步维护 `aria-expanded`，支持外部点击与 `Escape` 关闭），经 `useWebShellPortalRoot()` 挂入 portal 并避免窄屏溢出，同时保持 `<h3>` 无障碍标题纯净。
5. 确保 4 个 Daemon Status Tab 在窄屏下保持单行横向可滚动，不折行也不被纵向压扁。

## 非目标（范围边界）

为避免与并行 PR 产生冲突：

- 不修改后端 `/daemon/status` 路由、`App.tsx`、`WebShellSidebar.tsx`、轮询调度逻辑或顶部工具栏的暂停/复制诊断按钮。
- 不修改 Overview 卡片结构或 Diagnostics 页签内容。
- 保证 `SvgLineChart` 的独立消费方（如 `UsageDashboardTab`）无需修改调用方代码：未传 `syncedIndex` 时默认不启用跨图联动与图例聚焦值替换（悬停时保持图例稳定的最新读数），同时自动继承 X 轴时间刻度（在传入 `timestamps` 时）以及触屏友好的滚屏/轻点锁点体验。

## 方案设计

### 1. `SvgLineChart` 与 `MetricsCharts` 的可选跨图联动时间线

为 `SvgLineChart` 扩展可选属性，未传入时完全保持原有独立非受控行为：

- `syncedIndex?: number | null`：外部同步的当前聚焦时间桶索引。
- `syncedPinned?: boolean`：受控模式下指示当前是否处于触屏锁定态，用于在源图再次轻点同一点时解除锁定。
- `showTooltip?: boolean`（默认 `true`）：控制当前图表实例是否弹出浮动 tooltip。
- `onActiveIndexChange?: (index: number | null, mode?: 'hover' | 'pin') => void`：鼠标悬停/离开或触屏轻点锁点/解锁时回调父组件。

在 `MetricsCharts`（`DaemonStatusDialog.tsx`）中：

- 维护单一共享状态 `selection`（`{ index, sourceId, mode, timestamp }`）。
- 向全部 12 张图传入 `syncedIndex={resolvedIndex}`、`syncedPinned={isPinned}` 以及 `showTooltip={selection?.sourceId === titleKey}`：所有 12 张图同步绘制竖向游标、高亮圆点与带胶囊高亮样式（`legendValueActive`，仅在受控同步模式下切换，保证独立单图消费方悬停时图例仍展示最新值）的聚焦图例数值，仅当前直接交互的那张图渲染浮动 tooltip。
- 5 秒轮询滑动窗口防漂移：`mode === 'pin'` 时按锁定时间戳 `selection.timestamp` 在最新 `series` 中查找索引；若该时间桶已滑出环形缓冲，则自动解除锁定。`handleChartActiveChange` 的去重键包含 `(index, mode, sourceId, timestamp)`，避免滚动窗口前移后点击「新占用了旧下标」的桶被去重吞掉。
- 跨图扫动不断线：受控模式下单图 leave 不再清除，改由网格容器负责悬停清除（`relatedTarget` 仍在网格内时忽略），触屏锁定在离开网格后仍保留。同一时间桶内的鼠标扫动每桶只通知父组件并测算一次 tooltip 位置，避免每个事件都让 12 张图重渲染、重算路径或触发布局读取。
- 在图表网格上方常驻一条固定最小高度（`34px`）的吸顶联动状态条（`[data-metrics-sync-bar]`，`max-width: 100%; overflow: hidden; z-index: 5`），避免在 **实时（Live）**（展示窗口首末时间、跨度与提示）和 **对比时刻 / 已锁定（Comparing / Pinned）**（展示对比时间戳与触屏 `Clear` 按钮）之间切换时引起布局跳动（CLS）。次要提示使用更高收缩权重（`flex: 0 100 auto`，并在 `<= 640px` 隐藏），确保中等宽度或长译文下优先截断提示而非先挤裁时间范围。实测效果是收缩优先级而非防溢出：在同一夹具内撤销该加固后，全部 48 格（rail 与 in-flow `300px` 侧栏两种布局、`en`/`ru`、`645–1440px`）的文档/状态条/滚动容器/网格横向溢出仍为 `0`，而分栏布局 `800px` 下俄语时间范围从 `167px` 被挤到 `95px`。`max-width` / `overflow` 作为本轮未驱动布局的防御性加固保留。
- 状态条标记 `data-chart-sticky-header`，`SvgLineChart` 在计算 tooltip 翻转空间时以滚动容器顶边（无滚动容器时退回视口顶边 `0`）与吸顶条下沿的较大值为界（小于 `112px` 时自动翻到曲线下方），并在 tooltip 展示期间监听 passive `scroll` / `resize` 实时重算；同时将 `.tooltip` 置于 `z-index: 4`（低于吸顶条的 `z-index: 5`），确保滚过顶部的旧图 tooltip 不会覆盖 `Clear` 按钮。
- tooltip 以吸附后的时间桶为中心（`left: p%` + `translateX(-50%)`），再按实测半宽夹取（上限为绘图区半宽），既两端不溢出，也不会偏离它所描述的桶。

### 2. X 轴起止时间刻度与窗口跨度

当 `timestamps` 非空且对应数据点时间戳有效时：

- 多点序列在曲线底部渲染紧凑时间轴（`[data-chart-time-axis]`，强制 `direction: ltr` 以在阿拉伯语等 RTL 语言下仍与左→右递增的 SVG 曲线严格对齐，启用 `tabular-nums` 与 `min-width: 0` 省略保护），依次展示 `formatTime(first)`、`formatTimeSpan(last - first)`（如 `45s`、`15m`、`2h 15m`、`7d`）和 `formatTime(last)`。
- 单点序列仅居中展示一次时间戳，不重复首末标签，也不显示零跨度。

### 3. 触屏友好读数与原生纵向滚动

- 将 `SvgLineChart.module.css` 中 `.svg` 的 `touch-action: none` 改为 `touch-action: pan-y pinch-zoom`，并增加 `-webkit-tap-highlight-color: transparent`。
- 按 `e.pointerType` 明确区分指针交互：
  - **鼠标 / 非触屏**：保持原有的 `onPointerMove` 实时跟随与 `onPointerLeave` 自动收起（零星鼠标移出不会清掉已触屏锁定的点；触屏锁定期间滚屏时 WebKit 在原触控坐标 `4px` 内派发的合成 `mouse` `pointermove` 会被忽略，而真实鼠标移动超过 `4px` 则无缝接管为 hover）。
  - **触屏（`e.pointerType === 'touch'`）**：在 `pointerdown` 记录起点坐标与文档级 `multiTouchEpoch`，`pointermove` 不触发 hover（移动超过 `10px`、触发 `pointercancel` 或第二根手指落在文档任意位置——即便落在相邻图表上——进入多指缩放手势时作废本次轻点，让 `pan-y pinch-zoom` 原生滚动与缩放零干扰）。仅当 `pointerup` 位移 `<= 10px` 且 `multiTouchEpoch` 未变化时锁定该时间桶（若在当前源图再次轻点同一时间桶则解锁）。触屏 `pointerleave` 直接忽略，避免松手即失。非受控模式下若数据序列缩短使锁定下标越界，自动清空 `localSelection`，避免数据再次增长时静默复活旧锁定。
- 触屏锁点支持四种解除方式：在当前源图再次轻点同一点、点击吸顶状态条的「清除」按钮、按 `Escape` 键、或轻点任意 `[data-chart-interactive]` / `[data-metrics-sync-bar]` / `[data-info-hint-trigger]` / `[data-info-hint-popover]` 之外区域（使点击图表标题旁的 `ⓘ` 帮助按钮时保留已锁定的对比时刻）。`Escape` 监听会把事件标记为已处理，避免 App 的 window 级处理连带关掉整个面板，并放行输入法占用的按键。所有解除路径共用 `clearSelection`：仅当焦点原本位于吸顶条内（点击「清除」、按 `Escape`、再次轻点或桶淘汰）时，在下一个任务把焦点交给仍存在的吸顶条（浏览器的失焦善后发生在激活任务结束之后），外部轻点则不抢焦点。指针手势置位的 click 抑制会在所有触控指抬起后的下一宏任务复位，避免未产生 click 的手势（如 `pan-y pinch-zoom` 下的横向拖动或双指缩放）吞掉后续键盘触发的外部点击。在外部按下并滑动（位移 `> 10px`）或多指缩放不会解除锁定，确保用户在手机上锁定一个时刻后可以顺畅向下滑屏逐一对照全部 12 张图。

### 4. 可点击且防窄屏溢出的 `InfoHint`

用 `packages/web-shell/client/components/ui/popover.tsx` 的共享原语 `Popover`、`PopoverAnchor` 与 `PopoverContent` 替换原有的纯 CSS `:hover` / `:focus-within` 静态气泡。`main` 已把 `Card` / `Row` / `InfoHint` 抽到 `daemon-status-ui.tsx`，popover 实现落在该模块，所有状态卡片共享：

- 复用 `useWebShellPortalRoot()` 与 `React.forwardRef`（兼容 React 18/19）。
- 在 `ⓘ` `<button>` 上维护 `aria-expanded` 与 `aria-controls`，保持 `<button>` 为 `<h3>` 的兄弟节点而非子节点，并保留 `aria-label={text}`，确保标题无障碍名称不受污染。
- 点击/轻点切换 `clickOpen`（再次点击、外部交互或按 `Escape` 均可关闭，并阻止 `onCloseAutoFocus` 以免外部关闭时移动端页面回弹到触发按钮）；桌面鼠标悬停支持带 `120ms` 关闭延迟的预览。仅悬停预览态带 `pointer-events: none`，不会挡住下方图表；点击展开态保持可交互。
- 通过 Floating UI `collisionPadding={8}` 与 `max-width: min(260px, calc(100vw - 24px))` 避免在窄屏右边缘溢出裁切。
- 使用负纵向外边距将按钮热区扩至 `22px`（`@media (pointer: coarse)` 下扩至 `28px`），在不撑高卡片标题行的前提下提升移动端点击成功率。

### 5. 窄屏 Tab 栏滚动保护

更新 `DaemonStatusDialog.module.css` 中的 `.tabs` 与 `.tab`：

- `.tabs` 增加 `flex: 0 0 auto`、`overflow-x: auto`、`overflow-y: hidden`、`scrollbar-width: none`、`-webkit-overflow-scrolling: touch`、隐藏 `::-webkit-scrollbar`，并用 `box-shadow: inset 0 -1px 0 ...` 替代外底边线，使激活 Tab 的 `2px` 下划线无缝齐平贴合底线而不被裁切。显式 `flex: 0 0 auto` 防止 `overflow-x: auto` 使 flex 自动最小高度归零而被压缩裁切。
- `.tab` 增加 `white-space: nowrap` 与 `flex-shrink: 0`，移除负 `margin-bottom`，避免激活下划线被 `overflow-y: hidden` 裁掉；并加 `.tab:focus-visible { outline-offset: -2px }`，使滚动容器不会裁掉焦点环。在 `report` 就绪且页签栏挂载后（`!connectionsOnly && Boolean(report)`）以及 `activeTab` 切换或页签栏 `ResizeObserver` 尺寸变化时，通过 effect 仅调整页签条自身的水平 `scrollLeft`——不调用 `scrollIntoView`（避免用户滚到底部图表后缩放窗口时纵向滚回顶部），也不调用 `focus()`（以免抢走 roving tabindex 页签列表的焦点）——让视口外的选中页签对鼠标可达，并在程序化打开加载完成或窄屏缩放后保持可见。

### 6. 多语言支持

在全部 5 套语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中同步新增 6 个文案键：

- `daemon.charts.syncBarLabel`
- `daemon.charts.syncLive`
- `daemon.charts.syncComparing`
- `daemon.charts.syncPinned`
- `daemon.charts.syncHint`
- `daemon.charts.syncClear`

## 设计决策与权衡

| 决策                                                                     | 备选方案                               | 理由                                                                                                                   |
| ------------------------------------------------------------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `SvgLineChart` 默认非受控，经 `syncedIndex` 可选接入联动                 | 强制所有调用方托管状态                 | 保证 `UsageDashboardTab` 等既有单图消费者保留最新值图例且无需改调用方代码。                                            |
| 仅直接交互源图弹出 tooltip，其余 11 张通过游标+图例胶囊联动              | 12 张图同时弹出 tooltip                | 同时弹出 12 个浮层会大面积遮挡相邻图表，在桌面与移动端均不可读。                                                       |
| 常驻 `34px` 吸顶联动状态条                                               | 仅在悬停/锁定时动态插入状态条          | 悬停时动态插入会把 12 张图整块下推，导致指针脱靶反复抖动与明显布局偏移。                                               |
| `touch-action: pan-y pinch-zoom` + `pointerup` `10px` 轻点判据           | `pointerdown` 即锁点或跟踪 `touchmove` | 跟踪 `touchmove` 会干扰滚屏，在 `pointerdown` 锁点会导致每次纵向滑动或双指缩放都误触。                                 |
| `InfoHint` 复用共享 `Popover` 原语（`PopoverAnchor` + `PopoverContent`） | 手写绝对定位并自行计算视口钳位         | 复用已通过 portal root 作用域与 React 18/19 `forwardRef` 验证的共享组件，自带 Floating UI 碰撞避让和 Escape/外部关闭。 |

## 约束与风险

- **滑动窗口轮询漂移**：通过按 `bucket.t` 解析锁定位置、去重同时比对时间戳与下标消除漂移，桶滑出窗口时自动复位。
- **RTL CSS 契约**：完整保留 `.slowRoutesRoute` 及 `rtl-code-direction.css.test.ts` 锁定的全部选择器。
- **Headless WebKit 验证边界**：Debian 12 容器内 Linux Playwright WebKit（iPhone 13 模拟）可验证 WebKit 布局、`touch-action: pan-y pinch-zoom`、轻点锁点与气泡视口避让，但与真机 iOS Safari 存在已知差异（`maxTouchPoints === 0`、不支持 `-webkit-touch-callout`、headless 下需禁用 CSS 过渡才能采集终态）。本次未在真机 iOS Safari 硬件实测，以同引擎族 WebKit 模拟与单测事件层作为证据。

## 验证计划

1. **单元测试（`vitest`）**：
   - `SvgLineChart.test.tsx`：`formatTimeSpan`、多点与单点 X 轴刻度、独立鼠标 hover/leave 保留最新值图例、触屏轻点锁点/解点、滑动手势不误锁、跨图文档级双指缩放不误锁、无 click 拖拽后下一任务重置 click 抑制、非受控序列缩短自动清锁、外部滚屏保留锁定与外部轻点/`Escape` 解锁、受控同步与 tooltip 抑制及图例聚焦、吸顶条下方在 `scroll`/`resize` 下自动翻转、非退化 tooltip 边缘夹取及 `.svg` `touch-action: pan-y pinch-zoom` 样式契约。
   - `DaemonStatusDialog.metrics-sync.test.tsx`（从 5.5k 行的弹窗套件按主题拆出，使 diff-scoped 测试文件体积门禁保持绿）：12 图鼠标联动与单 tooltip、网格级 leave 保护、12 图触屏锁点与滑动窗口时间戳追踪及滚动后点击复用旧下标的新桶、被淘汰锁定不自发恢复、`InfoHint` 触发器豁免保留锁定、Clear 与 `Escape` 焦点交接且外部轻点不抢焦、程序化打开加载后与 `ResizeObserver` 的页签 `scrollIntoView`、`InfoHint` `120ms` 悬停关闭与取消路径、清除按钮/外部轻点/`Escape` 解锁、`InfoHint` portal 归属、以及 `.tabs`/`.tab` 样式契约。`DaemonStatusDialog.test.tsx` 保留上游覆盖，仅一行适配为断言帮助文案挂在触发按钮的 `aria-label` 上。
   - `UsageDashboardTab.test.tsx`（含悬停每日 token 图保留最新一天图例读数）、`rtl-code-direction.css.test.ts`、`i18n.test.ts`（5 套语言一致性与 `zh-TW` `SIMPLIFIED_ONLY_GLYPHS` 检查）、`react18-ref-compat.test.tsx` 及 `scripts/tests/ts-file-size-ratchet.test.js`。
2. **构建、类型、Lint 与格式化**：`npm run build`、`npm run typecheck`、`npm run lint` 与 Prettier 检查。
3. **真实浏览器 Before/After 验证**：桌面 Chromium（`1440×900`）、移动 Chromium（`390×844`，touch）与移动 WebKit（`iPhone 13`，`390×844`，Debian 12 容器）采集截图与 DOM 指标（游标数、tooltip 数、`touch-action`、`.tabs` 溢出与高度、`InfoHint` 可见性与视口边界）。

## 验收标准

- 悬停任意 Metrics 图表时，全部 12 张图同步显示竖向游标、高亮数据点与聚焦图例读数，且仅当前悬停图弹出 1 个浮动 tooltip。
- 传入 `timestamps` 的图表底部显示起止时间与跨度（单点不重复），窄屏下不溢出。
- `.svg` 使用 `touch-action: pan-y pinch-zoom`；触屏轻点可跨 12 图同步锁定且不受 `pointerleave` 与纵向滚屏干扰，拒绝同图与跨图双指缩放误锁，轻点图表 `ⓘ` 帮助按钮保留锁定，再次轻点同点、点击 `Clear`、外部轻点或按 `Escape` 均可解锁。
- `InfoHint` 支持点击/轻点切换并维护 `aria-expanded`，支持再次点击、外部点击与 `Escape` 关闭，经 `useWebShellPortalRoot()` 挂载进 portal，在 `390px` 窄屏下完整处于视口内，且不污染 `<h3>` 标题名称。
- `.tabs` 在窄屏支持横向滚动且具 `flex: 0 0 auto`，`.tab` 不折行不压缩，并在页签挂载（含程序化打开加载完成后）与宽度变化时将选中页签滚入可视区且不抢焦点。
- 6 个新增多语言键在全部 5 套语言包齐全，`UsageDashboardTab`（悬停保留最新读数图例）、RTL CSS 守卫与 TS 行数棘轮测试零回归。
