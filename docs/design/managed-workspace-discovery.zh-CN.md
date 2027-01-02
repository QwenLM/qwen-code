# 托管工作区发现

[English](managed-workspace-discovery.md) | [简体中文](managed-workspace-discovery.zh-CN.md)

## 范围

会话技能、用量和已导入指令不能描述当前目录。仅在 ManagedWorkspaceDetails 展示已发现技能和上下文，不改 Local、Git 或扩展控制。

## 契约与信任

POST `/api/agent/web-shell/v1/workspaces/discovery/query` 只接受 `workspaceId` 和 `cwdRelative`。WorkspaceFileController 和 WorkspaceFileStore 复用操作前后的文件权限检查、根目录身份、并发限制和 LOCAL 文件探测。不启动会话，不回退到 daemon、Worker、外部存储或 SSH。响应使用 no-store，仅含可选计数 `discoveredSkills`、`contextFiles`、`rules`。不完整、不可用或失败的项独立省略；零表示完整。浏览器不会收到名称、路径或内容。

## 发现

在所选目录内，有界文件操作跳过符号链接和私有路径。按提供方优先级只读 `skills/*/SKILL.md` 清单，用核心清单解析器校验（不套用导入兼容性过滤），跳过核心加载器的 `.backup-<pid>-<ts>` 与 `.installing-<pid>-<ts>` 安装残留，每个有效名称仅计一次。已发现不表示已启用、兼容或可执行。统计目录中的常规文件 `QWEN.md` 与 `AGENTS.md`，并在目录为项目根（存在 `.git`）时统计 `.qwen/QWEN.local.md`，以及 `.qwen/rules` 下递归发现的 Markdown 规则文件。每项预算为 2 秒，最多 4096 个条目。规则深度上限为 32，每份清单采用普通读取的 24 KiB 上限。计数描述卡片所示所选目录内的上述默认文件名，而非工作区存储根；配置化的 `context.fileName` 对扫描不可见。扫描观察实时文件，并非原子快照。

## 验收

测试无效及被遮蔽技能、嵌套规则、链接、预算和完整空扫描。验证操作者与目录隔离、拒绝会话选择器、封闭响应投影、OpenAPI 和接口清单一致性。独立测试托管 UI 的缺失字段、取消及零值，不用会话数据替代。
