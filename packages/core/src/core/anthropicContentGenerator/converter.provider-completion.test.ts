/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { FinishReason } from '../genai-compat.js';
import { AnthropicContentConverter } from './converter.js';

const converter = new AnthropicContentConverter('claude-test');

const message = (
  content: Array<Record<string, unknown>>,
  stopReason?: string | null,
) =>
  ({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  }) as unknown as Anthropic.Message;

describe('Anthropic provider completion facts', () => {
  it('flags stop_reason tool_use even when content has text only', () => {
    const response = converter.convertAnthropicResponseToLlm(
      message([{ type: 'text', text: 'partial' }], 'tool_use'),
    ) as unknown as {
      providerCompletion?: unknown;
      candidates?: Array<{ finishReason?: string }>;
    };

    expect(response.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
    expect(response.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: true,
    });
  });

  it('flags tool_use content blocks even with end_turn', () => {
    const response = converter.convertAnthropicResponseToLlm(
      message(
        [
          { type: 'text', text: 'calling' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} },
        ],
        'end_turn',
      ),
    ) as unknown as {
      providerCompletion?: unknown;
      functionCalls?: unknown[];
    };

    expect(response.functionCalls).toHaveLength(1);
    expect(response.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: true,
    });
  });

  it('keeps a normal end_turn text response explicit and tool-free', () => {
    const response = converter.convertAnthropicResponseToLlm(
      message([{ type: 'text', text: 'hello' }], 'end_turn'),
    ) as unknown as {
      providerCompletion?: unknown;
      candidates?: Array<{ finishReason?: string }>;
    };

    expect(response.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
    expect(response.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: false,
    });
  });

  it('flags missing stop_reason as non-explicit and unknown reasons as UNSPECIFIED', () => {
    const missing = converter.convertAnthropicResponseToLlm(
      message([{ type: 'text', text: 'hello' }], null),
    ) as unknown as { providerCompletion?: unknown };
    expect(missing.providerCompletion).toEqual({
      explicitFinishReason: false,
      toolCallOutput: false,
    });

    const unknown = converter.convertAnthropicResponseToLlm(
      message([{ type: 'text', text: 'hello' }], 'pause_turn'),
    ) as unknown as {
      providerCompletion?: unknown;
      candidates?: Array<{ finishReason?: string }>;
    };
    expect(unknown.candidates?.[0]?.finishReason).toBe(
      FinishReason.FINISH_REASON_UNSPECIFIED,
    );
    expect(unknown.providerCompletion).toEqual({
      explicitFinishReason: true,
      toolCallOutput: false,
    });
  });
});
