/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type { Message } from '../adapters/types';
import { collectCardRevisions } from './revisions';

const card = (letter: string) => `gc_${letter.repeat(22)}`;

function cardTool(
  callId: string,
  cardId: string,
  revises?: string,
  bundled = true,
) {
  return {
    callId,
    toolName: 'mcp__generated-ui__generated_ui_show',
    status: 'completed' as const,
    rawOutput: {
      type: 'mcp_app',
      ...(bundled ? { requiredFeature: 'generated-ui' } : {}),
      serverName: 'generated-ui',
      resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
      html: '<main></main>',
      toolResult: {
        _meta: { 'qwen/generated-ui': { cardId, revises } },
      },
      toolArguments: {},
      fallbackText: 'Card',
    },
  };
}

function group(id: string, ...tools: Array<ReturnType<typeof cardTool>>) {
  return { id, role: 'tool_group', tools } as unknown as Message;
}

describe('collectCardRevisions', () => {
  it('replaces an earlier card with the latest later card that revises it', () => {
    const revisions = collectCardRevisions([
      group('m-1', cardTool('call-1', card('a'))),
      { id: 'u-1', role: 'user', content: 'Add support' } as Message,
      group('m-2', cardTool('call-2', card('b'), card('a'))),
      group(
        'm-3',
        cardTool('call-3', card('c'), card('b')),
        cardTool('call-4', card('d'), card('a')),
      ),
    ]);
    expect([...revisions]).toEqual([
      [card('a'), { messageId: 'm-3', callId: 'call-4' }],
      [card('b'), { messageId: 'm-3', callId: 'call-3' }],
    ]);
  });

  it('ignores unknown, later, own and non-bundled targets', () => {
    expect(
      collectCardRevisions([
        group('m-1', cardTool('call-1', card('a'), card('z'))),
        group('m-2', cardTool('call-2', card('b'), card('c'))),
        group('m-3', cardTool('call-3', card('c'), card('c'))),
        group('m-4', cardTool('call-4', card('d'), card('a'), false)),
        group('m-5', cardTool('call-5', card('e'), 'not-a-card')),
      ]).size,
    ).toBe(0);
    expect(
      collectCardRevisions([
        group('m-1', cardTool('call-1', card('a'), undefined, false)),
        group('m-2', cardTool('call-2', card('b'), card('a'))),
      ]).size,
    ).toBe(0);
  });
});
