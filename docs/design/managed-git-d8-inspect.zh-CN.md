# D8：会话 Git 检查

[English](managed-git-d8-inspect.md) | [简体中文](managed-git-d8-inspect.zh-CN.md)

## 边界

`git/read` 不确定创建时的提交。新增 `POST /api/agent/web-shell/v1/workspaces/git/inspect`，仅允许具有工作区创建权限的调用者检查可见会话中经验证的 `LOCAL`、`READY` 工作树。不支持工作区定位、SSH 调度或写入，不实现界面和 Worker。保留原读行为。

## 契约

只接受 `sessionId`（匹配 `^[A-Za-z0-9._:-]{1,128}$`）和 `operation`（`changes`，或必须附带 64 位小写十六进制 `snapshot` 的 `patch`）。`WorkspaceGitInspector`（在 `WorkspaceFileStore` 行数棘轮预算内复用其解析逻辑的持久层协作者）从创建计划取 `baseCommit`，对绑定的会话证明、根目录和身份计算 SHA-256 摘要，得到 64 位小写十六进制 `scopeVersion`。探测后在新事务中复核权限、工作树修订和身份，丢弃迟到结果。执行 Worker 时不持有事务。

`WorkspaceFileProcess` 要求 `workspaceGitInspect:1`。完整 UTF-8 响应含信封和末尾 LF 不超过 2 MiB。控制器用配置的 `ObjectMapper` 将 HTTP 响应体只序列化一次，按实际序列化字节执行 2 MiB 限制并原样发送这些字节；超出时返回 `409 workspace_git_too_large`。拒绝畸形应答、过期快照和不完整补丁。目标路径不得重复，`oldPath` 独立校验以保证重命名链可用。仅返回 `operation` 和 `data`，禁止缓存。同步注册路由、捕获清单和能力；复用相同的 OpenAPI 响应以保持文档小于 1 MiB，并重新生成 Web Shell 类型。

## 验收

测试缺失身份、仅具工作区读取权限者（READER）、不可见会话、不支持的存储、修订变化、伪造字段、精确字节边界和旧 Worker。服务端路由已完成，因此操作标记为 `implemented`；实际可用性由 `workspaceGitInspect:1` 和会话能力发现门控。
