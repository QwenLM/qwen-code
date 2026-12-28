# Web Shell 表格自适应列宽与移动端横屏全屏展示

[English](web-shell-table-adaptive-landscape.md) | [简体中文](web-shell-table-adaptive-landscape.zh-CN.md)

**状态：** 已实现（2026-12-11）

## 问题陈述

Web Shell 会话消息中的汇总表格通常同时包含极窄的标识列（如切片编号、短会话 ID、状态标签）与较宽的说明列（如 Git 分支名、文件路径、多句范围说明）。当前实现存在三处影响阅读体验的问题，在 iPhone 上尤为明显：

1. **落定态表格按等宽分配，浪费大量横向空间。** `EnhancedMarkdownTable` 使用 `table-layout: fixed`，并将未手动调宽的列按可用宽度均分（`max(minWidth, calc((100cqw - 40px - fixedWidth) / flexibleColumnCount))`），在标准/舒适密度下每列强制保底 `160px`。仅 4–8 个字符的短列占满与 150 字说明列相同的宽度，导致长文本被过早截断且频繁横向滚动。
2. **iPhone 竖屏点击表格左上角全屏按钮后仍停留在竖屏。** 在 `390×844` 的 iPhone 竖屏下，点击左上角全屏图标弹出的依然是 `390px` 宽的竖屏对话框，无法提供额外的横向空间。同时，全屏 `DialogContent` 通过 portal 挂载在 `.app` 之外且写了 `p-0`（缺少避让灵动岛/刘海与 Home 条的 `env(safe-area-inset-*)` 内边距），且受基础对话框 `max-h` 影响底部少了 `16px`。
3. **单指触屏滚动与即时拖选单元格冲突。** `EnhancedMarkdownTable` 在单元格 `touchstart` 时立即进入框选拖拽态并在 `touchmove` 上调用 `event.preventDefault()`，在手机上浏览宽表或上下滑动对话记录时会拦截原生滚动。

## 现状

- `packages/web-shell/client/main.tsx` 为独立 Web Shell 开启了 `markdownTableMode: 'advanced'`。
- `packages/web-shell/client/components/messages/Markdown.tsx` 通过 `effectiveTableMode = isStreaming ? 'basic' : (tableMode ?? markdownTableMode ?? 'basic')` 区分流式与落定态渲染：
  - 流式输出期间（`isStreaming === true`）渲染的是 `PlainMarkdownTable` 而非 `EnhancedMarkdownTable`，且 `Markdown.module.css` 中 `.table` 为 `table-layout: auto`，逐 token 追加时列宽会左右抖动；
  - 输出结束后（`isStreaming === false`）才一次性挂载 `EnhancedMarkdownTable`，此时表格数据已完全静止，却在 `table-layout: fixed` 下使用等宽公式。
- `packages/web-shell/client/components/messages/EnhancedMarkdownTable.tsx` 已具备左上角全屏切换（`Maximize2Icon` / `Minimize2Icon`）、鼠标与键盘列宽调整、行详情展开、密度切换以及经 `WebShellPortalRootContext` 挂载的浮层与详情弹窗。
- `packages/web-shell/client/hooks/useIsTouchComposer.ts` 定义了移动端触屏设备判定查询 `TOUCH_COMPOSER_QUERY = '(hover: none) and (pointer: coarse)'`。

## 目标

1. **流式阶段零闪烁：** 仅在 `isStreaming === true` 时为 `PlainMarkdownTable` 应用 `table-layout: fixed` 锁死列宽，静态 `basic` / HTML 导出表格保持原状。
2. **落定态表格按内容自适应列宽：** 在 `EnhancedMarkdownTable` 中基于完整文本单次确定性计算自适应初始列宽（保留 `table-layout: fixed`、手动拖拽/键盘调宽覆盖、尾列填充与重置行为）。
3. **竖屏手机点全屏自动横屏展示：** 当竖屏触屏手机用户（包含开启系统「竖排方向锁定」的 iPhone）点击表格左上角全屏按钮时，全屏表格以横屏形态铺满视口并正确避让安全区。
4. **触屏流畅滚动：** 触屏单指滑动优先走原生滚动，同时保留轻点选中单元格和长按拖动多选能力。

## 范围边界

- **范围内：** `PlainMarkdownTable` 流式防抖样式；自适应列宽计算模块（`table-column-widths.ts`）；移动端横屏全屏 Hook（`use-table-landscape-fullscreen.ts`）；`EnhancedMarkdownTable` 列宽接线、全屏安全区与旋转容器、旋转态 portal 收口、旋转坐标系几何修正（冻结阴影、行展开锚定、边缘自动滚动、列宽调整）以及触屏滚动与长按选区分流。
- **范围外：** 调整主聊天壳层（`App.tsx`）在物理横屏时的布局；在表格工具栏新增“等宽/自适应”或手动旋转切换按钮；改动 HTML 导出或非流式 `basic` 表格的 `table-layout: auto`。

## 提案方案

### 1. `PlainMarkdownTable` 流式防抖

