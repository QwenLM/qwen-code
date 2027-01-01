# Hosted：核对本 Session 的委派（S2）

[English](2026-12-31-hosted-delegation-status.md) | [简体中文](2026-12-31-hosted-delegation-status.zh-CN.md)

## 问题与范围

在 `7da8726f248c1`，[跨 Workspace 委派](2026-12-29-managed-cross-workspace-delegation.zh-CN.md)可以在目标尚未确认时就返回任务 ID。失败或停止的 `sent` 任务没有结果通知。再次调用 `create_sub_session` 会再发一条提示。普通 Daemon 的查询并不是 Hosted 工具。本地显式启用（D12）和目标工作目录选择（D9）都不提供这项读取能力。

## 决策

用已有的 `list_sub_sessions` 名称声明 Hosted 原生工具，只接受 `{}`。仅当前获准委派的根会话轮次可用。遵守工具配置、计划模式、工具限制与权限规则。读取前复核资格，包括常驻重载后。单独禁用子代理不会关闭独立授权的委派。调用被拒不会授予权限；由此父会话入账后遭目标拒绝的委派仍可查到失败状态。

只读调用 Session 自身 authority 中 `child_run` 的最新修订。使用 `HostedChildChains.delegations()`，**先**按 Session ID 匹配 `ownerScopeId`，再限制数量。按派发记录创建顺序倒序返回 `{tasks: [{taskId, status}], truncated}`，上限为 `MANAGED_CHILD_LIMITS.maxLaunchesPerScope`（64）。任务 ID 与派发回执使用同一不透明标识。将 `admitted` 映射为 `unconfirmed`（仅有意图或尚无派发证明），保留 `running`、`settled`、`failed` 和 `cancelled`。`settled` 只说明结果已入账，不表示已送达或内容正确。失败记录也可能有 `execution: 'settled'`。读取故障返回通用工具错误，不返回空列表。

## 授权与回放

复用 Hosted 原生批次、权限、Hook、审批 Action、审计与已提交结果回放。不新增免审批规则。在捕获和恢复路径注册工具名，校验两处已保存输入均为空。无参读取不需要加入 Java `PREVIEW_TOOLS`：该集合只控制参数预览，不控制工具授权。保持已固定的创建工具声明不变。不新增持久化字段、ACP 方法、运行时操作、目标查询或 Daemon 回退。快照可能滞后于中继；证据缺失不能作为重新派发的依据。

## 验收

验证模型发现、撤权、子会话及策略拒绝、严格入参、审批恢复和失败后冷重载。检查混合 owner 和记录类型、0/64/65 条边界、故障及精确字段。不得包含提示、目标 ID、路径、凭据、结果或原始错误。查询不派发、不等待、不批准、不消费、不通知、不改任务。不改同 Workspace 工作、Java、启动配置或 UI。
