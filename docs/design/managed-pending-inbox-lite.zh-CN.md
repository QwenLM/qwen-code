# Managed Gateway 人工待办

[English](managed-pending-inbox-lite.md) | [简体中文](managed-pending-inbox-lite.zh-CN.md)

## 范围

侧栏提示无法跨工作区查看审批和提问详情。仅 Managed Gateway 侧栏新增只读对话框。不改 Legacy、服务端或路由状态，不新增后台轮询，不在此处直接处理待办。

## 设计

`ManagedSessionsPage` 向 `ManagedStandaloneSidebar` 提供当前 provider 和客户端 ID。打开或刷新时请求一次 Fleet 快照，覆盖当前身份跨工作区可见、按创建时间最新的最多 50 个未归档会话，并非全量。`managed-fleet-adapter` 的仅待办选项跳过工作树、任务和诊断查询，不改变总览默认值和待办读取逻辑。关闭、切换身份或卸载时取消请求并丢弃结果。

`ManagedFleetPendingQueue` 负责计数和搜索。以来源会话和操作 ID 标识请求，直接归属优先于父会话副本。仅用 `ownerSessionId` 跳转，由会话详情恢复工作区，处理权限仍由原会话控件判断。

## 验收

桌面和窄屏验证跨工作区同 ID、父子重复、搜索、刷新、跳转和返回。区分截断、访问不完整、加载失败和空态。检查取消、总览默认行为及 managed-host 零 daemon 边界。