- 在 `packages/web-shell/client/components/messages/Markdown.tsx` 的 `PlainMarkdownTable` 中读取 `IsStreamingContext`。
- 当 `isStreaming === true` 时附加 `.tableStreaming`（`table-layout: fixed;`，单元格加 `overflow-wrap: anywhere;`）以及 `data-streaming-table="true"`。
- 当 `isStreaming === false`（静态 `basic` 模式或 HTML 导出）时保持既有 `table-layout: auto` 不变。

### 2. 确定性内容自适应列宽（`table-column-widths.ts`）

`EnhancedMarkdownTable` 仅在 `!isStreaming` 时挂载，表头与单元格内容均已完整静止。挂载后，对 ✓、⚠、☺、⛹ 等默认文本样式符号，按容器字体族和 14px 字号用按需创建的 Canvas 测宽。每次列宽计算中每种符号只测一次，不逐单元格重复测量。无可用 Canvas 时仍按字符类别估算。流式表格不进入该路径：

- **文本视觉宽度估算（`estimateTextWidthPx`）：** 取每个单元格最长单行，在 `14px` 表格字号下按字符类别（CJK/全角/Emoji、大写/宽符号、窄标点、常规 ASCII）估算宽度。
- **单列基础宽（`baseWidth`）：**
  - 表头下界：表头文本估算宽 + 当前密度的表头控件开销（左右内边距 + 筛选/排序图标）；
  - 正文目标宽：该列非空单元格宽度的 **P90 分位** + 当前密度的单元格左右内边距（P90 可避免单条极端长值把其余列压扁；对于 2–5 行的小表，P90 等价于最宽单元格）；
  - 超过各密度阈值采用亚线性增长（`threshold + round(sqrt((bodyTarget - threshold) * factor))`）并夹在密度上下界内（`compact`: `[72px, 240px]`，`standard`: `[84px, 272px]`，`comfortable`: `[92px, 360px]`），保证短列单行紧凑展示、长列获得明显更宽空间且不挤爆整表。
- **基于 `100cqw` 的剩余空间分配：**
  - 各弹性列的额外增长权重取自未满足需求 `demand = max(0, max(headerTarget, rawBodyTarget) - baseWidth)`：`demand > 0` 时权重为 `sqrt(demand)`，否则为 `0`，因此仅表头就超出 baseWidth 的列同样参与竞争；若所有弹性列权重均为 `0`，则退化为按 `baseWidth` 比例分配，保证铺满 `100cqw` 无空白尾隙。
  - 在手机旋转横屏全屏舞台内（`compressToFit: true`），下限改为 `headerFloor`，权重改为 `max(0, baseWidth - headerFloor) + 3 * sqrt(demand)`（第二项仅在 `demand > 0` 时计入），允许宽列平滑回收至表头下限，从而在较短的手机横屏视口（如 664px 的 iPhone 13 Safari）内实现 4 列汇总表同框，同时在更宽的屏幕上继续自动扩展。表头不截断**以密度上限为界**：`headerFloor = clamp(max(minWidth, min(headerTarget, maxBaseWidth)))`，估算宽度超过 `240px` / `272px` / `360px` 的表头仍会被 `.headerText` 省略号裁剪。
  - 在当前可见且未手动调宽的弹性列集合内归一化份额 `share`，并确保份额总和严格 `<= 1`（杜绝浮点进位产生 `1px` 虚假滚动条）。
  - 为 `<col>` 输出纯 CSS 宽度表达式：
    - `share === 0` 时：`${floorWidth}px`（宽屏下当兄弟长列仍需空间时，短列保持紧凑不浪费空白）；
    - `share > 0` 时：`max(${floorWidth}px, calc(${floorWidth}px + (100cqw - ${ACTION_COLUMN_WIDTH}px - ${fixedWidth}px - ${sumFlexibleFloors}px) * ${share}))`。
- **手动调宽与重置衔接：**
  - 手动拖拽/键盘调宽仍写入 `columnWidths[col]` 覆盖该列自适应宽度；
  - 双击列分隔线手柄可在该列自适应宽与 `computeAdaptiveColumnMetrics` 算出的 `autoFitWidth` 之间切换；
  - 点击工具栏「重置」（`resetColumns`）清空选区、活动列、已打开的筛选菜单、`columnOrder`、`hiddenColumns`、`detailColumns` 与 `columnWidths`，恢复自适应列宽；排序、已应用的筛选与冻结状态不由「重置」改动，它们由表格结构变化时的另一个 effect 清空；
  - 将 `.headerCell` / `.cell` 的 `--table-column-min-width` 默认回退值从 `120px` 降至 `80px`（与 `MIN_COLUMN_WIDTH` 对齐）并移除冲突的 `360px` 单元格 `max-width` 限制，使 `<col>` 成为列宽的唯一权威来源；
  - 指针点击全屏切换按钮后，记录该静止点击坐标并忽略新挂载单元格在同一坐标上合成的 `mouseover` 溢出提示，直到用户移动指针或再次切换全屏。

### 3. 移动端竖屏自动横屏全屏（`use-table-landscape-fullscreen.ts`）

