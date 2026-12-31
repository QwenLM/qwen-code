# 输出达到长度上限后续写助手回复

[English](open-turn-continuation.md) | [简体中文](open-turn-continuation.zh-CN.md)

## 范围

遇到 `MAX_TOKENS` 后，重新生成可能丢弃有用的文本，插入用户提示也可能导致模型重复输出。
针对 [#23558](https://github.com/QwenLM/qwen-code/issues/23558)，仅在明确启用此功能的私有
Chat Completions 路由上保留可见文本。保留现有的恢复次数限制和用户指定的上限。
工具调用、仅有思考内容的截断、断流和其他路由沿用原有流程。

## 设计

`ModelCapabilities.openTurnContinuation` 要求模型和端点精确匹配。服务端可能静默忽略未知参数，
因此不能仅凭私有地址启用此功能。`LlmChat` 保持助手回复未结束。OpenAI 管道只为该次续写请求设置
`continue_final_message: true` 和 `add_generation_prompt: false`。
原样追加返回的文本。推迟到本轮结束时写入会话记录，使其与历史一致，包括用户取消的情况。
如果进程在写入前崩溃，可能会丢失部分回复。

## 验证

验证两次截断后重复文本和缩进保持不变、只记录一条回复，且普通请求不变。
流开始前收到 HTTP 400 或 422 时，应使用原有的用户提示重试，并在当前会话中对该端点禁用续写。
上下文溢出时应保留此功能。断流后的恢复留待另行讨论。
