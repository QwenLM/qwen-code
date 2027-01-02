# 跨 Provider 切换时的 `thoughtSignature` 来源隔离

[English](cross-provider-thought-signature-isolation.md) | [简体中文](cross-provider-thought-signature-isolation.zh-CN.md)

## 问题

共享对话历史将 Gemini、Anthropic、OpenAI Chat Completions 与 OpenAI
Responses 各自的推理不透明令牌统一存放在 `Part.thoughtSignature` 字段中。此前，
出站转换器只通过 `isResponsesReasoningSignature` 识别并过滤 OpenAI Responses 的
JSON 载荷，无法区分 Anthropic、Gemini 与 OpenAI Chat 的不透明签名。

当会话中途跨 Provider 切换模型时——例如从 Anthropic（历史中保留了空文本签名块
`{ text: '', thought: true, thoughtSignature: '<31KB Anthropic signature>' }`）
切换到 Gemini——异构签名及空思考块会被原样发往目标 wire。在真实生产会话中，这导致
Gemini 连续数十次调用 `thoughts_token_count` 为 0，同时使
`isThoughtSignatureSentOnWire` 对未发送异构签名错误计费、虚增上下文估算。

## 决策

复用客户端内部字段 `Part.partMetadata`，在键
`qwen-code:thought-signature-origin` 下记录产生该签名的 wire 家族
（`'gemini' | 'anthropic' | 'openai' | 'openai-responses'`），并在所有出站序列化
边界执行同源兼容校验，同时保持共享历史不被改写。

| 目标 Wire (`targetWire`) | 放行的已打标来源       | 异构空文本签名 `thought`    | 异构可见文本签名 `thought`    | 旧历史未打标不透明签名      |
| ------------------------ | ---------------------- | --------------------------- | ----------------------------- | --------------------------- |
| `gemini`                 | 仅 `'gemini'`          | 丢弃 part（整轮为空时省略） | 剥离签名，保留可见思考文本    | 放行（向后兼容）            |
| `anthropic`              | 仅 `'anthropic'`       | 丢弃块                      | 剥离签名，交下游 pass 处理    | 放行（向后兼容）            |
| `openai`                 | 仅 `fnCall` `'openai'` | 本身不发送（空文本不入参）  | 保留 `reasoning_content` 无签 | `fnCall` 放行（向后兼容）   |
| `openai-responses`       | `'openai-responses'`   | 丢弃 item                   | 降级为普通 assistant 文本     | 拒绝（仅认 Responses JSON） |

### 生命周期与一致性

1. **入站打标**：各 ContentGenerator / converter 在产出非空 `thoughtSignature`
   的 `Part` 时统一写入 `qwen-code:thought-signature-origin`（涵盖
   `LlmContentGenerator`、`AnthropicContentConverter` /
   `AnthropicContentGenerator`、`OpenAIContentConverter` 与
   `responses-converter`）。
2. **历史与持久化保留**：`consolidateModelResponseParts`、
   `redactStructuredOutputArgsForRecording`、`preparePortableSession` 以及受限只读
   工具调用重建均保留来源标记，确保内存历史、JSONL 持久化记录与可移植会话不丢失
   origin 元数据。
3. **出站隔离与剥离**：四个出站转换器均剥离 `partMetadata`（不泄露到任何 wire），
   仅在 `isThoughtSignatureCompatibleWithWire(part, targetWire)` 为真时透传
   `thoughtSignature`，并在剥离异构签名后安全丢弃空文本 `thought: true` 壳块；原始
   共享历史保持不变，用户切回原 Provider 时仍可完整原路回放。
4. **预算估算一致**：`isThoughtSignatureSentOnWire` 与
   `resolveResponsesReasoningReplay` 复用同一套兼容判定，使恢复窗口预算
   （`llm-chat-window-budget`）与冷路径压缩瘦身（`compactionInputSlimming`）与
   真实出站字节完全一致。
5. **Gemini `buildThinkingConfig` 对齐**：`LlmContentGenerator` 在存在
   `generation` 配置时无条件调用 `resolveReasoningForModel(this.cliConfig,
generation, model)`（与其他三个 ContentGenerator 一致），确保在未传 `cliConfig`
   时内置 Gemini 4 推理档位也能正确解析，不意外回落到 `THINKING_LEVEL_UNSPECIFIED`。

### 工具调用期间切换模型

原生 Anthropic 在检查当前工具步骤是否缺失原生签名前，先移除已知来自其他协议的思考块。
自适应代理仍可将可见摘要降级为文本。工具调用和结果保留原有配对。

使用 Gemini 3+ GenerateContent 或通过 Chat Completions 使用 Gemini 3+ 时，
返回工具结果会延续当前轮次。每个步骤的首个调用保留兼容签名。如果没有可用签名，
仅在出站请求的该调用上使用 Google 的
[历史迁移标记](https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking/thought-signatures)
（`skip_thought_signature_validator`）。它无法恢复原始推理上下文。其余并行调用及
已结束轮次不添加标记。删除仅含异源空思考块的模型轮次使两条用户消息相邻时，
按原顺序合并两者的内容，保留刻意分开的媒体和重新附加内容的边界。

Advisor 在引用会话记录前去掉片段元数据。令牌估算不计入这些元数据。
Supervisor 判断可见回复是否被截断时，忽略带签名助手片段上单独出现的来源标记。

## 约束

- **向后兼容旧历史**：升级前录制的 JSONL 历史中 `thoughtSignature` 不带
  `partMetadata`。未打标的 Responses JSON 仍可按自描述结构识别隔离；未打标的不透明
  签名在 `gemini`、`anthropic` 与 `openai`（`functionCall`）上保持放行，确保单
  Provider 旧会话无需迁移即可继续回放。
- **不向 Wire 泄露元数据**：`partMetadata` 仅作客户端内部记账，不出现在任何模型
  API 请求体中。
- **不改写共享历史**：出站转换始终在副本上过滤，保留共享历史中的原始签名与来源
  标记以支持再次切回原 Provider。
- **无新增配置项或历史迁移**：仅复用既有 `Part.partMetadata` 机制。
- **范围**：这些转换器由 0.x 客户端使用。新子进程依赖上游 Harness 存储与回放签名。
  [后续工作](https://github.com/QwenLM/qwen-code/pull/23840#discussion_r5122368156)
  需要在 Harness 的会话记录中保留来源协议，并在 Gemini 与 Messages 请求工厂校验。

## 验证与验收

- `thoughtUtils` 单测覆盖来源读写、4×4 wire 兼容矩阵、错标 Responses JSON 纵深防御
  与旧未打标历史向后兼容。
- 各转换器单测覆盖 Anthropic→Gemini、Gemini→Anthropic、OpenAI
  Chat↔Gemini/Anthropic 与 Responses↔Gemini/Anthropic 的入站打标与出站隔离，包含
  空文本签名块、纯空思考轮次省略、非空可见思考文本保留以及原历史不可变性。
- `LlmChat` 端到端单测验证流式签名合并、`recordAssistantTurn` 持久化、
  Anthropic→Gemini→Anthropic 往返切换、`isThoughtSignatureSentOnWire` / 恢复预算 /
  冷路径瘦身一致性及可移植会话保留。
- 配置切换与 `LlmContentGenerator` 单测验证 `anthropic` → `gemini-4-neon-xhigh` 的
  `reasoningEffort` 交接与 `buildThinkingConfig` 行为。
- 覆盖工具步骤进行中和已结束两种情况，包括并行调用、原生签名校验、两次输入间的取消、
  Advisor 输入、Supervisor 自动跟进资格及受限只读工具回放。
