# Inbox M6：分诊响应元数据

[English](inbox-m6-triage-usage.md) | [简体中文](inbox-m6-triage-usage.zh-CN.md)

## 范围

`conversation-model.ts` 通过 `completeInboxDecisionWithUsage` 从一次校验通过的响应返回 `{ text, metadata }`（同时保留 Anthropic thinking 文本提取与显式 HTTP 模型路由安全边界）。`completeInboxDecision` 仍保持纯文本包装接口。导出的 `sanitizeInboxDecisionUsage` 与 `inboxDecisionUsageSchema` 供 `case-plan.ts` 仅在 observe 模拟规划中可选附带脱敏用量并接入 M7 观察日志，不改动非 observe 规划、执行器、episode、回放、配置、SDK、UI 或请求格式。

## 证据与限制

区分 `configuredModel` 和 `responseModel`（`model`，Gemini 用 `modelVersion`）。仅接受长度受限的模型标识，元数据绝不含 `inbox-http:` 路由 ID、路由键、凭证、端点、消息、thinking 思考内容、`reason` 或原始响应。提供方报告的名称不代表身份已验证。不推断 Effort、价格或缺失计数。

`inputTokens` 已含缓存。`cacheReadTokens` 和 `cacheCreationTokens` 是分项，不再累加，仅在 `inputTokens` 存在时保留，且二者之和不得超过 `inputTokens`。OpenAI 取提示、补全和嵌套缓存计数；Gemini 取提示、候选、缓存内容和独立思考计数。Gemini 同时报告正的 `totalTokenCount` 和 `promptTokenCount` 时，未报告候选或思考计数则采用 `totalTokenCount - promptTokenCount`；报告了候选或思考计数时，仅当该差值落在 `candidatesTokenCount` 与 `candidatesTokenCount + thoughtsTokenCount` 之间才采用，越界则取 `candidatesTokenCount + thoughtsTokenCount`，确保推理只计一次且畸形总数不会伪造输出。Anthropic 复用 Core 归一化：普通输入、读取和写入只相加一次；没有创建字段且读取量不超过输入时，按兼容代理已计入读取处理。OpenAI 的补全计数和 Anthropic 的输出计数本已包含推理，因此 `outputTokens` 在各协议下都只计一次推理。提供方可选计数字段及嵌套缓存详情缺失或为 `null` 时均视为缺失。

## 验收

在 `conversation-model.test.ts` 与 `conversation-model.usage.test.ts` 模拟三类协议的 fetch，覆盖已完成的 Anthropic thinking 响应、带或不带总计的 Gemini 独立思考计数、可空计数字段与显式 HTTP 模型路由。检查模型分离、零与缺失、缓存计算、脱敏和文本包装接口。畸形用量整组丢弃，不影响有效文本；非法停止原因仍拒绝。非 observe 归因与账本计费另行处理。
