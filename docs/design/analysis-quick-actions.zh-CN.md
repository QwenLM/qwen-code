# A4：基于样本的分析草稿

[English](analysis-quick-actions.md) | [简体中文](analysis-quick-actions.zh-CN.md)

## 缺口与边界

ChartPoint 可以引用数据点，但回调无法追加问题。不借用选区元数据承载问题，不改共享图表、选区或输入框代码。在 `client/components/table-analysis` 交付独立组件；`TableChart` 在收到 `onDraft` 回调时条件挂载（W9 已在 `TableChartAction` 与 `TableSelectionAction` 中接线）。

## 规则与草稿

`analysis-quick-actions.ts` 仅读取 `chartSample`（最多 100 行 × 20 列）。依次优先推荐空白检查、ISO 日期与指标趋势、类别与指标排名、存在正值的非负占比、变化数值的潜在异常。按稳定列顺序最多推荐三项。推荐是问题而非结论，预览无法保证类型和可加性。

`AnalysisQuickActions.tsx` 用本地化按钮和列字母，不直接拼接原始表头。仅激活时为相关列生成 `selectionTag`（最多五行预览，沿用转义和省略标记）和仅针对样本的可见问题。引用证据可能少于推荐样本。不查询、不调用模型、不提交。

## W9 交接与验收

在分析摘要附近挂载，传当前 `selection: TableSelection` 和 `onDraft({ text, tag }): boolean`。仅在交互态提供。点击时复核会话、版本、编辑器可用性及 Shell/命令模式。拒绝时返回 false 且不修改；成功则顶部添加引用、末尾追加文本，保留原草稿并展示、聚焦编辑器。禁止绑定发送。W9 已将操作挂在图表摘要下方，传入现有类型化样本。结果卡保留原结果元数据，不携带点地址：至少省略一行，单行只引用结构。不为结果卡推断定位目标。

测试规则边界、受限引用、拒绝和切换选区。浏览器夹具检查亮暗主题的键盘和触屏操作，渲染零写入，每次激活一份可见草稿。集成后再验真实编辑器。
