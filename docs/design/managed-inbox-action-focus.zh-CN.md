# Managed 收件箱待办选择

[English](managed-inbox-action-focus.md) | [简体中文](managed-inbox-action-focus.zh-CN.md)

## 问题与范围

Gateway 收件箱打开会话时丢失待办身份，最早的请求可能属于另一个使用相同 ID 的子会话。仅改变 Managed Web Shell 的选择行为，不改响应、权限、URL、Legacy、服务、SQL 或批量查询。

## 设计

`ManagedFleetPendingQueue` 将条目传给 `ManagedPendingInbox`，不改变总览导航。`ManagedSessionsPage` 打开 `ownerSessionId`，若已在当前会话则关闭侧栏而不重置输入框。`useManagedActions` 将一次性意图绑定到 provider、客户端和导航。使用归属会话的下一次读取（同会话也刷新），不使用收件箱快照或缓存卡片。沿用现有选择和按版本隔离的草稿，只选中仍有效且未回答的 `(actionSessionId, actionId)`。手动交互、新点击、离开或身份变化使旧意图失效。未命中不得在后续轮询重试选择。显示本地化提示，允许手动选择，不能静默替换为最早的卡片。普通会话切换沿用既有草稿生命周期。

## 验收

用定向测试和隔离的桌面、移动 Chromium 检查同会话、跨会话、重复 ID、延迟读取、草稿、身份切换、过期和移除。不自动响应，不在 URL 存待办状态。执行构建、类型、打包和 managed-host 隔离检查。无待决协议问题。
