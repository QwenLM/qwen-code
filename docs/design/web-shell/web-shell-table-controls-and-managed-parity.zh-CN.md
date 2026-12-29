# Web Shell 增强表格控件交互、横向滚动提示与 Managed 入口对齐

[English](web-shell-table-controls-and-managed-parity.md) | [简体中文](web-shell-table-controls-and-managed-parity.zh-CN.md)

**状态：** 已实现（2026-12-14）

**取代：** [Web Shell 增强表格控件](web-shell-advanced-table-controls.zh-CN.md) 中「仅通过专用表头图标排序」这一条。该文档其余决策仍然有效，其排序条目已修订并指向本文。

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
- **范围外：** 数值解析（`parseNumber`）、`tabular-nums` / 数值列自动右对齐、长文本截断阈值（`isLongCellText`：`LONG_CELL_TEXT_LENGTH = 60` 字符与 `LONG_CELL_LINE_COUNT = 3` 行）、`cellDialog` 样式与双轻点策略（切片 B）；`packages/web-shell/client/components/artifacts/*` 下的产物表格（切片 C）；静态 `/export html` 输出仍使用 `PlainMarkdownTable`。

## 架构与关键决策

### 1. Managed Web Shell 的 `markdownTableMode`

- 在 `ManagedAgentWebShellProps` 新增可选属性 `markdownTableMode?: MarkdownTableMode`，在 `ManagedAgentWebShellRoot` 中默认取 `'advanced'`。
- 使用 `useMemo(() => ({ markdownTableMode }), [markdownTableMode])` 稳定引用后传入 `<WebShellCustomizationProvider value={customization}>`。
- `ManagedStandaloneApp`（含 `ManagedGatewaySurface`）与 `renderManagedAgentWebShell` 无需额外配置即可默认获得增强表格。**嵌入式宿主**可在 `ManagedAgentWebShell` / `renderManagedAgentWebShell` 上显式传入 `markdownTableMode="basic"` 回退；产品自带的 `ManagedStandaloneApp` / `ManagedGatewaySurface` 未暴露该属性，因此该部署形态若要切回普通表格需要改代码。

### 2. 独立模块抽离以严控 `EnhancedMarkdownTable.tsx` 行数棘轮

`EnhancedMarkdownTable.tsx` 接近 5,000 行 TypeScript 体积棘轮上限且与并行切片 B 共享接线文件，因此将所有新增逻辑与子控件拆入同级独立模块：

- **`table-global-search.ts`**：
  - `normalizeTableSearchQuery(query)` 执行去首尾空白与小写归一化。
  - `filterRowsByGlobalSearch(rows, visibleColumnIndexes, query)` 仅跨当前可见列做大小写不敏感匹配（尊重隐藏列），查询为空时直接返回原数组引用。
  - `resolveTableEmptyMessageKey(totalRowCount, searchQuery)` 只要存在生效查询就指向搜索，避免空态把用户引向「清空筛选也无法恢复行」的控件。
  - `isTableSearchEscapeTarget(event)` 用 `composedPath()` 判定 Escape 来源：Radix 在 `document` 上监听，shadow portal 下 `event.target` 会被重定向为 host；「已展开但为空」的搜索同样视为需要屏蔽。
- **`use-table-scroll-edges.ts`**：
  - `computeTableScrollEdges({ scrollLeft, scrollWidth, clientWidth, isRtl })` 使用 `1px` 容差计算 `{ canScrollStart, canScrollEnd }` 避免亚像素抖动，并兼容现代浏览器 RTL 下的负值 `scrollLeft`。
  - `useTableScrollEdges(scroller, isRtl, layoutKey)` 在 `scroller` 上绑定 passive `scroll` 监听，并对外部 `.tableViewport` 包装层及其内部 `<table>` 挂接稳定的 `ResizeObserver`（不直接观察 `scroller` 本身以保持既有冻结列观察契约，且列宽拖拽帧间不重建 observer），仅在布尔边缘状态真正变化时更新 React 状态。
