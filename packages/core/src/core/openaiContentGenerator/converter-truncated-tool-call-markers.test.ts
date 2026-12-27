/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type OpenAI from 'openai';
import { FinishReason } from '../genai-compat.js';
import { toolCallArgumentsWereIncomplete } from '../incomplete-tool-call-args.js';
import { OpenAIContentConverter } from './converter.js';
import { StreamingToolCallParser } from './streamingToolCallParser.js';
import type { RequestContext } from './types.js';

type StreamedCall = {
  index: number;
  id: string;
  name: string;
  arguments: string;
};

function streamToolCalls(
  calls: StreamedCall[],
  finishReason: string,
  usage?: OpenAI.Chat.ChatCompletionChunk['usage'],
  maxOutputTokens?: number,
): ReturnType<typeof OpenAIContentConverter.convertOpenAIChunkToLlm> {
  const ctx: RequestContext = {
    model: 'test-model',
    modalities: {},
    startTime: 0,
    toolCallParser: new StreamingToolCallParser(),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
  for (const call of calls) {
    OpenAIContentConverter.convertOpenAIChunkToLlm(
      {
        object: 'chat.completion.chunk',
        id: 'chunk-stream',
        created: 100,
        model: 'test-model',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: call.index,
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: call.arguments },
                },
              ],
            },
            finish_reason: null,
            logprobs: null,
          },
        ],
      } as unknown as OpenAI.Chat.ChatCompletionChunk,
      ctx,
    );
  }
  return OpenAIContentConverter.convertOpenAIChunkToLlm(
    {
      object: 'chat.completion.chunk',
      id: 'chunk-final',
      created: 101,
      model: 'test-model',
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: finishReason,
          logprobs: null,
        },
      ],
      ...(usage !== undefined ? { usage } : {}),
    } as unknown as OpenAI.Chat.ChatCompletionChunk,
    ctx,
  );
}

describe('truncated tool-call per-call markers', () => {
  it('marks only the cut call when MAX_TOKENS mixes a complete call with a truncated sibling', () => {
    const result = streamToolCalls(
      [
        {
          index: 0,
          id: 'call_structured',
          name: 'structured_output',
          arguments: '{"files":["a.ts","b.ts"]}',
        },
        {
          index: 1,
          id: 'call_write',
          name: 'write_file',
          arguments: '{"file_path":"/tmp/a.ts","content":"partial',
        },
      ],
      'length',
    );

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.MAX_TOKENS);
    const calls = result.functionCalls ?? [];
    const structured = calls.find((call) => call.id === 'call_structured');
    const truncated = calls.find((call) => call.id === 'call_write');
    expect(structured).toBeDefined();
    expect(truncated).toBeDefined();
    expect(toolCallArgumentsWereIncomplete(structured!)).toBe(false);
    expect(toolCallArgumentsWereIncomplete(truncated!)).toBe(true);
  });

  it('marks an empty structured_output buffer incomplete only when truncated', () => {
    const call = {
      index: 0,
      id: 'call_empty_structured',
      name: 'structured_output',
      arguments: '',
    };
    const truncated = streamToolCalls([call], 'length').functionCalls?.find(
      (candidate) => candidate.id === call.id,
    );
    expect(truncated?.args).toEqual({});
    expect(toolCallArgumentsWereIncomplete(truncated!)).toBe(true);

    const complete = streamToolCalls([call], 'stop').functionCalls?.find(
      (candidate) => candidate.id === call.id,
    );
    expect(complete?.args).toEqual({});
    expect(toolCallArgumentsWereIncomplete(complete!)).toBe(false);
  });

  it('marks only the unterminated call when usage disproves a token cut', () => {
    const result = streamToolCalls(
      [
        {
          index: 0,
          id: 'call_structured',
          name: 'structured_output',
          arguments: '{"files":["a.ts","b.ts"]}',
        },
        {
          index: 1,
          id: 'call_read',
          name: 'read_file',
          arguments:
            '{"file_path":"/tmp/a.yml","limit":{"file_path":"/tmp/b.yml","limit":null}',
        },
      ],
      'stop',
      {
        prompt_tokens: 100,
        completion_tokens: 185,
        total_tokens: 285,
      } as unknown as OpenAI.Chat.ChatCompletionChunk['usage'],
      8192,
    );

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
    const calls = result.functionCalls ?? [];
    const structured = calls.find((call) => call.id === 'call_structured');
    const malformed = calls.find((call) => call.id === 'call_read');
    expect(structured).toBeDefined();
    expect(malformed).toBeDefined();
    expect(toolCallArgumentsWereIncomplete(structured!)).toBe(false);
    expect(toolCallArgumentsWereIncomplete(malformed!)).toBe(true);
  });
});