- **激活谓词（`shouldRotateTableFullscreen`）：** 仅在同时满足以下条件时返回 `true`：
  1. `isFullscreen === true`；
  2. `isCoarsePointer === true`（`window.matchMedia('(hover: none) and (pointer: coarse)')`）——确保桌面浏览器与桌面窄侧栏（如 `390×844` 的 VS Code 侧边栏）绝不旋转；
  3. `viewportWidth > 0 && viewportHeight > 0 && viewportWidth < viewportHeight`（竖屏方向）；
  4. `viewportWidth <= 640`（手机竖屏宽度范围，排除竖屏宽度 `768px+` 的 iPad 平板）。
- **原生方向锁 + CSS 旋转横屏双轨方案：**
  - 从竖屏手机进入全屏时，优先尝试调用 `screen.orientation?.lock?.('landscape')`（对 iOS Safari / PWA 等不支持或拒绝的场景静默捕获），并通过单调代次令牌跟踪方向锁归属：一旦全屏退出或在物理横屏下重入（不再需要锁定），晚到的旧锁会立即解锁避免孤儿锁，且不会误解新的有效锁；进入全屏时通过 `useLayoutEffect` 同步刷新实时视口尺寸，消除关闭期间转屏后的首帧闪烁；
  - 当视口仍保持竖屏（iPhone Safari / 主屏 PWA 或开启系统竖屏锁定均走此路径）时，对全屏容器应用 `.fullscreenDialogLandscape[data-slot='dialog-content']`：
    - `top: 50%; left: 50%; width: 100dvh; height: 100dvw; max-width: none; max-height: none; translate: none; transform: translate(-50%, -50%) rotate(90deg); transform-origin: center center; transition: none;`（清掉 Tailwind v4 的独立 `translate`、覆盖 `Markdown.module.css` 的 `max-width: 100%`，并禁用基础对话框 `duration-100` 过渡以防物理转屏叠加动画或在 WebKit 下冻结）；
    - 按顺时针 90° 旋转（对应将 iPhone 逆时针横握的自然姿态：灵动岛/刘海位于视觉左侧、Home 条位于视觉右侧）映射安全区：`padding-left: env(safe-area-inset-top, 0px)`、`padding-right: env(safe-area-inset-bottom, 0px)`、`padding-top: env(safe-area-inset-right, 0px)`、`padding-bottom: env(safe-area-inset-left, 0px)`；
    - 在对话框上标记 `data-table-fullscreen-landscape="true"`。
  - 持续监听 `resize`、`orientationchange` 与 `visualViewport.resize`：一旦用户物理横置手机使 `viewportWidth > viewportHeight`，`shouldRotateTableFullscreen` 自动变为 `false` 并解除 CSS 旋转（避免“双重旋转”），无缝切到 `.fullscreenDialog[data-slot='dialog-content']`（带 `transition: none`、水平 `env(safe-area-inset-*)` 与完整的 `calc(100dvh - var(--web-shell-visual-viewport-inset-bottom, 0px))` 高度，同步修掉基础 `DialogContent` 的 `16px` `max-h` 缺口）。
- **旋转态子浮层收口与坐标系修正：**
  - 在 `.fullscreenDialogLandscape` 内部提供带 `dir={isRtl ? 'rtl' : 'ltr'}` 的 `.landscapePortalRoot`，当 `isLandscapeRotated` 为 `true` 时通过 `WebShellPortalRootContext.Provider` 注入。由于带 `transform` 的旋转容器天然构成 `position: fixed` 的包含块，单元格详情弹窗自动在横屏舞台中居中且方向正确；工具栏与列筛选的 Radix 浮层（密度、复制、自定义列、筛选）则在舞台内锚定在工具栏正下方，避免 Floating UI 在旋转祖先下的坐标轴错位；
  - 在 `use-table-landscape-fullscreen.ts` 中统一封装所有顺时针 90° 旋转坐标读取函数（`getLogicalInlinePos`、`getLogicalRectInlineSize`、`getLogicalBlockStart`、`getFrozenShadowInlineOffset`、`getAutoScrollDelta`、`clampTableBodyHitTestPoint`、`getRotatedStagePointer`），供冻结阴影、行详情锚定、列宽拖拽、边缘自动滚动、框选命中检测（`findCellAtPoint`）及 fixed 定位菜单摆放共用同一契约。
  - 首列上下文菜单不是 Radix 浮层，而是渲染在表格 shell 内部的手写 `position: fixed` div，因此旋转 dialog 成为它的包含块，其 `left`/`top` 属舞台局部坐标。`openColumnContextMenu` 通过 `getRotatedStagePointer` 映射指针（`left = clientY`、`top = viewportWidth - clientX`），并按舞台交换后的尺寸做夹取（inline 用 `innerHeight`、block 用 `innerWidth`）；非旋转路径仍用原始视口坐标与尺寸。缺少该映射时菜单会在两个轴上偏离指针（Pixel 7 实测：指针物理 `(354, 99)`，菜单 AABB `(269.8, 186)`–`(313, 406)`，其上边缘在指针下方 87px、右边缘在指针左侧 41px）。