- **`TableToolbarControls.tsx`**：
  - `TableActiveFiltersClearButton`：保留原有筛选数量文本并升级为带 `FilterXIcon` 的一键清除胶囊按钮，附 Tooltip 与含数量的无障碍标签。低于 500px 断点时文字标签折叠，此时仅靠图标必须读作「清除筛选」，因此不用通用的关闭字形。
  - `TableQuickSearch`：宽容器（`> 500px`）常驻紧凑输入框，窄容器（`<= 500px`，复用 `.toolbar` 已有的 `container: table-toolbar / inline-size`）折叠为单个 `SearchIcon` 按钮，点击后展开并自动聚焦。非空时按 `Escape` 清空搜索词并保持展开；第二次 `Escape` 折叠并在提交后把焦点交还 toggle，焦点不会落到 `<body>`。两步都阻止冒泡，全屏 `DialogContent` 的 `onEscapeKeyDown` 对「非空」与「已展开但为空」两种搜索都屏蔽弹窗关闭。组字态 `Escape`（`isComposing` / `keyCode 229`）在输入框处理器中原样放行；弹窗层不设 IME 分支，因为 Radix 已对该处每个 `Escape` 执行 `preventDefault`，再加分支不可观测。
  - 窄屏折叠规则以 `:not(:has(.tableSearchField:focus-within))` 为门，容器变窄不会隐藏用户正在输入的字段。`.toolbar` 自身即 `table-toolbar` 容器，而容器查询无法作用于其容器本身，因此手机端的 gap/padding 预算放在 `@media (max-width: 480px / 360px)`；在 390/360/320px 实测工具栏 `scrollWidth` 等于 `clientWidth` 且行数摘要完整保留。
  - `TableFreezeColumnButton`：工具栏提供带 `PinIcon`、`aria-pressed={freezeFirstColumn}`、动态 Tooltip 与 `aria-label` 的冻结首列切换按钮（不渲染常驻可见文字以保持既有右键菜单断言语义），并在「自定义列」弹窗内提供带清晰文字标签的复选框开关，兼顾桌面与移动端可达性。

### 3. 表头文字点击排序与粗指针触控热区

- 包裹元素由**提交后的真实 DOM** 决定，而非解析出的 React children：react-markdown 通过 `MarkdownLink` 组件渲染 `a`，宿主标签嗅探看不到生产环境的链接表头。`TableHeaderSortLabel` 先渲染 span 分支（因此任何一帧都不会嵌套交互元素），再由 `useLayoutEffect` 在渲染出的标签内查询 `a, button, input, textarea, select, [contenteditable="true"]`，仅当不存在时才升级为真正的 `<button type="button" className={styles.headerTextButton} data-selection-copy-include>`。空表头保持纯 span 以避免无名按钮。
- `selectionClipboard.ts` 与 `conversation-search-range.ts` 同时豁免 `button[data-selection-copy-include]`，使划选复制保留纯文本与富文本 Markdown 表头，且会话搜索仍能定位表头中的匹配。
- 指针点击（`event.detail > 0`）若发生在标签内已有非折叠选区之后则不排序，因此双击列名选字复制不会改变行序；键盘激活的 `detail === 0` 仍可排序。两个分支共用该守卫，并通过 shadow-root 感知的 `hasSelectionInside` 读取选区。
- 调整列宽期间两个排序入口都在 DOM 上禁用（标签按钮与 `.sortTrigger` 加 `disabled`，span 分支加 `aria-disabled` 与非 pointer 样式），表头不会呈现「可点但无反应」的控件。
- 在 `TableOverflowTooltip` 中，当指针停留在当前溢出表头自身的排序文本按钮上方时不提前关闭浮层，便于用户选字复制完整表头；移向筛选、排序图标或列宽手柄等其他控件时仍立即关闭浮层放行点击。
- 在 `@media (pointer: coarse)` 下，适度加大 `.headerControls` 间距，并采用纵向 padding + 等额负 `margin-block` + `background-clip: content-box` 扩大 `.headerTextButton`、`.filterTrigger` 与 `.sortTrigger` 的触控命中高度，零增量影响表头行高与桌面端紧凑排布。

