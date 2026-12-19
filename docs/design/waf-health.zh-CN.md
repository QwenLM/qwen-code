# Watch and Fix S4：看守健康状态

[English](waf-health.md) | [简体中文](waf-health.zh-CN.md)

## 问题与范围

最近检查过不能证明调度正常，尚无检查也可能是首轮而非中断。只改 SDK 契约和 Web Shell 看守列表，不增加顶栏操作、卡片、定时器或 daemon 接口。

## 设计

通过 `@qwen-code/sdk/daemon` 共享看守行类型。单查和批量列表都可带 `health`。在 `AutofixPrWatchesDialog` 与 `AutofixPrWatchSummary` 复用阶段标签、分组和 `lastCheck` 信息。`initializing`、`watching` 归正常，`fixing` 归修复，`stalled`、`degraded`、`needs_human`、`paused` 归需关注，`completed` 归结束。在机群决策视图中，`stalled`、`degraded`、`paused` 归需关注而不是未监视，同时保留可合并优先级。保留终态证据和旧版阶段说明，不按时间猜测新健康状态。覆盖五种语言。

仅对中断或降级且能匹配任务、原工作区、原会话及一致 PR 身份的定时看守提供 `/autofix-pr resume <n>`；暂停健康状态和全局暂停机群会阻止恢复，旧版无 task-id 看守仍可恢复。原生看守不依赖 cron，但必须有 `nativeWorkspaceId` 且归属工作区列表确认同一代际。它用原选项请求确认，不按机群当前 Ask/Auto 偏好重新启动。等待期间防重复派发。无法核实时引导用户检查原会话，不替换会话或全局恢复。批量启动排除已带健康状态的看守和旧版空闲看守。旧版已结束或未调度记录的显式重启仍为独立操作。

## 验证与限制

用单测和隔离桌面、手机浏览器夹具验证八态、旧版行、缺失归属、等待时重复点击和批量次数。验收要求精确投递一次、不提前报成功、换行可读、不误启动。S2 提供健康状态，S1–S3 负责实际恢复。任务可能已在运行或在列表读取后消失，进展只能由后续 daemon 数据确认。此处无专用单条恢复路由。
