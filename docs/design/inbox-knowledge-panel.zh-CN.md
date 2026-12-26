# Inbox 学习面板的 PR 模型偏好（#22553）

[English](inbox-knowledge-panel.md) | [简体中文](inbox-knowledge-panel.zh-CN.md)

## 范围

经验条目是指导语，不是模型偏好。在 `InboxLearningPanel` 中增加独立的 `InboxKnowledgePanel`，配套六语学习消息。复用项目筛选器：仅开启学习且选中同时存在于 `view.workspaceIds` 和 `view.settings.workspaceIds` 的单个项目时开放。由 daemon 复查实时可见性。不改经验 CRUD、模型、授权、SDK 或 Serve。

## 决策

通过 `listInboxKnowledge` 获取列表，只显示 `pr_attention`。向 `previewInboxKnowledge` 发送 `user_preference`、可选的可动作 PR 信号（`failingCi`、`conflict`、`changesRequested` 或 `unresolvedThreads`）和最多 4096 字符。显示结构化结果，不显示 token 或原始错误。只有明确、无冲突且带 token 的草稿才能单独确认。`saveInboxKnowledge` 重发相同输入与 token，界面不持久化原文。撤销另行确认，`revokeInboxKnowledge` 携带列表条目及版本。当前规划只消费带可动作 PR 信号的维护偏好，开发偏好保留在知识库中供后续路由使用。

编辑即丢弃待确认操作。项目或设置版本变化、撤权、学习关闭时重置，忽略迟到响应。写入后重取列表，失败即使旧数据失效，不回退到管理对话。失败和重新加载期间保留用户输入的草稿，包括顶部刷新只重新获取列表而不卸载输入框，只在保存成功后清空。撤销按钮的可访问名称包含具体偏好，确认撤销时焦点移到确认按钮。daemon 未返回确认 token 或知识路由返回 404 时，提示当前版本不支持该功能，而不是进入反复重试。并发变更由 daemon 最终裁决。

## 验收

用合成 SDK 与组件测试覆盖失败恢复、键盘焦点和迟到响应；用桌面、移动 Chromium 验证预览无写入、确认、刷新、撤销、旧 daemon 隔离和无横向溢出。无待定协议问题。
