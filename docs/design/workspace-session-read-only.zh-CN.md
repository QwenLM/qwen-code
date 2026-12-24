# 工作区会话的只读 context、artifacts、goal 与 attachments

[English](workspace-session-read-only.md) | [简体中文](workspace-session-read-only.zh-CN.md)

## 问题与范围

旧版会话 context、artifacts、goal 和 attachments 路由假定会话处于运行态。客户端展示历史会话最后记录的模型、审批模式、已保存的产物、目标状态或持久化附件时，不应先恢复会话。本设计不更改现有旧版会话路由或存储格式。

## API 与归属

- `GET /workspaces/:workspace/session/:id/context` 在所选工作区拥有运行态会话时，返回 `v: 1`、`source: 'live'` 和现有运行态 context。否则返回 `source: 'persisted'`、`sessionId`、`workspaceCwd`，以及只包含已记录的 `modelId` 和 `approvalMode`（若有）的 `persisted` 对象。持久化分支不含运行态 `state`，也不能授予执行权限。
- `GET /workspaces/:workspace/session/:id/artifact-library` 继续作为单会话 artifacts API，支持运行态和持久化会话。
- `GET /workspaces/:workspace/session/:id/goal` 在所选工作区拥有运行态会话时，返回 `source: 'live'` 和运行态 `GoalSnapshotV2`；否则返回 `source: 'persisted'` 和从逻辑会话记录最近有效 `goal_state` 记录读取的规范 `GoalSnapshotV2`（`activity: 'idle'`），未记录目标时返回空快照（`goal: null`）。
- `GET /workspaces/:workspace/session/:id/attachments` 返回 `source: 'live' | 'persisted'` 和会话的 `attachments` 元数据数组（无附件时为空数组）。`GET /workspaces/:workspace/session/:id/attachments/:attachmentId` 返回附件字节，携带 `Content-Type`、`Content-Length`、`Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` 和 `Cache-Control: no-store`；附件不存在或非法时返回 `404`。
- TypeScript SDK 在 `DaemonClient.workspaceById(...)` 和 `DaemonClient.workspaceByCwd(...)` 上分别提供 `sessionContext(id)`、`sessionArtifactLibrary(id)`、`sessionGoal(id)`、`listSessionAttachments(id)` 和 `readSessionAttachment(id, attachmentId)`。
- 所有请求使用所选可信工作区的运行时和存储，拒绝冲突的运行态归属，并沿用共享归档锁和运行时世代检查。成功响应包含 `Cache-Control: no-store`。这些路由均不会启动 ACP 或加载会话。

## 存储与验证

从逻辑会话记录中读取最近的有效显式模型、审批模式和 `goal_state` 记录，支持已归档会话。缺少记录时不使用当前默认值或其他配置值补齐。读取持久化元数据或附件前先校验会话记录的工作区归属和快照，不压缩、不重写记录，也不在只读路径创建附件目录。旧会话缺少元数据时返回空状态是正常结果。

通过 HTTP 和 SDK 验证所有读取，覆盖 ACP 停止、ACP 已初始化但目标会话未恢复、以及有一次初始化失败的情况。检查只读操作不触发启动或恢复、运行态优先、工作区隔离，以及旧会话缺少字段时的空状态处理。旧版直连路由保持不变。
