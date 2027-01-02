# D30a：按检出目标提供 Git 操作提示

[English](managed-git-d30a-projection.md) | [简体中文](managed-git-d30a-projection.zh-CN.md)

## 问题与范围

D23 描述了命令，但发现接口无法告知 WebShell 当前用户可以请求哪些操作。D30a 仅在 WebShell 响应中添加可选的 `gitOperations`。读取或检查权限不代表写权限。不新增路由、不实现提供方、不改存储、不派发命令。

## 投影

`WorkspaceDiscoveryController` 按租户、用户、活跃工作区和默认 cwd 查询 `WorkspaceGitCapabilities`。`ManagedAgentService` 在会话列表和详情中清除旧提示。仅当工作树就绪，且与状态为 `ACTIVE`（未删除，非 `CLOSED`/`ARCHIVED`/`DELETING`）的会话、租户绑定、工作区及 cwd 一致时才重新查询。缺少提供方或授权时省略该字段。不得替换为主检出目录。

提供方必须从 OpenAPI 的十个值中返回不重复的操作。发现接口仍会对提供方列表做归一化：`null` 或空列表省略，未知值（包括 `clone`）、`null` 元素和重复项均被剔除，提供方抛异常时降级为省略提示，使异常提示或故障提供方都不会导致核心发现接口报错；列表在构造时做防御性拷贝。UI #22926 匹配工作区 cwd，并对会话列表和详情提示取交集。`switchBranch` 仅在显式 opt-in 后按工作区默认检出发布；Clone 不发布。未来的提供方须核实所有权及执行支持，命令处理方须逐请求重新授权。提供方调用逐请求实时执行、不做跨请求缓存，并受分页规模约束（每页至多 `limit` 项；默认工作区已在分页数据内时复用其快照，不重复查询）。面向大分页的提供方应保持查询轻量。

## 验收

用 `WorkspaceGitProjectionTest` 检查提供方缺失、旧提示、排空中的工作区、cwd 不匹配和公共响应不变。对照 D23 全量比对路由，保留主干契约，递增版本，保持文件小于 1 MiB 并重新生成 WebShell 类型。Java 验证归 D34，本切片不证明生产写入链路可用。
