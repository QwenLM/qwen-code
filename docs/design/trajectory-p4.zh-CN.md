# 轨迹 P4：趋势与执行洞察

[English](trajectory-p4.md) | [简体中文](trajectory-p4.zh-CN.md)

## 问题与范围

Web Shell 概览展示耗时，无法比较用量变化。仅按记录顺序分析已加载的主会话行，不受筛选影响。不修改 Overview、行布局、聊天、SDK 或模型请求。

## 设计

- `TrajectoryPanel` 将 Overview 作为子元素传入，复用 `selectSpan` 按稳定行键定位。`TrajectoryTrends` 在固定高度内切换耗时（默认）、Token 和上下文。控件及证据支持英、中、俄三种语言。
- `projectTrajectoryWindow`、`types` 和 `buildTrajectory` 保留 SDK 在不完整用量帧中补零的一侧。`trajectory-analysis` 仅对完整记录绘制请求输入加输出（输入已含缓存）。上下文用输入 Token 作参考，不代表占用或容量。标记已完成的 `contextCompression` 事件，展示前后计数和估算标志。不从下降推断压缩。缺失值留空，不虚构样本。
- 折叠式观察列表链接到匹配行：相同读取路径或相同失败命令从第二次开始，首 Token 至少 5000 ms，相邻请求输入从正基数至少翻倍且增加至少 1000 Token。输入缺失中断比较。不回显命令，不推断原因。

## 风险与验收

窗口可能不完整；重复不等于浪费。单测检查阈值、范围、缺失值和压缩。Chromium 在 320 px 宽度下也须能切换视图、定位证据并恢复原概览。无待决问题。
