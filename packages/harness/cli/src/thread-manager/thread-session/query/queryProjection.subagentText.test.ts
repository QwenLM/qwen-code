/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { QueryEvent } from '@qwen-code/core';
import { projectQueryEvent } from './queryProjection.js';

const SESSION_ID = 'subagent-text-session';

function assistantEvent(parentToolUseId: string | null): QueryEvent {
  return {
    type: 'assistant',
    uuid: '11111111-1111-4111-8111-111111111111',
    sessionId: SESSION_ID,
    parent_tool_use_id: parentToolUseId,
    message: {
      id: 'msg-1',
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: '思考', signature: 'sig' },
        { type: 'text', text: '正文' },
        { type: 'tool_use', id: 'toolu-child', name: 'Read', input: {} },
      ],
    },
  } as unknown as QueryEvent;
}

function projectedBlockTypes(
  event: QueryEvent,
  forwardSubagentText = false,
): string[] {
  const frames = [
    ...projectQueryEvent(
      event,
      {
        sessionId: SESSION_ID,
        includePartialMessages: false,
        forwardSubagentText,
      },
      () => {},
    ),
  ] as Array<{ message: { content: Array<{ type: string }> } }>;
  return frames.map((frame) => frame.message.content[0]!.type);
}

describe('子 Agent text / thinking 外发开关', () => {
  it('默认只外发子 Agent 的 tool_use', () => {
    expect(projectedBlockTypes(assistantEvent('toolu-parent'))).toEqual([
      'tool_use',
    ]);
  });

  it('开启后按块外发子 Agent 的 thinking、text 与 tool_use', () => {
    expect(projectedBlockTypes(assistantEvent('toolu-parent'), true)).toEqual([
      'thinking',
      'text',
      'tool_use',
    ]);
  });

  it('主会话帧不受开关影响', () => {
    const expected = ['thinking', 'text', 'tool_use'];
    expect(projectedBlockTypes(assistantEvent(null))).toEqual(expected);
    expect(projectedBlockTypes(assistantEvent(null), true)).toEqual(expected);
  });
});
