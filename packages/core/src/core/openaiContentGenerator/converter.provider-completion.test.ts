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

const convertMany = (choices: Array<Record<string, unknown>>) =>
  OpenAIContentConverter.convertOpenAIResponseToLlm(
    {
      id: 'chatcmpl',
      object: 'chat.completion',
      created: 1,
      model: 'test-model',
      choices: choices.map((choice, index) => ({ index, ...choice })),
    } as unknown as OpenAI.Chat.ChatCompletion,
    requestContext,
  );
const convert = (choice: Record<string, unknown>) => convertMany([choice]);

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
      hiddenToolCallOutput: true,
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
      hiddenToolCallOutput: true,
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

  it('flags hidden tool-call output not represented by converted parts', () => {
    const validCall = {
      id: 'call_1',
      type: 'function',
      function: { name: 'read_file', arguments: '{}' },
    };
    const malformed = convert({
      message: {
        role: 'assistant',
        content: 'x',
        tool_calls: [validCall, { id: 'call_bad', type: 'function' }],
      },
      finish_reason: 'tool_calls',
    });
    expect(malformed.functionCalls).toHaveLength(1);
    expect(malformed.providerCompletion?.hiddenToolCallOutput).toBe(true);

    const finishOnly = convert({
      message: { role: 'assistant', content: 'x' },
      finish_reason: 'tool_calls',
    });
    expect(finishOnly.functionCalls).toBeUndefined();
    expect(finishOnly.providerCompletion?.hiddenToolCallOutput).toBe(true);

    const dual = convert({
      message: {
        role: 'assistant',
        content: 'x',
        tool_calls: [validCall],
        function_call: { name: 'read_file', arguments: '{}' },
      },
      finish_reason: 'tool_calls',
    });
    expect(dual.functionCalls).toHaveLength(1);
    expect(dual.providerCompletion?.hiddenToolCallOutput).toBe(true);

    const modern = convert({
      message: { role: 'assistant', content: 'x', tool_calls: [validCall] },
      finish_reason: 'tool_calls',
    });
    expect(modern.providerCompletion?.hiddenToolCallOutput).toBeUndefined();
  });

  it('aggregates tool-call markers across raw choices but converts only the first', () => {
    const textChoice = {
      message: { role: 'assistant', content: 'first text' },
      finish_reason: 'stop',
    };
    const toolChoice = {
      message: {
        role: 'assistant',
        content: 'second call',
        tool_calls: [
          {
            id: 'call_2',
            type: 'function',
            function: { name: 'read_file', arguments: '{}' },
          },
        ],
      },
      finish_reason: 'tool_calls',
    };
    const legacyChoice = {
      message: {
        role: 'assistant',
        content: 'legacy second',
        function_call: { name: 'read_file', arguments: '{}' },
      },
      finish_reason: 'function_call',
    };

    for (const choices of [
      [textChoice, toolChoice],
      [toolChoice, textChoice],
      [textChoice, legacyChoice],
      [legacyChoice, textChoice],
    ]) {
      const response = convertMany(choices);
      expect(response.candidates).toHaveLength(1);
      expect(response.providerCompletion?.toolCallOutput).toBe(true);
    }
    const firstText = convertMany([textChoice, toolChoice]);
    expect(firstText.candidates?.[0]?.content?.parts).toEqual([
      { text: 'first text' },
    ]);
    expect(firstText.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
    expect(firstText.functionCalls).toBeUndefined();
    expect(firstText.providerCompletion?.hiddenToolCallOutput).toBe(true);
    expect(
      convertMany([toolChoice, textChoice]).providerCompletion
        ?.hiddenToolCallOutput,
    ).toBeUndefined();
    expect(
      convertMany([textChoice, legacyChoice]).providerCompletion
        ?.hiddenToolCallOutput,
    ).toBe(true);

    const truncatedSecond = convertMany([
      textChoice,
      {
        message: { role: 'assistant', content: 'partial' },
        finish_reason: 'length',
      },
    ]);
    expect(truncatedSecond.providerCompletion).toEqual({
      explicitFinishReason: false,
      toolCallOutput: false,
    });
  });

  it('flags unparseable tool-call arguments while preserving the empty-object fallback', () => {
    for (const rawArgs of [
      '{"path":"src"} listing',
      '{"path":"src"}{"path":"docs"}',
    ]) {
      const response = convert({
        message: {
          role: 'assistant',
          content: 'x',
          tool_calls: [
            {
              id: 'call_bad_args',
              type: 'function',
              function: { name: 'list_directory', arguments: rawArgs },
            },
          ],
        },
        finish_reason: 'tool_calls',
      });
      expect(response.functionCalls?.[0]?.args).toEqual({});
      expect(response.providerCompletion).toEqual({
        explicitFinishReason: true,
        toolCallOutput: true,
        unparsedToolCallArguments: true,
      });
    }
    for (const rawArgs of ['{"path":"src"}', '{}']) {
      const response = convert({
        message: {
          role: 'assistant',
          content: 'x',
          tool_calls: [
            {
              id: 'call_ok_args',
              type: 'function',
              function: { name: 'list_directory', arguments: rawArgs },
            },
          ],
        },
        finish_reason: 'tool_calls',
      });
      expect(response.providerCompletion).toEqual({
        explicitFinishReason: true,
        toolCallOutput: true,
      });
    }
  });
});
