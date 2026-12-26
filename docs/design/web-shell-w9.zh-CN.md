# Web Shell：图表与表格定位

[English](web-shell-w9.md) | [简体中文](web-shell-w9.zh-CN.md)

## 缺口与范围

W4 提供独立的推荐建议，点详情不能返回源行。仅在 Markdown、CSV 和 TSV 当前视图内定位。快捷问题也复用类型化结果样本，保留 NULL、空白、零和 false，清除点地址，结果始终至少省略一行（单行仅引用结构）。统计直达与固定图表独立；选区移动后，固定样本禁用草稿操作。不新增读取、请求或图表类型，不改采样和 Composer 核心。

## 设计

- `TableChart` 区分显式选区行高亮和已按下的点。Markdown 停靠面板在同视图选区移动时保持绘图样本，数据、筛选、排序或归属变化时失效。遮罩下的预览网格不可交互。
- `ChartPoint` 提供显式返回，避免打断查看。`TableChartAction` 释放浮层后，`EnhancedMarkdownTable` 或 `DelimitedTablePreview` 按原始行身份而非绘图偏移选择并显示指标格。
- `AnalysisQuickActions` 复用现有前 100 × 20 样本。`selectionTag` 仅引用推荐列、最多五行。`TableSelectionAction` 在两次同步编辑前检查当前作用域、权限、选区、编辑器能力和命令模式。末尾追加保留原文。保证拒绝时不写入，不提供编辑器异常的事务回滚。

## 验收与开放问题

桌面和触屏验证筛选排序后的重复标签、选区变化、拒绝草稿及保留原文并追加可见问题与单个受限引用。不发送或获取数据。无待定决策。
