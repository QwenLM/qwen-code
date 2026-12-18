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

未声明该能力或值为 false 时，按标准 ACP 客户端处理。权限请求省略原始问卷，
避免旧版表单处理器拦截。保留交互类型标记，让仅支持审批的宿主（Qwen Live
和外部子代理宿主）可以拒绝提问，避免误选第一项。

## 交互

所有客户端都能在 `toolCall.content` 中看到问题、选项标签和说明。
标准客户端还会提示用户取消请求并另发聊天消息。取消时不提交答案。

只有一道单选题时，每个选项对应一个 `allow_once` 按钮，另有一个
`reject_once` 按钮 **Cancel (reply in chat)**。核心工具在省略
`multiSelect` 时默认使用 false。收到选择后，先验证 ID 是否在本次请求的
选项中。只有问答请求才能将匹配的选项转换为一次性确认。工具确认和可信答案
记录使用同一份按索引组织的答案，例如 `{ "0": "Blue" }`。

有多道题或一道多选题时，显示全部问题和选项，仅提供取消后在聊天中回答的操作。
每次调用只发一次权限请求。标准客户端的原生表单支持由
[#21136](https://github.com/QwenLM/qwen-code/issues/21136) 跟进。
本次变更保留现有的 ACP SDK 和恢复行为。

## 验收

验证选择 Blue 后，模型在原调用中只收到一次 Blue。过期 ID、普通批准和取消
均不产生答案。检查多道题及多选题的聊天回复提示，确认表单客户端仍支持
自定义文本和多个答案，且仅支持审批的宿主会拒绝提问。
