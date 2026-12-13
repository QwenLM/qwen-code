# Headless 终止原因

[English](2026-12-12-headless-terminal-reason.md) | [简体中文](2026-12-12-headless-terminal-reason.zh-CN.md)

## 接口约定

针对 #20160（#17284 中的 C32），headless CLI 在 JSON 和 stream-json 的轮次结果中增加可选字符串 `terminal_reason`。原有的 `subtype`、`is_error`、输出文本、退出码及助手消息的 `stop_reason` 含义不变。TypeScript、Python 和 Java 调用方需兼容字段缺失和未知值。原本不产生结果的命令和退出路径不会额外生成结果。

## 分类规则

采用交付结果文本的那一轮的终止决定，包括 `hook_stopped`、`tool_ended_turn`、`session_token_limit` 和 `user_prompt_blocked`。模型轮正常结束时，SAFETY、RECITATION、BLOCKLIST、PROHIBITED_CONTENT、SPII、IMAGE_SAFETY、IMAGE_RECITATION、IMAGE_PROHIBITED_CONTENT 和 IMAGE_OTHER 均记为 `model_refusal`，即使供应商已返回部分文本。MAX_TOKENS 记为 `max_tokens`，其他情况记为 `completed`。重试或模型回退时丢弃中间尝试的原因。结构化提交视为任务完成。循环检测和供应商重复调用均记为 `loop_detected`。

在格式化前对最终的供应商错误（无论通过流错误事件投递还是直接抛出）分类。上下文溢出记为 `prompt_too_long`，其他供应商 API 错误记为 `api_error`，没有供应商原因的失败记为 `execution_error`。预算耗尽记为 `budget_exceeded`，取消记为 `cancelled`，两者优先。缺少结构化提交记为 `structured_output_missing`。这些原因用于解释结果，保留现有恢复和重试策略。

## 验证

对比正常完成、工具批次被钩子叫停、安全策略终止、上下文超限和限流。每次运行都应保持原有结果数量、错误标记和文本，同时允许 SDK 调用方识别原因。
