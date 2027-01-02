# Web Shell 表格长文本阅读体验、单元格弹窗与数值排版设计

> English version: [web-shell-table-readability-and-numeric-alignment.md](./web-shell-table-readability-and-numeric-alignment.md)

- **状态：** 已实现
- **范围：** `packages/web-shell/client/components/messages/` 及其同置测试、`packages/web-shell/client/e2e/` 规格与 `packages/web-shell/client/test/`（Web Shell Markdown 表格体验改进切片 B）。仅交互式 Web Shell：导出 HTML 转录强制基础表格渲染器（`PlainMarkdownTable`），本文描述的截断单元格、等宽数字、量纲排序与单元格弹窗不出现在导出文档中；导出转录 JS 体积门仍约束共享 bundle。

## 1. 背景与问题

`EnhancedMarkdownTable` 服务于交互式 Web Shell 会话（导出 HTML 转录强制基础渲染器，不在这些行为范围内）。在真实工程表格（评测基准汇总、PR 列表、耗时/内存报表、错误矩阵）中，当前存在三类体验缺口：

1. **60 字符截断断崖：** 数据单元格原先以硬编码阈值 `value.length > 60 || lineCount > 3` 决定是否折叠和挂载溢出提示，且折叠后统一施加 `-webkit-line-clamp: 1`。这导致 55 字符单元格在窄列中折成 3–4 行完整展示且无溢出提示，而 61 字符单元格反而骤然压成单行。
2. **单元格详情弹窗排版压抑 & 触屏双轻点仅限旋转横屏：** 双击打开单元格详情弹窗时，内容框固定使用 `font-semibold` 和 `max-h-[200px]`，长段说明、报错堆栈与代码片段全部加粗且在大屏/全屏下也被限制在 200px 高度内滚动。此外，触屏合成双轻点仅在 `isLandscapeRotated` 为真时启用，普通竖屏内联表和竖屏全屏表在 iOS/WebKit（不保证由两次触摸合成 `dblclick`）下双击单元格常常无响应。
3. **工程/指标表格缺少等宽数字、自动右对齐与带单位数值能力：** `.cell` 未启用 `font-variant-numeric: tabular-nums`；数值列在 Markdown 未显式写 `---:` 时默认左对齐；`parseNumber` 仅支持纯数字、货币和 `%`，导致耗时（`900 ms`、`1.2 s`）、字节体积（`120 KB`、`1.5 MB`、`512 KiB`、`1.5 MiB`）、倍率（`1.5x`、`2.3×`）与带 `+` 差值（`+12`、`+3.5%`、`+120 ms`）按字典序错排且无法得出选区统计。

## 2. 目标与非目标

### 目标

- 消除 60 字符截断断崖，未展开长文本时按密度施加柔和的多行截断，并让任意实际溢出的单元格都可触发溢出提示和工具栏展开能力。
- 优化单元格详情弹窗排版（常规字重、适配常规视口与旋转横屏舞台的响应式高度、标题展示所属列名），并将触屏双轻点打开详情推广到全部触屏路径，同时严格维持防误触取消点与防重复触发守卫。
- 抽出纯逻辑模块 `table-value-format.ts` 承接量纲感知的数值解析、排序比较、数值筛选、数值列识别与同族选区统计；为 `.cell` 开启 `tabular-nums`，并对未显式指定对齐的数值列自动按逻辑尾端对齐（`text-align: end`）。
- 净减少 `EnhancedMarkdownTable.tsx` 行数，并将 `web-templates` 导出文档运行时 JS 增量控制在体积预算内。

### 非目标（归属并行切片 A / C）

- 不修改 `ManagedAgentWebShell.tsx`，不新增首列冻结工具栏按钮、不改表头点击排序行为、不新增全表搜索/一键清筛选控件、不添加横向滚动渐隐阴影，不修改 `packages/web-shell/client/components/artifacts/*`。

## 3. 设计方案

### 3.1 统一按密度柔和多行截断与溢出探测

- 在 `EnhancedMarkdownTable.module.css` 中按密度定义 CSS 自定义属性 `--table-cell-max-lines`：
  - `.densityCompact`：`2`
  - `.densityStandard`：`3`
  - `.densityComfortable`：`3`