### 4. 触屏滚动与长按选区分流

- 数据单元格 `touchstart` 不再立即设置 `draggingRef.current = true`，而是记录触点坐标并启动 `300ms` 长按计时器。
- 若 `300ms` 内手指位移超过 `8px`，取消计时器并允许原生滚动。旋转全屏时，弹窗滚动锁按物理轴判断，因此普通滑动在旋转对话框停止冒泡，长按拖选仍传至窗口监听器。Chromium CDP 用例分别检查长表格和嵌套单元格详情的实际滚动位置。
- 若 `300ms` 内抬手且位移 `<= 8px`，选中单格。旋转全屏时，若在抬手后 `350ms` 内再次轻点同一单元格，则直接打开详情。取消第二次 `touchend` 的默认行为，防止兼容鼠标事件关闭新弹层，不依赖 WebKit 合成 `dblclick`。
- 若在 `8px` 范围内按住满 `300ms`，在长按回调内同步挂接原生非 passive `window` `touchmove` 监听与 passive `window` `touchstart` 多指守卫，并进入框选拖拽态（`startSelectionAtCell`）。激活拖选期间若第二根手指落下（`touches.length > 1`），立即调用 `stopDragging()` 拆掉监听并停止自动滚动，避免拦截缩放手势。

## 设计决策与依据

| 决策项                                 | 选型                                                                           | 理由                                                                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| 自适应列宽仍保留 `table-layout: fixed` | 纯文本同步估算 + 纯 CSS `100cqw` 分配公式                                      | 保留手动调宽、冻结列阴影与溢出提示，无二阶段回流闪烁，同时消除短列 `160px` 硬下限浪费                                   |
| 防流式输出闪烁                         | 仅在 `isStreaming === true` 时给 `PlainMarkdownTable` 加 `table-layout: fixed` | 直接在真正承接流式渲染的组件上兑现维护者“流式不闪烁”约束，让已落定的 `EnhancedMarkdownTable` 可以安心一次算好自适应列宽 |
| 竖屏手机横屏全屏                       | 尝试 `screen.orientation.lock('landscape')` + 响应式 CSS `rotate(90deg)` 兜底  | iOS Safari / PWA 不支持 `screen.orientation.lock`；响应式监听视口方向变化可在物理横屏时自动撤销 CSS 旋转，避免双重旋转  |
| 触屏滑动优先                           | `300ms` 长按 / `8px` 容差后才进入拖选                                          | 彻底消除 iPhone 单指滚表/滚会话时被误劫持为框选单元格的痛点，同时保留轻点选格与长按多选                                 |

## 约束与风险

- **iOS Safari 方向锁限制：** iOS Safari / 主屏 PWA 不支持 `screen.orientation.lock('landscape')`，iPhone 上主路径为 CSS `rotate(90deg)` 横屏舞台。
- **方向锁的可达性：** 本包从不调用 Fullscreen API（`requestFullscreen` / `fullscreenElement` 零调用点），而规范要求 `lock()` 时文档处于全屏态。Chrome 额外允许已安装 PWA 免全屏加锁，且 `client/public/manifest.webmanifest` 为 `display: standalone`，因此加锁成功路径在**已安装的 Android PWA** 下可达——这正是原生锁的目标场景。其余宿主（iOS Safari、iOS PWA、桌面、Android 浏览器标签页）走拒绝路径，仅靠 CSS 旋转承载功能。归属/解锁状态机及其用例覆盖两条路径；刻意不引入元素全屏，因为那会改变全屏 UX（浏览器 chrome、Escape 语义），超出本功能范围。
- **Linux WebKit 与真实 iOS Safari 差异：** 本机 WebKit 验证在 Debian 12 容器（`devices['iPhone 13']`）内执行。Linux Playwright WebKit 中 `CSS.supports('-webkit-touch-callout', 'none')` 为 `false` 且 `navigator.maxTouchPoints` 为 `0`；本方案只依赖 `matchMedia('(hover: none) and (pointer: coarse)')`（在 Linux WebKit 与真机 iOS Safari 均成立），不依赖 `-webkit-touch-callout` 或 `maxTouchPoints`。真机 iOS Safari 的橡皮筋惯性滚动与实体灵动岛安全区仍建议合入后做真机抽检。
- **体积与文件行数门禁：** 新增算法与 Hook 拆入独立同级模块（`table-column-widths.ts`、`use-table-landscape-fullscreen.ts`），新增测试放入独立测试文件，保证不触碰 `EnhancedMarkdownTable.tsx` 与 `EnhancedMarkdownTable.test.tsx` 的行数棘轮。

## 验证计划

