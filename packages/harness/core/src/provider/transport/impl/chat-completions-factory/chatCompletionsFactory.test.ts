/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ChatCompletionChunk } from 'openai/resources/chat/completions';
import type { Model, ModelConfig } from '../../../model/model.js';
import type {
  ModelPrompt,
  ModelStreamRequest,
} from '../../../modelStreamRequest.js';
import type { ModelStreamEvent } from '../../../event/modelStreamEvent.js';
import { DefaultModelStreamAggregator } from '../../../aggregate/defaultModelStreamAggregator.js';
import { applyPromptCachePolicy } from '../../../impl/customPromptCache.js';
import {
  convertMessages,
  normalizeMessagesForAPI,
} from '../../../../protocol/provider/request-converter.js';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '../../../../protocol/transcript/conversions.js';
import { parseCustomProviderSettings } from '../../../custom/parser.js';
import { customModelFromRuntime } from '../../../impl/customModelProviderFactory.js';
import { buildChatCompletionsStreamReq } from './request/chatCompletionsStreamReqFactory.js';
import { buildChatCompletionsStreamEvents } from './response/chatCompletionsStreamRespFactory.js';

const model: Model = {
  source: 'local',
  key: 'example',
  displayName: 'Example',
  capabilities: {
    tools: true,
    vision: true,
    reasoning: { supported: true, supportedEfforts: ['low', 'high'] },
    contextWindows: [],
  },
  limits: { maxContextTokens: 200_000 },
};

function req(
  prompt: Partial<ModelPrompt>,
  config: ModelConfig = {},
  selectedModel = model,
): ModelStreamRequest {
  return {
    resolution: { model: selectedModel, config },
    prompt: { messages: [], ...prompt },
  };
}

async function collect(
  chunks: ReadonlyArray<Partial<ChatCompletionChunk>>,
): Promise<ModelStreamEvent[]> {
  async function* frames() {
    for (const chunk of chunks) yield chunk as ChatCompletionChunk;
  }
  const events: ModelStreamEvent[] = [];
  for await (const event of buildChatCompletionsStreamEvents(frames())) {
    events.push(event);
  }
  return events;
}

function aggregate(events: readonly ModelStreamEvent[]) {
  const aggregator = new DefaultModelStreamAggregator();
  for (const event of events) aggregator.process(event);
  return aggregator.getResult();
}

function withoutCacheControl(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, entry) =>
      key === 'cache_control' ? undefined : entry,
    ),
  );
}