- `.cellContentCollapsed .cellText` 与 `.detailValueCollapsed .detailValueText` 统一使用 `-webkit-line-clamp: var(--table-cell-max-lines, 3)` 和 `line-clamp: var(--table-cell-max-lines, 3)`。
- 在 `!longTextExpanded` 状态下，所有非空数据单元格与行详情值均应用柔和折叠样式并挂载 `data-overflow-tooltip="cell"` / `"detail-value"`。`TableOverflowTooltip` 本身已通过 `isElementOverflowing` 判定真实 DOM 溢出，因此未溢出的短单元格不会渲染任何 tooltip DOM 或产生裁剪副作用，而在窄列中实际溢出的短单元格（即使 <= 60 字符）悬停时可直接弹出完整内容。
- 工具栏「展开文本 / 收起文本」按钮的可见性由三部分共同决定：
  1. 静态文本估算（`value.length > 60 || lineCount > DENSITY_MAX_LINES[density]`），保证在无真实布局引擎的 jsdom 环境下与既有单测契约完全兼容；
  2. 真实 DOM 溢出测量（`hasMeasuredOverflow`），复用到既有的表头 `ResizeObserver` 回调中（零新增 `ResizeObserver` 实例、列宽拖拽帧零拆建）并配合 `useLayoutEffect` 在结构/密度/列宽以及稳定的 `detailColumns` 集合（打开的行详情切换展示列时重测新挂载的详情值）变化时重测；
  3. 展开态（`longTextExpanded === true`）且表格非空时保持「收起文本」按钮可见。
     静态字符启发式仅在无布局环境（如 jsdom）驱动该 affordance；真实浏览器中 affordance 只跟随实测溢出，故适配列宽的长单行单元格不提供 Expand。展开时复位实测溢出标志，使空过滤表不再残留 Collapse。

### 3.2 单元格详情弹窗排版与全触屏双轻点

- **弹窗布局与排版：**
  - `DialogContent` 采用 `flex flex-col sm:max-w-2xl`，保留 `dialog.tsx` 自带的键盘安全区 `max-h` 与 `overflow-y-auto` 兜底滚动约束不覆写。
  - 内容容器从 `font-semibold max-h-[200px]` 改为 `font-normal` 与 `.cellDialogValue`（`min-height: 100px; max-height: min(60dvh, 480px)`），并在旋转横屏全屏舞台下通过 `.landscapePortalRoot .cellDialogValue`（`min-height: 48px; max-height: min(55dvw, 260px)`）确保标题栏和底部按钮永不溢出舞台高度。
  - 弹窗标题通过独立前缀键 `markdownTable.readability.cellDialogTitle` 补齐全部 5 个语言目录（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`，其中非核心转录语言放交互式目录），在保留基础标题前缀的同时展示所属列名（如 `当前字段值 · 耗时` / `Current field value · Latency`）。
- **全触屏双轻点：**
  - `endTouchSelection` 去掉 `isLandscapeRotated` 限制，凡是有效行上的单指快速轻点均纳入 350 ms 同单元格（`row.key` + `columnIndex`）双轻点检测，覆盖竖屏内联表、竖屏全屏表与旋转横屏全屏表。
  - 在全部中断入口清除 `lastTapRef`：`tableShell` 根节点的 `onTouchStart`（覆盖内联与全屏下的工具栏/表头/空白区以及任意其他触控点）、滚动（`onScroll`）、滑动超 `TOUCH_SCROLL_SLOP_PX`（8 px）、多指触控、`touchcancel`、排序/筛选/行详情操作、全屏与旋转切换以及表结构变化；`onMouseDown` 刻意**不**清除 `lastTapRef`，避免触屏浏览器在首次轻点 `touchend` 后紧接着派发的兼容 `mousedown` 抹掉首次轻点记录。
  - 触屏双轻点触发打开弹窗时执行 `event.preventDefault()` 并设置 500 ms 的 `suppressSyntheticDoubleClickUntilRef` 窗口，`onDoubleClick` 处于该窗口内直接忽略，防止触屏浏览器后续派发的兼容 `dblclick` 重复打开或重置弹窗状态，同时不影响桌面端双击。

### 3.3 量纲感知数值模块、等宽数字与自动右对齐

- 抽出 `packages/web-shell/client/components/messages/table-value-format.ts`，集中承载 `parseNumericValue`、`areDimensionsComparable`、`compareCellText`、`matchesNumberFilter`、`isMostlyNumericColumn`、`getSelectionRowBounds`、`getSelectedColumnIndexes`、`getSelectionStatistics` 与 `formatSelectionStatistic`。
- **支持量纲与基准换算：**
  - `number`：支持 `+`、`-`、Unicode `−` 符号、无前导零小数（`.5`）、逗号或空格千分位且首组无前导零（`1,234.56`、`1 200.50`；`0,123` 视为歧义拒绝）。
  - `percent`：带符号百分比换算为小数比例（`75%` → `0.75`、`+3.5%` → `0.035`）。
  - `currency`：单一前置或后置货币符号（`$`、`€`、`£`、`¥`、`₹`），允许至多一个正负号（`-$10`、`$-10`、`+$25`、`950 €`）。
  - `duration`：大小写敏感的 `ns`、`µs`、`μs`、`us`、`ms`、`s`、`min`，统一换算至毫秒。
  - `bytes-base`（`B`）、`bytes-dec`（`KB`、`kB`、`MB`、`GB`、`TB`，1000 进制）与 `bytes-bin`（`KiB`、`MiB`、`GiB`、`TiB`，1024 进制），换算至字节。
  - `multiplier`：`x`、`X`、`×`，全选 `×` 时保留 `×` 符号。
- **严格防误伤守卫：** 所有解析正则均整串锚定且区分大小写。非数值或歧义文本（`v2.0`、`#123`、`2026-12-14`、`10a`、`foo12ms`、单独 `s`/`B`、`10b`、`10kb`、`10Mb`、`10S`、`10m`、`10h`、`1.2.3`、`1,2`、`12 34`、`$$10`、`-$-10`、`1e5` 等）统一返回 `null`。
- **scalar 可加性与 percent 过滤：** scalar 族内仅当选区全为同一种（全纯数、全 percent、或同一货币符号）才发布总和/均值；`$10` 混 `€20`、`50%` 混 `42` 只报计数不给聚合。percent 单元格上的纯数字过滤统一按百分比点单刻度单调解释（`50` 视为 50%、`0.5` 视为 0.5%，`75%` 满足 `gte 75` 不满足 `gt 75`），`between` 上下界同刻度，跨 1 边界不会发生刻度切换；仅当过滤量纲能与列中至少一个可解析选项量纲比较时才生效（混合纯量/单位列可应用单位过滤，全单位列忽略纯数字过滤，全部选项均不可解析时按不生效失败关闭），而非把表滤空。
- **排序、筛选与统计的量纲隔离：**
  - `compareCellText` 为字典式全序：数值单元格排在文本单元格之前，数值单元格按量纲族秩（`scalar`、`duration`、`bytes`、`multiplier`）再按换算后量值排序，locale 仅作同值 tie-break。若跨族逐对混用数值与 locale 比较会使比较器非传递（如 `900 ms < 1.2 s < 2 KB < 900 ms`），导致 `Array.sort` 顺序依赖引擎；全序保证混族列排序确定。`matchesNumberFilter` 仅在同比较族内按换算后基准值比较。
  - `getSelectionStatistics` 输出 `canAggregate`：同族选区自动聚合与自适应单位格式化（如 `900 ms + 1.2 s` → `2.1 s`、`120 KB + 1.5 MB` → `1.62 MB`、`512 KiB + 1.5 MiB` → `2 MiB`，`B` 可自然融入纯十进制或纯二进制字节选区）；不同量纲混选（如耗时 + 字节、十进制字节 + 二进制字节、耗时 + 纯数字）保留 `Selected`、`Non-empty`、`Numeric` 计数，同时置 `canAggregate = false` 安全隐藏 `Sum`/`Average`/`Min`/`Max`，避免跨量纲乱加总。负值聚合直接以带符号数值交给 `Intl.NumberFormat` 格式化（货币符号环绕 locale 符号段放置），使 RTL 语言保留双向隔离符而非手工拼接 ASCII 连字符。
