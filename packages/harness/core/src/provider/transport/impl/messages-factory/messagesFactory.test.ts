/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { RawMessageStreamEvent } from '@anthropic-ai/sdk/resources/messages/messages';
import { projectModelStreamEventForSdk } from '../../../../engine/headless-projection.js';
import type { Model, ModelConfig } from '../../../model/model.js';
import type {
  ModelPrompt,
  ModelStreamRequest,
} from '../../../modelStreamRequest.js';
import type { ModelStreamEvent } from '../../../event/modelStreamEvent.js';
import { DefaultModelStreamAggregator } from '../../../aggregate/defaultModelStreamAggregator.js';
import {
  convertMessages,
  normalizeMessagesForAPI,
} from '../../../../protocol/provider/request-converter.js';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '../../../../protocol/transcript/conversions.js';
import { buildMessagesStreamReq } from './request/messagesStreamReqFactory.js';
import { buildMessagesStreamEvents } from './response/messagesStreamRespFactory.js';

const model: Model = {
  source: 'local',
  key: 'claude',
  displayName: 'Claude',
  capabilities: {
    tools: true,
    vision: true,
    reasoning: { supported: true, supportedEfforts: ['low', 'xhigh'] },
    contextWindows: [],
  },
  limits: { maxContextTokens: 200_000, maxOutputTokens: 32_000 },
};

function req(
  prompt: Partial<ModelPrompt>,
  config: ModelConfig = {},
): ModelStreamRequest {
  return { resolution: { model, config }, prompt: { messages: [], ...prompt } };
}

async function collect(
  frames: readonly unknown[],
): Promise<ModelStreamEvent[]> {
  async function* source() {
    for (const frame of frames) yield frame as RawMessageStreamEvent;
  }
  const events: ModelStreamEvent[] = [];
  for await (const event of buildMessagesStreamEvents(source())) {
    events.push(event);
  }
  return events;
}

function aggregate(events: readonly ModelStreamEvent[]) {
  const aggregator = new DefaultModelStreamAggregator();
  for (const event of events) aggregator.process(event);
  return aggregator.getResult();
}

