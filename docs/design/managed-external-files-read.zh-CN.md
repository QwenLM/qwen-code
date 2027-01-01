# 已绑定 Personal Worker 会话的只读文件预览

[English](managed-external-files-read.md) | [简体中文](managed-external-files-read.zh-CN.md)

## 问题与范围

模型能读注册的 EXTERNAL 目录，用户却不能在会话里查看。管理侧目录选择器并不是文件读取接口。本次仅支持主动打开目录分页和小文本预览。不涉及新建页选择器、附件、搜索、编辑、上传、工作树、Git 操作、Shell、终端、模型调用或审批变更。

## 设计

- 保留 `filesSupported: false`，维持原有执行标识和附件门禁。会话字段 `filePreviewSupported` 仅提示可以打开只读文件面板，不是 Worker 在线证明。会话列表不探测设备。即使对端宣告写入额度，面板也不请求编辑快照，不提供编辑或上传操作。
- 复用 Web Shell `workspaces/files/query`（空查询、可选游标）及 `workspaces/files/read`（要求查询版本）。仅准入当前有授权、部署已开启、绑定私有 EXTERNAL 注册的活跃会话。团队会话可见不代表可读文件：调用者必须是注册所有者，且仍持有 OPERATOR 或 OWNER 权限。I/O 前后复核 actor、租户、会话绑定、注册、代次、挂载与围栏。共用四个读槽位；数据库事务内不做网络 I/O。
- 复用[外部 Git 传输](managed-external-workspace-git.zh-CN.md)，在需认证的 provider 上增加 POST `/workspace-files`。服务端确定作用域和存储。网关核验所有者、provider、物理键、注册版本、虚拟挂载点、节点及在线能力 `workspace/files/1`，只传注册的规范根，不采用调用方路径。转发后复核。`files/1`、`files/list-dir/1` 均不足以准入。
- `WORKSPACE_FILES` 仅接受协议 1 的 `query` 和 `read`。复核本地允许根，在单次读取期间固定设备号与 inode；复用现有工作区文件读取器的相对路径、保留目录、符号链接和竞态检查。最多并发四次读取，每页 50 项，最多扫描 4096 项，预览限制为 1 字节到 24 KiB 的无 NUL UTF-8。剔除编辑和上传额度，校验结果。不回落本机，不创建运行时。

## 风险与验收

物理键只能绑定路径。每次读取前后必须核验[登记的目录标识](worker-workspace-menu.zh-CN.md)。没有标识的旧登记需要显式重新登记，不得静默接受替换后的同名目录。旧网关、旧版或离线 Worker、撤权、作用域不符或响应畸形均须拒绝且不返回内容。过时的界面提示可能打开不可用的面板。用隔离回环 Worker 和不同标记验证，覆盖越界和符号链接、过期版本、actor/租户变化、超限和二进制。确认真实面板按需打开，始终不提供写入，LOCAL/SSH_LOCAL 行为不变。完整控制面与浏览器验收仍需集成验证。