1. **单元测试（Vitest）：**
   - `table-column-widths.test.ts`：覆盖中英文/多行宽度估算、P90 抗离群值、短列/长列差异化分配（包含 `a70dd6a1` 的 4 列汇总表形态）、`share` 总和 `<= 1`、密度上下界与单列 AutoFit。
   - `use-table-landscape-fullscreen.test.tsx`：覆盖粗指针/细指针门控、竖屏/物理横屏动态切换（防双重旋转）、平板宽度排除（`> 640px`）、`screen.orientation.lock` / `unlock` 生命周期与异常兜底。
   - `EnhancedMarkdownTable.adaptive-landscape.test.tsx`：覆盖流式 `PlainMarkdownTable` 固定布局 vs 静态 `basic` 自动布局、自适应 `<col>` 宽度、`resetColumns` 清空手动列宽、双击列手柄 AutoFit、竖屏手机点全屏启用 `data-table-fullscreen-landscape="true"` 与内部 portal root、物理转屏自动解除旋转、触屏滑动不触发框选、长按拖动多选。
   - 全量复跑既有 `EnhancedMarkdownTable.test.tsx`、`EnhancedMarkdownTable.css.test.ts`、`Markdown.css.test.ts` 与 `build-artifact.test.ts`。
2. **浏览器 E2E 与双引擎视觉验证（Playwright）：**
   - 既有桌面套件 `packages/web-shell/client/e2e/web-shell.table-fullscreen.spec.ts`（工具栏可见性、对话框包围盒、shadow root 与 portal 归属，以及可达横向滚动范围）。粗指针门控本身由 jsdom 用例 `does not rotate narrow desktop fine-pointer viewports on fullscreen` 钉住：同一 `390×844` 视口下旋转舞台的 AABB 是完全相同的矩形，桌面 E2E 无法区分是否旋转。
   - 新增移动端套件 `packages/web-shell/client/e2e/web-shell.table-landscape.mobile.spec.ts`，在 `mobile-chromium`（Pixel 7）与 `mobile-webkit`（Debian 12 容器 iPhone 13）双引擎实跑并产图，验证 4 列真实汇总表的自适应列宽比例、竖屏点左上角全屏进入横屏展示、工具栏与弹层可用、退出全屏恢复、物理横屏解除旋转、嵌套菜单与详情弹窗可用、旋转态上下文菜单锚定，以及旋转 portal 根的深色 token。表头截断测量先断言标签存在再读取，标签缺失会显式失败而不是被当成「未截断」。
3. **静态与构建门禁：** `npm run build`、`npm run typecheck`、ESLint、Prettier、`node scripts/ts-file-size-ratchet.mjs` 与 `node .github/scripts/check-test-file-size.mjs`。
4. **跟进覆盖钉子（第 5 轮评审）：** 针对 P2/P3 评审线程与验证报告遗留建议新增四条判别用例并强化一条断言，每一项均已实测杀死对应变异：
   - `use-table-landscape-fullscreen.test.tsx`：进入 → 退出 → 再进入且两把锁都在 pending。过期的 `AbortError` 拒绝不得把归属令牌清零，因此较新那把锁 resolve 后仍保持横屏，退出时恰好一次 `unlock`（杀死「去掉 `.catch` 归属判断」的变异）。
   - `EnhancedMarkdownTable.adaptive-landscape.test.tsx`：旋转舞台内展开行详情按右边缘位移（`-rect.right`）补偿滚动，分别钉住捕获与还原两个调用点；宽列只在旋转舞台压到 `headerFloor`，钉住 `compressToFit` 接线；触屏 slop 按边界钉死（3px 与恰好 8px 仍选中单格，9px 取消待决轻点）。
   - `table-column-widths.test.ts`：`compressToFit` 模式下宽列的共享增长表达式在 `max()` 下界与增长基数两处都以 `headerFloor` 兜底。
5. **旋转态上下文菜单摆放（第 6 轮评审）：** 第 2 轮评审正文把手写首列上下文菜单标为既有交互，实际失效由本 PR 新增的旋转包含块引入；修复前已在真实浏览器复现（Pixel 7：指针物理 `(354, 99)`，菜单 AABB `(269.8, 186)`–`(313, 406)`，指针不在菜单内）。修复后菜单视觉上边缘落在指针 Y、右边缘落在指针 X（`(310.8, 99)`–`(354, 319)`）。
   - `use-table-landscape-fullscreen.test.tsx`：`getRotatedStagePointer` 映射，含视口两个对角。
   - `EnhancedMarkdownTable.adaptive-landscape.test.tsx`：旋转态原点、按交换尺寸夹取、以及非旋转路径保持不变。
   - `web-shell.table-landscape.mobile.spec.ts`：在旋转舞台内对首个数据列表头派发 `contextmenu`，菜单必须锚定在指针处、保持在视口内且其动作可点击。
   - 已杀变异：舞台指针未映射、夹取尺寸未交换、`openColumnContextMenu` 中 `rotated` 未接线。
