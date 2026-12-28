# D23：托管 Git HTTP 准入

[English](managed-git-d23-api.md) | [简体中文](managed-git-d23-api.zh-CN.md)

## 状态与范围

D23 仅增加 HTTP 准入。父版提供 `read`（含 `capabilities`）与 G6 `inspect`，均不授予写权限。不改执行、授权、Worker 接线、存储或界面。

## 请求与响应边界

保持 `ManagedWorkspaceGitController.read` 不变。inspect、mutate 和 clone 要求可信调用者，响应禁止缓存。拒绝超过 2 MiB 的请求体、重复键、尾随 JSON、未知字段、混合定位和路由不匹配的操作。只回显校验通过的请求 ID。

- `changes` 和 `patch` 只交给 `WorkspaceGitInspector`，仅针对 READY LOCAL Session 工作树。仅 patch 另带 `snapshot`；服务端派生 `baseCommit` 和 `scopeVersion`。保留旧快照冲突、完整序列化响应 2 MiB 上限，不回退父仓。
- `preview`、`refs` 接受 Session 或 Workspace 加规范相对目录。写请求要求同样的定位、请求 ID、目标、预期 HEAD，以及预览 ID（stage/unstage 要求文件版本，commit 要求身份和消息）或引用版本（分支和远端操作）。
- 克隆启动接受名称和匿名 GitHub HTTPS URL。状态、取消、重试要求作业 ID。除状态外均要求请求 ID。不接受客户端指定凭据或调用者。

没有授权实现时，所有新操作返回 409 `workspace_git_unsupported`，不派发。后续处理器须独立检查授权及各操作能力，不从发现结果推断权限。

## 契约与验收

OpenAPI、`SurfaceRegistry`、准入探针、托管路由摘要、`capability-parity.ts` 和 Web Shell 生成类型须一起交付。在 [D27 布局](managed-openapi-layout.zh-CN.md) 上从 `1.182.1` 升至 `1.182.2`。UTF-8 字节数须小于 1,048,576。拒绝重复键，将整篇契约与父版加预期 Git 增量比较。不改共享响应及原有读取结构。

序列化前校验操作、版本及封闭的结果字段。状态和取消必须匹配请求的作业，重试可返回后继作业。仅成功时可披露 Workspace ID。结果不合法时返回 503，不转发原始内容。

用合法探针区分缺少调用者（401）、不可见 Session（404）及不支持的命令（409）。测试非法输入（400）、未派发、ID 回显、转义后响应边界、读取发现、路由对齐和生成类型无漂移。Java 验收待执行。
