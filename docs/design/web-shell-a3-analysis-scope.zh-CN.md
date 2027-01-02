# Web Shell A3：表格分析范围

[English](web-shell-a3-analysis-scope.md) | [简体中文](web-shell-a3-analysis-scope.zh-CN.md)

## 问题与范围

图表展示输入规模，有时还展示裁剪后的规模。两者都不能代表来源总量。图表和列统计共享同一段前缀样本，与独立的工具栏统计不同。保持采样策略、面板布局、结果卡、草稿载荷和数据读取不变。

## 决策与集成

- `TableSelection` 携带可选的 `totalRows`、`returnedRows`、`filteredRows`。`markdown.ts` 的总量仅指消息内表格。`DelimitedTablePreview.tsx` 按表头处理后的数据行计数，截断或外部传入的预览不推断文件总量。显式选区也保留生效的筛选行数。计数纳入 `TableSelectionAction` 的键，避免元数据变更后仍显示旧快照。
- `chart-data.ts` 在 `ChartSample` 上提供 `scope`。使用输入维度和实际数组长度，省略量以输入而非来源为基准。仍最多取当前顺序前 100 行、前 20 列。不额外读取单元格。`TableChart` 在原有无效值计数旁显示本地化范围，无度量时也可见。面板已同时包含此图表与列统计。
- S9 的 `scope.input` 为 `result`，读取 `selection.totalRows`、`selection.result.returnedRows` 和 `selection.previewTruncated`。只显示一次返回行数与总量，不将预览标为选区。保留类型化 `values`，区分 NULL、空白字符串、零和 false。W2 统计仍在独立预算内覆盖完整显式选区。总量未知就明确标注，不推断完整性，缺少的中间计数不显示。W8 可复用 `sample.scope`，无需再次采样。不增加协议，无待决事项。

## 验证与验收

测试未知与已知总量、筛选结果及其子选区、刚好达到上限、单维或双维超限、预览截断及无度量。验证最多读取 2,000 个单元格，展开列统计不增加读取。检查桌面和窄屏触控布局的状态提示换行可读、不依赖悬停。
