/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ChatCompletionChunk } from 'openai/resources/chat/completions';
import { DefaultModelStreamAggregator } from '../../../../aggregate/defaultModelStreamAggregator.js';
import { buildChatCompletionsStreamEvents } from './chatCompletionsStreamRespFactory.js';

type Choice = ChatCompletionChunk['choices'][number];
type ToolDelta = NonNullable<Choice['delta']['tool_calls']>[number];

function frame(
  delta: Choice['delta'],
  finishReason: Choice['finish_reason'] = null,
): ChatCompletionChunk {
  return {
    id: 'response',
    model: 'example',
    object: 'chat.completion.chunk',
    created: 0,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  };
}

async function collect(
  deltas: ToolDelta[][],
  finishReason: Choice['finish_reason'] = 'tool_calls',
) {
  async function* frames() {
    for (const toolCalls of deltas) yield frame({ tool_calls: toolCalls });
    if (finishReason) yield frame({}, finishReason);
  }
  const aggregator = new DefaultModelStreamAggregator();
  const events = [];
  const completions = [];
  for await (const event of buildChatCompletionsStreamEvents(frames())) {
    events.push(event);
    completions.push(...aggregator.process(event));
  }
  return { aggregator, events, completions };
}

describe('Chat Completions 工具调用身份与参数分片', () => {
  it.each(['call-a', '', undefined])(
    '后续分片 ID=%s 时仍拼成同一次调用',
    async (id) => {
      const { aggregator } = await collect([
        [
          {
            index: 0,
            id: 'call-a',
            function: { name: 'Read', arguments: '{"path":' },
          },
        ],
        [{ index: 0, id, function: { name: 'Read', arguments: '"a.txt"}' } }],
      ]);
      expect(aggregator.getResult().blocks).toEqual([
        {
          type: 'tool_use',
          id: 'call-a',
          name: 'Read',
          input: { path: 'a.txt' },
        },
      ]);
    },
  );

  it.each([0, 1])(
    '两个调用使用 index=0 和 index=%s 时，交错分片仍按身份和当前索引归属',
    async (secondIndex) => {
      const { aggregator } = await collect([
        [
          {
            index: 0,
            id: 'call-a',
            function: { name: 'Agent', arguments: '{"prompt":"' },
          },
          {
            index: secondIndex,
            id: 'call-b',
            function: { name: 'Agent', arguments: '{"prompt":"' },
          },
        ],
        [{ index: secondIndex, function: { arguments: 'second' } }],
        [
          {
            index: 0,
            id: 'call-a',
            function: { name: 'Agent', arguments: 'first' },
          },
        ],
        [{ index: 0, function: { arguments: '"}' } }],
        [{ index: secondIndex, id: 'call-b', function: { arguments: '"}' } }],
      ]);
      expect(aggregator.getResult().blocks).toEqual([
        {
          type: 'tool_use',
          id: 'call-a',
          name: 'Agent',
          input: { prompt: 'first' },
        },
        {
          type: 'tool_use',
          id: 'call-b',
          name: 'Agent',
          input: { prompt: 'second' },
        },
      ]);
    },
  );

  it.each(['length', null] as const)(
    '复用索引后以 %s 结束时，不提前完成或执行工具',
    async (finishReason) => {
      const { aggregator, events, completions } = await collect(
        [
          [
            {
              index: 0,
              id: 'call-a',
              function: { name: 'Agent', arguments: '{"prompt":"first"}' },
            },
          ],
          [
            {
              index: 0,
              id: 'call-b',
              function: { name: 'Agent', arguments: '{"prompt":"second' },
            },
          ],
        ],
        finishReason,
      );
      expect(
        events.filter((event) => event.type === 'content_block_stop'),
      ).toEqual([]);
      expect(
        completions.filter((event) => event.type === 'content_block_complete'),
      ).toEqual([]);
      if (finishReason === 'length') {
        expect(aggregator.getResult()).toMatchObject({
          stopReason: 'max_tokens',
          blocks: [],
          abandonedToolCalls: [
            { id: 'call-a', name: 'Agent' },
            { id: 'call-b', name: 'Agent' },
          ],
        });
      } else {
        expect(events.some((event) => event.type === 'message_stop')).toBe(
          false,
        );
        expect(() => aggregator.getResult()).toThrow('unclosed content blocks');
      }
    },
  );
});
