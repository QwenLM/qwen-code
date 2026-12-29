# D13：托管 Git 能力发现

[English](managed-git-d13-discovery.md) | [简体中文](managed-git-d13-discovery.zh-CN.md)

## 缺口与契约

启动与列表响应不能授权 Git。D7 只对当前选中的 `{workspaceId, cwdRelative}` 或 `{sessionId}` 向 `POST /api/agent/web-shell/v1/workspaces/git/read` 请求 `operation: capabilities`。不增加路由、凭据授权、写权限或客户端能力输入。旧服务端拒绝新操作。成功的 no-store 响应包含 `operation: capabilities` 和 `data`，后者包含 `v: 1`、`gitRead: true`、`gitInspect`、解析出的 `workspaceId`、`cwdRelative`，以及适用时的 `sessionId`、`worktreeId`、`worktreeRevision`。匹配完整目标，操作者或绑定变化时失效，失败时关闭。Session 不得改用 Workspace 重试。

## 授权与开销

Worker 协商前后复用 WorkspaceFileStore 的 Git 作用域：Workspace 读权限或可见且有创建权限的 Session，文件功能开启，存储与工作树身份有效。使用已有四个读许可和选定 Worker 的有界帮助探测，不查状态、历史或扫描全量。LOCAL 与 SSH_LOCAL 要求 `workspaceGit: 1`；只有 READY LOCAL 会话工作树同时获得独立的 `workspaceGitInspect: 1` 和 D8 服务端支持时才可发布 D10 检查能力。这只是提示，不判断仓库存在性，也不授予长期权限。实际操作重新检查全部条件。

SSH Git 能力发现时，服务端在内部身份探测请求中设置 `readOnlyCwd: true`。所选目录必须可读且可进入。普通探测和存储根目录检查仍要求写权限。旧版 Worker 会忽略此标志，可能拒绝在只读子目录中发现能力。

Worker 协商前，服务端用 `WorkspaceFileStore.validPath` 校验目标目录（Session 工作树取其相对于已验证工作树根的路径，Workspace 目标直接取 `cwdRelative`）。非 `.` 路径若包含 `.git`、`.qwen-child-workspaces`、`.qwen-managed-*` 等保留段（不区分大小写）、反斜杠、控制字符或长度超过 1024，将在不探测 Worker 的情况下返回 409 `workspace_git_scope_invalid`；这里只校验路径形态，不判断仓库是否存在。

## 集成与验收

D13 基于组合 D8 与 D13 的 OpenAPI 重新生成 Web Shell 类型。工作树 ID 与修订必须成对出现且包含 Session ID；检查能力要求三者齐全。H 验证权限混排、探测中撤权、旧版与畸形 Worker、缺少 D8、普通会话、远程目标和工作树修订变化。只有匹配的正向结果可以启用菜单。确认契约小于 1 MiB 且既有读取不变。