### 4. 横向滚动边缘阴影与冻结阴影防重叠

- 在 `.tableShell` 内用相对定位的 `.tableViewport` 包裹 `.scroller`，让左右滚动渐隐阴影严格贴合滚动区域上下边界，绝不遮挡工具栏。
- 仅在 `scrollEdges.canScrollStart && !freezeFirstColumn` 时渲染 `.scrollEdgeStart`，避免与已有的 `.frozenColumnShadow` 叠加打架；只要 `scrollEdges.canScrollEnd` 为真即渲染 `.scrollEdgeEnd`。
- 通过 CSS 逻辑属性 `inset-inline-start: 0` / `inset-inline-end: 0` 定位并在 `[dir='rtl']` 下翻转渐变方向；在移动端旋转横屏全屏态下，`.tableViewport` 位于已旋转的对话框本地坐标系内，无需额外坐标换算即可准确工作。

### 5. 交互式专属 i18n 目录与文档运行时体积门

- 新增文案统一使用 `markdownTable.controls.*` 前缀，覆盖 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 五套语言（复用 `plural`、`ruPlural` 与 CLDR 六形态 `arPlural`）。冻结/取消冻结文案**不在此重复声明**：工具栏、弹窗复选框与表头右键菜单统一读共享的 `markdownTable.freezeFirstColumn` / `unfreezeFirstColumn`，避免逐语言漂移。
- `markdown-table-controls-messages.en.ts` 单独持有英文兜底。`packages/web-shell/vite.lib.config.ts` 的 `TRANSCRIPT_STUBS` 把聚合目录换成 `markdown-table-controls-messages.transcript-stub.ts`，该 stub 保留英文兜底、只清空其余语言：`EnhancedMarkdownTable` 仍在 transcript bundle 内，若连英文一起清空，选择增强表格的 readonly 转录宿主会看到裸 `markdownTable.controls.*` 键名。
- 保留英文兜底的实测成本：导出文档渲染器 JS **388 字节**（合并后的树 2,142,559 → 2,142,947）。`main` 追踪的告警阈值为 2,143,143 字节、硬上限为 2,144,143 字节，合并后距告警 196 字节、距硬上限 1,196 字节。

## 验收标准

1. `ManagedAgentWebShell` 默认以 `EnhancedMarkdownTable` 渲染 Markdown 表格，显式传入 `markdownTableMode="basic"` 可退回普通表格，且 customization 上下文引用稳定。
2. 冻结首列可通过工具栏按钮、「自定义列」弹窗开关及首列表头右键菜单三处入口操作并保持状态同步。
3. 点击或键盘激活表头文字可循环切换排序状态（升序 → 降序 → 取消）；含链接表头不出现按钮嵌套；列宽手柄与溢出提示无冲突；粗指针下触控热区扩大且互不重叠。
4. 点击激活筛选计数胶囊可一键清空全部列筛选；工具栏快速搜索仅跨当前可见列即时过滤、与列筛选组合生效、支持按钮及 `Escape` 清空，窄容器下折叠为搜索图标按钮。
5. 横向可滚动渐隐阴影在 LTR、RTL、普通态、全屏态及旋转横屏全屏态下均正确显隐，且冻结首列时起始侧不与冻结阴影重叠。
6. 全部 5 语言目录完整翻译且 `zh-TW` 不含简体专属字，`web-templates` 文档运行时体积门、TypeScript 体积棘轮、测试体积门、lint、typecheck、单测与 Playwright E2E 全部通过。

## 验证

每条验收标准都由具名 spec 守住，而不是笼统的「所有检查通过」：