6. **旋转舞台正确性与覆盖加固（第 7 轮评审）：** 针对旋转舞台与调宽机制提出的四条 Critical，每条均先复现再修复，并配只让自身用例变红的变异：
   - **主题级联。** `globals.css` 的深色 token 集 keyed 在作用域元素自身携带 `.dark`，因此旋转舞台自己的 portal 根跟随 `useTheme()` 追加该类；否则深色表格上所有 portal 出来的菜单与单元格详情都解析成浅色 token。由 jsdom 深/浅两用例与一条深色移动端 E2E（对比两个 portal 根的 `--popover`）钉住。
   - **行详情滚动落点。** 锚点位移属逻辑块坐标，旋转态必须落到随内容一起旋转的表格滚容器，而不是对话框外的祖先或 window。第 5 轮那条断言 `window.scrollBy(0, 30)` 的用例钉住了错误落点，已改为断言滚容器 `scrollTop`。
   - **抖动下的双击。** `<= COLUMN_RESIZE_DRAG_SLOP_PX`（2px）的拖动不再提交手动宽度，普通双击抖动不会把自适应切换翻到重置分支，也不会把弹性列冻结成固定像素。
   - **显式重置语义。** `applyColumnWidth` 改收 `{ reset?: boolean }`，不再把宽度参数重载为删除哨兵；拖拽与键盘路径始终持久化计算出的宽度，因此恰好落在 `baseWidth` 时保留覆盖值，零需求表格的首次双击也仍能钉住 `autoFitWidth`。
   - **估算的字素处理。** `estimateTextWidthPx` 按字素簇（`Intl.Segmenter`）遍历，ZWJ 家庭只计一次（15px，原 83px）。✅/❌/⭐ 和显式 emoji 样式（⚠️）按宽字符计，默认文本样式 ✓/✗/⚠ 优先按字体实测，不可测时按窄字符计。没有 `Intl.Segmenter` 时退回按码点估算。
   - **旋转 popper 覆盖限定范围。** `!important` 规则仅在旋转 portal 内使用 Radix wrapper 属性匹配，不依赖 `:has()`；单元格溢出提示同为 popper 但锚定被悬停单元格，故在旋转态禁用（其 Floating UI 锚点基于视口，在旋转框内不可能正确）。`--toolbar-height` 由 `.tableShell` 与 `.landscapePortalRoot` 共用一处声明。
   - **覆盖加固。** 首帧提交即旋转（layout vs passive effect）、媒体查询与 `visualViewport` 重新求值、标准帧自动滚动方向、两帧命中测试 fail-closed 守卫、非零旋转阴影偏移、旋转下界的内容宽度项、RTL 配对下界、640px 上限值、旋转冻结阴影与键盘缩放接线、同视口只变指针的压缩对照、同一挂载树上的流式→落定、基础表格身份、低于上限的自适应宽、touchmove 监听移除同一性，以及 window `pointermove` 解除抑制序列。

7. **补充验证。** 整行仅含可打印 ASCII 和常用汉字时跳过字素分割，其他行仍按字素簇处理，回归用例覆盖国旗与键帽。仅在首次移动超过 2px 前忽略调宽抖动，因此拖拽可以回到起始宽度。两个移动端冒烟测试项目均验证双轻点和全屏滚动容器的计算样式 `overscroll-behavior: contain`。针对表格与嵌套单元格详情，Chromium 通过 CDP 滑动并检查 `scrollTop` 增长；移动 WebKit 检查合成的触摸移动事件未被取消，且未传到文档滚动锁。这不等于实测 iOS 原生滚动。
8. **触屏生命周期与方向锁竞态加固（第 9 轮）：** 待决长按（`startTouchSelection`）与激活长按拖选（`attachTouchDragMoveListener`）均挂接 passive `window` `touchstart` 多指守卫，第二根手指落在任意位置（含内联表格与全屏）时均立即取消并对称清理监听；`changeFullscreen` 同步停止待决/激活触屏拖选，避免按住期间切换全屏在 300ms 后进入无手指拖选态；当旧 `screen.orientation.lock()` 在新全屏会话 pending 期间先 resolve 时标记 `orientationLockedRef = true`，确保即便新锁随后 reject、退出全屏仍会调用 `unlock()`。四条路径均由单测与已杀变异钉住。
9. **待决长按守卫的表外作用域钉住（第 10 轮）：** 第 8 项声称第二指落在任意位置都会取消待决长按，但待决相位唯一的夹具把第二指落在表头。激活相位本就把第二指直接派发到 `window`，因此窗口级作用域在激活相位已被钉住、待决相位尚未。新增用例把第二指落在完全位于表格之外的元素上（且未打开任何对话框），断言守卫只注册一次、以同一 handler 移除一次、捏合 `touchmove` 未被 `preventDefault`、且无单元格进入拖选或选中态。删除监听注册、把阈值放宽到 `> 2`、把 cleanup 改成空操作，三种变异各自都杀死该用例（3/3），使作用域声称由文字变为承重。本次改动后 adaptive 套件从 26 条增至 27 条。
10. **离线导出产物 tree-shaking、旋转舞台键盘 inset 坐标映射与调宽中途取消（第 11 轮）：** `table-column-widths.ts` 将 `Intl.Segmenter` 改为首次测量非 ASCII/汉字行时懒初始化并缓存，消除模块顶层副作用导致静态导出渲染器 `export-transcript-document.js` 残留无用 `new Intl.Segmenter()` 全局变量的泄漏；在 `.landscapePortalRoot` 内，把继承自外层的 `--web-shell-visual-viewport-inset-bottom`（iOS Safari 物理底部软件键盘）正确映射到旋转 90° 舞台的水平轴（弹层 `right` / `max-width` 避让键盘，嵌套 `cellDialog` 固定 `top: 50%` 并在 `left` / `max-width` 居中避让），避免对话框被顶出视觉上沿或筛选弹层被键盘遮挡；同时在 `isLandscapeRotated` 切换与 `changeFullscreen` 时均清空 `resizingColumn`，避免拖动列宽期间切轴后发生跨轴相减跳变。以上由单测（adaptive 套件 28 条、column-widths 套件 15 条）、双引擎移动端 `@smoke` E2E（横屏 spec 7 条）与 6/6 已杀变异钉住；第 9 项的 27 条仍为该增量的历史计数。

