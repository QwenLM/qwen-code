# 输入框下方的自适应用量摘要

[English](responsive-composer-usage.md) | [简体中文](responsive-composer-usage.zh-CN.md)

## 决策

`ComposerUsageStats` 目前独立截断两组读数。Daemon 和 Managed 保留低对比度单行，依次显示轮次、累计 Token（不是上下文占用）、缓存命中率、输出速度，去掉图标。空间不足先隐藏缓存，再隐藏速度。小于 21em 时收紧内边距和字距，以容纳较长本地化读数。小于 18em 时使用 `#123456 · 987.65M tok`（使用本地化 Token 单位），小于 13em 时省略单位，为更宽的字体度量留出余量。保留完整无障碍读数和一键打开用量的行为。缓存未知时提示仍展示输入和输出，说明速度样本或回退口径。`StreamingStatus` 统一使用 tok/s，`TokenUsagePanel` 在轮次已知时展示轮次。不改变请求、计数和顶栏入口。

## 验证

覆盖宽屏、手机、窄容器、长数字和放大字号。可见指标完整且不新增行，验证缺失字段、更新与单击跳转。
