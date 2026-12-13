# Web Shell 增强表格控件交互、横向滚动提示与 Managed 入口对齐

[English](web-shell-table-controls-and-managed-parity.md) | [简体中文](web-shell-table-controls-and-managed-parity.zh-CN.md)

**状态：** 已实现（2026-12-14）

## 问题陈述

独立 Daemon Web Shell 已默认启用增强表格（`markdownTableMode: 'advanced'`），但桌面端与移动端日常查看与操作表格仍存在五处明显短板：

1. **Managed-only Web Shell 退回基础表格。** `ManagedAgentWebShell` 向 `WebShellCustomizationProvider` 传入空对象 `{}` 且未暴露或默认设置 `markdownTableMode`，导致经由 `ManagedGatewaySurface`、`ManagedStandaloneApp` 及 `renderManagedAgentWebShell` 渲染的所有 Markdown 表格都降级为 `PlainMarkdownTable`。
2. **冻结首列入口隐蔽。** 当前仅能在首列表头右键菜单（`onContextMenu`）里开关冻结首列，触屏/手机端几乎不可发现，桌面端也不易察觉。
3. **排序必须精准点击小图标。** 用户必须点中 `22×22px` 的 `.sortTrigger` 图标按钮，点击表头文字本身无反应；在触屏设备上，紧密排列的筛选按钮与排序按钮容易互相误触。
4. **清除筛选繁琐且缺少跨列快速搜索。** 工具栏中的 `activeFilterCount` 只是不可点击的静态 `<span>`，多列筛选后只能逐列打开弹窗清除；同时缺少跨可见列的轻量全表搜索输入框。
5. **横向可滚动缺少边缘提示。** `EnhancedMarkdownTable` 仅在冻结首列后显示 `.frozenColumnShadow`，未冻结时或右侧仍有隐藏列时两侧均无滚动渐隐提示。

## 目标

1. **Managed 入口对齐：** 在 `ManagedAgentWebShellProps` 暴露可选 `markdownTableMode?: MarkdownTableMode`（默认 `'advanced'`），并通过稳定 memo 引用传入 `WebShellCustomizationProvider`，避免无谓重渲染。
2. **冻结首列显性可达：** 保留首列表头右键菜单，同时在工具栏（带 `aria-pressed` 与 Tooltip 的图标切换按钮）与「自定义列」弹窗（带文字标签的复选框）提供同步入口，覆盖桌面、移动端与旋转横屏全屏舞台。
3. **点击表头文字排序与触屏热区优化：** 支持点击/键盘激活表头文字触发排序，避免嵌套交互元素、避免与列宽调整手柄及溢出提示冲突；在粗指针设备上扩大触控热区并拉开按钮间距，同时不破坏桌面紧凑布局。
4. **一键清除全部筛选与工具栏轻量快速搜索：** 将激活筛选计数升级为一键清除全部列筛选的交互胶囊按钮；在工具栏新增跨当前可见列的轻量搜索输入框（与列筛选组合生效，支持清除按钮与 `Escape` 清空，窄容器下折叠为搜索图标按钮不撑破单行工具栏）。
5. **横向可滚动边缘渐隐阴影：** 通过 `scroll` 监听与 `ResizeObserver` 动态展示左右边缘渐隐阴影，尊重 RTL 方向、避免与冻结首列阴影重叠，并适配普通态、全屏态及旋转横屏全屏态。

## 范围边界

- **范围内：** `ManagedAgentWebShell` 的 `markdownTableMode` 属性与 memo 化上下文接入；抽离独立模块（`table-global-search.ts`、`use-table-scroll-edges.ts`、`TableToolbarControls.tsx`）；全 5 语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）交互式目录 `markdown-table-controls-messages.ts` 及其 transcript stub；`EnhancedMarkdownTable.tsx` 与 `EnhancedMarkdownTable.module.css` 的最小化接线与样式；独立单元测试与 Playwright E2E 覆盖。
- **范围外：** 数值解析（`parseNumber`）、`tabular-nums` / 数值列自动右对齐、长文本 60 字符截断规则（`isLongCellText`）、`cellDialog` 样式与双轻点策略（切片 B）；`packages/web-shell/client/components/artifacts/*` 下的产物表格（切片 C）；静态 HTML 导出（`PlainMarkdownTable`）。

