# P11：托管会话故障提示

[English](p11-session-recovery.md) | [简体中文](p11-session-recovery.zh-CN.md)

## 问题与范围

`use-managed-recovery.ts` 已按会话隔离判定并轮询。外部重连已有服务端授权和显式确认。`ManagedSessionsPage.tsx` 仍会展示部分难懂的错误码和提交诊断。在原消息流解释，并在 `external-reattach-recovery.ts` 和 `ConfirmExternalReattachDialog.tsx` 复用相同文案替代诊断标识，不新增网络请求、权限或自动重试。

## 决策

使用 `managed-recovery-messages.ts` 的六语言局部文案。只匹配当前摘要、提交或恢复判定中的精确结构化代码：`personal_worker_offline` → 检查 Worker 连接；`workspace_busy` → 等待并刷新；`runtime_binding_changed` → 刷新并在可用时重新连接；`runtime_broker_execution_unknown` 或 `ssh_runtime_outcome_unknown` → 核对实际影响，勿盲目重提。保留已有状态指引，包括 `awaiting_evidence` 的不确定性警示。恢复查询失败表示无法读取控制面状态，不代表 Worker 故障。保留已知模型指引，不根据 HTTP 状态、能力或自由文本猜因。

保留计费、权限、轮次进行中及会话不存在的针对性提示。区分未确认受理（沿用相同幂等键手动重试）和明确执行结果未知（不提供重试或 Ctrl+Y）。发送前在现有待确认草稿中保存可选 `outcomeUnknown` 标记，不保存原始诊断。普通未确认响应恢复可重试记录。明确执行结果未知、发送中断或存储更新失败时，刷新后仍禁止重放。旧记录无该标记。丢弃后可恢复编辑，但不会撤销实际执行。两条路径均须验证，包括切换会话。

## 风险与验收

提供方可能屏蔽网关错误码，此时显示中性提示，不猜因或显示原始诊断。使用拦截 HTTP 的托管浏览器夹具验证窄屏、读取失败后恢复、切换会话及无额外写入。核对 smoke 过滤和聚焦测试。不改后端或设备。开放问题：哪些部署原样透传具体 Worker 代码？
