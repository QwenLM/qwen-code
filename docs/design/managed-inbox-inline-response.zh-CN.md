# Managed Inbox 内联回应

[English](managed-inbox-inline-response.md) | [简体中文](managed-inbox-inline-response.zh-CN.md)

## 问题与范围

`ManagedPendingInbox` 当前精确打开会话待办。保留这条路径。仅当 Java 明确返回 `inboxResponseEligible: true` 时，为顶层完整 `write_file` 和结构化 `ask_user_question` 提供详情。资格不等于授权。不改 Legacy、生成契约或服务端，不批量处理，不新增常驻轮询。

## 决策

Java Provider 显式投影标志。Fleet 保存定位信息而非提交载荷。查看和提交前重读单个会话。要求唯一匹配会话及待办、Provider 与客户端、调用、类型、双版本、有效期和已审输入。绝不替选。关闭或切换身份时丢弃过时读取。

复用 `ToolApproval`、`AskUserQuestion`、规范化答案和聊天共用的页内 `managed-response-guard`。暴露占位状态，不保存答案文本。结果未知仅允许显式原答重试；已有操作只查状态。提交返回 403 时禁用回应；受理后查询返回 403 时仍只允许显式检查状态。受理不是完成，核实决定目标后再刷新。不持久化草稿，不跨整页刷新恢复。

本地时钟变化不能释放占位。保留聊天观察者直至权威结算或过期。操作受理后可能失去展示资格：已打开的详情仍可只读查状态，新读取的不合资格行只能跳转会话。终态拒绝关闭待办，已确认投递失败的原答重试交给会话处理。

## 验收

测试投影、回退、精确跳转、不匹配、过期、竞态、重挂、拒绝与不确定投递。在 1280 和 390 像素下使用隔离 Chromium 和模拟传输对照。运行定向测试、构建、类型检查、打包及 managed-host 隔离验证。无待定策略。
