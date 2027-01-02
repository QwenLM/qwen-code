/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import type { DisplayItem } from '../components/MessageList';
import type { ChatNoiseMode } from './chat-noise-mode';
import { applyChatNoiseMode, isTargetFullyVisible } from './chat-noise-filter';

function userMsg(id: string, content = 'prompt', timestamp = 1_000): Message {
  return { id, role: 'user', content, timestamp };
}

function assistantMsg(
  id: string,
  content: string,
  extra?: Partial<Extract<Message, { role: 'assistant' }>>,
): Message {
  return { id, role: 'assistant', content, timestamp: 2_000, ...extra };
}

function toolCall(
  callId: string,
  overrides?: Partial<ACPToolCall>,
): ACPToolCall {
  return {
    callId,
    toolName: 'read_file',
    status: 'completed',
    startTime: 1_100,
    endTime: 1_200,
    ...overrides,
  };
}

function toolGroupMsg(
  id: string,
  tools: ACPToolCall[],
  extra?: Partial<Extract<Message, { role: 'tool_group' }>>,
): Message {
  return { id, role: 'tool_group', tools, timestamp: 1_500, ...extra };
}

function itemOf(message: Message): DisplayItem {
  return { type: 'message', key: message.id, message };
}

function summary(items: readonly DisplayItem[]): string[] {
  return items.map((item) => {
    if (item.type === 'parallel_agents') {
      return `agents:${item.agents.map((a) => a.callId).join(',')}`;
    }
    if (item.type !== 'message') return `${item.type}:${item.key}`;
    if (item.message.role === 'tool_group') {
      const tools = item.message.tools.map((t) => `${t.callId}:${t.status}`);
      const thoughts = (item.message.thoughts ?? []).map(
        (t) => `${t.id ?? '?'}@${t.beforeToolCallId ?? ''}:${t.content}`,
      );
      return `tg:${item.message.id}[tools=${tools.join(',')}|thoughts=${thoughts.join(',')}]`;
    }
    if (item.message.role === 'thinking') {
      return `thinking:${item.message.id}:${item.message.content}`;
    }
    return `${item.message.role}:${item.message.id}`;
  });
}

const MCP_APP_OUTPUT = {
  type: 'mcp_app',
  serverName: 'dashboard',
  resourceUri: 'ui://dashboard/index.html',
  html: '<div>dashboard</div>',
  fallbackText: 'Dashboard unavailable summary',
  toolResult: { content: [] },
  toolArguments: { view: 'all' },
  requiredFeature: 'generated-ui',
};

