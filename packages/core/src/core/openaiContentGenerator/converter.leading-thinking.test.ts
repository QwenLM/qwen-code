/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { OpenAIContentConverter } from './converter.js';
import { StreamingToolCallParser } from './streamingToolCallParser.js';
import type { RequestContext } from './types.js';
import type { GenerateContentResponse, Part } from '@google/genai';
import type OpenAI from 'openai';

const converter = OpenAIContentConverter;

const baseRequestContext = (): RequestContext => ({
  model: 'test-model',
  modalities: { image: true, pdf: true, audio: true, video: true },
  startTime: 0,
});

const partsOf = (response: GenerateContentResponse) =>
  response.candidates?.[0]?.content?.parts;

const thoughtPart = (text: string): Part => ({ text, thought: true });

const expectThrowType = (act: () => unknown, type: string) =>
  expect(act).toThrowError(expect.objectContaining({ type }));

function openAIStreamChunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): OpenAI.Chat.ChatCompletionChunk {
  return {
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  } as unknown as OpenAI.Chat.ChatCompletionChunk;
}

const choice = (
  message: Record<string, unknown>,
  finish_reason: unknown = 'stop',
) => ({
  index: 0,
  message: { role: 'assistant', ...message },
  finish_reason,
  logprobs: null,
});

const withStreamParser = (
  toolCallParser = new StreamingToolCallParser(),
): RequestContext => ({ ...baseRequestContext(), toolCallParser });

const contentOnlyStream = () => ({
  ...withStreamParser(),
  responseParsingOptions: { contentOnlyThinkingTagLeaks: true },
});

const withQwen3TaggedThinkingStreamParser = (): RequestContext => ({
  ...withStreamParser(),
  model: 'qwen3.8-max',
  responseParsingOptions: {
    contentOnlyThinkingTagLeaks: true,
    taggedThinkingTagsAfterReasoning: true,
  },
});

/** Sends one chunk (provider model 'test') and returns the converted response. */
const send = (
  stream: RequestContext,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
) =>
  converter.convertOpenAIChunkToLlm(
    {
      ...openAIStreamChunk(delta, finishReason),
      id: 'chunk',
      created: 1,
      model: 'test',
    },
    stream,
  );

const emitReasoning = (stream: RequestContext, text = 'Let me check.') =>
  send(stream, { reasoning_content: text });

const expectHeld = (...responses: GenerateContentResponse[]) =>
  responses.forEach((response) => expect(partsOf(response)).toEqual([]));