11. **调宽与手势边界（第 12 轮）。** 正文按空白归一化之前的文本测宽。弹性列已宽于 640px 时允许逐步缩窄，但不能超过本次操作起始宽度。分隔条向辅助技术报告实际列宽和有效上限。键盘弹出时，全屏筛选框背后的会话列表滚动不应关闭筛选框。即使单元格索引复用，表头变化也应中断双击序列。

12. **组合 emoji 与筛选框滚动（第 13 轮）。** 在整个字素簇中检查 emoji 样式，包括内部 VS16 和肤色修饰符。例如 ❤️‍🔥 和 ☝🏽 各计一个宽字符，单独的 ❤ 和 ☝ 优先使用实测文本宽度。emoji 宽度仍按字素估算。GFM 单元格保留内部空格、按字面显示 `<br>`；按最长行测宽适用于 JSX 单元格中的实际换行。背景滚动不应关闭全屏筛选框，滚动表格则应关闭。

13. **窄窗格冻结列。** 还有其他可见列时，在操作列和冻结列之外为可滚动区域预留一个最小列宽，同时保留冻结列自身的最小宽度。仅限制渲染宽度，窗格变宽或取消冻结后恢复原有宽度。

14. **符号 band 覆盖与样式表下限裁定（第 25 轮）。** `table-column-widths.test.ts` 用 `¢`（U+00A2，ASCII 守卫之上第一个 `\p{Symbol}`）与 `×`（U+00D7，band 中段）钉住 Latin-1 符号 band：两者各调用 canvas 一次，两列的 `headerFloor` / `autoFitWidth` 在实测路径与无 canvas 路径上均断言绝对值。把 `codePoint > 127` 阈值抬到 255 时旧夹具存活、新夹具变红。阈值是单调的，不可能放行 `¢` 而排除 `×`：阈值 162 只排除 `¢`，上界 200 排除 `×`；把夹具消融成只剩 `¢` 后，该上界不再被 band 用例检出，因此两列各自独立承重（column-widths 套件 18 条）。另外，180px 窗格下把冻结列撑在 80px 的不是 `.headerCell` / `.cell` 上的样式表 `min-width: var(--table-column-min-width, 80px)`，而是 `<col>` 上的内联下限。真实浏览器扫了 19 个状态（3 档密度 × 冻结开/关 × 180/320/800px 窗格，外加旋转态 Pixel 7 舞台），把两条声明中和为 `0`、断言中和确已生效，每个状态的列宽均零变化；`table-layout: auto` 对照证明同一测量手段能测出 80px 下限（82px 对 30px）。在 `table-layout: fixed` 且每个可见列都有显式 `<col>` 宽度时，单元格 `min-width` 不参与列宽计算，因此没有夹具能钉住这两条声明；它们作为非 fixed 布局下的兜底保留。

15. **鼠标之外的可悬停指针（第 25 轮审计）。** 为全屏点击补的同格 `pointermove` 解除最初只放行 `pointerType === 'mouse'`。触控笔的悬停行为与鼠标一致，因此笔触发全屏点击后，窗口级解除虽清掉了抑制，但同一格内不会再产生 `mouseover`，溢出提示要等笔离开再进入才可达。已在真实 Chromium 中通过 CDP 以 `pointerType: 'pen'` 复现（锚点 `(450, 239)`，被裁剪单元格 `scrollHeight 176 / clientHeight 22`，静止计数 0，同格移动 → 无提示，重新进入 → 有提示）。守卫改为只排除 `touch`（它从不悬停）。参数化用例新增 `pen, buttons=0`（应打开）与 `pen, buttons=1`（应保持关闭）；把守卫改回 `mouse` 恰好打红 pen 打开臂，放行 `touch` 恰好打红 touch 臂，去掉 `!event.buttons` 恰好打红两个拖拽臂（adaptive 套件 42 条）。

