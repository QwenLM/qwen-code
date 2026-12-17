# 通过 ACP 权限请求回答问题

[English](2026-12-17-acp-question-choices.md) | [简体中文](2026-12-17-acp-question-choices.zh-CN.md)

## 问题

在 [#11361](https://github.com/QwenLM/qwen-code/issues/11361) 和
[#21091](https://github.com/QwenLM/qwen-code/issues/21091) 中，Zed 从原始输入和
Qwen 元数据中收到问题。标准 ACP 客户端只能返回所选选项的 ID 或取消。
单击 Submit 无法向模型提供答案。

## 协商与兼容性

守护进程桥接器（Web Shell 和渠道）、直连渠道桥接器和 VS Code 连接声明
`clientCapabilities._meta["qwen.structuredQuestions"] = true`。
它们保留 `_meta.qwenQuestions`、原始输入、Submit/Cancel 和按索引组织的
`answers`，支持自定义文本。此能力独立于异步投递。托管 Java 会话和非 ACP
的 SDK 传输使用独立路径。

未声明该能力或值为 false 时使用标准选项，包括旧版表单客户端。
这些权限请求省略原始问卷，避免旧版表单处理器拦截。只能批准或拒绝的客户端
（如语音适配器和外部子代理宿主）必须拒绝问题，以免将批准视为选择第一项。

## 交互

整份问卷在会话权限队列中只占一个位置，始终使用同一个工具调用。
依次展示各问题、选项描述和一次性选项。每次提示生成新 ID，仅按本次提示解析。
多选时显示已选项，首次选择后提供剩余选项和 Done。全部选中时自动完成。
按原始顺序用 `, ` 连接标签。

Cancel and reply in chat 丢弃全部选择。自定义回复需要另发消息，不会恢复原调用。
中止、无效 ID 和传输错误都会停止提问。恢复待处理的调用时从第一题开始。
只有完整回答才会转换为一次内部单次批准，工具执行和可信答案记录使用同一份
按索引组织的答案。普通权限检查和历史存储保持不变。

## 验收

在 Zed 和标准 ACP 客户端中验证选择 Blue 后，模型在原调用中收到 Blue。
检查多问题、多选、过期 ID、取消、中止、传输失败、排队顺序、恢复以及表单客户端的
自定义回复。确认仅支持审批的宿主不会代选答案。
