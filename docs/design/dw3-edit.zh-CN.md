# 编辑已保存工作流并另存项目副本

[English](dw3-edit.md) | [简体中文](dw3-edit.zh-CN.md)

## 问题与边界

`WorkflowRunsPage` 展示脚本快照。Core `saveWorkflowScript` 支持独占新建，但覆盖模式没有版本条件。协议版本和运行记录的 `sourceRef` 都不能标识当前文件。因此 S9 只新建副本。不建版本库，不做模板列表、运行历史操作、运行间比较或脚本执行。

## 设计

- 已保存详情挂载 `WorkflowScriptEditor`，传 `initialScript`、`sessionId` 和可选详情 `original`。模板省略 `original`；以会话和草稿标识为 key 重置状态。页面按会话、来源和名称保存已保存详情的草稿，收起卡片或展开其他卡片不会丢弃草稿，草稿也不会串入其他会话。草稿记录开始编辑时的脚本，因此卡片收起后再次展开并保存前的重读仍能发现原稿已在收起期间变化。编辑器通过 `DiffView` 展示统一 diff，且仅在会话声明 `saveCopy` 时提供编辑入口。关闭编辑器才会显式丢弃草稿。守护进程返回重名冲突时显示名称已被占用的提示，而不是通用失败信息。保存时按名称重读原件，核对来源、路径和文本。变化或无法核对时须显式确认。这是快照核对，不是锁。
- Web Shell `saveWorkflowCopy` 校验会话和 `workflowToolFeatures.saveCopy`，通过 SDK 工作流动作发送 `save-copy`，以新名称为 `taskId`，正文为 `script`。成功后刷新命令。不支持时禁用提交。结果不确定时不自动重试。
- 扩展现有 ACP 协议、桥接、会话归属限定的 REST 和 ACP 分派允许列表及 CLI `acpAgent`。要求工作流控制和目录均可信。忽略客户端路径和覆盖标志。仅经 Core（`wx`）在会话项目新建 `.qwen/workflows/<name>.js`，拒绝可见重名。扩展仅作输入。保留源码及元数据，文件名决定新命令名。

## 验收与后续

定向测试会话切换、旧宿主、源变化、非法名称、并发新建、符号链接和不可信拒绝；离线检查桌面和窄屏 Chromium。本片没有待定决策。原地编辑需要条件写入契约。
