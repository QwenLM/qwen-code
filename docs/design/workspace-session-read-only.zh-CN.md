# 工作区会话的只读 context 与 artifacts

[English](workspace-session-read-only.md) | [简体中文](workspace-session-read-only.zh-CN.md)

## 问题与范围

旧版会话 context 和 artifacts 路由假定会话处于运行态。客户端展示历史会话最后记录的模型、审批模式或已保存的产物时，不应先恢复会话。本设计不新增附件或目标 API，不更改现有会话路由或存储格式。

## API 与归属

- `GET /workspaces/:workspace/session/:id/context` 在所选工作区拥有运行态会话时，返回 `v: 1`、`source: 'live'` 和现有运行态 context。否则返回 `source: 'persisted'`、`sessionId`、`workspaceCwd`，以及只包含已记录的 `modelId` 和 `approvalMode`（若有）的 `persisted` 对象。持久化分支不含运行态 `state`，也不能授予执行权限。
- `GET /workspaces/:workspace/session/:id/artifact-library` 继续作为单会话 artifacts API，支持运行态和持久化会话。TypeScript SDK 在 `DaemonClient.workspaceById(...)` 和 `DaemonClient.workspaceByCwd(...)` 上分别提供 `sessionContext(id)` 和 `sessionArtifactLibrary(id)`。
- 请求使用所选可信工作区的运行时和存储，拒绝冲突的运行态归属，并沿用共享归档锁和运行时世代检查。成功响应包含 `Cache-Control: no-store`。两个路由都不会启动 ACP 或加载会话。

## 存储与验证

从逻辑会话记录中读取最近的有效显式模型和审批模式记录，支持已归档会话。缺少记录时不使用当前默认值或其他配置值补齐。校验会话记录的工作区归属和快照，不压缩、不重写记录。旧会话没有任何模型或模式记录时，返回空对象是正常结果。

通过 HTTP 和 SDK 验证两种读取，覆盖 ACP 停止、ACP 已初始化但目标会话未恢复、以及有一次初始化失败的情况。检查只读操作不触发启动或恢复、运行态优先、工作区隔离，以及旧会话缺少字段时的省略行为。旧版直连路由保持不变。