## 架构与关键决策

### 1. Managed Web Shell 的 `markdownTableMode`

- 在 `ManagedAgentWebShellProps` 新增可选属性 `markdownTableMode?: MarkdownTableMode`，在 `ManagedAgentWebShellRoot` 中默认取 `'advanced'`。
- 使用 `useMemo(() => ({ markdownTableMode }), [markdownTableMode])` 稳定引用后传入 `<WebShellCustomizationProvider value={customization}>`。
- `ManagedStandaloneApp`（含 `ManagedGatewaySurface`）与 `renderManagedAgentWebShell` 无需额外配置即可默认获得增强表格，同时宿主仍可显式传入 `markdownTableMode="basic"` 回退。

### 2. 独立模块抽离以严控 `EnhancedMarkdownTable.tsx` 行数棘轮

`EnhancedMarkdownTable.tsx` 接近 5,000 行 TypeScript 体积棘轮上限且与并行切片 B 共享接线文件，因此将所有新增逻辑与子控件拆入同级独立模块：

- **`table-global-search.ts`**：
  - `normalizeTableSearchQuery(query)` 执行去首尾空白与小写归一化。
  - `filterRowsByGlobalSearch(rows, visibleColumnIndexes, query)` 仅跨当前可见列做大小写不敏感匹配（尊重隐藏列），查询为空时直接返回原数组引用。
  - `containsInteractiveElement(node)` 递归检查解析后的表头 ReactNode 是否包含 `a`、`button`、`input`、`select`、`textarea`，确保表头排序绝不产生嵌套交互元素。
- **`use-table-scroll-edges.ts`**：
  - `computeTableScrollEdges({ scrollLeft, scrollWidth, clientWidth, isRtl })` 使用 `1px` 容差计算 `{ canScrollStart, canScrollEnd }` 避免亚像素抖动，并兼容现代浏览器 RTL 下的负值 `scrollLeft`。
  - `useTableScrollEdges(scroller, isRtl, layoutKey)` 在 `scroller` 上绑定 passive `scroll` 监听，并对外部 `.tableViewport` 包装层及其内部 `<table>` 挂接稳定的 `ResizeObserver`（不直接观察 `scroller` 本身以保持既有冻结列观察契约，且列宽拖拽帧间不重建 observer），仅在布尔边缘状态真正变化时更新 React 状态。
- **`TableToolbarControls.tsx`**：
  - `TableActiveFiltersClearButton`：保留原有筛选数量文本并升级为带 `XIcon` 的一键清除胶囊按钮，附 Tooltip 与含数量的无障碍标签。
  - `TableQuickSearch`：宽容器（`> 500px`）常驻紧凑输入框，窄容器（`<= 500px`，复用 `.toolbar` 已有的 `container: table-toolbar / inline-size`）折叠为单个 `SearchIcon` 按钮，点击后展开并自动聚焦；输入框非空时按 `Escape` 清空搜索词并阻止冒泡（同时配合全屏 `DialogContent` 的 `onEscapeKeyDown` 拦截），避免误关全屏弹窗。
  - `TableFreezeColumnButton`：工具栏提供带 `PinIcon`、`aria-pressed={freezeFirstColumn}`、动态 Tooltip 与 `aria-label` 的冻结首列切换按钮（不渲染常驻可见文字以保持既有右键菜单断言语义），并在「自定义列」弹窗内提供带清晰文字标签的复选框开关，兼顾桌面与移动端可达性。

### 3. 表头文字点击排序与粗指针触控热区

