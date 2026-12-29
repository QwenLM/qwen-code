# 恢复待答问题的活动时间例外

[English](./2026-12-09-restored-question-activity.md)

## 范围

本补充约束 [Workspace Session Live-state Activity Timestamp](./2026-08-18-workspace-session-live-state-updated-at.md) 中运行终态的规则、目标和状态转换表。这里只涉及 bridge 的实时 `updatedAt`，不改变 transcript mtime 或持久会话列表排序。

## 契约

仅恢复未回答问题的 prompt，在完成、失败、取消或超时时保留原活动时间。保留意味着已有时间戳完全不变；如果尚无符合条件的已结束轮次，则字段继续缺省。

用户主动回答或拒绝，并使该问题得到解决后，恢复普通终态更新时间的规则。无关权限请求的投票不算回答。断连、投递错误或 session-agent 运行结束导致的自动清理会结束权限等待，但不算用户拒绝。

守护进程通过内部 `abandonedPermission` 上下文标记这些清理投票。客户端请求体不能设置此上下文。鉴权、权限策略、投票处理、终态发布和清理行为保持不变。

## 验证

覆盖 load、resume，有无已有活动时间，普通完成、错误、取消、超时，自动清理，主动回答、拒绝，以及无关权限投票。验证 dispatcher 和连接注册器的清理路径，包括配置了保留运行中 prompt 的远程连接。后续普通用户轮次仍应推进活动时间。
