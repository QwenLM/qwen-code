/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type OpenAI from 'openai';
import { FinishReason } from '../genai-compat.js';
import { OpenAIContentConverter } from './converter.js';
import type { RequestContext } from './types.js';

const requestContext: RequestContext = {
  model: 'test-model',
  modalities: { image: true, pdf: true, audio: true, video: true },
  startTime: 0,
};

const convert = (choice: Record<string, unknown>) =>
  OpenAIContentConverter.convertOpenAIResponseToLlm(
    {
      id: 'chatcmpl',
      object: 'chat.completion',
      created: 1,
      model: 'test-model',
      choices: [{ index: 0, ...choice }],
    } as unknown as OpenAI.Chat.ChatCompletion,
    requestContext,
  );

describe('convertOpenAIResponseToLlm provider completion facts', () => {
  it.each([
    ['omitted', { role: 'assistant', content: 'done' }],
    ['null', { role: 'assistant', content: 'done' }],
  ])(
    'keeps compatibility while flagging a %s finish reason',
    (kind, message) => {
      const response = convert({
        message,
        ...(kind === 'null' ? { finish_reason: null } : {}),
      });

      expect(response.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
      expect(response.candidates?.[0]?.content?.parts).toEqual([
        { text: 'done' },
      ]);
      expect(response.providerCompletion).toEqual({
        explicitFinishReason: false,
        toolCallOutput: false,
      });
    },
  );

  it('flags legacy function_call finish reasons while keeping ordinary normalization', () => {
    const response = convert({
      message: {
        role: 'assistant',
        content: 'legacy text',
        function_call: { name: 'read_file', arguments: '{}' },
      },
      finish_reason: 'function_call',
    });

    expect(response.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
    expect(response.functionCalls).toBeUndefined();
    expect(response.candidates?.[0]?.content?.parts).toEqual([
      { text: 'legacy text' },
    ]);
    expect(response.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: true,
    });
  });

  it('flags a legacy message.function_call even when finish_reason says stop', () => {
    const response = convert({
      message: {
        role: 'assistant',
        content: 'legacy text',
        function_call: { name: 'read_file', arguments: '{}' },
      },
      finish_reason: 'stop',
    });

    expect(response.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: true,
    });
  });

  it('flags modern tool calls and keeps explicit stop normal', () => {
    const toolResponse = convert({
      message: {
        role: 'assistant',
        content: 'with call',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'read_file', arguments: '{}' },
          },
        ],
      },
      finish_reason: 'tool_calls',
    });
    expect(toolResponse.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: true,
    });
    expect(toolResponse.functionCalls).toHaveLength(1);

    const stopResponse = convert({
      message: { role: 'assistant', content: 'done' },
      finish_reason: 'stop',
    });
    expect(stopResponse.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: false,
    });
    expect(stopResponse.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
  });
});
