# Web Shell CSV/TSV 表格预览与电子表格预览体验升级

[English](web-shell-spreadsheet-and-csv-preview.md) | [简体中文](web-shell-spreadsheet-and-csv-preview.zh-CN.md)

- **状态**：已实现
- **日期**：2026-12-14
- **范围**：`packages/web-shell` 中 `.csv`、`.tsv` 与 `.xlsx` 的产物及工作区文件预览

## 问题陈述

Agent 在任务执行过程中经常产出 `.csv`、`.tsv`、`.xlsx` 表格类文件，但 Web Shell 原有文件预览存在四项明显短板：

1. **`.csv` / `.tsv` 缺少表格预览**：原有 `isExcelFile` 仅识别 `.xlsx`，打开 `.csv` / `.tsv` 产物或工作区文件时只能以 CodeMirror 原始文本展示，遇到带逗号的引号字段、转义双引号和单元格内换行时极难按列阅读；同时，以 `kind: 'document'` 登记的 `.csv`/`.tsv` 产物还会落入 `isDownloadOnlyWorkspaceArtifact`。
2. **`SpreadsheetPreview` 列宽写死 `160px`**：`.xlsx` 预览将所有列固定为 `160px`（`sheet.columns * 160`）且忽略工作表自带列宽，导致编号、代码等窄列浪费横向空间，而说明、备注等宽列被过度折行。
3. **深色主题下的刺眼纯白板**：`SpreadsheetPreview` 对所有未设置样式的单元格硬编码 `color: '#000000'` 与 `backgroundColor: '#ffffff'`，在深色主题 Web Shell 中形成突兀的白底块。
4. **仅靠 hover `title` 展示完整内容与公式**：长文本和 Excel 公式（`=SUM(...)`）只能通过鼠标悬停 `title` 查看，在手机/触屏设备上完全不可见，也无法单独复制值或公式。

## 目标

- 为 `.csv` / `.tsv` 文件（产物页、工作区 `@file` 引用、文件浏览器预览及附件）提供默认虚拟化表格预览，支持一键切换「表格 / 源码」视图并保留下载能力。
- 对 `.xlsx` 预览（`SpreadsheetPreview`）完成三项体验升级：
  - 支持读取 Excel 工作表显式列宽 + 未设置列的内容自适应列宽 + 表头拖拽/双击调整列宽。
  - 深色/浅色主题语义适配：未显式着色的单元格跟随 Web Shell 语义主题色，显式着色的单元格在保证对比度的前提下保留工作簿配色。
  - 触屏与键盘均可用的「单元格详情 / 公式栏」（`SpreadsheetCellInspector`），支持查看地址/公式/完整值、一键复制值或公式及弹窗展开长文本。
- 严格控制 `ArtifactPanel.tsx` 行数增量，并与 Markdown 表格相关模块（`EnhancedMarkdownTable.tsx`、`table-column-widths.ts` 等）保持完全正交。
- 通过 transcript stub 将所有新增交互式文案排除在 `packages/web-templates` 导出 HTML 转录文档运行时之外，保持导出体积门禁通过。

## 非目标

- 不在 Web Shell 内支持编辑或回写 `.csv`、`.tsv`、`.xlsx` 文件。
- 不在浏览器端执行未计算 Excel 公式的求值引擎。
- 不支持旧版二进制 `.xls` / `.xlsb` 或 `.ods` 格式。
- 不修改 Markdown 表格渲染实现（`EnhancedMarkdownTable.tsx`、`table-column-widths.ts`、`use-table-landscape-fullscreen.ts`、`Markdown.tsx`、`ManagedAgentWebShell.tsx`）。

## 设计方案

### 1. RFC 4180 CSV/TSV 解析模块（`delimited-table-parser.ts`）

零外部依赖、严格遵守 RFC 4180 的解析器，负责：

- 完整支持双引号包裹字段（含逗号、制表符、单元格内 `\n` / `\r\n` 换行）、转义双引号（`""` -> `"`）、空引号字段、行尾分隔符、末尾换行不产生幽灵空行，以及未闭合末尾引号的安全容错。
- 自动剥离 UTF-8 BOM（`\uFEFF`）。
- 自动分隔符判定（`detectDelimiter`）：`.tsv` / `text/tab-separated-values` 选用 `\t`；`.csv` / `text/csv` 默认选用 `,`（若采样行中无未加引号的逗号且存在制表符则回退为 `\t`）；无扩展名输入在前 20 条逻辑记录内忽略引号内容，综合行列一致性判定 `,` 与 `\t`。
- 与 Excel 预览同级的内存与计算安全上限：
  - `MAX_DELIMITED_PREVIEW_BYTES = 10 MiB`
  - `MAX_DELIMITED_SOURCE_BYTES = 4 MiB`（与 `FileArtifactPreview` 对齐）
  - `MAX_DELIMITED_PREVIEW_CELLS = 100,000`（按矩形网格面积 `rows.length * columnCount` 严格控界）
  - `MAX_DELIMITED_PREVIEW_ROWS = 50,000`
  - `MAX_DELIMITED_PREVIEW_COLUMNS = 500`
