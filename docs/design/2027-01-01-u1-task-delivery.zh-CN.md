# U1：Managed 任务详情中的逐轮交付

[English](2027-01-01-u1-task-delivery.md) | [简体中文](2027-01-01-u1-task-delivery.zh-CN.md)

## 范围

委派任务绑定特定轮次，但目标会话可以继续推进。仅 `getWebShellTask` 增加可选 `deliverySha`（OpenAPI 1.201.0）。列表、公共任务、操作、存储和堆叠规则不变。

## 证据与访问

检查父会话及目标会话可见性后，`ManagedTaskService` 通过 `SessionQueryStore` 查询已完成 LOCAL 委派的精确凭据。`JdbcLocalDelivery` 在会话锁内检查调用者当前 OWNER/OPERATOR 授权、父会话、运行、记录资源、工作区、目标会话和轮次。共享 [A4](2027-01-01-a4-local-delivery.zh-CN.md) 对唯一操作、终态 epoch/cursor、参与者、策略、检出身份及已结算 sent 记录（accepted 或 consumed）的验证，不复用最新轮选择。仅采信冻结的完整 40/64 位十六进制 head。缺证据或失权则省略字段，不从 HEAD、基线、输出或其他轮次推断。查看凭据不代表可用作堆叠基线。

## 界面与验收

`ManagedTaskPanel` 在委派详情已有的目标导航旁显示轮次和完整 SHA 或未知，P11a 分组和恢复的选区均不携带 SHA。读取失败、切换工作区或撤权后清除旧凭据；成功读取详情后可重新取得凭据。实时工作区 Git 视图不能标识历史轮次，不将其链接为该轮差异。离线检查六语、窄屏折行、陈旧及错误状态和非法值。在 `SessionDelegationDispatchTest` 检查后续提交后各轮独立、仅工具运行、列表省略和授权降级。由父会话验证 Java 契约、H2 和 MySQL 8.4。
