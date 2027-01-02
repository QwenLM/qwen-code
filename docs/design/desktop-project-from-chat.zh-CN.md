# 在 Desktop 聊天中添加项目

[English](desktop-project-from-chat.md) | [简体中文](desktop-project-from-chat.zh-CN.md)

## 目标

在 [#21700](https://github.com/QwenLM/qwen-code/issues/21700) 中，Desktop 聊天（包括未绑定项目的独立 Conversation）的首条消息可以提议创建新的本地空项目，或登记已有文件夹。登记会持久保存，不会切换当前聊天，也不会授予文件夹信任。

## 设计

- 在首次请求模型前安装 `create_project` 会话工具（`kind` 为 `empty` 或 `existing`、`path`、可选 `name`），包括使用临时工具注册表的独立 Conversation。首切片限定在 Desktop 启动的已认证本地回环 daemon（`QWEN_CODE_DESKTOP=1`）和可信 ACP 子进程中；本地 Web Shell 以及其余项目管理能力（`list_projects`、`rename_project`、`remove_project`、Git 克隆登记）在后续工作增量叠加。daemon 必须识别当前前台提示及发起它的本地客户端，才会展示或执行提案。
- daemon 在确认前解析目标：`existing` 使用已有目录的规范路径；`empty` 使用规范化的父目录加上新目录名。`empty` 仅提供裸名称时使用 Desktop 用户主目录；不要猜测已有文件夹的位置。确认前校验可选的侧栏显示名 `name`，并以纯文本展示操作与完整路径。
- 必须经过明确的一次性批准，在已认证的本地 Desktop 监听器上强制走 `designated` 发起者单人策略（含 YOLO 与 Auto Edit 模式）。计划模式下禁止登记；发起客户端注销或切换到计划模式时立即取消待审批。daemon 只执行已展示的提案，绝不使用审批响应提供的路径。登记前重新校验目录身份；创建时只新建一级目录，绝不覆盖已有内容；若建目录后登记失败，则仅非递归清理刚建的空目录，若目录非空则保留数据并在错误中明确报告残留路径与恢复方式。工具本身不能写项目注册表。
- 沿用现有的持久登记和信任策略。成功后通过 `workspace_registration_changed` 会话事件通知发起客户端刷新侧栏工作区列表，不切换或绑定当前聊天。打开不受信任的目录时仍走已有的信任提示。

## 验证

捕获项目聊天和未绑定 Conversation 的首个模型请求。验证批准、拒绝、取消，以及确认前无写入（包括 YOLO 模式）。覆盖 `empty` 与 `existing`（含可选 `name`）、远程或后台拒绝、路径和符号链接边界、`workspace_registration_changed` 侧栏刷新、会话标识不变和重启后保留。用 Desktop 界面验证独立的信任提示。
