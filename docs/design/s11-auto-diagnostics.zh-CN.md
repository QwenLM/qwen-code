# 会话 Auto 诊断

[English](s11-auto-diagnostics.md) | [简体中文](s11-auto-diagnostics.zh-CN.md)

## 问题与范围

审批选择器介绍了 Auto，却不能解释为何回退到人工审批。仅按需展示快照，不编辑设置、不做统计、不参与审批判决、不探测连接。不轮询或持久化历史。

## 设计

- Core：复用 `diagnoseAutoModeConfig`。仅查看当前 Config 作用域的 `ClassifierHealth`，普通 getter 可能替换状态。区分暂无观测、未熔断、近期失败、冷却中、可尝试和正在探测。截止时间是下次真实审查可尝试的时间，不代表自动恢复。
- ACP 与桥接：专用的无缓存会话状态方法只读取活跃会话 Config。Serve 在普通状态补全之前处理 `GET /session/:id/status?autoDiagnostics=1`，检查 owner 生命周期，绝不回退到主会话。普通状态保持不变。
- SDK 与 Web Shell：校验有界投影（阶段模型 ID、来源、告警码与阶段、熔断状态与可重试时间）。不转发端点、凭据、提示词、输入、消息或原始错误。审批对话框在列表框外展示本地化建议。显式刷新；切换会话时丢弃过期结果。数据缺失或不兼容表示不可用，而非健康。

## 协议边界

`DaemonClient.sessionAutoDiagnostics` 只请求 `{ sessionId, autoDiagnostics }`。私有 `qwen/status/session/auto_diagnostics` 请求接收 `sessionId`；不支持的子端（含 qwen-next）不提供诊断。工具栏、分屏与 `/approval-mode` 共用同一快照组件。S12 可能涉及相同的 ACP context-status 家族、合约测试文件、桥接、CLI 分发与 SDK 导出入口，但会话统计及其协议字段相互独立。

## 风险与验收

快照会过期，变更后需要刷新。保守过滤可能隐藏特殊模型 ID。验证跨 owner 与配置变更隔离、并发读取、冷却与探测无副作用、旧版响应，以及桌面和移动宽度下的 Chromium 键盘操作。无待决问题。
