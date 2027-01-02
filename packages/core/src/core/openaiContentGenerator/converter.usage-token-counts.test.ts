/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type OpenAI from 'openai';
import { OpenAIContentConverter } from './converter.js';
import { StreamingToolCallParser } from './streamingToolCallParser.js';
import type { RequestContext } from './types.js';

const requestContext = (withParser = false): RequestContext => ({
  model: 'test-model',
  modalities: { image: true, pdf: true, audio: true, video: true },
  startTime: 0,
  ...(withParser ? { toolCallParser: new StreamingToolCallParser() } : {}),
});

function response(usage: Record<string, unknown>) {
  return OpenAIContentConverter.convertOpenAIResponseToLlm(
    {
      object: 'chat.completion',
      id: 'chatcmpl',
      created: 123,
      model: 'test-model',
      choices: [],
      usage,
    } as unknown as OpenAI.Chat.ChatCompletion,
    requestContext(),
  );
}

function streamed(usage: Record<string, unknown>) {
  return OpenAIContentConverter.convertOpenAIChunkToLlm(
    {
      object: 'chat.completion.chunk',
      id: 'chunk-usage',
      created: 123,
      model: 'test-model',
      choices: [],
      usage,
    } as unknown as OpenAI.Chat.ChatCompletionChunk,
    requestContext(true),
  );
}

describe('OpenAIContentConverter placeholder usage counts', () => {
  it.each([
    ['non-streaming', response],
    ['streaming', streamed],
  ])(
    'omits placeholder zeros when the %s response reports a nonzero total',
    (_name, convert) => {
      const metadata = convert({
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 100,
      }).usageMetadata;
      expect(metadata?.promptTokenCount).toBeUndefined();
      expect(metadata?.candidatesTokenCount).toBeUndefined();
      expect(metadata?.totalTokenCount).toBe(100);
    },
  );
});