describe('buildChatCompletionsStreamReq', () => {
  it.each([
    ['https://api.openai.com', 'max_completion_tokens', 'max_tokens'],
    ['https://api.openai.com.test', 'max_tokens', 'max_completion_tokens'],
  ])('maps the output budget for %s', (origin, field, omitted) => {
    const input = req({}, { context: { maxOutputTokens: 16 } });
    const body = buildChatCompletionsStreamReq(input, origin);
    expect(body).toHaveProperty(field, 16);
    expect(body).not.toHaveProperty(omitted);
  });

  describe.each([true, false])('连续请求，provider 缓存开启=%s', (enabled) => {
    it.each([
      { name: '字符串', content: 'read output', uncachedContent: 'read output' },
      { name: '空字符串', content: '', uncachedContent: '' },
      {
        name: '单个文本块',
        content: [{ type: 'text', text: 'one' }],
        uncachedContent: 'one',
      },
      {
        name: '多个文本块',
        content: [
          { type: 'text', text: 'one\n' },
          { type: 'text', text: ' two' },
        ],
        uncachedContent: 'one\n two',
      },
      {
        name: '图文块',
        content: [
          { type: 'text', text: 'before image' },
          {
            type: 'image',
            source: { type: 'base64', mediaType: 'image/png', data: 'AAA' },
          },
          { type: 'text', text: 'after image' },
        ],
        uncachedContent: [
          { type: 'text', text: 'before image' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
          { type: 'text', text: 'after image' },
        ],
      },
      { name: '空数组', content: [], uncachedContent: '' },
    ] as const)('工具断点移走后恢复兼容格式且内容不丢失：$name', ({ content, uncachedContent }) => {
      const firstCall = createAssistantMessage({
        messageId: 'first',
        model: 'example',
        blocks: [{ type: 'tool_use', id: 'first', name: 'Read', input: {} }],
      });
      const secondCall = createAssistantMessage({
        messageId: 'second',
        model: 'example',
        blocks: [{ type: 'tool_use', id: 'second', name: 'Read', input: {} }],
      });
      const first = [createUserMessage('read two files in order')];
      const second = [
        ...first,
        firstCall,
        createToolResultMessage(
          [
            {
              type: 'tool_result',
              tool_use_id: 'first',
              content,
              is_error: false,
            },
          ],
          firstCall.uuid,
        ),
      ];
      const third = [
        ...second,
        secondCall,
        createToolResultMessage(
          [
            {
              type: 'tool_result',
              tool_use_id: 'second',
              content: 'next output',
              is_error: false,
            },
          ],
          secondCall.uuid,
        ),
      ];
      const histories = [first, second, third];
      const saved = structuredClone(histories);
      const bodies = histories.map((history) => {
        const messages = convertMessages([
          {
            role: 'system',
            content: [
              { type: 'text', text: 'stable rules' },
              { type: 'text', text: 'environment' },
            ],
          },
          ...normalizeMessagesForAPI(history),
        ]);
        const prompt = applyPromptCachePolicy(
          { messages },
          enabled ? { type: 'ephemeral' } : undefined,
        );
        return buildChatCompletionsStreamReq(req(prompt));
      });

      expect(withoutCacheControl(bodies[1].messages.slice(0, 2))).toEqual(
        withoutCacheControl(bodies[0].messages),
      );
      expect(withoutCacheControl(bodies[2].messages.slice(0, 3))).toEqual(
        withoutCacheControl(bodies[1].messages.slice(0, 3)),
      );
      expect(bodies[0].messages[0].content).toEqual([
        { type: 'text', text: 'stable rules' },
        {
          type: 'text',
          text: 'environment',
          ...(enabled ? { cache_control: { type: 'ephemeral' } } : {}),
        },
      ]);
      expect(withoutCacheControl(bodies[0].messages[1].content)).toEqual([
        { type: 'text', text: 'read two files in order' },
      ]);
      for (const body of bodies.slice(1)) {
        const result = body.messages[3];
        expect(result).toMatchObject({ role: 'tool', tool_call_id: 'first' });
        expect(result).not.toHaveProperty('cache_control');
      }
      expect(bodies[2].messages[3].content).toEqual(uncachedContent);
      if (enabled) {
        expect(bodies[0].messages[1].content).toEqual([
          {
            type: 'text',
            text: 'read two files in order',
            cache_control: { type: 'ephemeral' },
          },
        ]);
        const firstResult = bodies[1].messages[3].content;
        if (Array.isArray(content) && content.length === 0) {
          expect(firstResult).toBe('');
        } else {
          expect(firstResult).toEqual(expect.any(Array));
        }
        if (Array.isArray(firstResult)) {
          expect(firstResult.at(-1)).toHaveProperty('cache_control', {
            type: 'ephemeral',
          });
          expect(firstResult.slice(0, -1)).toEqual(
            withoutCacheControl(firstResult.slice(0, -1)),
          );
        }
        expect(bodies[2].messages[5].content).toEqual([
          {
            type: 'text',
            text: 'next output',
            cache_control: { type: 'ephemeral' },
          },
        ]);
      } else {
        expect(bodies[1].messages[3].content).toEqual(uncachedContent);
        expect(bodies).toEqual(withoutCacheControl(bodies));
      }
      expect(histories).toEqual(saved);
    });
  });

  it('system 和 user 的原生字符串保持原样', () => {
    const messages = [
      { role: 'system', content: 'rules\n\n' },
      { role: 'user', content: ' question\n' },
    ] as const;
    expect(buildChatCompletionsStreamReq(req({ messages })).messages).toEqual(
      messages,
    );
  });

  it('system 缓存断点移走时保留原文本块及边界', () => {
    const marked = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'first' },
              {
                type: 'text',
                text: 'second',
                cacheControl: { type: 'ephemeral' },
              },
            ],
          },
        ],
      }),
    );
    const next = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'first' },
              { type: 'text', text: 'second' },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'q', cacheControl: { type: 'ephemeral' } },
            ],
          },
        ],
      }),
    );
    expect(next.messages[0]).toEqual(withoutCacheControl(marked.messages[0]));
  });

  it('工具整体缓存断点沿用 Chat Completions 的文本分片扩展', () => {
    const body = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'tool',
            toolCallId: 'read',
            content: 'result',
            cacheControl: { type: 'ephemeral', ttl: '1h' },
          },
        ],
      }),
    );
    expect(body.messages[0]).toEqual({
      role: 'tool',
      tool_call_id: 'read',
      content: [
        { type: 'text', text: 'result', cache_control: { type: 'ephemeral' } },
      ],
    });
  });

  it('缓存断点投影到分片：system 保留分片，单文本与工具结果不收敛为字符串', () => {
    const cacheControl = { type: 'ephemeral', ttl: '1h' } as const;
    const body = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'stable' },
              { type: 'text', text: 'dynamic', cacheControl },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'text', text: 'q', cacheControl }],
          },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }],
          },
          {
            role: 'tool',
            toolCallId: 'c1',
            content: [{ type: 'text', text: 'ok', cacheControl }],
          },
        ],
      }),
    );
    const ephemeral = { type: 'ephemeral' };
    expect(body.messages[0]).toEqual({
      role: 'system',
      content: [
        { type: 'text', text: 'stable' },
        { type: 'text', text: 'dynamic', cache_control: ephemeral },
      ],
    });
    expect(body.messages[1]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'q', cache_control: ephemeral }],
    });
    expect(body.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: [{ type: 'text', text: 'ok', cache_control: ephemeral }],
    });
  });

  it('skipCacheWrite 辅助请求在 assistant 断点无法直落时回退到前一条 tool，保持与主任务末轮前缀一致', () => {
    const systemMessage = {
      role: 'system' as const,
      content: [
        { type: 'text' as const, text: 'stable rules' },
        { type: 'text' as const, text: 'environment' },
      ],
    };
    const mainHistory = [
      systemMessage,
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'run check' }] },
      {
        role: 'assistant' as const,
        content: [],
        toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }],
      },
      { role: 'tool' as const, toolCallId: 'c1', content: 'tool output' },
    ];
    const forkHistory = [
      ...mainHistory,
      {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'Done.' }],
      },
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'Review this conversation' }],
      },
    ];

    const mainBody = buildChatCompletionsStreamReq(
      req(
        applyPromptCachePolicy(
          { messages: convertMessages(mainHistory, false) },
          { type: 'ephemeral' },
        ),
      ),
    );
    const forkBody = buildChatCompletionsStreamReq(
      req(
        applyPromptCachePolicy(
          { messages: convertMessages(forkHistory, true) },
          { type: 'ephemeral' },
        ),
      ),
    );
    const uncachedForkBody = buildChatCompletionsStreamReq(
      req(
        applyPromptCachePolicy(
          { messages: convertMessages(forkHistory, true) },
          undefined,
        ),
      ),
    );

    expect(forkBody.messages.slice(0, mainBody.messages.length)).toEqual(
      mainBody.messages,
    );
    expect(forkBody.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: [
        {
          type: 'text',
          text: 'tool output',
          cache_control: { type: 'ephemeral' },
        },
      ],
    });
    expect(forkBody.messages[4]).toEqual({ role: 'assistant', content: 'Done.' });
    expect(forkBody.messages[5]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Review this conversation' }],
    });
    // 未启用缓存策略时，工具正文仍保持纯字符串且不含 cache_control。
    expect(uncachedForkBody.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: 'tool output',
    });
    expect(uncachedForkBody).toEqual(withoutCacheControl(uncachedForkBody));
  });

  it('assistant 断点在纯问答历史中向前回退到分片 user', () => {
    const cacheControl = { type: 'ephemeral' } as const;
    const body = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [{ type: 'text', text: 'sys', cacheControl }],
          },
          { role: 'user', content: [{ type: 'text', text: 'hello' }] },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'hi', cacheControl }],
          },
          { role: 'user', content: [{ type: 'text', text: 'suggest next' }] },
        ],
      }),
    );
    expect(body.messages[1]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'hello', cache_control: cacheControl }],
    });
    expect(body.messages[2]).toEqual({ role: 'assistant', content: 'hi' });
  });

  it('assistant 断点回退跳过空工具结果并落到前一条非空 tool', () => {
    const cacheControl = { type: 'ephemeral' } as const;
    const body = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [{ type: 'text', text: 'sys', cacheControl }],
          },
          { role: 'user', content: [{ type: 'text', text: 'run' }] },
          {
            role: 'assistant',
            content: [],
            toolCalls: [
              { id: 'c1', name: 'a', arguments: '{}' },
              { id: 'c2', name: 'b', arguments: '{}' },
            ],
          },
          { role: 'tool', toolCallId: 'c1', content: 'non-empty' },
          { role: 'tool', toolCallId: 'c2', content: [] },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'done', cacheControl }],
          },
          { role: 'user', content: 'follow-up' },
        ],
      }),
    );
    expect(body.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: [
        { type: 'text', text: 'non-empty', cache_control: cacheControl },
      ],
    });
    expect(body.messages[4]).toEqual({
      role: 'tool',
      tool_call_id: 'c2',
      content: '',
    });
  });

  it('assistant 断点回退不把纯字符串 user 强转为数组', () => {
    const cacheControl = { type: 'ephemeral' } as const;
    const body = buildChatCompletionsStreamReq(
      req({
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'plain string user' },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'reply', cacheControl }],
          },
          { role: 'user', content: 'follow-up' },
        ],
      }),
    );
    expect(body.messages[1]).toEqual({
      role: 'user',
      content: 'plain string user',
    });
  });

  it('前一条 tool 已有 cacheControl 时不被 assistant 回退覆盖，且不继续向前打标', () => {
    const existingCacheControl = { type: 'ephemeral', ttl: '1h' } as const;
    const assistantCacheControl = { type: 'ephemeral' } as const;
    const body = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'sys', cacheControl: assistantCacheControl },
            ],
          },
          { role: 'user', content: [{ type: 'text', text: 'run' }] },
          {
            role: 'assistant',
            content: [],
            toolCalls: [
              { id: 'c1', name: 'a', arguments: '{}' },
              { id: 'c2', name: 'b', arguments: '{}' },
            ],
          },
          { role: 'tool', toolCallId: 'c1', content: 'earlier' },
          {
            role: 'tool',
            toolCallId: 'c2',
            content: 'latest',
            cacheControl: existingCacheControl,
          },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'done', cacheControl: assistantCacheControl },
            ],
          },
          { role: 'user', content: [{ type: 'text', text: 'follow-up' }] },
        ],
      }),
    );
    expect(body.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: 'earlier',
    });
    expect(body.messages[4]).toEqual({
      role: 'tool',
      tool_call_id: 'c2',
      content: [
        { type: 'text', text: 'latest', cache_control: { type: 'ephemeral' } },
      ],
    });
  });

  it('assistant 断点回退跨过纯字符串 user 后落到更早轮次的 tool 或分片 user', () => {
    const cacheControl = { type: 'ephemeral' } as const;
    const fallBackToTool = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [{ type: 'text', text: 'sys', cacheControl }],
          },
          { role: 'user', content: [{ type: 'text', text: 'first' }] },
          {
            role: 'assistant',
            content: [],
            toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }],
          },
          { role: 'tool', toolCallId: 'c1', content: 'tool result' },
          { role: 'user', content: 'plain string interjection' },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'reply', cacheControl }],
          },
          { role: 'user', content: 'follow-up' },
        ],
      }),
    );
    expect(fallBackToTool.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: [
        { type: 'text', text: 'tool result', cache_control: cacheControl },
      ],
    });
    expect(fallBackToTool.messages[4]).toEqual({
      role: 'user',
      content: 'plain string interjection',
    });

    const fallBackToUser = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [{ type: 'text', text: 'sys', cacheControl }],
          },
          { role: 'user', content: [{ type: 'text', text: 'earlier parts' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'first ans' }] },
          { role: 'user', content: 'plain string user' },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'second ans', cacheControl }],
          },
          { role: 'user', content: 'follow-up' },
        ],
      }),
    );
    expect(fallBackToUser.messages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'earlier parts', cache_control: cacheControl },
      ],
    });
    expect(fallBackToUser.messages[3]).toEqual({
      role: 'user',
      content: 'plain string user',
    });
  });

  it('投影图片、工具调用、思考回放与工具结果', () => {
    const body = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'sys' },
              { type: 'text', text: 'dyn' },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              {
                type: 'image',
                source: { type: 'base64', mediaType: 'image/png', data: 'AAA' },
              },
            ],
          },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'hmm' },
              { type: 'redacted_thinking', data: 'opaque' },
              { type: 'text', text: 'a' },
              { type: 'text', text: 'b' },
            ],
            toolCalls: [{ id: 'c1', name: 'read', arguments: '{"p":1}' }],
          },
          { role: 'tool', toolCallId: 'c1', content: 'ok', isError: true },
        ],
      }),
    );
    expect(body.messages).toEqual([
      {
        role: 'system',
        content: [
          { type: 'text', text: 'sys' },
          { type: 'text', text: 'dyn' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,AAA' },
          },
        ],
      },
      {
        role: 'assistant',
        content: 'a\nb',
        reasoning_content: 'hmm',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'read', arguments: '{"p":1}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: 'ok',
      },
    ]);
  });

  it('非视觉模型的图片降级为占位文本，保留数组边界', () => {
    const body = buildChatCompletionsStreamReq(
      req(
        {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: { type: 'url', url: 'https://x/a.png' },
                },
              ],
            },
          ],
        },
        {},
        { ...model, capabilities: { ...model.capabilities, vision: false } },
      ),
    );
    expect(body.messages[0]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: expect.stringContaining('does not support image input'),
        },
      ],
    });
  });

  it('生成参数、tool_choice 与思考配置', () => {
    const body = buildChatCompletionsStreamReq(
      req(
        {
          tools: [{ name: 'read' }],
          toolChoice: { name: 'read' },
        },
        {
          context: { maxOutputTokens: 4096 },
          sampling: { topP: 0.9, topK: 20 },
          reasoning: {
            effort: 'high',
            thinking: { type: 'enabled', budgetTokens: 4096 },
            preserve: false,
          },
        },
      ),
    );
    expect(body).toMatchObject({
      tool_choice: { type: 'function', function: { name: 'read' } },
      top_p: 0.9,
      top_k: 20,
      max_tokens: 4096,
      reasoning_effort: 'high',
      thinking_budget: 4096,
      preserve_thinking: false,
    });
    expect(body).not.toHaveProperty('enable_thinking');
  });

  it.each([
    ['gpt-5.5', 'max_completion_tokens'],
    ['openai/o3-mini', 'max_completion_tokens'],
    ['openai.gpt-5.5', 'max_completion_tokens'],
    ['gpt-4.1', 'max_tokens'],
    ['gpt-oss-120b', 'max_tokens'],
    ['qwen3-coder-plus', 'max_tokens'],
  ])('%s 的输出预算只落 %s 一个键', (key, wireKey) => {
    const body = buildChatCompletionsStreamReq(
      req({}, { context: { maxOutputTokens: 4096 } }, { ...model, key }),
    );
    expect(body).toMatchObject({ [wireKey]: 4096 });
    expect(body).not.toHaveProperty(
      wireKey === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens',
    );
  });

  it.each([
    ['gpt-5.5', 'max_tokens'],
    ['qwen3-coder-plus', 'max_completion_tokens'],
  ])('%s 声明了 maxTokensField=%s 时以声明为准', (key, declared) => {
    const body = buildChatCompletionsStreamReq(
      req(
        {},
        { context: { maxOutputTokens: 2048 } },
        {
          ...model,
          key,
          maxTokensField: declared as 'max_tokens' | 'max_completion_tokens',
        },
      ),
    );
    expect(body).toMatchObject({ [declared]: 2048 });
    expect(body).not.toHaveProperty(
      declared === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens',
    );
  });

  it.each([
    ['gpt-5.5', 'max_completion_tokens'],
    ['qwen-plus', 'max_tokens'],
  ])('仅以 model: 声明的自定义模型 %s 只落 %s 一个键', (modelId, wireKey) => {
    // 简洁式配置走隐式兜底模型：解析 → 运行时模型 → 请求体，全程不手写 maxTokensField。
    const parsed = parseCustomProviderSettings({
      gateway: {
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'secret-value',
        model: modelId,
      },
    });
    expect(parsed.issues).toEqual([]);
    const provider = parsed.providers[0]!;
    const implicit = customModelFromRuntime(
      provider,
      provider.models.get(modelId)!,
    );
    const body = buildChatCompletionsStreamReq(
      req({}, { context: { maxOutputTokens: 32_000 } }, implicit),
    );
    expect(body).toMatchObject({ [wireKey]: 32_000 });
    expect(body).not.toHaveProperty(
      wireKey === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens',
    );
  });

  it.each([
    ['gpt-5.5', 'max_tokens'],
    ['qwen-plus', 'max_completion_tokens'],
  ])(
    'models[] 为 %s 显式声明 maxTokensField=%s 时，经运行时投影后仍以声明为准',
    (modelId, declared) => {
      // 解析 → customModelFromRuntime → 请求体：显式声明要穿过投影，压过模型家族规则。
      const parsed = parseCustomProviderSettings({
        gateway: {
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'secret-value',
          model: modelId,
          models: [
            {
              model: modelId,
              maxTokensField: declared as 'max_tokens' | 'max_completion_tokens',
            },
          ],
        },
      });
      expect(parsed.issues).toEqual([]);
      const provider = parsed.providers[0]!;
      const projected = customModelFromRuntime(
        provider,
        provider.models.get(modelId)!,
      );
      expect(projected.maxTokensField).toBe(declared);
      const body = buildChatCompletionsStreamReq(
        req({}, { context: { maxOutputTokens: 32_000 } }, projected),
      );
      expect(body).toMatchObject({ [declared]: 32_000 });
      expect(body).not.toHaveProperty(
        declared === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens',
      );
    },
  );

  it('显式关闭思考；无工具时不落 tool_choice；不支持思考的模型不落思考键', () => {
    const disabled = buildChatCompletionsStreamReq(
      req(
        { toolChoice: 'required' },
        { reasoning: { thinking: { type: 'disabled' } } },
      ),
    );
    expect(disabled).toMatchObject({
      reasoning_effort: 'none',
    });
    expect(disabled).not.toHaveProperty('enable_thinking');
    expect(disabled).not.toHaveProperty('tool_choice');

    const plain = buildChatCompletionsStreamReq(
      req(
        {},
        { reasoning: { effort: 'high' } },
        {
          ...model,
          capabilities: {
            ...model.capabilities,
            reasoning: { supported: false, supportedEfforts: [] },
          },
        },
      ),
    );
    expect(plain).not.toHaveProperty('reasoning_effort');
  });
});

