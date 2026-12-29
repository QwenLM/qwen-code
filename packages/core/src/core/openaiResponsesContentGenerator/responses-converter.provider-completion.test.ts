/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { FinishReason } from '../genai-compat.js';
import {
  ResponsesStreamState,
  convertResponsesEventToGemini,
} from './responses-converter.js';
import { mergeStreamResponses } from './responses-pipeline.js';
import type { ResponsesSSEEvent } from './types.js';

const conv = (
  event: ResponsesSSEEvent['event'],
  data: Record<string, unknown>,
  state: ResponsesStreamState,
) => convertResponsesEventToGemini({ event, data }, 'gpt-5', state);

const textDelta = (state: ResponsesStreamState, text: string) =>
  conv('response.output_text.delta', { delta: text }, state);

const messageOutput = (text: string) => ({
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  content: [{ type: 'output_text', text }],
});
const functionCallOutput = {
  type: 'function_call',
  id: 'fc_1',
  call_id: 'call_1',
  name: 'read_file',
  arguments: '{}',
};

describe('Responses provider completion facts', () => {
  it('flags a function_call present only in response.completed output', () => {
    const state = new ResponsesStreamState();
    conv(
      'response.output_item.added',
      {
        output_index: 0,
        item: { ...functionCallOutput, arguments: '' },
      },
      state,
    );
    const delta = textDelta(state, 'partial text');
    const final = conv(
      'response.completed',
      {
        response: {
          id: 'resp_1',
          output: [messageOutput('partial text'), functionCallOutput],
        },
      },
      state,
    );

    expect(final?.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
    expect(final?.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: true,
    });
    const merged = mergeStreamResponses([delta!, final!]);
    expect(merged.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: true,
    });
    expect(merged.candidates?.[0]?.content?.parts).toEqual([
      { text: 'partial text' },
    ]);
  });

  it('flags a function_call in completed output without any added/done event', () => {
    const state = new ResponsesStreamState();
    const final = conv(
      'response.completed',
      {
        response: {
          id: 'resp_1',
          output: [functionCallOutput],
        },
      },
      state,
    );
    expect(final?.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: true,
    });
  });

  it('keeps a normal completed text response as explicit stop', () => {
    const state = new ResponsesStreamState();
    const delta = textDelta(state, 'hello');
    const final = conv(
      'response.completed',
      { response: { id: 'resp_1', output: [messageOutput('hello')] } },
      state,
    );
    expect(final?.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: false,
    });
    const merged = mergeStreamResponses([delta!, final!]);
    expect(merged.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: false,
    });
    expect(merged.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
  });

  it('maps an unrecognized incomplete reason to UNSPECIFIED, not STOP', () => {
    const state = new ResponsesStreamState();
    const delta = textDelta(state, 'partial');
    const final = conv(
      'response.incomplete',
      {
        response: {
          id: 'resp_1',
          incomplete_details: { reason: 'timeout' },
        },
      },
      state,
    );
    expect(final?.candidates?.[0]?.finishReason).toBe(
      FinishReason.FINISH_REASON_UNSPECIFIED,
    );
    expect(final?.providerCompletion).toEqual({
      explicitFinishReason: false,
      toolCallOutput: false,
    });
    const merged = mergeStreamResponses([delta!, final!]);
    expect(merged.providerCompletion).toEqual({
      explicitFinishReason: false,
      toolCallOutput: false,
    });
    expect(merged.candidates?.[0]?.finishReason).toBe(
      FinishReason.FINISH_REASON_UNSPECIFIED,
    );
  });

  it('keeps known incomplete reasons mapped and marks completion non-explicit', () => {
    for (const [reason, expected] of [
      ['max_output_tokens', FinishReason.MAX_TOKENS],
      ['content_filter', FinishReason.SAFETY],
    ] as const) {
      const final = conv(
        'response.incomplete',
        {
          response: {
            id: 'resp_1',
            incomplete_details: { reason },
          },
        },
        new ResponsesStreamState(),
      );
      expect(final?.candidates?.[0]?.finishReason).toBe(expected);
      expect(final?.providerCompletion).toEqual({
        explicitFinishReason: false,
        toolCallOutput: false,
      });
    }
  });

  it('flags custom tool call output in done events', () => {
    const state = new ResponsesStreamState();
    const done = conv(
      'response.output_item.done',
      {
        output_index: 0,
        item: {
          type: 'custom_tool_call',
          id: 'ctc_1',
          call_id: 'call_2',
          name: 'shell',
          input: 'ls',
        },
      },
      state,
    );
    expect(done?.functionCalls).toHaveLength(1);
    const final = conv(
      'response.completed',
      { response: { id: 'resp_1', output: [] } },
      state,
    );
    expect(final?.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: true,
    });
  });

  it.each([
    'response.function_call_arguments.delta',
    'response.function_call_arguments.done',
    'response.custom_tool_call_input.delta',
    'response.custom_tool_call_input.done',
  ] as const)(
    'flags %s-only tool events even when completed output has only text',
    (event) => {
      const state = new ResponsesStreamState();
      const delta = textDelta(state, 'text');
      const toolEvent = conv(
        event,
        {
          output_index: 0,
          item_id: 'fc_1',
          delta: '{}',
          arguments: '{}',
          input: 'ls',
        },
        state,
      );
      expect(toolEvent).toBeNull();
      const final = conv(
        'response.completed',
        { response: { id: 'resp_1', output: [messageOutput('text')] } },
        state,
      );
      expect(final?.providerCompletion).toEqual({
        explicitFinishReason: true,
        toolCallOutput: true,
      });
      const merged = mergeStreamResponses([delta!, final!]);
      expect(merged.providerCompletion).toEqual({
        explicitFinishReason: true,
        toolCallOutput: true,
      });
    },
  );
});
