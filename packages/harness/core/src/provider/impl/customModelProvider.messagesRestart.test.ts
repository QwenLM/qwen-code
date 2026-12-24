/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { SettingsService } from '@qwen-code/resource';
import { convertModelResponse } from '../../core/model-response-to-query-event.js';
import { isDurableQueryEvent } from '../../core/query-event.js';
import {
  convertMessages,
  normalizeMessagesForAPI,
} from '../../protocol/provider/request-converter.js';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '../../protocol/transcript/conversions.js';
import { MessagesTransport } from '../transport/impl/messagesTransport.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import { createCustomModelProviders } from './customModelProviderFactory.js';

const start = (id: string, input_tokens: number) => ({
  type: 'message_start',
  message: { id, model: 'm', usage: { input_tokens } },
});
const block = (index: number, content_block: object) => ({
  type: 'content_block_start',
  index,
  content_block,
});
const stop = (index: number) => ({ type: 'content_block_stop', index });
const sse = (...frames: object[]) =>
  frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('');
const answer = (index: number, tool = false) =>
  sse(
    block(index, { type: 'text', text: 'answer' }),
    stop(index),
    ...(tool
      ? [
          block(index + 1, {
            type: 'tool_use',
            id: 'tool-B',
            name: 'Read',
            input: { path: 'file' },
          }),
          stop(index + 1),
        ]
      : []),
    {
      type: 'message_delta',
      delta: { stop_reason: tool ? 'tool_use' : 'end_turn' },
      usage: { output_tokens: 5 },
    },
    { type: 'message_stop' },
  );

it.each([
  { closed: false, newThinking: true, tool: false },
  { closed: true, newThinking: false, tool: false },
  { closed: true, newThinking: true, tool: false },
  { closed: true, newThinking: true, tool: true },
])(
  'replays only the winning message over HTTP (closed=$closed, newThinking=$newThinking, tool=$tool)',
  async ({ closed, newThinking, tool }) => {
    const requests: string[] = [];
    let resume!: () => void;
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        requests.push(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (requests.length > 1) {
          res.end(sse(start('C', 1)) + answer(0));
          return;
        }
        // The server cannot release B until the consumer has actually seen A.
        resume = () =>
          res.end(
            sse(start('B', 2)) +
              (newThinking
                ? sse(
                    block(0, {
                      type: 'thinking',
                      thinking: 'NEW',
                      signature: 'SIG_B',
                    }),
                    stop(0),
                  )
                : '') +
              answer(newThinking ? 1 : 0, tool),
          );
        res.write(
          sse(
            start('A', 99),
            block(0, { type: 'thinking', thinking: '', signature: '' }),
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'thinking_delta', thinking: 'OLD' },
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'signature_delta', signature: 'SIG_A' },
            },
            ...(closed ? [stop(0)] : []),
          ),
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const provider = createCustomModelProviders(
      {
        gateway: {
          baseUrl:
            'http://127.0.0.1:' +
            (server.address() as AddressInfo).port +
            '/v1',
          apiKey: 'test-only',
          protocol: 'anthropic',
          models: [{ model: 'm' }],
        },
      },
      new ModelTransportManager([new MessagesTransport()]),
      new SettingsService(),
      'user',
    )[0]!;
    try {
      const resolution = {
        model: (await provider.getModel('gateway/m'))!,
        config: {},
      };
      const response = await provider.inference({
        resolution,
        prompt: { messages: [{ role: 'user', content: 'hello' }] },
      });
      const query = convertModelResponse({ response, requestId: 'request' });
      const events = [];
      let next = await query.next();
      while (!next.done) {
        const e = next.value;
        events.push(e);
        if (
          e.type === 'stream_event' &&
          e.event.type === 'content_block_delta' &&
          e.event.delta.type === 'thinking_delta' &&
          e.event.delta.thinking === 'OLD'
        )
          resume();
        next = await query.next();
      }
      const streams = events.filter((e) => e.type === 'stream_event');
      expect(events.filter(isDurableQueryEvent)).toEqual([]);
      const cut = streams.findIndex((e) => e.event.type === 'message_stop');
      expect(streams[cut]).toMatchObject({
        abandoned_blocks: {
          api_message_id: 'A',
          from_block_index: closed ? 1 : 0,
        },
      });
      expect(streams[cut + 1].event).toMatchObject({
        type: 'message_start',
        message: { id: 'B' },
      });
      expect(
        streams
          .slice(0, cut)
          .filter((e) => e.event.type === 'content_block_stop'),
      ).toHaveLength(1);
      expect(
        streams.filter((e) => e.event.type === 'message_delta'),
      ).toHaveLength(1);
      expect(
        events.filter(
          (e) => e.type === 'assistant_block' && e.message.messageId === 'A',
        ),
      ).toHaveLength(closed ? 1 : 0);
      const result = next.value;
      expect(result).toMatchObject({
        messageId: 'B',
        usage: { inputTokens: 2, outputTokens: 5 },
      });
      expect(
        JSON.stringify([
          result,
          await response.completed,
          await response.partial,
        ]),
      ).not.toMatch(/OLD|SIG_A/);
      const assistant = createAssistantMessage(result);
      const history = [
        createUserMessage('hello'),
        assistant,
        tool
          ? createToolResultMessage(
              [
                {
                  type: 'tool_result',
                  tool_use_id: 'tool-B',
                  content: 'file data',
                  is_error: false,
                },
              ],
              assistant.uuid,
            )
          : createUserMessage('next'),
      ];
      const restored = JSON.parse(JSON.stringify(history)) as typeof history;
      expect(
        JSON.stringify(
          normalizeMessagesForAPI(restored, {
            targetCustomProviderId: 'different',
          }),
        ),
      ).not.toMatch(/OLD|SIG_A/);
      const second = await provider.inference({
        resolution,
        prompt: {
          messages: convertMessages(normalizeMessagesForAPI(restored)),
        },
      });
      await second.completed;
      expect(requests).toHaveLength(2);
      expect(requests[1]).toContain('answer');
      expect(requests[1]).not.toMatch(/OLD|SIG_A/);
      expect(requests[1].includes('SIG_B')).toBe(newThinking);
      expect(requests[1].includes('NEW')).toBe(newThinking);
      if (tool) {
        const [, reply, followUp] = JSON.parse(requests[1]).messages;
        expect(reply.content.at(-1)).toMatchObject({
          type: 'tool_use',
          id: 'tool-B',
          name: 'Read',
          input: { path: 'file' },
        });
        expect(followUp.content[0]).toMatchObject({
          type: 'tool_result',
          tool_use_id: 'tool-B',
          content: 'file data',
        });
      }
    } finally {
      await provider.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