- 提供 RFC 4180 TSV 剪贴板序列化（`serializeRowsAsTsv`）与智能数值/自然序比较（`parseSortableNumber`、`compareDelimitedCells`）。

### 2. 共享自适应列宽模块（`spreadsheet-column-widths.ts`）

- 只读导入 `../messages/table-column-widths.ts` 的 `estimateTextWidthPx`，不修改该文件。
- 通过 `excelCharWidthToPx(width) = clamp(Math.round(width * 8 + 12), 72, 420)` 将 Excel 工作表列字符宽换算为像素并夹在 `[72px, 420px]`。
- 对未显式指定宽度的列（同时适用于 `.xlsx` 与 `.csv`/`.tsv`），采样前 200 行文本估算宽度并取 P90 与表头宽度较大值，夹在 `[72px, 420px]`（全空列默认 `96px`）。
- 双击列头分隔条触发 `computeAutoFitSpreadsheetColumnWidth`，在最多 500 行样本内适配最大内容宽度（上限 `640px`）。
- 在 `table-fixed` + `min-w-full` 下，`<colgroup>` 为行号列与**所有**数据列设置精确宽度，再追加一个 trailing filler `<col>`（配对应空单元格）吸收剩余视口空间。这使每列（含最后一列）均可拖拽/双击调宽，行号列宽严格精确，窄表仍铺满容器。
- 列宽调整逻辑统一收敛到共享 `useSpreadsheetColumnResize` hook（pointer capture + id 过滤、键盘 ArrowRight/Left ±16px / Home / End、auto-fit、卸载清理）。

### 3. 共享单元格详情 / 公式栏（`SpreadsheetCellInspector.tsx`）

- 固定在 `SpreadsheetPreview` 与 `DelimitedTablePreview` 的可滚动表格上方。
- 展示单元格地址（如 `B4`，Excel 合并单元格展示完整范围如 `A10:C10`）、CSV 表头列名（开启首行表头时）、`fx` 公式徽标与表达式（`=SUM(...)`）以及计算/展示值。
- 提供一键「复制值」、一键「复制公式」（存在公式时）、一键「查看完整内容」（使用接入 `useWebShellPortalRoot()` 的 `Dialog` 弹窗展示完整可复制多行文本与公式）以及「取消选中」。
- 同时支持鼠标点击、触屏轻点与键盘操作（`Enter`/`Space` 选中，`Escape` 取消选中并阻止关闭外层移动抽屉）。

### 4. `SpreadsheetPreview` 升级（`excel-preview-parser.ts`、`excel-preview-types.ts`、`SpreadsheetPreview.tsx`）

- `projectExcelSheet` 以 `O(columns)` 读取 `sheet._columns[0..columns-1]`，不触发 ExcelJS 的 `model` getter 也不扫描稀疏 `XFD` 列，输出可选字段 `columnWidths?: (number | undefined)[]`。
- 单元格色彩解析（`resolveSpreadsheetCellStyle`）：
  - **未指定显式前景色与背景色**（含被 `unsupportedColors` 因缺前景色而清除填充的单元格）：继承 Web Shell 语义主题色（`bg-card text-foreground border-border`），彻底告别深色模式刺眼白板。
  - **同时具备显式前景色与背景色**：原样保留工作簿配色。
  - **仅有显式前景色、无背景填充**：配对 `#ffffff` 画布，防止深色模式下显式深色字体（如 `#000000`）不可见。
  - **仅有显式背景色、无前景色**：回退至 Web Shell 语义主题色，保障文字对比度。
- 继续保持 `SpreadsheetPreview` 懒加载分块与内联 worker 边界（由 `build-artifact.test.ts` 校验）。

### 5. CSV/TSV 表格预览（`DelimitedTablePreview.tsx`）与面板接入

- 默认虚拟化表格视图（`@tanstack/react-virtual`），提供：
  - **表格 / 源码** 分段切换（切换至源码时通过 `renderSource` 复用既有 `FileArtifactPreview` / `PierreFilePreview`，不重复拉取文件）。
  - 格式徽标（`CSV` / `TSV`）、行数/筛选命中数、实时表内搜索（带清除按钮）、**首行作表头**开关、列排序（`none -> asc -> desc -> none`，空值恒置尾）以及**复制表格**（将当前筛选/排序结果序列化为 TSV 写入剪贴板）。
  - 共享 `SpreadsheetCellInspector` 与自适应/可拖拽列宽。
