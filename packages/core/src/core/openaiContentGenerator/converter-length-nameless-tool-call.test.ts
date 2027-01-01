/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { FinishReason } from '@google/genai';
import type OpenAI from 'openai';
import { convertOpenAIChunkToLlm } from './converter.js';
import { StreamingToolCallParser } from './streamingToolCallParser.js';
import type { RequestContext } from './types.js';
import { InvalidStreamError } from '../invalid-stream-error.js';

function createContext(): RequestContext {
  return {
    model: 'qwen3.8-max',
    modalities: { image: true, pdf: true, audio: true, video: true },
    startTime: 0,
    toolCallParser: new StreamingToolCallParser(),
  };
}

function makeChunk(
  delta: OpenAI.Chat.ChatCompletionChunk.Choice.Delta,
  finishReason: OpenAI.Chat.ChatCompletionChunk.Choice['finish_reason'] = null,
): OpenAI.Chat.ChatCompletionChunk {
  return {
    id: 'chatcmpl-22085',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'qwen3.8-max',
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
  };
}

describe('convertOpenAIChunkToLlm length truncation trailing nameless tool-call fragment (#22085)', () => {
  it('classifies finish_reason="length" with a trailing nameless tool_calls fragment as MAX_TOKENS instead of MALFORMED_TOOL_CALL', () => {
    const firstDelta: OpenAI.Chat.ChatCompletionChunk.Choice.Delta = {
      tool_calls: [
        {
          index: 0,
          id: 'call_write_1',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: '{"file_path":"doc.md","content":"truncated body"}',
          },
        },
      ],
    };

    const withTrailingFragment = createContext();
    convertOpenAIChunkToLlm(makeChunk(firstDelta), withTrailingFragment);
    const actual = convertOpenAIChunkToLlm(
      makeChunk(
        {
          tool_calls: [
            {
              index: 0,
              function: { arguments: '"}' },
            },
          ],
        },
        'length',
      ),
      withTrailingFragment,
    );

    const control = createContext();
    convertOpenAIChunkToLlm(makeChunk(firstDelta), control);
    const expected = convertOpenAIChunkToLlm(makeChunk({}, 'length'), control);

    expect(actual.candidates?.[0]?.finishReason).toBe(FinishReason.MAX_TOKENS);
    expect(actual.candidates?.[0]?.content?.parts).toEqual([
      {
        functionCall: {
          id: 'call_write_1',
          name: 'write_file',
          args: { file_path: 'doc.md', content: 'truncated body' },
        },
      },
    ]);
    expect(actual.candidates?.[0]?.finishReason).toBe(
      expected.candidates?.[0]?.finishReason,
    );
    expect(actual.candidates?.[0]?.content?.parts).toEqual(
      expected.candidates?.[0]?.content?.parts,
    );
  });

  it('also tolerates a second tool call cut off at finish_reason="length" before its function name arrives', () => {
    const context = createContext();
    convertOpenAIChunkToLlm(
      makeChunk({
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"file_path":"a.ts"}' },
          },
        ],
      }),
      context,
    );

    const finalResponse = convertOpenAIChunkToLlm(
      makeChunk(
        {
          tool_calls: [
            {
              index: 1,
              id: 'call_2',
              type: 'function',
              function: { name: '', arguments: '' },
            },
          ],
        },
        'length',
      ),
      context,
    );

    expect(finalResponse.candidates?.[0]?.finishReason).toBe(
      FinishReason.MAX_TOKENS,
    );
    expect(finalResponse.candidates?.[0]?.content?.parts).toEqual([
      {
        functionCall: {
          id: 'call_1',
          name: 'read_file',
          args: { file_path: 'a.ts' },
        },
      },
    ]);
  });

  it.each(['tool_calls', 'stop'] as const)(
    'still throws MALFORMED_TOOL_CALL for the same trailing nameless fragment when finish_reason="%s"',
    (finishReason) => {
      const context = createContext();
      convertOpenAIChunkToLlm(
        makeChunk({
          tool_calls: [
            {
              index: 0,
              id: 'call_write_1',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: '{"file_path":"doc.md","content":"body"}',
              },
            },
          ],
        }),
        context,
      );

      let caught: unknown;
      try {
        convertOpenAIChunkToLlm(
          makeChunk(
            {
              tool_calls: [{ index: 0, function: { arguments: '"}' } }],
            },
            finishReason,
          ),
          context,
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(InvalidStreamError);
      expect((caught as InvalidStreamError).type).toBe('MALFORMED_TOOL_CALL');
    },
  );

  it('still throws MALFORMED_TOOL_CALL on finish_reason="length" when no named tool call precedes the nameless slot', () => {
    const context = createContext();
    convertOpenAIChunkToLlm(
      makeChunk({
        content: 'untrusted prose',
        tool_calls: [
          {
            index: 0,
            id: 'call_nameless',
            function: { arguments: '{"file_path":"doc.md"}' },
          },
        ],
      }),
      context,
    );

    expect(() =>
      convertOpenAIChunkToLlm(makeChunk({}, 'length'), context),
    ).toThrowError(InvalidStreamError);
  });

  it('still throws MALFORMED_TOOL_CALL on finish_reason="length" when a nameless slot precedes a named tool call', () => {
    const context = createContext();
    convertOpenAIChunkToLlm(
      makeChunk({
        tool_calls: [
          {
            index: 0,
            id: 'call_nameless_first',
            function: { arguments: '{"a":1}' },
          },
          {
            index: 1,
            id: 'call_named_second',
            type: 'function',
            function: { name: 'read_file', arguments: '{"file_path":"a.ts"}' },
          },
        ],
      }),
      context,
    );

    expect(() =>
      convertOpenAIChunkToLlm(makeChunk({}, 'length'), context),
    ).toThrowError(InvalidStreamError);
  });
});
