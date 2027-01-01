# TypeScript SDK 显式确认 Inbox 知识

[English](inbox-knowledge-confirm-client.md) | [简体中文](inbox-knowledge-confirm-client.zh-CN.md)

## 协议与边界

仅支持预览的校验器会拒绝新增的 `token`。扩展 `DaemonClient.inboxLearning` 和 `createInboxLearningClient`，不修改 serve，不应用策略。每次调用只向 `/daemon/inbox/agent/manage/knowledge/` 下的对应端点发送一次 POST，支持取消。不重试，不回退到管理接口。

- `previewInboxKnowledge`：保留草稿与范围校验。只有非空且全部明确的草稿才可携带 64 位小写十六进制 token。无 token 时仅可预览，兼容旧服务端。
- `saveInboxKnowledge`：用户审核后传入原始 `preview`、`token` 和 `confirmed: true`，返回 `{ saved: true }`。由服务端校验时效，不推断同意，不自动刷新。
- `listInboxKnowledge`：必传 `workspaceId`。返回 `revision` 和最多 1000 条本工作区偏好，按事件、可选 PR 信号和例程去重校验。只有空列表可以用 `empty` 代替 UUID。
- `revokeInboxKnowledge`：必传完整 `item`、UUID `revision` 和 `confirmed: true`，返回 `{ revoked: true }`。

## 验收

用合成数据进行 SDK 测试，核对路径与请求体、新旧预览兼容、非法确认发送前拦截，以及额外字段、重复或跨工作区条目和异常成功回执的拒绝行为。包括 409 在内，保留 HTTP 状态和取消语义，不暴露原文、token 或底层错误。不使用用户运行数据。
