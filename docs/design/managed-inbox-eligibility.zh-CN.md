# Managed Inbox 回应控件展示资格

[English](managed-inbox-eligibility.md) | [简体中文](managed-inbox-eligibility.zh-CN.md)

## 问题与决策

可读权限和工具名不足以判定能否展示内联控件。仅在 `WebShellPermissionAction` 和 `WebShellQuestionAction` 增加可选 `inboxResponseEligible`。仅字面值 `true` 建议内联展示；缺失或 false 时打开会话。这不是授权。读者可能看到控件但提交仍收到 403。提交保留所有现有准入和冲突检查。

## 依据与范围

`AgentStoreRows` 从现有完整行向 `StoreModels.SessionRecord` 传递不在计划模式的公开顶层会话的肯定证据。精简投影默认无证据。`ManagedActionService` 在单查、批查和详情复用已通过可读检查的会话，不将父会话依据用于子项。不增加 SQL、资源读取、迁移、路由或 UI 改动。

仅活跃的文件配置（`FILES`、`FILES_V3`、`FILES_V4`、`EXTERNAL_FILES`）适用。请求须待处理、未过期且版本有效。接受通过校验的 v4 `ask_user_question`，或具备完整原生输入（仅非空白 `file_path` 和字符串 `content`）的 v3 allow/deny `write_file`。排除 Shell、计划、扩展、未知情况和截断预览。宁可漏掉其他工具，也不猜测参数语义。

## 验收

用签名 HTTP/H2 对照单查、批查和详情，覆盖直接和聚合子会话、异常参数、过期和读者拒绝。与公开投影对照查询次数。验证 Public 和 ACP 行为不变并重新生成 Web Shell 类型。无待定策略。
