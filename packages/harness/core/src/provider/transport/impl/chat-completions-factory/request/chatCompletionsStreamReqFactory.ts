/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionContentPart,
  ChatCompletionContentPartText,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
  ChatCompletionToolChoiceOption,
  ChatCompletionToolMessageParam,
} from 'openai/resources/chat/completions';
import type {
  ModelCacheControl,
  ModelInputContentBlock,
  ModelStreamAssistantMessage,
  ModelStreamMessage,
  ModelStreamRequest,
  ModelStreamSystemContent,
  ModelStreamTool,
  ModelToolChoice,
} from '../../../../modelStreamRequest.js';
import { ModelImageUtils } from '../../../../utils/modelImageUtils.js';
import { ModelThinkingUtils } from '../../../../utils/modelThinkingUtils.js';
import { ModelWireUtils } from '../../../../utils/modelWireUtils.js';
import { outputBudgetWireKey } from '../../../../utils/outputBudgetWireKey.js';

/**
 * buildChatCompletionsStreamReq 的字段映射台账：
 *
 * - model：resolution.model.key 直传；stream 恒 true；stream_options.include_usage
 *   恒 true（usage 靠尾帧回传）。
 * - messages：system 消息保持原顺序（OpenAI 无顶层 system），字符串透传，
 *   非空块数组逐块保留，不因缓存断点移动而拼接。
 *   - user：字符串透传，块数组保留 text / image_url 分片；图片经
 *     ModelImageUtils 判定，非视觉模型与不支持的媒体类型降级为占位文本。
 *   - assistant：文本块以换行拼接（对齐旧栈），思考文本落 reasoning_content
 *     （DeepSeek/Qwen 系兼容扩展），config.reasoning.preserve 为 false 时不回放；
 *     toolCalls → tool_calls，有工具调用且无正文时 content 落 null。
 *   - tool：tool_call_id 回填；无缓存断点的纯文本拼为字符串，带断点或图片时保留分片，
 *     无有效分片时保留空字符串兼容表示（SDK 类型
 *     只声明文本分片，图片分片沿旧栈透传给兼容服务端）。isError 无 wire 字段。
 * - tools：type:function + function 包裹；空表整键不落。tool_choice 仅在有工具
 *   时落键，具名形态 → {type:'function', function:{name}}。
 * - Send maxOutputTokens under the model's declared maxTokensField; when none is
 *   declared, max_completion_tokens for api.openai.com and for GPT-5+ / o-series
 *   ids, max_tokens otherwise. Only one of the two keys is sent.
 *   Pass through temperature, stop, top_p and top_k. Omit unset fields.
 * - 思考（仅模型支持思考时落键，不由预算推导档位）：显式关闭 →
 *   reasoning_effort:'none'；reasoning.effort → reasoning_effort；
 *   固定思考预算 → thinking_budget；reasoning.preserve → preserve_thinking。
 * - cache_control：块断点投影到对应分片，工具整体断点投影到最后一片，
 *   只发 {type:'ephemeral'}，工具结果保留承载断点所需的分片；
 *   是否携带断点由 provider 按模型能力决定；assistant 文本拼接后不直接携带断点，
 *   若其文本块带有断点则向前回退到最近的可承载 tool 或分片 user 消息最后一片，
 *   避免 skipCacheWrite 辅助请求丢失历史缓存边界。
 */

/** OpenAI 兼容服务端（DashScope / DeepSeek 等）认可的非标准顶层字段。 */
interface ChatCompletionsCompatParams
  extends ChatCompletionCreateParamsStreaming {
  top_k?: number;
  thinking_budget?: number;
  preserve_thinking?: boolean;
}

/** assistant 历史的思考文本回放字段，同属兼容扩展。 */
type ChatCompletionsAssistantMessage = ChatCompletionAssistantMessageParam & {
  reasoning_content?: string;
};

/** 把协议无关推理入参映射为 OpenAI Chat Completions 流式请求体。 */
export function buildChatCompletionsStreamReq(
  request: ModelStreamRequest,
  endpointOrigin?: string,
): ChatCompletionCreateParamsStreaming {
  const { model, config } = request.resolution;
  const { prompt } = request;
  const sampling = config.sampling;
  const req: ChatCompletionsCompatParams = {
    model: ModelWireUtils.modelId(model),
    messages: buildChatCompletionsMessages(request),
    stream: true,
    stream_options: { include_usage: true },
  };
  const tools = buildChatCompletionsTools(prompt.tools);
  if (tools.length > 0) {
    req.tools = tools;
    if (prompt.toolChoice !== undefined) {
      req.tool_choice = projectToolChoice(prompt.toolChoice);
    }
  }
  if (sampling?.temperature !== undefined) {
    req.temperature = sampling.temperature;
  }
  if (config.context?.maxOutputTokens !== undefined) {
    const field =
      model.maxTokensField ??
      (endpointOrigin === 'https://api.openai.com'
        ? 'max_completion_tokens'
        : outputBudgetWireKey(req.model));
    req[field] = config.context.maxOutputTokens;
  }
  if (sampling?.stop && sampling.stop.length > 0) {
    req.stop = [...sampling.stop];
  }
  if (sampling?.topP !== undefined) {
    req.top_p = sampling.topP;
  }
  if (sampling?.topK !== undefined) {
    req.top_k = sampling.topK;
  }
  applyThinking(req, request);
  return req;
}

