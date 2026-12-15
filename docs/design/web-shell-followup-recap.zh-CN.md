# Web Shell：会话回顾与下一步

[English](web-shell-followup-recap.md) | [简体中文](web-shell-followup-recap.zh-CN.md)

## 问题与范围

自动回顾没有提示已有建议。设置误称 Enter 会采纳建议，条数允许小数。Managed 有回顾旁路查询但没有自动后续建议通道。仅改展示，不改手动回顾历史、生成、偏好或发送逻辑。

## 设计决策

- App 只将可用列表和可见的单条状态传给 DaemonAutoRecapHint。它将普通回顾及操作透传给 AutoRecapHint，Managed 调用仍只需 recap 和 onDismiss。只显示一处简短提示，不新增列表。受阻时隐藏提示，输入框收起或非空时隐藏单条提示。只在单条提示可见时刷新草稿可见性，避免普通输入重渲染 App。用 followupKey 比较全文；完全相同的回顾替换为提示，部分匹配不删。保持独立关闭。单条可用不保证草稿前缀匹配。
- SettingsMessage 复用选择器，提供 1（默认，行内）、2 和 3（列表）。非标准值保留原编辑器。复用用户和工作区写入，显式按轮覆盖优先。文案面向 S1/S2 集成契约：普通发送提交草稿；列表正文填入，独立按钮发送。
- ManagedSideQueryPanel 只在回顾中说明限制，保留自身能力检查。通过 followup-recap-messages 共享五种翻译，不新增请求或持久状态。

## 验证与验收

用 Chromium 检查两种布局，测试状态切换、重复、独立回顾控制、本地化范围及条数选择和 Managed 降级。不重复操作，不显示假开关，不改默认值。S1/S2 集成后验证发送行为，这些变更不属于本切片。无待定协议问题。