describe('chat noise review regressions', () => {
  it('keeps completed MCP App result cards visible in all hiding modes', () => {
    const mcpTool = toolCall('mcp-1', {
      toolName: 'mcp__dashboard__open',
      status: 'completed',
      rawOutput: MCP_APP_OUTPUT,
    });
    const source: DisplayItem[] = [
      itemOf(userMsg('u1')),
      itemOf(toolGroupMsg('tg-mcp', [mcpTool, toolCall('ok-1')])),
      itemOf(assistantMsg('final', 'Rendered dashboard.')),
    ];

    for (const mode of [
      'hide-successful',
      'hide-all',
      'zen',
    ] as ChatNoiseMode[]) {
      const out = applyChatNoiseMode(source, {
        mode,
        sourceItems: source,
        isResponding: false,
      });
      expect(
        summary(out).some((entry) => entry.includes('mcp-1:completed')),
        `mode ${mode} keeps mcp app tool`,
      ).toBe(true);
      expect(
        summary(out).some((entry) => entry.includes('ok-1:completed')),
        `mode ${mode} hides routine sibling tool`,
      ).toBe(false);
    }
  });

  it('reattaches thoughts to the next retained tool when the following tool is removed', () => {
    const source: DisplayItem[] = [
      itemOf(userMsg('u1')),
      itemOf(
        toolGroupMsg(
          'tg-1',
          [toolCall('ok-1'), toolCall('err-1', { status: 'failed' })],
          {
            thoughts: [
              {
                id: 'th-1',
                content: 'THOUGHT_BEFORE_OK',
                beforeToolCallId: 'ok-1',
              },
            ],
          },
        ),
      ),
    ];

    for (const mode of ['hide-successful', 'hide-all'] as ChatNoiseMode[]) {
      const out = applyChatNoiseMode(source, {
        mode,
        sourceItems: source,
        isResponding: false,
      });
      expect(summary(out)).toEqual([
        'user:u1',
        'tg:tg-1[tools=err-1:failed|thoughts=th-1@err-1:THOUGHT_BEFORE_OK]',
      ]);
    }

    const zenOut = applyChatNoiseMode(source, {
      mode: 'zen',
      sourceItems: source,
      isResponding: false,
      revealedTargets: [{ messageId: 'th-1' }],
    });
    expect(summary(zenOut)).toEqual([
      'user:u1',
      'tg:tg-1[tools=err-1:failed|thoughts=th-1@err-1:THOUGHT_BEFORE_OK]',
    ]);
  });

  it('keeps orphan thoughts as standalone thinking items when no tools remain', () => {
    const source: DisplayItem[] = [
      itemOf(userMsg('u1')),
      itemOf(
        toolGroupMsg('tg-1', [toolCall('ok-1')], {
          thoughts: [
            {
              id: 'th-orphan',
              content: 'STANDALONE_THOUGHT',
              beforeToolCallId: 'ok-1',
            },
          ],
        }),
      ),
    ];

    for (const mode of ['hide-successful', 'hide-all'] as ChatNoiseMode[]) {
      const out = applyChatNoiseMode(source, {
        mode,
        sourceItems: source,
        isResponding: false,
      });
      expect(summary(out)).toEqual([
        'user:u1',
        'thinking:th-orphan:STANDALONE_THOUGHT',
      ]);
    }

    const zenHidden = applyChatNoiseMode(source, {
      mode: 'zen',
      sourceItems: source,
      isResponding: false,
    });
    expect(summary(zenHidden)).toEqual(['user:u1']);

    const zenTargeted = applyChatNoiseMode(source, {
      mode: 'zen',
      sourceItems: source,
      isResponding: false,
      revealedTargets: [{ messageId: 'th-orphan' }],
    });
    expect(summary(zenTargeted)).toEqual([
      'user:u1',
      'thinking:th-orphan:STANDALONE_THOUGHT',
    ]);
  });

  it('reveals a nested parallel sub-agent call using the owning sub-tool records', () => {
    const parentA = toolCall('agent-a', {
      toolName: 'agent',
      status: 'completed',
      sourceRecordIds: ['rec-parent-a'],
      subTools: [
        toolCall('child-a', {
          toolName: 'shell',
          status: 'completed',
          sourceRecordIds: ['rec-child-a'],
        }),
      ],
    });
    const parentB = toolCall('agent-b', {
      toolName: 'agent',
      status: 'completed',
      sourceRecordIds: ['rec-parent-b'],
    });
    const source: DisplayItem[] = [
      itemOf(userMsg('u1')),
      {
        type: 'parallel_agents',
        key: 'pa-1',
        timestamp: 1_500,
        agents: [parentA, parentB],
      },
      itemOf(assistantMsg('final', 'Done')),
    ];
    const target = {
      messageId: 'pa-1',
      callId: 'child-a',
      records: ['rec-child-a'],
    };

    for (const mode of [
      'hide-successful',
      'hide-all',
      'zen',
    ] as ChatNoiseMode[]) {
      const before = applyChatNoiseMode(source, {
        mode,
        sourceItems: source,
        isResponding: false,
      });
      expect(summary(before)).not.toContain('agents:agent-a');
      expect(isTargetFullyVisible(before, target, source)).toBe(false);

      const after = applyChatNoiseMode(source, {
        mode,
        sourceItems: source,
        isResponding: false,
        revealedTargets: [target],
      });
      expect(summary(after)).toContain('agents:agent-a');
      expect(isTargetFullyVisible(after, target, source)).toBe(true);
    }
  });

  it('does not treat a visible failed tool sharing a record as the hidden narration target', () => {
    const source: DisplayItem[] = [
      itemOf(userMsg('u1')),
      itemOf(
        assistantMsg('narration', 'HIDDEN_NARRATION', {
          sourceRecordIds: ['shared-rec'],
        }),
      ),
      itemOf(
        toolGroupMsg(
          'tg-fail',
          [
            toolCall('fail-1', {
              status: 'failed',
              sourceRecordIds: ['shared-rec'],
            }),
          ],
          { sourceRecordIds: ['shared-rec'] },
        ),
      ),
      itemOf(assistantMsg('final', 'Final answer')),
    ];
    const target = { messageId: 'narration', records: ['shared-rec'] };

    const before = applyChatNoiseMode(source, {
      mode: 'zen',
      sourceItems: source,
      isResponding: false,
    });
    expect(summary(before)).toEqual([
      'user:u1',
      'tg:tg-fail[tools=fail-1:failed|thoughts=]',
      'assistant:final',
    ]);
    expect(isTargetFullyVisible(before, target, source)).toBe(false);
    expect(isTargetFullyVisible(before, target)).toBe(false);

    const after = applyChatNoiseMode(source, {
      mode: 'zen',
      sourceItems: source,
      isResponding: false,
      revealedTargets: [target],
    });
    expect(summary(after)).toEqual([
      'user:u1',
      'assistant:narration',
      'tg:tg-fail[tools=fail-1:failed|thoughts=]',
      'assistant:final',
    ]);
    expect(isTargetFullyVisible(after, target, source)).toBe(true);
  });

  it('retains a located folded thought inside a zen tool group', () => {
    const source: DisplayItem[] = [
      itemOf(userMsg('u1')),
      itemOf(
        toolGroupMsg('tg-1', [toolCall('fail-1', { status: 'failed' })], {
          thoughts: [
            {
              id: 'thought-1',
              content: 'FOLDED_THOUGHT_TEXT',
              sourceRecordIds: ['rec-thought'],
              beforeToolCallId: 'fail-1',
            },
          ],
        }),
      ),
      itemOf(assistantMsg('final', 'Done')),
    ];
    const target = { messageId: 'thought-1', records: ['rec-thought'] };
    const before = applyChatNoiseMode(source, {
      mode: 'zen',
      sourceItems: source,
      isResponding: false,
    });
    expect(summary(before)).toEqual([
      'user:u1',
      'tg:tg-1[tools=fail-1:failed|thoughts=]',
      'assistant:final',
    ]);
    expect(isTargetFullyVisible(before, target, source)).toBe(false);

    const after = applyChatNoiseMode(source, {
      mode: 'zen',
      sourceItems: source,
      isResponding: false,
      revealedTargets: [target],
    });
    expect(summary(after)).toEqual([
      'user:u1',
      'tg:tg-1[tools=fail-1:failed|thoughts=thought-1@fail-1:FOLDED_THOUGHT_TEXT]',
      'assistant:final',
    ]);
    expect(isTargetFullyVisible(after, target, source)).toBe(true);
  });
});