/** 思考参数只发给支持思考的模型；关闭优先于档位与预算。 */
function applyThinking(
  req: ChatCompletionsCompatParams,
  request: ModelStreamRequest,
): void {
  const { model, config } = request.resolution;
  if (!model.capabilities.reasoning.supported) {
    return;
  }
  const reasoning = config.reasoning;
  if (ModelThinkingUtils.isDisabled(config)) {
    req.reasoning_effort = 'none';
  } else {
    if (reasoning?.effort !== undefined) {
      req.reasoning_effort = reasoning.effort;
    }
    if (reasoning?.thinking?.type === 'enabled') {
      req.thinking_budget = reasoning.thinking.budgetTokens;
    }
  }
  if (reasoning?.preserve !== undefined) {
    req.preserve_thinking = reasoning.preserve;
  }
}

/** 消息投影：system 前置为 system 消息，其余按角色逐条投影。 */
function buildChatCompletionsMessages(
  request: ModelStreamRequest,
): ChatCompletionMessageParam[] {
  const { model, config } = request.resolution;
  const { prompt } = request;
  const supportsVision = model.capabilities.vision;
  const preserveThinking = config.reasoning?.preserve !== false;
  const fallbackCacheControls = resolveAssistantFallbackCacheControls(
    prompt.messages,
    supportsVision,
  );
  const messages: ChatCompletionMessageParam[] = [];
  for (const [index, message] of prompt.messages.entries()) {
    switch (message.role) {
      case 'system':
        messages.push({
          role: 'system',
          content: projectSystemContent(message.content),
        });
        break;
      case 'user': {
        if (typeof message.content === 'string') {
          messages.push({ role: 'user', content: message.content });
        } else {
          const parts = projectInputParts(message.content, supportsVision);
          applyFallbackCacheControl(parts, fallbackCacheControls.get(index));
          messages.push({ role: 'user', content: parts });
        }
        break;
      }
      case 'assistant':
        messages.push(projectAssistantMessage(message, preserveThinking));
        break;
      case 'tool':
        // tool 消息缺 tool_call_id 是无效请求，跳过而不是发出必被拒的报文。
        if (message.toolCallId) {
          messages.push({
            role: 'tool',
            tool_call_id: message.toolCallId,
            content: projectToolContent(
              message.content,
              supportsVision,
              message.cacheControl ?? fallbackCacheControls.get(index),
            ),
          });
        }
        break;
      default:
        break;
    }
  }
  return messages;
}

/**
 * Chat Completions 将 assistant 文本拼为纯字符串，无法直接承载 cache_control。
 * 当辅助请求（如 skipCacheWrite）把历史断点标在 assistant 上时，向前回退到最近的
 * 可承载 tool 或分片 user 消息，使单请求及多轮 Fork 首轮保持与主任务末轮一致的历史
 * 缓存边界，同时不改写正文形态。
 */
function resolveAssistantFallbackCacheControls(
  messages: readonly ModelStreamMessage[],
  supportsVision: boolean,
): ReadonlyMap<number, ModelCacheControl> {
  const fallbacks = new Map<number, ModelCacheControl>();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const cacheControl = assistantCacheControl(message);
    if (!cacheControl) continue;
    for (let prev = index - 1; prev >= 0; prev--) {
      const candidate = messages[prev];
      if (candidate.role === 'system') break;
      if (candidate.role === 'tool') {
        if (
          !candidate.toolCallId ||
          !hasProjectableInputPart(candidate.content, supportsVision)
        ) {
          continue;
        }
        if (!candidate.cacheControl && !fallbacks.has(prev)) {
          fallbacks.set(prev, cacheControl);
        }
        break;
      }
      if (candidate.role === 'user') {
        // 不把原本是字符串的 user 消息强转成数组，避免破坏上一轮前缀形态。
        if (
          typeof candidate.content === 'string' ||
          !hasProjectableInputPart(candidate.content, supportsVision)
        ) {
          continue;
        }
        if (!fallbacks.has(prev)) {
          fallbacks.set(prev, cacheControl);
        }
        break;
      }
    }
  }
  return fallbacks;
}

function assistantCacheControl(
  message: ModelStreamAssistantMessage,
): ModelCacheControl | undefined {
  if (typeof message.content === 'string') return undefined;
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i];
    if (block.type === 'text' && block.cacheControl) {
      return block.cacheControl;
    }
  }
  return undefined;
}