describe('buildChatCompletionsStreamEvents', () => {
  it('finish_reason 之后的尾帧 usage 进入 message_delta，收尾只发一次', async () => {
    const events = await collect([
      {
        id: 'r1',
        model: 'm',
        choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      },
    ]);
    expect(events.filter((e) => e.type === 'message_delta')).toEqual([
      {
        type: 'message_delta',
        delta: { stopReason: 'end_turn' },
        usage: { inputTokens: 3, outputTokens: 2 },
      },
    ]);
    expect(events.filter((e) => e.type === 'message_stop')).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: 'message_stop' });
  });

  it('工具块开启前先关闭文本块，聚合出文本与工具调用', async () => {
    const events = await collect([
      {
        id: 'r1',
        model: 'm',
        choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'c1',
                  function: { name: 'read', arguments: '{"a":' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '1}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
    ]);
    const stopOfText = events.findIndex(
      (e) => e.type === 'content_block_stop' && e.index === 0,
    );
    const startOfTool = events.findIndex(
      (e) => e.type === 'content_block_start' && e.index === 1,
    );
    expect(stopOfText).toBeLessThan(startOfTool);
    const message = aggregate(events);
    expect(message.stopReason).toBe('tool_use');
    expect(message.blocks).toEqual([
      { type: 'text', text: 'x' },
      { type: 'tool_use', id: 'c1', name: 'read', input: { a: 1 } },
    ]);
  });

  it('finish_reason=length 时不关闭未完成工具块，保留文本并透出 abandonedToolCalls', async () => {
    const events = await collect([
      {
        id: 'r1',
        model: 'm',
        choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'c1',
                  function: { name: 'write_file', arguments: '{"content":"unclosed' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
      },
    ]);
    expect(
      events.some((e) => e.type === 'content_block_stop' && e.index === 0),
    ).toBe(true);
    expect(
      events.some((e) => e.type === 'content_block_stop' && e.index === 1),
    ).toBe(false);
    const message = aggregate(events);
    expect(message.stopReason).toBe('max_tokens');
    expect(message.blocks).toEqual([{ type: 'text', text: 'partial' }]);
    expect(message.abandonedToolCalls).toEqual([
      { index: 1, id: 'c1', name: 'write_file' },
    ]);
  });

  it('帧内 error 对象按迭代器失败抛出', async () => {
    await expect(
      collect([{ error: { message: 'boom' } } as Partial<ChatCompletionChunk>]),
    ).rejects.toThrow(/boom/);
  });

  it('finish_reason=error_finish 按错误抛出，错误文本取同一帧的 delta.content', async () => {
    await expect(
      collect([
        {
          choices: [
            {
              index: 0,
              delta: { content: 'Throttling: TPM limit exceeded' },
              finish_reason: 'error_finish' as never,
              logprobs: null,
            },
          ],
        },
      ]),
    ).rejects.toThrow(/Throttling: TPM limit exceeded/);
  });

  it('error_finish 帧没有文本时取此前收到的文本，都没有时用兜底文案', async () => {
    await expect(
      collect([
        {
          choices: [
            {
              index: 0,
              delta: { content: 'upstream boom' },
              finish_reason: null,
              logprobs: null,
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: 'error_finish' as never,
              logprobs: null,
            },
          ],
        },
      ]),
    ).rejects.toThrow(/upstream boom/);
    await expect(
      collect([
        {
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: 'error_finish' as never,
              logprobs: null,
            },
          ],
        },
      ]),
    ).rejects.toThrow(/Unknown stream error/);
  });
});