- 接入点：
  - `artifactUtils.ts`：新增 `isDelimitedTableFile`，`artifactKindLabel` 补 `.tsv -> TSV`，在 `isDownloadOnlyWorkspaceArtifact` 中对 CSV/TSV 放行（仍保持 `image/svg+xml` 拦截）。
  - `ArtifactIcon.tsx`：将 `.tsv` 与 `text/tab-separated-values` 映射到 `csv` 图标。
  - `WorkspaceFileBrowser.tsx`：右键菜单「预览」项加入 `isDelimitedTableFile`。
  - `ArtifactPanel.tsx`：极小改动（净增 +11 行），在 `WorkspaceFilePreview` 中分发 `'delimited'` 预览类型（将 `isHtmlArtifact` / `isMarkdownArtifact` 与 `delimitedPreviewKind` 移入 `artifactUtils.ts`，保留 `WorkspaceFileDownloadFrame` 下载条）。

### 6. 国际化与转录导出体积控制

- 所有新增文案使用独立前缀 `spreadsheet.*` 与 `csv.*`，集中在 `packages/web-shell/client/components/artifacts/spreadsheet-messages.ts`，补齐 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 全部 5 个语言目录。
- 配套 `spreadsheet-messages.transcript-stub.ts` 并在 `vite.lib.config.ts` 注册替换，确保新增交互式文案不进入 `packages/web-templates` 导出 HTML 文档运行时 JS。

## 约束与风险

- **文件体积棘轮**：`ArtifactPanel.tsx` 净增 +11 行，远低于 >5,000 行生产文件 diff 级 `+30` 行上限；所有新增测试文件均低于 `check-test-file-size.mjs` 的 `1,000` 行绿灯阈值。
- **ExcelJS 懒加载隔离**：`DelimitedTablePreview`、`SpreadsheetCellInspector` 与 `spreadsheet-column-widths` 不导入 `SpreadsheetPreview` 或 `exceljs`。
- **超大 CSV 文件防护**：超过 `10 MiB` 在 `stat` 阶段快速失败，不读取文件内容；`4 MiB`–`10 MiB` 可在虚拟化表格视图预览，切至源码视图时显示上限提示，避免 CodeMirror 卡死。

## 验证计划与验收标准

- **单元测试（Node 22）**：
  - `delimited-table-parser.test.ts`：RFC 4180 引号/转义/多行/BOM、自动分隔符判定、单元格/行/列上限、TSV 序列化、数值排序、Excel 列宽换算与自适应列宽。
  - `spreadsheet-messages.test.ts`：5 语种键对齐、前缀校验、`zh-TW` 零简体制字守卫、transcript stub 结构校验。
  - `DelimitedTablePreview.test.tsx`：表格/源码切换、TSV 识别、首行表头开关、排序、搜索过滤、单元格详情与弹窗、复制单元格与表格、10 MiB / 4 MiB 上限及 `zh-CN` 渲染。
  - `SpreadsheetPreview.ux.test.tsx`：深/浅主题语义色与显式色彩对比守卫、Excel 列宽与自适应列宽、拖拽/双击调宽、公式栏与合并范围详情及 `zh-CN` 渲染。
  - 既有套件：`SpreadsheetPreview.test.tsx`、`excel-preview-parser.test.ts`、`artifactUtils.test.ts`、`ArtifactIcon.test.tsx`、`ArtifactPanel.download-bar.test.tsx`、`WorkspaceFileBrowser.test.tsx`、`i18n.test.ts`、`build-artifact.test.ts`、`dialog-keyboard-centering.test.ts`。
- **Playwright E2E（独立端口 dev server）**：
  - `web-shell.spreadsheet-csv.spec.ts`：深色/浅色 `.xlsx` 主题色、列宽、公式栏与剪贴板/弹窗；`.csv`/`.tsv` 表格预览、排序、搜索、复制、表格/源码切换与下载；移动端 390px 窄屏无横向溢出。
  - 既有 `web-shell.excel-preview.spec.ts`：更新 `missingForegroundCell` 断言以验证深色语义色，整套通过。
- **静态与构建门禁**：`npm run build`、`npm run typecheck`、`oxlint` / `eslint`、`prettier --check`、`node scripts/ts-file-size-ratchet.mjs`、`node .github/scripts/check-test-file-size.mjs`，以及 `packages/web-templates` 文档导出构建体积门。