function hasProjectableInputPart(
  content: string | readonly ModelInputContentBlock[],
  supportsVision: boolean,
): boolean {
  if (typeof content === 'string') return true;
  return content.some(
    (block) =>
      block.type === 'text' ||
      Boolean(ModelImageUtils.resolve(block.source, supportsVision)),
  );
}

function applyFallbackCacheControl(
  parts: ChatCompletionContentPart[],
  cacheControl: ModelCacheControl | undefined,
): void {
  if (!cacheControl || parts.length === 0) return;
  const last = parts.length - 1;
  if ('cache_control' in parts[last]) return;
  parts[last] = { ...parts[last], ...projectCacheControl(cacheControl) };
}

function projectSystemContent(
  content: ModelStreamSystemContent,
): string | ChatCompletionContentPartText[] {
  if (typeof content === 'string') return content;
  if (content.length === 0) return '';
  return projectInputParts(content, false) as ChatCompletionContentPartText[];
}

/** 兼容扩展：OpenAI 无该字段，DashScope 等按 Anthropic 形态识别；TTL 不投影。 */
function projectCacheControl(cacheControl: ModelCacheControl | undefined): {
  cache_control?: { type: 'ephemeral' };
} {
  return cacheControl ? { cache_control: { type: 'ephemeral' } } : {};
}

/** 用户输入与工具结果共用的分片投影；字符串内容落单个文本分片。 */
function projectInputParts(
  content: string | readonly ModelInputContentBlock[],
  supportsVision: boolean,
): ChatCompletionContentPart[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  const parts: ChatCompletionContentPart[] = [];
  for (const block of content) {
    const cacheControl = projectCacheControl(block.cacheControl);
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text, ...cacheControl });
      continue;
    }
    const image = ModelImageUtils.resolve(block.source, supportsVision);
    if (!image) continue;
    parts.push(
      image.type === 'text'
        ? { type: 'text', text: image.text, ...cacheControl }
        : {
            type: 'image_url',
            image_url: { url: ModelImageUtils.toUrl(image) },
            ...cacheControl,
          },
    );
  }
  return parts;
}

function projectToolContent(
  content: string | readonly ModelInputContentBlock[],
  supportsVision: boolean,
  cacheControl: ModelCacheControl | undefined,
): ChatCompletionToolMessageParam['content'] {
  const parts = projectInputParts(content, supportsVision);
  // 此协议沿用内容分片上的缓存扩展，将整体断点投影到最后一片。
  if (cacheControl && parts.length > 0) {
    const last = parts.length - 1;
    parts[last] = { ...parts[last], ...projectCacheControl(cacheControl) };
  }
  // 部分兼容接口只接受字符串工具结果；缓存断点和图片仍需保留分片。
  if (
    parts.every((part) => part.type === 'text') &&
    !parts.some((part) => 'cache_control' in part)
  ) {
    return parts.map((part) => part.text).join('');
  }
  return parts as ChatCompletionContentPartText[];
}

/** 正文、思考与工具调用分别落 content / reasoning_content / tool_calls。 */
function projectAssistantMessage(
  message: ModelStreamAssistantMessage,
  preserveThinking: boolean,
): ChatCompletionsAssistantMessage {
  const texts: string[] = [];
  let reasoningContent = '';
  if (typeof message.content === 'string') {
    texts.push(message.content);
  } else {
    for (const block of message.content) {
      if (block.type === 'text') {
        texts.push(block.text);
      } else if (block.type === 'thinking' && preserveThinking) {
        reasoningContent += block.thinking;
      }
      // redacted_thinking 是其他协议的密文，Chat Completions 无回放位。
    }
  }
  const text = texts.join('\n');
  const toolCalls = message.toolCalls ?? [];
  return {
    role: 'assistant',
    content: text.length === 0 && toolCalls.length > 0 ? null : text,
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
    ...(toolCalls.length > 0
      ? {
          tool_calls: toolCalls.map((call) => ({
            id: call.id,
            type: 'function' as const,
            function: { name: call.name, arguments: call.arguments },
          })),
        }
      : {}),
  };
}

/** 工具声明包装为 OpenAI wire 形状；description/parameters 缺省不落键。 */
function buildChatCompletionsTools(
  tools: readonly ModelStreamTool[] | undefined,
): NonNullable<ChatCompletionCreateParamsStreaming['tools']> {
  return (tools ?? []).map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      ...(tool.parameters ? { parameters: tool.parameters } : {}),
    },
  }));
}

function projectToolChoice(
  toolChoice: ModelToolChoice,
): ChatCompletionToolChoiceOption {
  return typeof toolChoice === 'string'
    ? toolChoice
    : { type: 'function', function: { name: toolChoice.name } };
}
