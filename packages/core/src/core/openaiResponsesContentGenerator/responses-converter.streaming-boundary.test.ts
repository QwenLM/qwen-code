/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  ResponsesStreamState,
  convertResponsesEventToGemini,
} from './responses-converter.js';
import { isFunctionCallStreamingReady } from '../streaming-tool-call-boundary.js';
import {
  toolCallArgumentsWereComplete,
  toolCallArgumentsWereIncomplete,
} from '../incomplete-tool-call-args.js';
import { normalizeModelToolCallIds } from '../toolCallIdUtils.js';
import { LlmEventType, Turn } from '../turn.js';
import { StreamEventType, type LlmChat } from '../llm-chat.js';
import type { ResponsesApiOutputItem } from './types.js';

describe('streaming tool dispatch boundary marker on response.output_item.done', () => {
  it('marks cleanly parsed function_call items as streaming-ready and preserves the marker across normalizeModelToolCallIds', () => {
    const state = new ResponsesStreamState();
    const resp = convertResponsesEventToGemini(
      {
        event: 'response.output_item.done',
        data: {
          output_index: 0,
          item: {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            name: 'read_file',
            arguments: '{"file_path":"/tmp/a.ts"}',
          },
        },
      },
      'gpt-5',
      state,
    );
    const fc = resp?.candidates?.[0]?.content?.parts?.[0]?.functionCall;
    expect(fc).toEqual({
      id: 'call_1',
      name: 'read_file',
      args: { file_path: '/tmp/a.ts' },
    });
    expect(isFunctionCallStreamingReady(fc)).toBe(true);
    // Symbol marker must stay non-enumerable and invisible to JSON serialization.
    expect(Object.keys(fc!)).not.toContain('streamingToolCallReady');
    expect(JSON.parse(JSON.stringify(fc))).toEqual({
      id: 'call_1',
      name: 'read_file',
      args: { file_path: '/tmp/a.ts' },
    });

    const normalized = normalizeModelToolCallIds(
      resp!.candidates![0]!.content!.parts!,
      new Set(),
      new Set(),
    );
    const normFc = normalized[0]?.functionCall;
    expect(isFunctionCallStreamingReady(normFc)).toBe(true);
    expect(toolCallArgumentsWereComplete(normFc!)).toBe(true);
  });

  it('does not mark structurally complete but repairable arguments incomplete', () => {
    const state = new ResponsesStreamState();
    convertResponsesEventToGemini(
      {
        event: 'response.output_item.added',
        data: {
          output_index: 0,
          item: {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            name: 'write_file',
          },
        },
      },
      'gpt-5',
      state,
    );
    convertResponsesEventToGemini(
      {
        event: 'response.function_call_arguments.delta',
        data: {
          output_index: 0,
          delta: '{"file_path":"/tmp/a.ts","content":"x",}',
        },
      },
      'gpt-5',
      state,
    );
    const resp = convertResponsesEventToGemini(
      {
        event: 'response.output_item.done',
        data: {
          output_index: 0,
          item: {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            name: 'write_file',
          },
        },
      },
      'gpt-5',
      state,
    );
    const fc = resp?.candidates?.[0]?.content?.parts?.[0]?.functionCall;
    expect(fc?.args).toEqual({ file_path: '/tmp/a.ts', content: 'x' });
    expect(toolCallArgumentsWereIncomplete(fc!)).toBe(false);
  });

  it('marks strictly parsed empty structured_output arguments complete', () => {
    const state = new ResponsesStreamState();
    const resp = convertResponsesEventToGemini(
      {
        event: 'response.output_item.done',
        data: {
          output_index: 0,
          item: {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            name: 'structured_output',
            arguments: '{}',
          },
        },
      },
      'gpt-5',
      state,
    );
    const fc = resp?.candidates?.[0]?.content?.parts?.[0]?.functionCall;
    expect(fc?.args).toEqual({});
    expect(toolCallArgumentsWereIncomplete(fc!)).toBe(false);
    expect(toolCallArgumentsWereComplete(fc!)).toBe(true);
  });

  it('leaves malformed/repaired, non-object, empty-argument, and custom_tool_call items off streaming dispatch', () => {
    const cases = [
      {
        label: 'malformed JSON repaired by safeJsonParse',
        incomplete: true,
        item: {
          type: 'function_call',
          id: 'fc_bad',
          call_id: 'call_bad',
          name: 'read_file',
          arguments: '{"file_path": "/tmp/a.ts"',
        },
      },
      {
        label: 'non-object JSON array collapsed to {}',
        incomplete: false,
        item: {
          type: 'function_call',
          id: 'fc_arr',
          call_id: 'call_arr',
          name: 'read_file',
          arguments: '[1,2,3]',
        },
      },
      {
        label: 'empty string arguments',
        incomplete: false,
        item: {
          type: 'function_call',
          id: 'fc_empty',
          call_id: 'call_empty',
          name: 'list_directory',
          arguments: '',
        },
      },
      {
        label: 'custom_tool_call freeform item',
        incomplete: false,
        item: {
          type: 'custom_tool_call',
          id: 'ct_1',
          call_id: 'call_ct',
          name: 'exec',
          input: 'ls',
        },
      },
    ];

    for (const c of cases) {
      const state = new ResponsesStreamState();
      const resp = convertResponsesEventToGemini(
        {
          event: 'response.output_item.done',
          data: { output_index: 0, item: c.item },
        },
        'gpt-5',
        state,
      );
      const fc = resp?.candidates?.[0]?.content?.parts?.[0]?.functionCall;
      expect(
        isFunctionCallStreamingReady(fc),
        `${c.label} must not be marked streaming-ready`,
      ).toBe(false);
      expect(
        toolCallArgumentsWereIncomplete(fc!),
        `${c.label} incomplete-arguments marker`,
      ).toBe(c.incomplete);
    }
  });

  it('tolerates function_call items with omitted or null arguments', () => {
    const items = [
      {
        type: 'function_call',
        id: 'fc_omitted',
        call_id: 'call_1',
        name: 'read_file',
      },
      {
        type: 'function_call',
        id: 'fc_null',
        call_id: 'call_1',
        name: 'read_file',
        arguments: null,
      },
    ];
    for (const item of items) {
      const state = new ResponsesStreamState();
      const resp = convertResponsesEventToGemini(
        {
          event: 'response.output_item.done',
          data: {
            output_index: 0,
            item: item as unknown as ResponsesApiOutputItem,
          },
        },
        'gpt-5',
        state,
      );
      const fc = resp?.candidates?.[0]?.content?.parts?.[0]?.functionCall;
      expect(fc).toEqual({ id: 'call_1', name: 'read_file', args: {} });
      expect(isFunctionCallStreamingReady(fc)).toBe(false);
      expect(toolCallArgumentsWereIncomplete(fc!)).toBe(false);
    }
  });

  it('does not mark clean arguments incomplete when call_id is missing', () => {
    const state = new ResponsesStreamState();
    const resp = convertResponsesEventToGemini(
      {
        event: 'response.output_item.done',
        data: {
          output_index: 0,
          item: {
            type: 'function_call',
            id: 'fc_missing_call_id',
            name: 'write_file',
            arguments: '{"file_path":"/tmp/a.ts","content":"ok"}',
          },
        },
      },
      'gpt-5',
      state,
    );
    const fc = resp?.candidates?.[0]?.content?.parts?.[0]?.functionCall;
    expect(fc?.name).toBe('write_file');
    expect(fc?.args).toEqual({ file_path: '/tmp/a.ts', content: 'ok' });
    expect(isFunctionCallStreamingReady(fc)).toBe(false);
    expect(toolCallArgumentsWereIncomplete(fc!)).toBe(false);
  });

  it('propagates streamingReady through a real Turn for clean output_item.done calls and omits it for malformed calls', async () => {
    const state = new ResponsesStreamState();
    const cleanChunk = convertResponsesEventToGemini(
      {
        event: 'response.output_item.done',
        data: {
          output_index: 0,
          item: {
            type: 'function_call',
            id: 'fc_turn_ok',
            call_id: 'call_turn_ok',
            name: 'read_file',
            arguments: '{"file_path":"/tmp/ok.ts"}',
          },
        },
      },
      'gpt-5',
      state,
    );
    const malformedChunk = convertResponsesEventToGemini(
      {
        event: 'response.output_item.done',
        data: {
          output_index: 1,
          item: {
            type: 'function_call',
            id: 'fc_turn_bad',
            call_id: 'call_turn_bad',
            name: 'read_file',
            arguments: '{"file_path":"/tmp/bad.ts"',
          },
        },
      },
      'gpt-5',
      state,
    );

    const chat = {
      sendMessageStream: async () =>
        (async function* () {
          if (cleanChunk) {
            yield { type: StreamEventType.CHUNK, value: cleanChunk };
          }
          if (malformedChunk) {
            yield { type: StreamEventType.CHUNK, value: malformedChunk };
          }
        })(),
    } as unknown as LlmChat;

    const turn = new Turn(chat, 'p-turn');
    const requests = [];
    for await (const event of turn.run(
      'gpt-5',
      [{ text: 'go' }],
      new AbortController().signal,
    )) {
      if (event.type === LlmEventType.ToolCallRequest) {
        requests.push(event.value);
      }
    }

    expect(requests).toHaveLength(2);
    expect(requests[0]?.callId).toBe('call_turn_ok');
    expect(requests[0]?.streamingReady).toBe(true);
    expect(requests[1]?.callId).toBe('call_turn_bad');
    expect(requests[1]?.streamingReady).toBeUndefined();
  });
});
