# 切换工作区时的 Managed 首轮草稿

[English](managed-first-turn-draft.md) | [简体中文](managed-first-turn-draft.zh-CN.md)

## 问题与范围

`WorkspaceBindingCreator` 已按 `{agentId, workspaceId}` 查询，但按 Agent 复用审批，可能静默略过 Plan，且加载时禁用附件会清空文件。保留现有协商与服务端策略。不改变目录确认、Worktree 恢复和已冻结的重试。

## 决策与验收

将显式审批及 Plan 选择与返回的默认值分离。按提供方、客户端、Agent 和工作区限定选择范围。实际模式变化时要求重新选择或切回原目标。纯文本目标仍允许移除已有附件，阻止提交而不裁剪输入。拒绝过期回调，在异步准备后复核。遇到 `workspace_unavailable` 刷新选项，不自动重发。

测试迟到响应、失败重试、两边都提供完全访问以及携带 Plan 和文件来回切区。核对创建请求内容及阻止期间零调用。仅保护已挂载草稿，不涉及刷新后的持久化。