describe('buildMessagesStreamReq', () => {
  it('uses the shared 32000 fallback when neither a request value nor a model limit exists', () => {
    const request = req({});
    const body = buildMessagesStreamReq({
      ...request,
      resolution: {
        model: { ...model, limits: { maxContextTokens: 200_000 } },
        config: {},
      },
    });
    expect(body.max_tokens).toBe(32000);
  });

  it('投影思考回放、工具调用、工具结果与图片，并合并同角色消息', () => {
    const body = buildMessagesStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              {
                type: 'text',
                text: 'sys',
                cacheControl: { type: 'ephemeral', ttl: '1h' },
              },
            ],
          },
          { role: 'system', content: 'leading' },
          { role: 'user', content: 'q' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'hmm' },
              { type: 'redacted_thinking', data: 'opaque' },
              { type: 'text', text: '' },
              { type: 'text', text: 'a' },
            ],
            toolCalls: [{ id: 'c1', name: 'read', arguments: '{"p":1}' }],
          },
          { role: 'tool', toolCallId: 'c1', content: 'bad', isError: true },
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', mediaType: 'image/png', data: 'AAA' },
                cacheControl: { type: 'ephemeral', ttl: '10m' },
              },
            ],
          },
        ],
      }),
    );
    expect(body.max_tokens).toBe(32_000);
    expect(body.system).toEqual([
      {
        type: 'text',
        text: 'sys',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
      { type: 'text', text: 'leading' },
    ]);
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: '' },
          { type: 'redacted_thinking', data: 'opaque' },
          { type: 'text', text: 'a' },
          { type: 'tool_use', id: 'c1', name: 'read', input: { p: 1 } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'c1',
            content: 'bad',
            is_error: true,
          },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'AAA' },
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ]);
  });

  it.each([
    'file contents',
    [
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ],
  ] as const)('完整投影链路保留工具正文形态并在外层放置断点：%j', (content) => {
    const assistant = createAssistantMessage({
      messageId: 'read',
      model: 'claude',
      blocks: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }],
    });
    const history = [
      createUserMessage('read'),
      assistant,
      createToolResultMessage(
        [
          {
            type: 'tool_result',
            tool_use_id: 'read',
            content,
            is_error: false,
          },
        ],
        assistant.uuid,
      ),
    ];
    const body = buildMessagesStreamReq(
      req({
        messages: convertMessages(normalizeMessagesForAPI(history)),
      }),
    );
    expect(body.messages[2].content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'read',
        content,
        cache_control: { type: 'ephemeral' },
      },
    ]);
  });

  it('将中途 system 原位降级为提醒，保留工具结果、后续输入和缓存标记', () => {
    const prompt: ModelStreamRequest['prompt'] = {
      messages: [
        { role: 'system', content: 'stable rules' },
        { role: 'user', content: 'question' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'read-1', name: 'Read', arguments: '{}' }],
        },
        { role: 'tool', toolCallId: 'read-1', content: 'file content' },
        {
          role: 'system',
          content: [
            { type: 'text', text: 'environment changed' },
            {
              type: 'text',
              text: 'agent catalog changed',
              cacheControl: { type: 'ephemeral', ttl: '1h' },
            },
            { type: 'text', text: '' },
          ],
        },
        { role: 'user', content: 'continue' },
        { role: 'system', content: 'date changed' },
      ],
    };
    const original = structuredClone(prompt);
    const body = buildMessagesStreamReq(req(prompt));

    expect(body.system).toBe('stable rules');
    expect(body.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    expect(body.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'read-1', content: 'file content' },
      {
        type: 'text',
        text: '<system-reminder>\nenvironment changed\n</system-reminder>',
      },
      {
        type: 'text',
        text: '<system-reminder>\nagent catalog changed\n</system-reminder>',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
      { type: 'text', text: 'continue' },
      {
        type: 'text',
        text: '<system-reminder>\ndate changed\n</system-reminder>',
      },
    ]);
    expect(prompt).toEqual(original);
  });

  it('读图 tool_result 在支持视觉时省略历史遗留的 Binary content 占位文本，保留真实文本、缓存标记与降级态', () => {
    const imageBlock = {
      type: 'image' as const,
      source: { type: 'base64' as const, mediaType: 'image/png', data: 'AAA' },
    };
    const wireImage = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AAA' },
    };
    const placeholder = {
      type: 'text' as const,
      text: 'Binary content provided (1 item(s)).',
    };
    const body = buildMessagesStreamReq(
      req({
        messages: [
          { role: 'user', content: 'check images' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'img-only', name: 'Read', arguments: '{}' },
              { id: 'img-reminder', name: 'Read', arguments: '{}' },
              { id: 'img-real-text', name: 'Read', arguments: '{}' },
              { id: 'img-cached-placeholder', name: 'Read', arguments: '{}' },
            ],
          },
          {
            role: 'tool',
            toolCallId: 'img-only',
            content: [placeholder, imageBlock],
          },
          {
            role: 'tool',
            toolCallId: 'img-reminder',
            content: [
              placeholder,
              imageBlock,
              { type: 'text', text: '<system-reminder>keep</system-reminder>' },
            ],
          },
          {
            role: 'tool',
            toolCallId: 'img-real-text',
            content: [{ type: 'text', text: 'Actual caption' }, imageBlock],
          },
          {
            role: 'tool',
            toolCallId: 'img-cached-placeholder',
            content: [
              { ...placeholder, cacheControl: { type: 'ephemeral' } },
              imageBlock,
            ],
          },
        ],
      }),
    );

    expect(body.messages[2].content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'img-only',
        content: [wireImage],
      },
      {
        type: 'tool_result',
        tool_use_id: 'img-reminder',
        content: [
          wireImage,
          { type: 'text', text: '<system-reminder>keep</system-reminder>' },
        ],
      },
      {
        type: 'tool_result',
        tool_use_id: 'img-real-text',
        content: [{ type: 'text', text: 'Actual caption' }, wireImage],
      },
      {
        type: 'tool_result',
        tool_use_id: 'img-cached-placeholder',
        content: [
          { ...placeholder, cache_control: { type: 'ephemeral' } },
          wireImage,
        ],
      },
    ]);

    const nonVisionReq = req({
      messages: [
        { role: 'user', content: 'check image' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'img-only', name: 'Read', arguments: '{}' }],
        },
        {
          role: 'tool',
          toolCallId: 'img-only',
          content: [placeholder, imageBlock],
        },
      ],
    });
    const nonVisionBody = buildMessagesStreamReq({
      ...nonVisionReq,
      resolution: {
        ...nonVisionReq.resolution,
        model: {
          ...model,
          capabilities: { ...model.capabilities, vision: false },
        },
      },
    });
    expect(nonVisionBody.messages[2].content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'img-only',
        content: [
          placeholder,
          { type: 'text', text: expect.stringMatching(/image/i) },
        ],
      },
    ]);
  });

  it('preserveThinking 为 false 时丢弃思考块', () => {
    const body = buildMessagesStreamReq(
      req(
        {
          messages: [
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'hmm', signature: 's' },
                { type: 'text', text: 'a' },
              ],
            },
          ],
        },
        { reasoning: { preserve: false } },
      ),
    );
    expect(body.messages).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
    ]);
  });

  it('生成参数、tool_choice 与思考配置', () => {
    const body = buildMessagesStreamReq(
      req(
        {
          tools: [{ name: 'read' }],
          toolChoice: 'required',
        },
        {
          context: { maxOutputTokens: 4096 },
          sampling: { topP: 0.8, topK: 10 },
          reasoning: { effort: 'xhigh', thinking: { type: 'adaptive' } },
        },
      ),
    );
    expect(body).toMatchObject({
      tool_choice: { type: 'any' },
      max_tokens: 4096,
      top_p: 0.8,
      top_k: 10,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'xhigh' },
    });
    expect(
      buildMessagesStreamReq(
        req({ tools: [{ name: 'read' }], toolChoice: { name: 'read' } }),
      ).tool_choice,
    ).toEqual({ type: 'tool', name: 'read' });
    expect(
      buildMessagesStreamReq(
        req(
          {},
          { reasoning: { thinking: { type: 'enabled', budgetTokens: 2048 } } },
        ),
      ).thinking,
    ).toEqual({ type: 'enabled', budget_tokens: 2048 });
    const disabled = buildMessagesStreamReq(
      req({}, { reasoning: { effort: 'none' } }),
    );
    expect(disabled.thinking).toEqual({ type: 'disabled' });
    expect(disabled).not.toHaveProperty('output_config');
  });
});

