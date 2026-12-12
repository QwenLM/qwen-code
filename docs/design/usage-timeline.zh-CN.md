# Web Shell 执行时间线

[English](usage-timeline.md) | [简体中文](usage-timeline.zh-CN.md)

## 问题与范围

累计耗时无法展示并行活动。工具耗时可能含审批。在 `TokenUsagePanel` 的 `TimeSection` 后增加 `UsageTimeline`，没有模型时也可独立显示。读取会话统计中的可选字段 `status.executionSpans` 与 `status.executionSpansTruncated`，不重复定义后端类型。没有有效 `status.executionSpans` 时隐藏视图。

## 决策

只使用记录的 Unix 毫秒。按 ID 去重，按时间排序，将半开区间裁剪到窗口内。每项活动独占一行，共用时间轴。按 Agent 身份分组（缺少 ID 表示主 Agent）。显示本地日期和时间。Agent 外层区间仅提供上下文。经过时间等于窗口宽度。累计工作时间累加模型与工具耗时，包括并行调用及内含的审批时间。等待时间取所有 Agent 显式等待的并集。这些指标可重叠。不从空档推断工作或等待，不扣除无关联的等待。当 `executionSpansTruncated` 为真时，独立展示区间截断提示。

使用两个带标签的原生滑块支持触屏和键盘。可放大选区，固定一个绝对区间与另一个区间比较。刷新时重新计算两者。丢弃越界区间，切换会话时重置。提供本地化标签和条形图的等价文本。

## 验收与待确认事项

测试裁剪、并行等待、空窗口、放大、比较、刷新、截断提示显隐切换和旧版降级。用窄屏触屏浏览器连接真实 `qwen serve` 验证模型、工具、子 Agent 与审批等待区间。历史保留上限会将可见时间线截断为近期区间。
