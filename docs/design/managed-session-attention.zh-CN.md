# Managed 会话待办（D0）

[English](managed-session-attention.md) | [简体中文](managed-session-attention.zh-CN.md)

## 范围

运行中的回合和 Action 能力不能识别待办。仅 Web Shell `sessions/query` 给 `WebShellSession` 增加可选 `pendingApproval` 和 `pendingQuestion`（OpenAPI 1.171.0 和生成类型）。缺失表示未知，不等于否。快照不授予响应权。不改 UI、Legacy，不迁移数据库、不加路由、不与运行时交互。

## 设计

常规可见性检查和分页后，`ManagedActionService` 用一次 JDBC 批量查询补充页面。只向已认证且为公开根会话登记所有者的用户披露，共享读者或其他操作员也不返回标记。匹配租户、会话和工作区，不上卷子会话。只读当前版本没有已准入决定、在统一采样时刻尚未过期的 requested Action。独立聚合已校验的选项版本 3 和 4，Action 内容不离开持久层。刷新列表查看变化。

## 验收

在隔离夹具上验证字段省略、隔离、两类并存、重复请求、终态、决定落库延迟与到期边界。保持顺序和游标，检查生成契约。若其他契约先合入，需协调次版本号。