16. **冻结列 `aria-valuemax` 的滚容器 `ResizeObserver` 钉子（第 27 轮跟进）。** 第 27 轮验证报告遗留一条非阻断建议（M5）：删除 `if (cappedColumn !== undefined) observer.observe(scroller);` 在四个表格套件共 238 条已提交单测中全部存活。`EnhancedMarkdownTable.adaptive-landscape.test.tsx` 新增 `ResizeObserver` 驱动用例钉住完整生命周期：冻结前不监听 `scroller`，两列手柄 `aria-valuemax` 均为 `"640"`；以 `clientWidth = 320` 冻结首列后首列上限为 `200`、次列保持 `640`；冻结表头宽保持 `140px` 不变时仅由 `scroller` 触发窗格扩缩（`500`、`280`、`150`、`900`），`aria-valuemax` 依次更新为 `380`、`160`、`140`（不低于当前列宽）与 `640`（不超上限）；取消冻结后不再监听 `scroller` 且恢复 `640`。7 组单点变异（删 `observer.observe(scroller)`、无条件监听 `scroller`、删 `target === scroller` 分支、删 `Math.max(..., width)` 下限保护、删 `MAX_COLUMN_WIDTH` 上限、连带限制非冻结列、以及从 effect 依赖删去 `cappedColumn`）各自只打红该新用例、其余 42 条保持全绿（adaptive 套件 43 条；第 15 项的 42 条保留为该增量的历史计数）。

17. **结构化 `ResizeObserver` 订阅、密度无关测宽 memo 拆分与导出基线重跟踪（第 27 轮评审 P3 跟进）。** 合并最新 `origin/main`（`24ca329d1ad3`）并处理 `yiliang114` 的两条非阻断 P3 性能建议：
    - **结构化 `ResizeObserver` 订阅**：抽出共享回调 `syncSeparatorAria`，`ResizeObserver` 订阅 effect 仅依赖结构输入（`shell`、`orderedVisibleColumnIndexes`、`cappedColumn`），使拖拽每帧 rAF 提交列宽时不再拆建或重新 `observe()` 任何表头；同时以非拖拽态 `useLayoutEffect`（`resizingColumn !== null` 时跳过）在自动适配或切换密度修改 JSX `aria-valuenow` 但冻结列渲染宽仍被夹住不变时将其同步回实测 `offsetWidth`。
    - **密度无关测宽 memo 拆分**：`table-column-widths.ts` 导出 `measureAdaptiveColumnText(columns, shell?)` 与 `computeAdaptiveColumnMetricsFromMeasurements(measurements, density)`（`computeAdaptiveColumnMetrics` 组合两者保持兼容），`EnhancedMarkdownTable.tsx` 将文本测宽缓存按 `[shell, table.headers, table.rows]` 建立，使切换密度仅执行廉价档位算术，不再重复执行 `cellReadableText`、字素分割、canvas 符号测宽或数组排序。
    - **回归钉子与导出基线**：`EnhancedMarkdownTable.adaptive-landscape.test.tsx` 新增两条用例（adaptive 套件 45 条；第 16 项 43 条保留为该增量的历史计数）钉住拖拽多帧零重订、冻结列双击重置/自适应后的 `aria-valuenow` 同步，以及 `standard → compact → comfortable` 切换全程仅调用 1 次 `measureText`；10 组单点变异（M5a–M5g 加上将 `columnWidths` 放回 RO 依赖、关掉非拖拽同步、将 `density` 放回测宽 memo）全部击杀（10/10）。合入 `origin/main`（`24ca329d1ad3` 单独为 `2,197,686` B，距原 `2,197,802` B 硬上限仅剩 116 B）叠加 `Markdown.tsx` 流式 `PlainMarkdownTable` 的 `+158` B 增量后，本机 Node 26.12.1、容器 Node 22.23.5 与 CI Node 22.24.0（run `49085853395`）三端一致测得 `2,197,844` B（零禁用输入、第三方输入逐字节不变），故将 `packages/web-templates/src/export-html/build.mjs` 中 `MEASURED_DOCUMENT_RUNTIME_BYTES` 重跟踪至 `2_197_844` 并保留派生 `+ 713` / `+ 1_713` 余量。

## 验收标准

- 流式输出中仍按 Markdown 解析的表格（`isStreaming === true`；超过 32,000 字符时既有的纯文本回退不变）使用 `table-layout: fixed` 保持列宽稳定不闪烁；静态 `basic` 表格保持 `table-layout: auto`。
- 落定态 `EnhancedMarkdownTable` 根据表头与单元格内容自适应分配列宽，不再按 `160px` 下限等宽平分；短列紧凑、长列获得明显更宽展示空间。
- 手动拖拽/键盘调宽、尾列填充以及「重置」（同步清空手动列宽）均与自适应列宽协调一致。
- 在移动端竖屏触屏设备上（`(hover: none) and (pointer: coarse)`、`width < height` 且 `width <= 640`），点击表格左上角全屏按钮自动以横屏展示（视口仍为竖屏时带 `data-table-fullscreen-landscape="true"` 与旋转安全区内边距），工具栏、菜单与单元格详情在旋转态内可用，物理横置手机时自动解除 CSS 旋转，退出全屏无残留。
- 桌面视口（含 `390×844` 桌面窄窗格）进入全屏时绝不旋转。
- 触屏单指滑动原生滚动不误触框选；轻点选中单格；长按 `300ms` 后拖动可框选多格。