describe('OpenAIContentConverter', () => {
  describe('stream-local parser state', () => {
    it('holds a long confirmed opening tag when the demoter is inactive', () => {
      const stream = contentOnlyStream();
      // Simulate a prior reasoning tag: this disables the content-only
      // demoter without setting hasStructuredReasoningContent, so the
      // converter's own confirmed-opening hold is the code path under test.
      stream.hasThinkingTagInReasoning = true;
      const openingText = `<thinking>${'x'.repeat(200)}`;
      const text = `${openingText}</thinking>`;

      const opening = send(stream, { content: openingText });

      expect(partsOf(opening)).toEqual([]);
      expect(stream.pendingThinkingTagCandidate).toEqual({
        text: openingText,
      });

      const closing = send(stream, { content: '</thinking>' }, 'stop');
      expect(partsOf(closing)).toEqual([{ text }]);
    });

    describe('content-only leading thinking blocks', () => {
      const nonStreamingParts = (content: string, ctx = contentOnlyStream()) =>
        partsOf(
          converter.convertOpenAIResponseToLlm(
            {
              choices: [choice({ content })],
            } as OpenAI.Chat.ChatCompletion,
            ctx,
          ),
        );

      it('demotes a leading balanced block and keeps the answer visible', () => {
        expect(
          nonStreamingParts(
            '<thinking>\nsecret reasoning\n</thinking>\n\nVisible answer',
          ),
        ).toEqual([
          thoughtPart('\nsecret reasoning\n'),
          { text: '\n\nVisible answer' },
        ]);
      });

      it('demotes consecutive leading blocks', () => {
        expect(
          nonStreamingParts(
            '<think>first</think>\n<thinking>second</thinking>Answer',
          ),
        ).toEqual([
          thoughtPart('first\n'),
          thoughtPart('second'),
          { text: 'Answer' },
        ]);
      });

      it('keeps whitespace that precedes the first block', () => {
        expect(
          nonStreamingParts('\n\n<thinking>hidden</thinking>Answer'),
        ).toEqual([
          { text: '\n\n' },
          thoughtPart('hidden'),
          { text: 'Answer' },
        ]);
      });

      it('demotes a leading block when a tool call finishes with stop', () => {
        const stream = contentOnlyStream();
        expectHeld(send(stream, { content: '<thinking>hidden</thinking>' }));

        const finish = send(
          stream,
          {
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'read_file', arguments: '{}' },
              },
            ],
          },
          'stop',
        );

        expect(partsOf(finish)).toEqual([
          thoughtPart('hidden'),
          {
            functionCall: {
              id: 'call_1',
              name: 'read_file',
              args: {},
            },
          },
        ]);
      });

      it('demotes a leading block when a completed tool call precedes the stop finish', () => {
        const stream = contentOnlyStream();
        expectHeld(send(stream, { content: '<thinking>hidden</thinking>' }));
        expectHeld(
          send(stream, {
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'read_file', arguments: '{}' },
              },
            ],
          }),
        );

        const finish = send(stream, {}, 'stop');
        expect(partsOf(finish)).toEqual([
          thoughtPart('hidden'),
          {
            functionCall: {
              id: 'call_1',
              name: 'read_file',
              args: {},
            },
          },
        ]);
      });

      it('produces the same parts on the streaming path', () => {
        const stream = contentOnlyStream();
        const first = send(stream, {
          content: '<thinking>\nsecret reasoning\n</thinking>\n\nVisible ',
        });
        const second = send(stream, { content: 'answer' }, 'stop');

        expect(partsOf(first)).toEqual([
          thoughtPart('\nsecret reasoning\n'),
          { text: '\n\nVisible ' },
        ]);
        expect(partsOf(second)).toEqual([{ text: 'answer' }]);
      });

      it('buffers a split leading block until its closing tag and answer', () => {
        const stream = contentOnlyStream();

        expectHeld(send(stream, { content: '<thi' }));
        expectHeld(send(stream, { content: 'nk>hidden</thi' }));
        expect(
          partsOf(send(stream, { content: 'nk> answer' }, 'stop')),
        ).toEqual([thoughtPart('hidden'), { text: ' answer' }]);
      });

      it('leaves a block-only response visible', () => {
        const content = '<thinking>\nreasoning\n</thinking>';

        expect(nonStreamingParts(content)).toEqual([{ text: content }]);
      });

      it('fails a non-streaming unclosed leading block as a protocol leak', () => {
        expectThrowType(
          () => nonStreamingParts('<thinking>\nsecret'),
          'PROTOCOL_TAG_LEAK',
        );
      });

      it('fails a non-streaming unresolved prefix as a protocol leak', () => {
        expectThrowType(() => nonStreamingParts('<think'), 'PROTOCOL_TAG_LEAK');
      });

      it('uses the converter whitespace class inside tags', () => {
        expect(
          nonStreamingParts(
            '<thinking\u3000>hidden</thinking\u3000>\n\nAnswer',
          ),
        ).toEqual([thoughtPart('hidden'), { text: '\n\nAnswer' }]);
      });

      it('demotes a block-only response on a non-streaming tool-call turn', () => {
        const response = converter.convertOpenAIResponseToLlm(
          {
            choices: [
              choice(
                {
                  content: '<thinking>hidden</thinking>',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: {
                        name: 'read_file',
                        arguments: '{}',
                      },
                    },
                  ],
                },
                'tool_calls',
              ),
            ],
          } as OpenAI.Chat.ChatCompletion,
          contentOnlyStream(),
        );

        expect(partsOf(response)).toEqual([
          thoughtPart('hidden'),
          {
            functionCall: {
              id: 'call_1',
              name: 'read_file',
              args: {},
            },
          },
        ]);
      });

      it('leaves tags after visible prose and inside fenced code visible', () => {
        expect(
          nonStreamingParts('Visible answer\n<think>literal</think>'),
        ).toEqual([{ text: 'Visible answer\n<think>literal</think>' }]);
        expect(
          nonStreamingParts(
            '<think>hidden</think>\n\n```xml\n<think>literal</think>\n```',
          ),
        ).toEqual([
          thoughtPart('hidden'),
          { text: '\n\n```xml\n<think>literal</think>\n```' },
        ]);
      });

      it('does not demote when reasoning_content is present', () => {
        const response = converter.convertOpenAIResponseToLlm(
          {
            choices: [
              choice({
                content: '<think>literal</think>answer',
                reasoning_content: 'reasoning',
              }),
            ],
          } as OpenAI.Chat.ChatCompletion,
          contentOnlyStream(),
        );

        expect(partsOf(response)).toEqual([
          thoughtPart('reasoning'),
          { text: '<think>literal</think>answer' },
        ]);
      });

      it('keeps the existing leak rejection when reasoning is present', () => {
        const stream = contentOnlyStream();

        emitReasoning(stream, 'reasoning');
        expectThrowType(
          () =>
            send(stream, { content: '<think>literal</think>answer' }, 'stop'),
          'PROTOCOL_TAG_LEAK',
        );
      });

      it('releases a held block when reasoning arrives with content', () => {
        const stream = contentOnlyStream();

        expectHeld(send(stream, { content: '<thinking>secret</thinking>' }));
        expect(
          partsOf(
            send(
              stream,
              { reasoning_content: 'reasoning', content: 'Answer' },
              'stop',
            ),
          ),
        ).toEqual([
          thoughtPart('reasoning'),
          thoughtPart('secret'),
          { text: 'Answer' },
        ]);
      });

      it('releases a held block ahead of a tagged-thinking takeover', () => {
        const stream = withQwen3TaggedThinkingStreamParser();

        expectHeld(send(stream, { content: '<thinking>secret</thinking>' }));
        emitReasoning(stream, 'reasoning');
        expect(
          partsOf(
            send(
              stream,
              { content: '<thinking>more</thinking>answer' },
              'stop',
            ),
          ),
        ).toEqual([
          thoughtPart('secret'),
          thoughtPart('more'),
          { text: 'answer' },
        ]);
      });

      it('resolves a held bare prefix against content that follows reasoning', () => {
        const stream = contentOnlyStream();

        expectHeld(send(stream, { content: '<T' }));
        emitReasoning(stream, 'plan');

        expect(partsOf(send(stream, { content: '> is a generic' }))).toEqual([
          { text: '<T> is a generic' },
        ]);
      });

      it('releases a held bare prefix before a tagged-thinking takeover', () => {
        const stream = withQwen3TaggedThinkingStreamParser();

        expectHeld(send(stream, { content: '<T' }));
        emitReasoning(stream, 'plan');

        expect(
          partsOf(
            send(
              stream,
              { content: '<thinking>more</thinking>Answer' },
              'stop',
            ),
          ),
        ).toEqual([{ text: '<T' }, thoughtPart('more'), { text: 'Answer' }]);
      });

      it('delivers a balanced-then-unclosed hold at a reasoning settle', () => {
        const stream = contentOnlyStream();

        expectHeld(
          send(stream, { content: '<thinking>a</thinking><thinking>b' }),
        );

        expect(
          partsOf(
            send(stream, { reasoning_content: 'r', content: 'Answer' }, 'stop'),
          ),
        ).toEqual([
          thoughtPart('r'),
          { text: '<thinking>a</thinking><thinking>b' },
          { text: 'Answer' },
        ]);
      });

      it('delivers a balanced-then-unclosed hold before a takeover', () => {
        const stream = withQwen3TaggedThinkingStreamParser();

        expectHeld(
          send(stream, { content: '<thinking>a</thinking><thinking>b' }),
        );
        emitReasoning(stream, 'r');

        expect(
          partsOf(
            send(
              stream,
              { content: '<thinking>more</thinking>Answer' },
              'stop',
            ),
          ),
        ).toEqual([
          { text: '<thinking>a</thinking><thinking>b' },
          thoughtPart('more'),
          { text: 'Answer' },
        ]);
      });

      it('still rejects a thinking tag after a released balanced hold', () => {
        const stream = contentOnlyStream();

        expectHeld(send(stream, { content: '<thinking>secret</thinking>' }));
        emitReasoning(stream, 'r');

        expectThrowType(
          () => send(stream, { content: '<thinking>leak' }, 'stop'),
          'PROTOCOL_TAG_LEAK',
        );
      });

      it('closes an open leading block with the content that follows reasoning', () => {
        const stream = contentOnlyStream();

        expectHeld(send(stream, { content: '<thinking>secret' }));
        emitReasoning(stream, 'plan');

        expect(partsOf(send(stream, { content: '</thinking>Answer' }))).toEqual(
          [thoughtPart('secret'), { text: 'Answer' }],
        );
      });

      it('closes an open leading block in the finish chunk', () => {
        const stream = contentOnlyStream();

        expectHeld(send(stream, { content: '<thinking>secret' }));
        emitReasoning(stream, 'plan');

        expect(
          partsOf(send(stream, { content: '</thinking>Answer' }, 'stop')),
        ).toEqual([thoughtPart('secret'), { text: 'Answer' }]);
      });

      it('closes an open leading block split across chunks after reasoning', () => {
        const stream = contentOnlyStream();

        expectHeld(send(stream, { content: '<thinking>secret' }));
        emitReasoning(stream, 'plan');
        expectHeld(send(stream, { content: '</thi' }));

        expect(partsOf(send(stream, { content: 'nking>Answer' }))).toEqual([
          thoughtPart('secret'),
          { text: 'Answer' },
        ]);
      });

      it('closes an open block when a bare tail completes the closing tag', () => {
        const stream = contentOnlyStream();
        expectHeld(send(stream, { content: '<thinking>secret<' }));
        emitReasoning(stream, 'plan');
        expect(partsOf(send(stream, { content: '/thinking>Answer' }))).toEqual([
          thoughtPart('secret'),
          { text: 'Answer' },
        ]);
      });

      it('closes an open block when the body and closer share a delta', () => {
        const stream = contentOnlyStream();
        expectHeld(send(stream, { content: '<thinking>secret' }));
        emitReasoning(stream, 'plan');
        expect(
          partsOf(send(stream, { content: ' more prose</thinking>Answer' })),
        ).toEqual([thoughtPart('secret more prose'), { text: 'Answer' }]);
      });

      it('keeps a non-thinking closer out of a balanced block', () => {
        const stream = contentOnlyStream();
        expectHeld(send(stream, { content: '<thinking>secret</thinking>' }));
        emitReasoning(stream, 'plan');
        expect(
          partsOf(send(stream, { content: '</div> closes the wrapper.' })),
        ).toEqual([
          thoughtPart('secret'),
          { text: '</div> closes the wrapper.' },
        ]);
      });

      it('does not fold a non-thinking closer into an open block', () => {
        const stream = contentOnlyStream();
        expectHeld(send(stream, { content: '<thinking>secret' }));
        emitReasoning(stream, 'plan');
        expectThrowType(
          () => send(stream, { content: '</div> closes the wrapper.' }, 'stop'),
          'PROTOCOL_TAG_LEAK',
        );
      });

      it('holds a whitespace delta before the closing tag', () => {
        const stream = contentOnlyStream();
        expectHeld(send(stream, { content: '<thinking>secret' }));
        emitReasoning(stream, 'plan');
        expectHeld(send(stream, { content: ' ' }));
        expect(partsOf(send(stream, { content: '</thinking>Answer' }))).toEqual(
          [thoughtPart('secret '), { text: 'Answer' }],
        );
      });

      it('continues a partial opening tag after a balanced block', () => {
        const stream = contentOnlyStream();
        expectHeld(send(stream, { content: '<thinking>a</thinking><thin' }));
        emitReasoning(stream, 'plan');
        expect(
          partsOf(send(stream, { content: 'king>secret</thinking>Answer' })),
        ).toEqual([
          thoughtPart('a'),
          thoughtPart('secret'),
          { text: 'Answer' },
        ]);
      });

      it('holds a prefix that completes into an open block after reasoning', () => {
        const stream = contentOnlyStream();

        expectHeld(send(stream, { content: '<thin' }));
        emitReasoning(stream, 'plan');
        expectHeld(send(stream, { content: 'king>secret' }));

        expect(partsOf(send(stream, { content: '</thinking>Answer' }))).toEqual(
          [thoughtPart('secret'), { text: 'Answer' }],
        );
      });

      it('closes a later open block with the content that follows reasoning', () => {
        const stream = contentOnlyStream();

        expectHeld(
          send(stream, { content: '<thinking>a</thinking><thinking>b' }),
        );
        emitReasoning(stream, 'r');

        expect(partsOf(send(stream, { content: '</thinking>Answer' }))).toEqual(
          [thoughtPart('a'), thoughtPart('b'), { text: 'Answer' }],
        );
      });

      it('demotes a prefix that completes a real block after reasoning', () => {
        const stream = contentOnlyStream();

        expectHeld(send(stream, { content: '<thin' }));
        emitReasoning(stream, 'plan');

        expect(
          partsOf(send(stream, { content: 'king>secret</thinking>' })),
        ).toEqual([thoughtPart('secret')]);
      });

      it('delivers a released block after a prefix resolves at a reasoning settle', () => {
        const stream = contentOnlyStream();

        expectHeld(send(stream, { content: '<think' }));

        expect(
          partsOf(
            send(
              stream,
              {
                reasoning_content: 'r',
                content: 'ing>a</thinking><thinking>b',
              },
              'stop',
            ),
          ),
        ).toEqual([
          thoughtPart('r'),
          { text: '<thinking>a</thinking><thinking>b' },
        ]);
      });
    });
  });
});
