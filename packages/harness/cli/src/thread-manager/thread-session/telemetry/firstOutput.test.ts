/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { SDKMessage } from '@qwen-code/core';
import { isFirstTextMessage } from './firstOutput.js';

const delta = (
  delta: Record<string, unknown>,
  parent: string | null = null,
): SDKMessage =>
  ({
    type: 'stream_event',
    parent_tool_use_id: parent,
    event: { type: 'content_block_delta', index: 0, delta },
  }) as unknown as SDKMessage;

const assistant = (
  content: unknown[],
  parent: string | null = null,
): SDKMessage =>
  ({
    type: 'assistant',
    parent_tool_use_id: parent,
    message: { content },
  }) as unknown as SDKMessage;

describe('isFirstTextMessage', () => {
  it('counts non-empty main-agent answer text', () => {
    expect(isFirstTextMessage(delta({ type: 'text_delta', text: 'Hi' }))).toBe(true);
    expect(isFirstTextMessage(assistant([{ type: 'text', text: 'Hi' }]))).toBe(true);
  });

  it('ignores thinking, tool input, empty text and subagent output', () => {
    expect(isFirstTextMessage(delta({ type: 'thinking_delta', thinking: 'x' }))).toBe(false);
    expect(isFirstTextMessage(delta({ type: 'input_json_delta', partial_json: '{' }))).toBe(false);
    expect(isFirstTextMessage(delta({ type: 'text_delta', text: '' }))).toBe(false);
    expect(isFirstTextMessage(delta({ type: 'text_delta', text: 'Hi' }, 'toolu_1'))).toBe(false);
    expect(isFirstTextMessage(assistant([{ type: 'thinking', thinking: 'x' }]))).toBe(false);
    expect(isFirstTextMessage(assistant([{ type: 'text', text: 'Hi' }], 'toolu_1'))).toBe(false);
    expect(isFirstTextMessage({ type: 'result' } as unknown as SDKMessage)).toBe(false);
  });
});
