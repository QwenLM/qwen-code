# 通过 ACP 权限请求回答问题

[English](2026-12-17-acp-question-choices.md) | [简体中文](2026-12-17-acp-question-choices.zh-CN.md)

## 问题

在 [#11361](https://github.com/QwenLM/qwen-code/issues/11361) 和
[#21091](https://github.com/QwenLM/qwen-code/issues/21091) 中，Zed 当时从原始输入和
Qwen 元数据中收到问题。标准 ACP 权限响应只能返回所选选项的 ID 或取消。
单击 Submit 无法向模型提供答案。

## 协商与兼容性

本设计取代了 [ACP 原生表单设计](acp-ask-user-elicitation.zh-CN.md) 中的
权限回退和富客户端识别规则。

守护进程桥接器（Web Shell 和渠道）、直连渠道桥接器和 VS Code 连接声明
`clientCapabilities._meta["qwen.structuredQuestions"] = true`。
它们保留 `_meta.qwenQuestions`、原始输入、Submit/Cancel 和按索引组织的
`answers`，支持自定义文本。此能力独立于异步投递。托管 Java 会话和非 ACP
的 SDK 传输使用独立路径。

其他客户端优先使用 ACP 原生表单。
声明 `elicitation.form` 的客户端可以在一次请求中回答多道题或选择多项。
拒绝、取消或中止都会结束交互。若客户端不支持表单，或 RPC 因中止以外的
原因失败，则回退到权限请求。

回退时省略原始问卷，避免旧版表单处理器拦截。保留交互类型标记，让仅支持
审批的宿主（Qwen Live 和外部子代理宿主）可以拒绝提问，避免误选第一项。
对于从守护进程会话列表接入的已有会话，以及其他客户端发起的对话轮次，
Qwen Live 将问题留给原客户端界面回答。

## 交互

所有问答权限请求的 `toolCall.content` 都包含问题、选项标签和说明。
与原生表单一样，文本中每个标签只显示一次，并标明推荐选项。
标准客户端还会提示用户取消请求并另发聊天消息。取消时不提交答案。

只有一道单选题时，每个选项对应一个 `allow_once` 按钮，另有一个
`reject_once` 按钮 **Cancel (reply in chat)**。核心工具在省略
`multiSelect` 时默认使用 false。收到选择后，先验证 ID 是否在本次请求的
选项中。只有问答请求才能将匹配的选项转换为一次性确认。工具确认和可信答案
记录使用同一份按索引组织的答案，例如 `{ "0": "Blue" }`。

有多道题或一道多选题时，显示全部问题和选项，仅提供取消后在聊天中回答的操作。
每次调用只发一次权限请求。本次变更保留现有的 ACP SDK 和恢复行为。

## 验收

验证同时声明两种能力时优先使用 Qwen 表单。检查原生表单能一次性提交
全部答案。模拟 RPC 方法不可用，验证直接会话、批量工具调用和嵌套子代理的回退行为。
验证选择 Blue 后，模型在原调用中只收到一次 Blue。过期 ID、普通批准和取消
均不产生答案。检查多道题及多选题的聊天回复提示，确认声明
`qwen.structuredQuestions` 的富客户端仍支持自定义文本和多个答案，
且仅支持审批的宿主会拒绝提问。