describe('buildMessagesStreamEvents', () => {
  it('忽略服务端工具块并重排为连续索引，合并 start 与 delta 的 usage', async () => {
    const events = await collect([
      {
        type: 'message_start',
        message: {
          id: 'msg',
          model: 'claude',
          usage: {
            input_tokens: 10,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 4,
          },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'server_tool_use',
          id: 's',
          name: 'web_search',
          input: {},
        },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{}' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'thinking', thinking: 'pre', signature: '' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'thinking_delta', thinking: '-fix' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'signature_delta', signature: 'sig' },
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'c1', name: 'read', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"a":1}' },
      },
      { type: 'content_block_stop', index: 2 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 7 },
      },
      { type: 'message_stop' },
    ]);
    expect(
      events
        .filter((e) => e.type === 'content_block_start')
        .map((e) => e.index),
    ).toEqual([0, 1]);
    const message = aggregate(events);
    expect(message.blocks).toEqual([
      { type: 'thinking', thinking: 'pre-fix', signature: 'sig' },
      { type: 'tool_use', id: 'c1', name: 'read', input: { a: 1 } },
    ]);
    expect(message.stopReason).toBe('tool_use');
    expect(message.usage).toEqual({
      inputTokens: 14,
      outputTokens: 7,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 4,
    });
  });

  it('按完整输入为 SDK 计算上下文占比，重复累计帧不重复计入缓存', async () => {
    const usage = {
      input_tokens: 1_787,
      cache_read_input_tokens: 371_712,
      cache_creation_input_tokens: 0,
      output_tokens: 3_641,
    };
    const events = await collect([
      {
        type: 'message_start',
        message: { id: 'msg', model: 'claude', usage: { input_tokens: 1_787 } },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { cache_read_input_tokens: 371_712 },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage,
      },
      { type: 'message_stop' },
    ]);
    const sdkEvents = events
      .filter((event) => event.type === 'message_delta')
      .map((event) => projectModelStreamEventForSdk(event, 'request', 1_000_000));
    expect(sdkEvents).toMatchObject([
      { usage: { context_usage_ratio: 0.373499 } },
      { usage: { context_usage_ratio: 0.373499 } },
    ]);
    expect(aggregate(events).usage).toEqual({
      inputTokens: 373_499,
      cacheReadInputTokens: 371_712,
      cacheCreationInputTokens: 0,
      outputTokens: 3_641,
    });
  });

  it('保留显式零和缺失输入计数的区别', async () => {
    const events = await collect([
      {
        type: 'message_start',
        message: {
          id: 'msg',
          model: 'claude',
          usage: {
            cache_read_input_tokens: 7,
            cache_creation_input_tokens: 5,
          },
        },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { input_tokens: 0 },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { input_tokens: null, cache_creation_input_tokens: 0 },
      },
      { type: 'message_stop' },
    ]);
    const start = events.find((event) => event.type === 'message_start');
    expect(start?.message.usage).not.toHaveProperty('inputTokens');
    expect(
      events
        .filter((event) => event.type === 'message_delta')
        .map((event) => event.usage?.inputTokens),
    ).toEqual([12, 7]);
  });

  it('model_context_window_exceeded 映射为 max_tokens', async () => {
    const events = await collect([
      { type: 'message_start', message: { id: 'm', model: 'x', usage: {} } },
      {
        type: 'message_delta',
        delta: { stop_reason: 'model_context_window_exceeded' },
      },
      { type: 'message_stop' },
    ]);
    expect(aggregate(events).stopReason).toBe('max_tokens');
  });

  it('error 事件按迭代器失败抛出', async () => {
    await expect(
      collect([
        { type: 'error', error: { type: 'overloaded_error', message: 'busy' } },
      ]),
    ).rejects.toThrow(/overloaded_error: busy/);
  });
});
