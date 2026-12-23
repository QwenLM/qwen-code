/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import { FinishReason } from '../genai-compat.js';
import { OpenAIContentConverter } from './converter.js';
import type { RequestContext } from './types.js';

const requestContext: RequestContext = {
  model: 'test-model',
  modalities: {},
  startTime: 0,
};

describe('OpenAIContentConverter missing finish_reason', () => {
  it('preserves a missing or null finish_reason only when requested', () => {
    const makeResponse = (finishReason: 'omit' | null) =>
      ({
        object: 'chat.completion',
        id: 'chatcmpl-missing-finish',
        created: 123,
        model: 'test-model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'partial' },
            ...(finishReason === null ? { finish_reason: null } : {}),
            logprobs: null,
          },
        ],
      }) as unknown as OpenAI.Chat.ChatCompletion;

    for (const finishReason of ['omit', null] as const) {
      const raw = makeResponse(finishReason);
      expect(
        OpenAIContentConverter.convertOpenAIResponseToLlm(raw, requestContext)
          .candidates?.[0]?.finishReason,
      ).toBe(FinishReason.STOP);
      expect(
        OpenAIContentConverter.convertOpenAIResponseToLlm(raw, requestContext, {
          preserveMissingFinishReason: true,
        }).candidates?.[0]?.finishReason,
      ).toBeUndefined();
    }
  });
});
