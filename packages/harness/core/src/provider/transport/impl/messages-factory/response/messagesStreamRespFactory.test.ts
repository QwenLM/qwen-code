/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { RawMessageStreamEvent } from '@anthropic-ai/sdk/resources/messages/messages';
import { DefaultModelStreamAggregator } from '../../../../aggregate/defaultModelStreamAggregator.js';
import type { ModelStreamEvent } from '../../../../event/modelStreamEvent.js';
import { createModelStreamResponse } from '../../../../modelStreamResponseFactory.js';
import { buildMessagesStreamEvents } from './messagesStreamRespFactory.js';

async function collect(
  frames: readonly unknown[],
): Promise<ModelStreamEvent[]> {
  async function* source() {
    for (const frame of frames) yield frame as RawMessageStreamEvent;
  }
  const events: ModelStreamEvent[] = [];
  for await (const event of buildMessagesStreamEvents(source()))
    events.push(event);
  return events;
}

function aggregate(events: readonly ModelStreamEvent[]) {
  const aggregator = new DefaultModelStreamAggregator();
  for (const event of events) aggregator.process(event);
  return aggregator.getResult();
}

const start = (id: string, input_tokens = 1) => ({
  type: 'message_start',
  message: { id, model: 'claude', usage: { input_tokens, output_tokens: 0 } },
});
const block = (index: number, content_block: object) => ({
  type: 'content_block_start',
  index,
  content_block,
});
const stop = (index: number) => ({ type: 'content_block_stop', index });

const terminal = [
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 8 },
  },
  { type: 'message_stop' },
];

describe('Messages thinking prefix restarts', () => {
  it.each([false, true])(
    'keeps the response driver coherent after restart (consume events=%s)',
    async (consumeEvents) => {
      async function* frames() {
        for (const frame of [
          start('old', 99),
          block(0, { type: 'thinking', thinking: 'discard me', signature: '' }),
          start('new', 2),
          block(0, { type: 'text', text: 'answer' }),
          stop(0),
          ...terminal,
        ]) {
          yield frame as RawMessageStreamEvent;
        }
      }
      const response = createModelStreamResponse(
        buildMessagesStreamEvents(frames()),
      );
      void response.completed.catch(() => undefined);
      if (consumeEvents) {
        const events = [];
        for await (const event of response.events) events.push(event);
        expect(JSON.stringify(events)).toContain('discard me');
        expect(
          events.filter((event) => event.type === 'message_start'),
        ).toHaveLength(2);
      }
      expect(await response.completed).toMatchObject({
        messageId: 'new',
        blocks: [{ type: 'text', text: 'answer' }],
        usage: { inputTokens: 2, outputTokens: 8 },
      });
    },
  );

  it.each([false, true])(
    'replaces a streamed thinking prefix on restart (closed=%s)',
    async (closed) => {
      const events = await collect([
        start('old', 99),
        block(0, { type: 'thinking', thinking: '', signature: '' }),
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'discard me' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'old' },
        },
        ...(closed ? [stop(0)] : []),
        { type: 'ping' },
        start('new', 2),
        block(0, { type: 'thinking', thinking: 'keep me', signature: 'new' }),
        stop(0),
        block(1, { type: 'text', text: 'continuing' }),
        stop(1),
        block(2, {
          type: 'tool_use',
          id: 'new-tool',
          name: 'Read',
          input: { path: 'file' },
        }),
        stop(2),
        {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 8 },
        },
        { type: 'message_stop' },
      ]);
      expect(aggregate(events)).toMatchObject({
        messageId: 'new',
        blocks: [
          { type: 'thinking', thinking: 'keep me', signature: 'new' },
          { type: 'text', text: 'continuing' },
          {
            type: 'tool_use',
            id: 'new-tool',
            name: 'Read',
            input: { path: 'file' },
          },
        ],
        stopReason: 'tool_use',
        usage: { inputTokens: 2, outputTokens: 8 },
      });
      expect(
        events.filter((event) => event.type === 'message_start'),
      ).toHaveLength(2);
      expect(JSON.stringify(aggregate(events))).not.toContain('discard me');
    },
  );

  it.each([false, true])(
    'replaces redacted thinking (closed=%s)',
    async (closed) => {
      const events = await collect([
        start('old'),
        block(0, { type: 'redacted_thinking', data: 'old encrypted data' }),
        ...(closed ? [stop(0)] : []),
        start('new'),
        block(0, { type: 'text', text: 'answer' }),
        stop(0),
        ...terminal,
      ]);
      expect(aggregate(events).blocks).toEqual([
        { type: 'text', text: 'answer' },
      ]);
      expect(JSON.stringify(aggregate(events))).not.toContain(
        'old encrypted data',
      );
    },
  );

  it.each([
    { type: 'text', text: '' },
    { type: 'text', text: 'delivered' },
    { type: 'tool_use', id: 'existing', name: 'Read', input: {} },
    { type: 'server_tool_use', id: 'server', name: 'web_search', input: {} },
  ])('does not replace a committed %o block', async (content) => {
    await expect(
      collect([start('old'), block(0, content), start('new')]),
    ).rejects.toMatchObject({ code: 'malformed_response' });
  });

  it.each([
    ['same', 'same'],
    ['', 'new'],
    ['old', ''],
  ])(
    'rejects ambiguous repeated message_start (%s → %s)',
    async (first, second) => {
      await expect(
        collect([start(first), start(second)]),
      ).rejects.toMatchObject({
        code: 'malformed_response',
      });
    },
  );

  it('rejects a restart after a terminal delta', async () => {
    await expect(
      collect([start('old'), terminal[0], start('new')]),
    ).rejects.toMatchObject({ code: 'malformed_response' });
  });

  it('rejects a restart after message_stop', async () => {
    await expect(
      collect([start('old'), ...terminal, start('new')]),
    ).rejects.toMatchObject({ code: 'malformed_response' });
  });

  it('resets usage and open indexes across consecutive replacements', async () => {
    const events = await collect([
      start('old', 99),
      block(9, { type: 'thinking', thinking: 'old' }),
      start('middle', 8),
      block(0, { type: 'thinking', thinking: 'middle' }),
      stop(0),
      { type: 'message_start', message: { id: 'final', model: 'm' } },
      block(0, { type: 'text', text: 'answer' }),
      stop(0),
      ...terminal,
    ]);
    const result = aggregate(events);
    expect(result.blocks).toEqual([{ type: 'text', text: 'answer' }]);
    expect(result.usage).toEqual({ outputTokens: 8 });
  });

  it('keeps the original partial thinking on normal EOF', async () => {
    const events = await collect([
      start('old'),
      block(0, { type: 'thinking', thinking: 'partial', signature: '' }),
    ]);
    expect(events.map((event) => event.type)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
    ]);
    expect(() => aggregate(events)).toThrow(
      'Model stream ended with unclosed content blocks',
    );
  });

  it('preserves thinking and usage for a single message', async () => {
    const events = await collect([
      start('only', 3),
      block(0, { type: 'thinking', thinking: 'keep', signature: 'signature' }),
      stop(0),
      ...terminal,
    ]);
    expect(aggregate(events)).toMatchObject({
      messageId: 'only',
      blocks: [{ type: 'thinking', thinking: 'keep', signature: 'signature' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 3, outputTokens: 8 },
    });
  });

  it('does not swallow an upstream error', async () => {
    await expect(
      collect([
        start('old'),
        block(0, { type: 'thinking', thinking: 'partial', signature: '' }),
        { type: 'error', error: { type: 'overloaded_error', message: 'busy' } },
      ]),
    ).rejects.toMatchObject({ code: 'overloaded_error' });
  });
});