| 验收标准                                                    | 由谁守住                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 Managed 默认值 + 回退 + memo 稳定性                       | `ManagedAgentWebShell.table-mode.test.tsx`（渲染真实 `Markdown`；断言默认 `advanced`、覆盖为 `basic`、无关重渲染下 provider 值引用不变）                                                                                                                                                                                                                                                                                        |
| 2 三处冻结入口同步                                          | `EnhancedMarkdownTable.controls-guards.test.tsx`（右键菜单 → 工具栏 `aria-pressed` → 弹窗 `data-state`）；`EnhancedMarkdownTable.controls-ux.test.tsx`（工具栏 ↔ 复选框、无可见列时禁用）；桌面 Playwright spec                                                                                                                                                                                                                |
| 3 表头点击/键盘排序、无嵌套交互 DOM、选区守卫、调整列宽禁用 | `EnhancedMarkdownTable.controls-guards.test.tsx`（经 Markdown 渲染的链接表头保持 `SPAN`、无 `button a`、点击链接不排序；纯文本表头保持 `BUTTON`；有选区时 `detail: 1` 不排序而 `detail: 0` 仍排序；separator `mousedown` 同时禁用两个入口）；桌面 Playwright spec 循环升序 → 降序 → 取消                                                                                                                                        |
| 3 粗指针触控热区                                            | `web-shell.table-controls.mobile.spec.ts` —— 在 `mobile-chromium`（Pixel 7）与 `mobile-webkit`（iPhone 13）上量渲染盒 ≥ 30px 高且互不重叠                                                                                                                                                                                                                                                                                       |
| 4 一键清除 + 可见列搜索 + Escape 顺序                       | `EnhancedMarkdownTable.controls-ux.test.tsx`（隐藏列不再命中、清除按钮、窄屏折叠）；`EnhancedMarkdownTable.controls-guards.test.tsx`（IME `isComposing`/`keyCode 229` 的 Escape 不被吞、首次 Escape 保住全屏、第二次关闭、已展开为空同样屏蔽、shadow portal 重定向、清除按钮 `mousedown` 保焦）；`table-global-search.test.tsx`（空态解析 + `composedPath` 谓词）                                                               |
| 4 窄工具栏不挤压行数摘要                                    | `web-shell.table-controls.mobile.spec.ts` 在 360px 两个筛选下断言摘要宽度 > 0 且无控件超出工具栏 client 盒；`EnhancedMarkdownTable.css.test.ts` 钉住收缩契约                                                                                                                                                                                                                                                                    |
| 5 滚动边缘、RTL、全屏、冻结抑制                             | `use-table-scroll-edges.test.tsx`（LTR/RTL 负 `scrollLeft`、容差、观察目标、卸载解绑、引用稳定 bail、scroller 置换）；`EnhancedMarkdownTable.controls-ux.test.tsx`（起始/末尾/冻结状态）；`EnhancedMarkdownTable.css.test.ts`（全屏直角重置排在 RTL 圆角规则之后）                                                                                                                                                              |
| 6 语言完整性、stub 契约、体积门                             | `EnhancedMarkdownTable.controls-ux.test.tsx`（5 目录键位一致、zh-TW 字形门、EN/RU/AR 复数、stub 保留 EN 并清空其余、无重复冻结键）；`EnhancedMarkdownTable.controls-guards.test.tsx`（zh-TW/ru 渲染）；`build-artifact.test.ts`（`TRANSCRIPT_STUBS` 映射对 + transcript 英文 lookup 可解析、其余语言 absent）；`scripts/ts-file-size-ratchet.mjs`、`.github/scripts/check-test-file-size.mjs`、`web-templates` 文档运行时体积门 |

旋转横屏全屏沿用既有 `use-table-landscape-fullscreen` 舞台；边缘阴影位于已旋转对话框的本地坐标系内，因此不引入额外坐标换算。物理 iOS Safari 触控、macOS 与 Windows 未在本地覆盖，依赖 CI。