- **排版与对齐：**
  - `.cell` 开启 `font-variant-numeric: tabular-nums`。
  - 对 `isMostlyNumericColumn` 为真的列，当 Markdown 未显式指定 `header.textAlign` / `cell.textAlign` 时，分别添加 `.numericHeaderCell` 与 `.numericCell`（`text-align: end`，表头文本配 `flex: 1 1 auto; text-align: end`），遵守 LTR/RTL 逻辑对齐且不影响行详情面板。

## 4. 验证与验收标准

- **单元测试：** `table-value-format.test.ts`（解析、防误伤矩阵、量纲排序/筛选、同族与混选统计）与 `EnhancedMarkdownTable.readability-numeric.test.tsx`（CSS 契约、55 字符与 65 字符无断崖、DOM 溢出按钮、弹窗排版与 5 语言列名标题、竖屏内联与非旋转全屏双轻点及全部取消点/防重复触发、自动右对齐与显式对齐优先级），以及全部既有 `EnhancedMarkdownTable*.test.*`、`dialog-keyboard-centering.test.ts` 与 `i18n.test.ts`。
- **真实浏览器 Playwright E2E：** `packages/web-shell/client/e2e/web-shell.table-readability.spec.ts`，使用本 worktree 独立端口 dev server 覆盖桌面与移动竖屏真实渲染；`packages/web-shell/client/e2e/web-shell.table-readability.real-daemon.spec.ts` 启动真实 `qwen serve` 二进制（隔离 HOME 与本地 OpenAI 兼容 wire stub），在真实浏览器中验证 transcript 回放与单元格交互。
- **仓库门禁：** `npm run build`、`npm run typecheck`、定向 ESLint/Prettier、`node scripts/ts-file-size-ratchet.mjs`、`node .github/scripts/check-test-file-size.mjs` 及 `web-templates` 导出文档运行时体积门。合并后树在导出文档渲染器实测 2,153,787 injected JS bytes，因此在 `packages/web-templates/src/export-html/build.mjs` 记录该合并树测量并将 `MEASURED_DOCUMENT_RUNTIME_BYTES` 重新钉定为 2,153,787（warning 2,154,500，ceiling 2,155,500），沿用既有 713/1,713 边距。