- 当非空表头内容不含交互子节点时，将表头文本 `<span className={styles.headerText} data-overflow-tooltip="header" data-column-index={columnIndex}>` 放入语义化的 `<button type="button" className={styles.headerTextButton} data-selection-copy-include>` 中触发排序；`selectionClipboard.ts` 豁免 `button[data-selection-copy-include]` 使划选复制保留纯文本与富文本 Markdown 表头；空表头不包裹 `<button>` 以避免无名按钮。
- 当表头内容含链接等交互子节点时，退回非按钮可点击 `<span>` 并在 `onClick` 中跳过内部交互目标，防止非法嵌套，同时保留右侧 `.sortTrigger` 按钮的完整键盘可达性。
- 在 `TableOverflowTooltip` 中，当指针停留在当前溢出表头自身的排序文本按钮上方时不提前关闭浮层，便于用户选字复制完整表头；移向筛选、排序图标或列宽手柄等其他控件时仍立即关闭浮层放行点击。
- 在 `@media (pointer: coarse)` 下，适度加大 `.headerControls` 间距，并采用纵向 padding + 等额负 `margin-block` + `background-clip: content-box` 扩大 `.headerTextButton`、`.filterTrigger` 与 `.sortTrigger` 的触控命中高度，零增量影响表头行高与桌面端紧凑排布。

### 4. 横向滚动边缘阴影与冻结阴影防重叠

- 在 `.tableShell` 内用相对定位的 `.tableViewport` 包裹 `.scroller`，让左右滚动渐隐阴影严格贴合滚动区域上下边界，绝不遮挡工具栏。
- 仅在 `scrollEdges.canScrollStart && !freezeFirstColumn` 时渲染 `.scrollEdgeStart`，避免与已有的 `.frozenColumnShadow` 叠加打架；只要 `scrollEdges.canScrollEnd` 为真即渲染 `.scrollEdgeEnd`。
- 通过 CSS 逻辑属性 `inset-inline-start: 0` / `inset-inline-end: 0` 定位并在 `[dir='rtl']` 下翻转渐变方向；在移动端旋转横屏全屏态下，`.tableViewport` 位于已旋转的对话框本地坐标系内，无需额外坐标换算即可准确工作。

### 5. 交互式专属 i18n 目录与文档运行时体积门

- 新增文案统一使用 `markdownTable.controls.*` 前缀，集中在 `markdown-table-controls-messages.ts` 覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 五套语言（复用 `plural`、`ruPlural` 与 CLDR 六形态 `arPlural`）。
- 在 `packages/web-shell/vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 中映射至 `markdown-table-controls-messages.transcript-stub.ts`，确保静态 HTML 导出包（`@qwen-code/web-templates`）零字节增长。

## 验收标准

1. `ManagedAgentWebShell` 默认以 `EnhancedMarkdownTable` 渲染 Markdown 表格，显式传入 `markdownTableMode="basic"` 可退回普通表格，且 customization 上下文引用稳定。
2. 冻结首列可通过工具栏按钮、「自定义列」弹窗开关及首列表头右键菜单三处入口操作并保持状态同步。
3. 点击或键盘激活表头文字可循环切换排序状态（升序 → 降序 → 取消）；含链接表头不出现按钮嵌套；列宽手柄与溢出提示无冲突；粗指针下触控热区扩大且互不重叠。
4. 点击激活筛选计数胶囊可一键清空全部列筛选；工具栏快速搜索仅跨当前可见列即时过滤、与列筛选组合生效、支持按钮及 `Escape` 清空，窄容器下折叠为搜索图标按钮。
5. 横向可滚动渐隐阴影在 LTR、RTL、普通态、全屏态及旋转横屏全屏态下均正确显隐，且冻结首列时起始侧不与冻结阴影重叠。
6. 全部 5 语言目录完整翻译且 `zh-TW` 不含简体专属字，`web-templates` 文档运行时体积门、TypeScript 体积棘轮、测试体积门、lint、typecheck、单测与 Playwright E2E 全部通过。
