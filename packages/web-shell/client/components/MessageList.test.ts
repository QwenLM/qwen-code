import { describe, expect, it, vi } from 'vitest';
import type { ACPToolCall, Message, TurnCollapseHead } from '../adapters/types';
import { transcriptBlocksToDaemonMessages } from '../adapters/transcriptToMessages';
import {
  attachTurnOutputs,
  applyBackgroundRoundCollapse,
  applyTurnCollapse,
  findDisplayItemIndex,
  findTurnIdForIndex,
  getSessionTimelineEntries,
  getSessionTimelineRangeForIndexes,
  getSessionTimelineSignature,
  getTurnTimelineNode,
  getDisplayItemVirtualKey,
  getTurnIdByDisplayIndex,
  groupParallelAgents,
  pinActiveParallelAgentsToTurnEnd,
  shouldAdjustVirtualScrollPosition,
  shouldUseVirtualScroll,
  VIRTUAL_SCROLL_THRESHOLD,
  type DisplayItem,
} from './MessageList';
import type { TurnOutputFileChange } from './artifacts/TurnOutputs';

function messageRow(
  item: DisplayItem,
): Extract<DisplayItem, { type: 'message' }> {
  if (item.type !== 'message') {
    throw new Error(`expected a message row, got ${item.type}`);
  }
  return item;
}

function collapseOf(
  items: DisplayItem[],
  idxOrTurnId: number | string,
): TurnCollapseHead | undefined {
  const idx =
    typeof idxOrTurnId === 'number'
      ? idxOrTurnId
      : items.findIndex(
          (item) =>
            item.type === 'message' &&
            (item.message.role === 'user' ||
              item.message.role === 'user_shell') &&
            item.message.id === idxOrTurnId,
        );
  if (idx < 0) return undefined;
  const next = items[idx + 1];
  if (next && next.type === 'turn_collapse') return next.turnCollapse;
  return undefined;
}

function messageById(
  items: DisplayItem[],
  id: string,
): Extract<DisplayItem, { type: 'message' }> {
  const item = items.find(
    (item) => item.type === 'message' && item.message.id === id,
  );
  if (!item) throw new Error(`expected message row ${id}`);
  return messageRow(item);
}

function makeThinkingMessage(id: string, content = 'pondering'): Message {
  return {
    id,
    role: 'thinking',
    content,
  };
}

function makeSystemMessage(id: string): Message {
  return { id, role: 'system', content: 'heads up', variant: 'error' };
}

function makeBackgroundNotification(
  id: string,
  toolUseId?: string,
  status = 'completed',
  timestamp?: number,
): Message {
  return {
    id,
    role: 'system',
    content: 'Background agent completed.',
    variant: 'info',
    source: 'background_notification',
    data: {
      kind: 'agent',
      status,
      ...(toolUseId ? { toolUseId } : {}),
    },
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

function makeBackgroundShellToolGroup(
  id: string,
  taskId: string,
): Extract<Message, { role: 'tool_group' }> {
  return {
    id,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${id}`,
        toolName: 'shell',
        status: 'completed',
        args: { command: 'npm test', is_background: true },
        rawOutput: `Background shell ${taskId} started.`,
      },
    ],
  };
}

function makeBackgroundShellNotification(id: string, taskId: string): Message {
  return {
    id,
    role: 'system',
    content: 'Background shell completed.',
    variant: 'info',
    source: 'background_notification',
    data: { kind: 'shell', taskId, status: 'completed' },
  };
}

function makePlanMessage(id: string): Message {
  return { id, role: 'plan', todos: [] };
}

function makeAgentToolGroup(
  id: string,
  toolName = 'Agent',
  timestamp?: number,
): Extract<Message, { role: 'tool_group' }> {
  return {
    id,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${id}`,
        toolName,
        status: 'completed',
        args: { description: `task ${id}` },
      },
    ],
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

function makeBackgroundAgentToolGroup(
  id: string,
  status: 'pending' | 'in_progress' | 'completed' | 'failed' = 'pending',
): Message {
  return {
    id,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${id}`,
        toolName: 'Agent',
        status,
        args: {
          description: `task ${id}`,
          run_in_background: true,
        },
        rawOutput: {
          type: 'task_execution',
          taskDescription: `task ${id}`,
          status: 'background',
        },
      },
    ],
  };
}

function makeMultiToolGroup(
  id: string,
): Extract<Message, { role: 'tool_group' }> {
  return {
    id,
    role: 'tool_group',
    tools: [
      { callId: `call-${id}-a`, toolName: 'Read', status: 'completed' },
      { callId: `call-${id}-b`, toolName: 'Write', status: 'completed' },
    ],
  };
}

function makeUserMessage(id: string): Extract<Message, { role: 'user' }> {
  return { id, role: 'user', content: 'hello' };
}

function makeUserShellMessage(
  id: string,
): Extract<Message, { role: 'user_shell' }> {
  return { id, role: 'user_shell', command: 'npm test', output: '' };
}

function makeAssistantMessage(
  id: string,
): Extract<Message, { role: 'assistant' }> {
  return { id, role: 'assistant', content: 'response' };
}

function makeBackgroundTurnMarker(
  id: string,
  kind: 'agent' | 'monitor' | 'shell' | 'workflow' | 'peer' = 'shell',
  taskStatus?: string,
): Extract<Message, { role: 'system' }> {
  return {
    id,
    role: 'system',
    variant: 'info',
    source: 'background_notification_turn_started',
    content: kind,
    backgroundTurn: {
      turnId: 'auto-task',
      taskId: 'task',
      kind,
      startedAt: 100,
    },
    ...(taskStatus !== undefined
      ? {
          data: {
            backgroundTask: {
              kind: 'shell',
              taskId: 'task',
              status: taskStatus,
            },
          },
        }
      : {}),
  };
}

function makeBackgroundNotificationRow(
  id: string,
  content: string,
): Extract<Message, { role: 'system' }> {
  return {
    id,
    role: 'system',
    variant: 'info',
    source: 'background_notification',
    content,
  };
}

function makeAckMessage(id: string): Extract<Message, { role: 'assistant' }> {
  return {
    ...makeAssistantMessage(id),
    source: 'background_notification_response',
  };
}

function makeThoughtMessage(id: string): Message {
  return {
    id,
    role: 'thinking',
    content: 'launching another agent',
  };
}

describe('groupParallelAgents', () => {
  it('returns empty array for empty input', () => {
    expect(groupParallelAgents([])).toEqual([]);
  });

  it('does not group a single agent tool_group', () => {
    const msgs = [makeAgentToolGroup('1')];
    const items = groupParallelAgents(msgs);
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe('message');
  });

  it('groups 2+ consecutive agent-only tool_groups', () => {
    const msgs = [
      makeAgentToolGroup('1'),
      makeAgentToolGroup('2'),
      makeAgentToolGroup('3'),
    ];
    const items = groupParallelAgents(msgs);
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe('parallel_agents');
    if (items[0].type === 'parallel_agents') {
      expect(items[0].agents).toHaveLength(3);
      expect(items[0].agents[0].callId).toBe('call-1');
      expect(items[0].agents[2].callId).toBe('call-3');
    }
  });

  it('carries the first launch time onto the grouped parallel-agents row', () => {
    const msgs = [
      makeAgentToolGroup('1', 'Agent', 1000),
      makeAgentToolGroup('2', 'Agent', 2000),
    ];
    const items = groupParallelAgents(msgs);
    expect(items[0].type).toBe('parallel_agents');
    if (items[0].type === 'parallel_agents') {
      expect(items[0].timestamp).toBe(1000);
    }
  });

  it('non-agent message breaks the group', () => {
    const msgs = [
      makeAgentToolGroup('1'),
      makeAgentToolGroup('2'),
      makeAssistantMessage('3'),
      makeAgentToolGroup('4'),
      makeAgentToolGroup('5'),
    ];
    const items = groupParallelAgents(msgs);
    expect(items).toHaveLength(3);
    expect(items[0].type).toBe('parallel_agents');
    expect(items[1].type).toBe('message');
    expect(items[2].type).toBe('parallel_agents');
  });

  it('multi-tool tool_group is not grouped as agent', () => {
    const msgs = [
      makeAgentToolGroup('1'),
      makeMultiToolGroup('2'),
      makeAgentToolGroup('3'),
    ];
    const items = groupParallelAgents(msgs);
    expect(items).toHaveLength(3);
    expect(items.every((i) => i.type === 'message')).toBe(true);
  });

  it('non-agent tool names are not grouped', () => {
    const msgs: Message[] = [
      {
        id: '1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'completed' }],
      },
      {
        id: '2',
        role: 'tool_group',
        tools: [{ callId: 'c2', toolName: 'Write', status: 'completed' }],
      },
    ];
    const items = groupParallelAgents(msgs);
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.type === 'message')).toBe(true);
  });

  it('preserves non-tool_group messages as-is', () => {
    const msgs = [
      makeUserMessage('1'),
      makeAssistantMessage('2'),
      makeUserMessage('3'),
    ];
    const items = groupParallelAgents(msgs);
    expect(items).toHaveLength(3);
    expect(items.every((i) => i.type === 'message')).toBe(true);
  });

  it('groups Task tool calls as sub-agents', () => {
    const msgs: Message[] = [
      {
        id: '1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Task', status: 'in_progress' }],
      },
      {
        id: '2',
        role: 'tool_group',
        tools: [{ callId: 'c2', toolName: 'Task', status: 'completed' }],
      },
    ];
    const items = groupParallelAgents(msgs);
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe('parallel_agents');
  });

  it('mixed agent and user messages produce correct order', () => {
    const msgs = [
      makeUserMessage('u1'),
      makeAgentToolGroup('a1'),
      makeAgentToolGroup('a2'),
      makeAssistantMessage('r1'),
      makeAgentToolGroup('a3'),
    ];
    const items = groupParallelAgents(msgs);
    expect(items).toHaveLength(4);
    expect(items[0].type).toBe('message');
    expect(items[1].type).toBe('parallel_agents');
    expect(items[2].type).toBe('message');
    expect(items[3].type).toBe('message');
  });

  it('groups background agents separated by thought-only launch narration', () => {
    const msgs = [
      makeBackgroundAgentToolGroup('a1'),
      makeThoughtMessage('t1'),
      makeBackgroundAgentToolGroup('a2'),
    ];
    const items = groupParallelAgents(msgs);
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe('parallel_agents');
    if (items[0].type === 'parallel_agents') {
      expect(items[0].agents.map((a) => a.callId)).toEqual([
        'call-a1',
        'call-a2',
      ]);
    }
  });

  it('normalizes matched terminal agent notifications before grouping', () => {
    const items = groupParallelAgents([
      makeBackgroundAgentToolGroup('a1'),
      makeBackgroundAgentToolGroup('a2'),
      makeBackgroundNotification('done-a1', 'call-a1'),
      makeBackgroundNotification('done-a2', 'call-a2'),
    ]);

    expect(items[0]).toMatchObject({
      type: 'parallel_agents',
      agents: [{ status: 'completed' }, { status: 'completed' }],
    });
  });

  it.each([
    ['failed', 'failed', 'background'],
    ['cancelled', 'completed', 'cancelled'],
    ['canceled', 'completed', 'cancelled'],
  ] as const)(
    'normalizes a %s agent notification before grouping',
    (notificationStatus, toolStatus, rawStatus) => {
      const items = groupParallelAgents([
        makeBackgroundAgentToolGroup('a1'),
        makeBackgroundNotification(
          'done-a1',
          'call-a1',
          notificationStatus,
          1_234,
        ),
      ]);

      expect(items[0]).toMatchObject({
        type: 'message',
        message: {
          role: 'tool_group',
          tools: [
            {
              status: toolStatus,
              endTime: 1_234,
              rawOutput: {
                type: 'task_execution',
                taskDescription: 'task a1',
                status: rawStatus,
              },
            },
          ],
        },
      });
    },
  );

  it('does not normalize an explicitly non-terminal agent notification', () => {
    const items = groupParallelAgents([
      makeBackgroundAgentToolGroup('a1'),
      {
        id: 'running-a1',
        role: 'system',
        content: 'Background agent is still running.',
        variant: 'info',
        source: 'background_notification',
        data: {
          kind: 'agent',
          status: 'in_progress',
          toolUseId: 'call-a1',
        },
      },
    ]);

    expect(items[0]).toMatchObject({
      type: 'message',
      message: { role: 'tool_group', tools: [{ status: 'pending' }] },
    });
  });

  it('preserves background thought narration when it is not between launches', () => {
    const msgs = [
      makeBackgroundAgentToolGroup('a1'),
      makeThoughtMessage('t1'),
      makeBackgroundAgentToolGroup('a2'),
      makeThoughtMessage('t2'),
    ];
    const items = groupParallelAgents(msgs);
    expect(items).toHaveLength(2);
    expect(items[0].type).toBe('parallel_agents');
    expect(items[1].type).toBe('message');
    if (items[1].type === 'message') {
      expect(items[1].message.id).toBe('t2');
    }
  });
});

function labelsOf(items: DisplayItem[]): string[] {
  return items.map((item) =>
    item.type === 'message'
      ? item.message.id
      : item.type === 'turn_outputs'
        ? 'turn_outputs'
        : item.type,
  );
}

describe('attachTurnOutputs', () => {
  it('keeps outputs for a transcript that starts before a user turn', () => {
    const message = makeMultiToolGroup('tg1');
    const changes: TurnOutputFileChange[] = [
      {
        path: 'src/app.ts',
        status: 'modified',
        toolCallId: 'call-tg1-a',
        diffs: [{ oldText: 'one\n', newText: 'two\n' }],
      },
    ];

    const items = attachTurnOutputs(
      [{ type: 'message', key: message.id, message }],
      false,
      new Map([[message.id, changes]]),
    );

    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({
      type: 'turn_outputs',
      key: message.id,
      turnId: message.id,
      changes,
    });
  });

  it('keeps outputs for a leading grouped parallel-agent row', () => {
    const items = groupParallelAgents([
      makeAgentToolGroup('x1'),
      makeAgentToolGroup('x2'),
    ]);
    const changes: TurnOutputFileChange[] = [
      {
        path: 'src/app.ts',
        status: 'modified',
        toolCallId: 'call-x1-a',
        diffs: [{ oldText: 'one\n', newText: 'two\n' }],
      },
    ];

    const outputItems = attachTurnOutputs(
      items,
      false,
      new Map([['x1', changes]]),
    );

    expect(outputItems).toHaveLength(2);
    expect(outputItems[0]).toMatchObject({
      type: 'parallel_agents',
      turnId: 'x1',
    });
    expect(outputItems[1]).toMatchObject({
      type: 'turn_outputs',
      key: 'x1',
      turnId: 'x1',
      changes,
    });
  });

  it('keeps the turn outputs above a trailing recap message', () => {
    const message = makeMultiToolGroup('tg1');
    const recap: Extract<Message, { role: 'system' }> = {
      id: 'local-recap-1',
      role: 'system',
      content: '※ Recap: earlier work',
      variant: 'info',
      source: 'recap',
    };
    const changes: TurnOutputFileChange[] = [
      {
        path: 'src/app.ts',
        status: 'modified',
        toolCallId: 'call-tg1-a',
        diffs: [{ oldText: 'one\n', newText: 'two\n' }],
      },
    ];

    const items = attachTurnOutputs(
      [
        { type: 'message', key: message.id, message },
        { type: 'message', key: recap.id, message: recap },
      ],
      false,
      new Map([[message.id, changes]]),
    );

    expect(labelsOf(items)).toEqual(['tg1', 'turn_outputs', 'local-recap-1']);
  });

  it('keeps a turn boundary outputs row above the recap that follows it', () => {
    const first = makeUserMessage('u1');
    const recap: Extract<Message, { role: 'system' }> = {
      id: 'local-recap-1',
      role: 'system',
      content: '※ Recap: earlier work',
      variant: 'info',
      source: 'recap',
    };
    const second = makeUserMessage('u2');
    const changes: TurnOutputFileChange[] = [
      {
        path: 'src/app.ts',
        status: 'modified',
        toolCallId: 'call-u1-a',
        diffs: [{ oldText: 'one\n', newText: 'two\n' }],
      },
    ];

    const items = attachTurnOutputs(
      [
        { type: 'message', key: first.id, message: first },
        { type: 'message', key: recap.id, message: recap },
        { type: 'message', key: second.id, message: second },
      ],
      false,
      new Map([[first.id, changes]]),
    );

    expect(labelsOf(items)).toEqual([
      'u1',
      'turn_outputs',
      'local-recap-1',
      'u2',
    ]);
  });

  it('keeps the turn outputs above a recap that a later status message follows', () => {
    const message = makeMultiToolGroup('tg1');
    const recap: Extract<Message, { role: 'system' }> = {
      id: 'local-recap-1',
      role: 'system',
      content: '※ Recap: earlier work',
      variant: 'info',
      source: 'recap',
    };
    const notice: Extract<Message, { role: 'system' }> = {
      id: 'bg-1',
      role: 'system',
      content: 'Background agent completed.',
      variant: 'info',
      source: 'background_notification',
    };
    const changes: TurnOutputFileChange[] = [
      {
        path: 'src/app.ts',
        status: 'modified',
        toolCallId: 'call-tg1-a',
        diffs: [{ oldText: 'one\n', newText: 'two\n' }],
      },
    ];

    const items = attachTurnOutputs(
      [
        { type: 'message', key: message.id, message },
        { type: 'message', key: recap.id, message: recap },
        { type: 'message', key: notice.id, message: notice },
      ],
      false,
      new Map([[message.id, changes]]),
    );

    expect(labelsOf(items)).toEqual([
      'tg1',
      'turn_outputs',
      'local-recap-1',
      'bg-1',
    ]);
  });

  it('keeps the turn outputs last when no recap trails the turn', () => {
    const message = makeMultiToolGroup('tg1');
    const notice: Extract<Message, { role: 'system' }> = {
      id: 'bg-1',
      role: 'system',
      content: 'Background agent completed.',
      variant: 'info',
      source: 'background_notification',
    };
    const changes: TurnOutputFileChange[] = [
      {
        path: 'src/app.ts',
        status: 'modified',
        toolCallId: 'call-tg1-a',
        diffs: [{ oldText: 'one\n', newText: 'two\n' }],
      },
    ];

    const items = attachTurnOutputs(
      [
        { type: 'message', key: message.id, message },
        { type: 'message', key: notice.id, message: notice },
      ],
      false,
      new Map([[message.id, changes]]),
    );

    expect(labelsOf(items)).toEqual(['tg1', 'bg-1', 'turn_outputs']);
  });
});

describe('pinActiveParallelAgentsToTurnEnd', () => {
  const keys = (items: DisplayItem[]) =>
    items.map((item) => (item.type === 'message' ? item.message.id : item.key));

  it('keeps active parallel agents after later output in their turn', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('update'),
      makeThoughtMessage('thinking'),
    ]);

    expect(keys(pinActiveParallelAgentsToTurnEnd(items))).toEqual([
      'u1',
      'update',
      'thinking',
      'par-a1',
    ]);
  });

  it('pins an active group in a leading partial turn', () => {
    const items = groupParallelAgents([
      makeBackgroundAgentToolGroup('a1'),
      makeBackgroundAgentToolGroup('a2'),
      makeAssistantMessage('update'),
      makeUserMessage('u2'),
    ]);

    expect(keys(pinActiveParallelAgentsToTurnEnd(items))).toEqual([
      'update',
      'par-a1',
      'u2',
    ]);
  });

  it('preserves terminal groups in chronological order and by reference', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'failed'),
      makeAssistantMessage('answer'),
    ]);

    const result = pinActiveParallelAgentsToTurnEnd(items);

    expect(result).toBe(items);
    expect(keys(result)).toEqual(['u1', 'par-a1', 'answer']);
  });

  it('keeps an automatically expanded terminal group pinned until it closes', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('answer'),
    ]);

    expect(
      keys(pinActiveParallelAgentsToTurnEnd(items, new Set(['par-a1']))),
    ).toEqual(['u1', 'answer', 'par-a1']);
  });

  it('pins every active group of a turn to the turn end in encounter order', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1'),
      makeBackgroundAgentToolGroup('a2'),
      makeAssistantMessage('narration'),
      makeBackgroundAgentToolGroup('b1'),
      makeBackgroundAgentToolGroup('b2'),
      makeAssistantMessage('answer'),
    ]);

    expect(keys(pinActiveParallelAgentsToTurnEnd(items))).toEqual([
      'u1',
      'narration',
      'answer',
      'par-a1',
      'par-b1',
    ]);
  });

  it('keeps a terminal group in place while pinning a later active group', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1'),
      makeBackgroundAgentToolGroup('a2'),
      makeAssistantMessage('narration'),
      makeBackgroundAgentToolGroup('b1', 'completed'),
      makeBackgroundAgentToolGroup('b2', 'completed'),
      makeAssistantMessage('answer'),
    ]);

    expect(keys(pinActiveParallelAgentsToTurnEnd(items))).toEqual([
      'u1',
      'narration',
      'par-b1',
      'answer',
      'par-a1',
    ]);
  });

  it('flushes an automatically expanded group before the next turn starts', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('answer'),
      makeUserMessage('u2'),
      makeAssistantMessage('next-answer'),
    ]);

    expect(
      keys(pinActiveParallelAgentsToTurnEnd(items, new Set(['par-a1']))),
    ).toEqual(['u1', 'answer', 'par-a1', 'u2', 'next-answer']);
  });

  it.each([
    ['user', makeUserMessage('u2')],
    ['user shell', makeUserShellMessage('shell')],
  ])(
    'does not move an active group across the next %s turn',
    (_label, next) => {
      const items = groupParallelAgents([
        makeUserMessage('u1'),
        makeBackgroundAgentToolGroup('a1'),
        makeBackgroundAgentToolGroup('a2'),
        makeAssistantMessage('update'),
        next,
        makeAssistantMessage('next-answer'),
      ]);

      expect(keys(pinActiveParallelAgentsToTurnEnd(items))).toEqual([
        'u1',
        'update',
        'par-a1',
        next.id,
        'next-answer',
      ]);
    },
  );

  it('keeps attached turn outputs above the pinned active group', () => {
    const grouped = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1'),
      makeBackgroundAgentToolGroup('a2'),
      makeAssistantMessage('update'),
    ]);
    const changes: TurnOutputFileChange[] = [
      {
        path: 'src/app.ts',
        status: 'modified',
        toolCallId: 'call-a1',
        isArtifact: false,
        diffs: [{ oldText: 'one\n', newText: 'two\n' }],
      },
    ];

    const withOutputs = attachTurnOutputs(
      grouped,
      false,
      new Map([['u1', changes]]),
    );

    expect(keys(pinActiveParallelAgentsToTurnEnd(withOutputs))).toEqual([
      'u1',
      'update',
      'u1',
      'par-a1',
    ]);
  });
});

describe('getTurnTimelineNode', () => {
  const item = (
    message: Message,
  ): Extract<DisplayItem, { type: 'message' }> => ({
    type: 'message',
    key: message.id,
    message,
  });

  it('classifies thinking blocks as thought nodes', () => {
    expect(
      getTurnTimelineNode(item(makeThinkingMessage('think'))),
    ).toMatchObject({
      kind: 'thought',
    });
  });

  it('classifies mid-turn assistant text as commentary nodes', () => {
    expect(
      getTurnTimelineNode(item(makeAssistantMessage('assistant'))),
    ).toMatchObject({
      kind: 'commentary',
    });
  });

  it('does not add a node to the final assistant answer', () => {
    expect(
      getTurnTimelineNode({
        ...item(makeAssistantMessage('assistant')),
        turnCollapse: {
          turnId: 'user',
          collapsed: false,
          hiddenCount: 1,
        },
      }),
    ).toMatchObject({
      kind: 'none',
    });
  });

  it('classifies tool groups and plans', () => {
    expect(
      getTurnTimelineNode(item(makeMultiToolGroup('tools'))),
    ).toMatchObject({
      kind: 'tool',
      label: '2 tool calls',
    });
    expect(getTurnTimelineNode(item(makePlanMessage('plan')))).toMatchObject({
      kind: 'plan',
    });
  });

  it('classifies grouped parallel agents', () => {
    const [agents] = groupParallelAgents([
      makeAgentToolGroup('a1', 'Agent', 1000),
      makeAgentToolGroup('a2', 'Agent', 2000),
    ]);
    expect(getTurnTimelineNode(agents)).toMatchObject({
      kind: 'agents',
      timestamp: 1000,
    });
  });

  it('classifies mid-turn status and ignores plain user rows', () => {
    expect(
      getTurnTimelineNode(
        item({
          id: 'status',
          role: 'system',
          content: 'inserted',
          variant: 'info',
          source: 'mid_turn_message_injected',
        }),
      ),
    ).toMatchObject({ kind: 'status' });
    expect(getTurnTimelineNode(item(makeUserMessage('user')))).toMatchObject({
      kind: 'none',
    });
  });
});

describe('getSessionTimelineSignature', () => {
  it('keeps streaming text updates from invalidating the timeline cache', () => {
    const before = getSessionTimelineSignature([
      makeUserMessage('u1'),
      {
        id: 'a1',
        role: 'assistant',
        content: 'partial',
        isStreaming: true,
      },
    ]);
    const during = getSessionTimelineSignature([
      makeUserMessage('u1'),
      {
        id: 'a1',
        role: 'assistant',
        content: 'partial with more tokens',
        isStreaming: true,
      },
    ]);
    const complete = getSessionTimelineSignature([
      makeUserMessage('u1'),
      {
        id: 'a1',
        role: 'assistant',
        content: 'partial with more tokens',
        isStreaming: false,
      },
    ]);

    expect(during).toBe(before);
    expect(complete).not.toBe(before);
  });
});

describe('getSessionTimelineEntries', () => {
  it('returns no entries for an empty transcript', () => {
    expect(getSessionTimelineEntries([])).toEqual([]);
  });

  it('builds one entry per user turn', () => {
    expect(
      getSessionTimelineEntries([
        makeUserMessage('u1'),
        makeThinkingMessage('think'),
        makeMultiToolGroup('tools'),
        makePlanMessage('plan'),
        makeAssistantMessage('a1'),
        makeUserMessage('u2'),
        makeAssistantMessage('a2'),
      ]),
    ).toEqual([
      {
        id: 'u1',
        label: 'hello',
        detail: 'response',
        timestamp: undefined,
        nodeKinds: ['thought', 'tool', 'plan'],
      },
      {
        id: 'u2',
        label: 'hello',
        detail: 'response',
        timestamp: undefined,
        nodeKinds: [],
      },
    ]);
  });

  it('prefers the visible final answer over hidden turn steps', () => {
    expect(
      getSessionTimelineEntries([
        makeUserMessage('u1'),
        makeAssistantMessage('mid'),
        makeThinkingMessage('think'),
        makeAssistantMessage('final'),
      ]),
    ).toEqual([
      {
        id: 'u1',
        label: 'hello',
        detail: 'response',
        timestamp: undefined,
        nodeKinds: ['commentary', 'thought'],
      },
    ]);
  });

  it('does not prefer assistant text before later tool work as the final detail', () => {
    const [entry] = getSessionTimelineEntries([
      makeUserMessage('u1'),
      { ...makeAssistantMessage('mid'), content: "I'll check" },
      makeAgentToolGroup('tool', 'Read'),
    ]);

    expect(entry?.detail).toBe("I'll check · 1 tool call");
  });

  it('uses the final answer detail without exposing thinking content', () => {
    const [entry] = getSessionTimelineEntries([
      makeUserMessage('u1'),
      makeThinkingMessage('think', 'private reasoning details'),
      makeAssistantMessage('final'),
    ]);

    expect(entry?.detail).toBe('response');
    expect(entry?.detail).not.toContain('private');
  });

  it('falls back to a thinking summary when there is no final answer', () => {
    const [entry] = getSessionTimelineEntries([
      makeUserMessage('u1'),
      makeThinkingMessage('think', 'private reasoning details'),
    ]);

    expect(entry?.detail).toBe('thinking');
    expect(entry?.detail).not.toContain('private');
  });

  it('keeps streaming assistant content in the active turn detail', () => {
    expect(
      getSessionTimelineEntries([
        makeUserMessage('u1'),
        {
          ...makeAssistantMessage('stream'),
          content: 'draft',
          isStreaming: true,
        },
      ]),
    ).toEqual([
      {
        id: 'u1',
        label: 'hello',
        detail: 'draft',
        timestamp: undefined,
        nodeKinds: ['commentary'],
      },
    ]);
  });

  it('summarizes grouped parallel agents in the turn detail', () => {
    expect(
      getSessionTimelineEntries([
        makeUserMessage('u1'),
        makeAgentToolGroup('agent-1'),
        makeAgentToolGroup('agent-2'),
        makeAssistantMessage('final'),
      ]),
    ).toEqual([
      {
        id: 'u1',
        label: 'hello',
        detail: 'response',
        timestamp: undefined,
        nodeKinds: ['agents'],
      },
    ]);
  });

  it('handles empty assistant content and user shell turns', () => {
    const entries = getSessionTimelineEntries([
      makeUserShellMessage('shell'),
      { id: 'empty', role: 'assistant' } as Message,
      makeMultiToolGroup('tools'),
    ]);
    expect(entries).toEqual([
      {
        id: 'shell',
        label: 'npm test',
        detail: '2 tool calls',
        timestamp: undefined,
        nodeKinds: ['tool'],
      },
    ]);
  });

  it('preserves shell glob syntax in timeline labels', () => {
    const [entry] = getSessionTimelineEntries([
      {
        ...makeUserShellMessage('shell'),
        command: 'find packages/*/src/*.ts',
      },
    ]);

    expect(entry?.label).toBe('find packages/*/src/*.ts');
  });

  it('keeps a single prompt turn as no activity', () => {
    expect(getSessionTimelineEntries([makeUserMessage('u1')])).toEqual([
      {
        id: 'u1',
        label: 'hello',
        detail: 'No activity',
        timestamp: undefined,
        nodeKinds: [],
      },
    ]);
  });

  it('truncates timeline text without splitting emoji', () => {
    const [entry] = getSessionTimelineEntries([
      { ...makeUserMessage('u1'), content: '😀'.repeat(40) },
    ]);
    expect(entry?.label.endsWith('…')).toBe(true);
    expect(/[\uD800-\uDFFF]/u.test(entry?.label ?? '')).toBe(false);
  });

  it('cleans markdown markers from timeline details', () => {
    const [entry] = getSessionTimelineEntries([
      {
        ...makeUserMessage('u1'),
        content: '介绍下 `agent-reproduce-align`',
      },
      {
        ...makeAssistantMessage('a1'),
        content:
          '**agent-reproduce-align** – 对齐测试技能\n\n**用途：** 在 [Qwen Code](https://example.com) 中运行参考代码，中文*强调*·*范围*—*引用*「_下划线_，保留 snake_case。',
      },
    ]);

    expect(entry?.label).toBe('介绍下 `agent-reproduce-align`');
    expect(entry?.detail).toBe(
      'agent-reproduce-align – 对齐测试技能 用途： 在 Qwen Code 中运行参考代码，中文强调·范围—引用「下划线，保留 snake_case。',
    );
  });

  it('cleans preview markdown without rewriting code text', () => {
    const [entry] = getSessionTimelineEntries([
      makeUserMessage('u1'),
      {
        ...makeAssistantMessage('a1'),
        content:
          '# Title\n> quoted\n- item\n~~gone~~\n![alt text](url)\n`*literal*`\n```ts\n**code**\n```',
      },
    ]);

    expect(entry?.detail).toBe(
      'Title quoted item gone alt text *literal* **code**',
    );
  });

  it('falls back when the final answer cleans to an empty detail', () => {
    const [entry] = getSessionTimelineEntries([
      makeUserMessage('u1'),
      { ...makeAssistantMessage('a1'), content: '![](url)' },
    ]);

    expect(entry?.detail).toBe('assistant update');
    expect(entry?.nodeKinds).toEqual(['commentary']);
  });
});

describe('getSessionTimelineRangeForIndexes', () => {
  it('maps visible rows to a timeline range and current turn', () => {
    const messages = [
      makeUserMessage('u1'),
      makeMultiToolGroup('tools'),
      makeAssistantMessage('a1'),
      makeUserMessage('u2'),
      makeThinkingMessage('think'),
      makeAssistantMessage('a2'),
      makeUserMessage('u3'),
      makeAssistantMessage('a3'),
    ];
    const entries = getSessionTimelineEntries(messages);
    const entryIndexById = new Map(
      entries.map((entry, index) => [entry.id, index]),
    );
    const visibleItems = groupParallelAgents(messages);
    const turnIdByDisplayIndex = getTurnIdByDisplayIndex(visibleItems);

    expect(
      getSessionTimelineRangeForIndexes(
        visibleItems,
        [1, 2, 3, 4],
        entryIndexById,
        3,
        turnIdByDisplayIndex,
      ),
    ).toEqual({
      startIndex: 0,
      endIndex: 1,
      currentIndex: 1,
    });
  });

  it('returns null when visible rows do not belong to a turn', () => {
    const entryIndexById = new Map<string, number>([['u1', 0]]);
    expect(
      getSessionTimelineRangeForIndexes([], [0], entryIndexById, 0),
    ).toBeNull();
  });

  it('ignores out-of-bounds rows when mapping the visible range', () => {
    const messages = [makeUserMessage('u1'), makeAssistantMessage('a1')];
    const entries = getSessionTimelineEntries(messages);
    const entryIndexById = new Map(
      entries.map((entry, index) => [entry.id, index]),
    );
    const visibleItems = groupParallelAgents(messages);

    expect(
      getSessionTimelineRangeForIndexes(
        visibleItems,
        [-1, 0, 99],
        entryIndexById,
        99,
      ),
    ).toEqual({
      startIndex: 0,
      endIndex: 0,
      currentIndex: 0,
    });
  });
});

describe('getDisplayItemVirtualKey', () => {
  it('keeps message and grouped rows in separate key namespaces', () => {
    expect(
      getDisplayItemVirtualKey({
        type: 'message',
        key: 'header',
        message: makeUserMessage('header'),
      }),
    ).toBe('msg:header');
    expect(
      getDisplayItemVirtualKey({
        type: 'parallel_agents',
        key: 'header',
        turnId: 'header',
        agents: [makeAgentToolGroup('a').tools[0]],
      }),
    ).toBe('group:header');
  });

  it('keys live turn rows by their start time', () => {
    expect(
      getDisplayItemVirtualKey({
        type: 'turn_collapse',
        key: 'u1',
        turnCollapse: {
          turnId: 'u1',
          collapsed: false,
          hiddenCount: 0,
          liveStartedAt: 1_000,
        },
      }),
    ).toBe('tc:u1:1000');
    expect(
      getDisplayItemVirtualKey({
        type: 'turn_collapse',
        key: 'u1',
        turnCollapse: {
          turnId: 'u1',
          collapsed: true,
          hiddenCount: 1,
        },
      }),
    ).toBe('tc:u1');
  });
});

describe('shouldUseVirtualScroll', () => {
  it('enables virtual scrolling only above the default threshold', () => {
    expect(shouldUseVirtualScroll(VIRTUAL_SCROLL_THRESHOLD - 1)).toBe(false);
    expect(shouldUseVirtualScroll(VIRTUAL_SCROLL_THRESHOLD)).toBe(false);
    expect(shouldUseVirtualScroll(VIRTUAL_SCROLL_THRESHOLD + 1)).toBe(true);
  });

  it('accepts a custom threshold', () => {
    expect(shouldUseVirtualScroll(50, 50)).toBe(false);
    expect(shouldUseVirtualScroll(51, 50)).toBe(true);
  });
});

describe('shouldAdjustVirtualScrollPosition', () => {
  it('adjusts only for rows fully above the viewport', () => {
    expect(shouldAdjustVirtualScrollPosition(900, 1_000)).toBe(true);
    expect(shouldAdjustVirtualScrollPosition(1_100, 1_000)).toBe(false);
  });
});

describe('findDisplayItemIndex', () => {
  it('finds a row by message id', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeUserMessage('u2'),
    ]);
    expect(findDisplayItemIndex(items, 'g1')).toBe(1);
    expect(findDisplayItemIndex(items, 'missing')).toBe(-1);
  });

  it('falls back to the call id when the message id was merged away', () => {
    // Simulates compact mode, where consecutive tool groups collapse into
    // the first group's message id.
    const merged: Message = {
      id: 'g1',
      role: 'tool_group',
      tools: [
        { callId: 'call-a', toolName: 'Read', status: 'completed' },
        { callId: 'call-b', toolName: 'TodoWrite', status: 'completed' },
      ],
    };
    const items = groupParallelAgents([makeUserMessage('u1'), merged]);
    expect(findDisplayItemIndex(items, 'g2', 'call-b')).toBe(1);
    expect(findDisplayItemIndex(items, 'g2', 'call-x')).toBe(-1);
  });

  it('finds tool calls grouped into a parallel agents row', () => {
    const items = groupParallelAgents([
      makeAgentToolGroup('a1'),
      makeAgentToolGroup('a2'),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe('parallel_agents');
    expect(findDisplayItemIndex(items, 'a2', 'call-a2')).toBe(0);
  });

  it('skips turn_collapse rows when searching by message id', () => {
    const items: DisplayItem[] = [
      { type: 'message', key: 'msg-u1', message: makeUserMessage('u1') },
      {
        type: 'turn_collapse',
        key: 'tc-u1',
        turnCollapse: {
          turnId: 'u1',
          collapsed: true,
          hiddenCount: 1,
        },
      },
      { type: 'message', key: 'msg-a1', message: makeAssistantMessage('a1') },
    ];
    expect(findDisplayItemIndex(items, 'u1')).toBe(0);
    expect(findDisplayItemIndex(items, 'a1')).toBe(2);
    expect(findDisplayItemIndex(items, 'missing')).toBe(-1);
  });
});

function collapseItems(
  items: DisplayItem[],
  opts: Partial<{
    overrides: Map<string, boolean>;
    isResponding: boolean;
    pendingApprovalCallId: string | null;
    backgroundSummaryGraceActive: boolean;
    waitForUnmatchedAgentCompletions: boolean;
    terminalBackgroundShellTaskIds: ReadonlySet<string>;
    automaticallyExpandedAgentKeys: ReadonlySet<string>;
    paginatedExpanded: ReadonlySet<string>;
    enabled: boolean;
  }> = {},
): DisplayItem[] {
  return applyTurnCollapse(items, {
    overrides: opts.overrides ?? new Map(),
    isResponding: opts.isResponding ?? false,
    pendingApprovalCallId: opts.pendingApprovalCallId ?? null,
    backgroundSummaryGraceActive: opts.backgroundSummaryGraceActive ?? true,
    waitForUnmatchedAgentCompletions:
      opts.waitForUnmatchedAgentCompletions ?? true,
    terminalBackgroundShellTaskIds: opts.terminalBackgroundShellTaskIds,
    automaticallyExpandedAgentKeys: opts.automaticallyExpandedAgentKeys,
    paginatedExpanded: opts.paginatedExpanded,
    enabled: opts.enabled ?? true,
  });
}

function rowIds(items: DisplayItem[]): string[] {
  return items.map((item) =>
    item.type === 'message' ? item.message.id : item.key,
  );
}

describe('applyTurnCollapse', () => {
  it('returns the same array reference when disabled', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    expect(collapseItems(items, { enabled: false })).toBe(items);
  });

  it('returns the same array reference when there are no turns', () => {
    const items = groupParallelAgents([
      makeAssistantMessage('a1'),
      makeMultiToolGroup('g1'),
    ]);
    expect(collapseItems(items)).toBe(items);
  });

  it('collapses a completed turn to prompt + final answer and tags the head', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
    expect(collapseOf(out, 0)).toEqual({
      turnId: 'u1',
      collapsed: true,
      hiddenCount: 1,
      toolCallCount: 2,
    });
    expect(collapseOf(out, 1)).toBeUndefined();
  });

  it('keeps both segments of a final answer split by a completion and a Mod log', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
      {
        id: 'completion',
        role: 'system',
        variant: 'info',
        source: 'background_task_completed',
        content: 'Background task completed',
      },
      {
        id: 'mod-log',
        role: 'system',
        variant: 'info',
        source: 'mod_log',
        content: '[Mod diagnostics] message',
      },
      makeAssistantMessage('a2'),
    ]);

    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1', 'mod-log', 'a2']);
    expect(collapseOf(out, 0)?.collapsed).toBe(true);
  });

  it('folds vision bridge notices and restores them when expanded', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      {
        id: 'vision-notice',
        role: 'system',
        content: 'Vision bridge cancelled.',
        variant: 'info',
        source: 'vision_bridge_notice',
      },
      makeAssistantMessage('a1'),
    ]);

    const collapsed = collapseItems(items);
    expect(rowIds(collapsed)).toEqual(['u1', 'tc-u1', 'a1']);
    expect(collapseOf(collapsed, 0)).toMatchObject({
      collapsed: true,
      hiddenCount: 1,
    });

    const expanded = collapseItems(items, {
      overrides: new Map([['u1', true]]),
    });
    expect(rowIds(expanded)).toEqual(['u1', 'tc-u1', 'vision-notice', 'a1']);
    expect(collapseOf(expanded, 0)).toMatchObject({
      collapsed: false,
      hiddenCount: 1,
    });
  });

  it('keeps a turn expanded when its tail was shown before pagination completed its head', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
      makeUserMessage('u2'),
      makeMultiToolGroup('g2'),
      makeAssistantMessage('a2'),
    ]);
    const out = collapseItems(items, {
      paginatedExpanded: new Set(['u1']),
    });
    // The pagination-completed turn stays open (its steps are visible); the
    // following complete turn still collapses as usual.
    expect(rowIds(out)).toEqual([
      'u1',
      'tc-u1',
      'g1',
      'a1',
      'u2',
      'tc-u2',
      'a2',
    ]);
    expect(collapseOf(out, 0)).toMatchObject({
      collapsed: false,
      hiddenCount: 1,
    });
    expect(collapseOf(out, 4)).toMatchObject({ collapsed: true });
  });

  it('lets an explicit user toggle override the pagination keep-open', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items, {
      paginatedExpanded: new Set(['u1']),
      overrides: new Map([['u1', false]]),
    });
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
    expect(collapseOf(out, 0)).toMatchObject({ collapsed: true });
  });

  it('keeps every row but still tags the head when the turn is expanded', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items, {
      overrides: new Map([['u1', true]]),
    });
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'g1', 'a1']);
    expect(collapseOf(out, 0)).toEqual({
      turnId: 'u1',
      collapsed: false,
      hiddenCount: 1,
      toolCallCount: 2,
    });
  });

  it('keeps a completed turn with an MCP App expanded by default', () => {
    const appToolGroup: Extract<Message, { role: 'tool_group' }> = {
      id: 'g1',
      role: 'tool_group',
      tools: [
        {
          callId: 'call-app',
          toolName: 'mcp__demo__dashboard',
          status: 'completed',
          rawOutput: {
            type: 'mcp_app',
            serverName: 'demo',
            resourceUri: 'ui://demo/dashboard',
            html: '<main>Dashboard</main>',
            toolResult: { content: [] },
            toolArguments: {},
            fallbackText: 'Dashboard ready',
          },
        },
      ],
    };
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      appToolGroup,
      makeAssistantMessage('a1'),
    ]);

    const out = collapseItems(items);

    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'g1', 'a1']);
    expect(collapseOf(out, 0)?.collapsed).toBe(false);
  });

  it('keeps narration followed by a tool visible when expanded', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      {
        id: 'a0',
        role: 'assistant',
        content: 'I will inspect the project.',
      },
      makeMultiToolGroup('g1'),
    ]);
    const out = collapseItems(items, {
      isResponding: true,
      overrides: new Map([['u1', true]]),
    });
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a0', 'g1']);
  });

  it('tags but keeps the active turn expanded while responding', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items, { isResponding: true });
    // Every row stays visible; the head carries the seam but is not collapsed.
    // The streamed answer is provisional (not a step), so only the tool group
    // counts — a step-less reply stays step-less rather than flashing "1 step".
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'g1', 'a1']);
    expect(collapseOf(out, 0)?.collapsed).toBe(false);
    expect(collapseOf(out, 0)?.hiddenCount).toBe(1);
  });

  it('collapses a completed user shell turn', () => {
    const items = groupParallelAgents([
      makeUserShellMessage('shell'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['shell', 'tc-shell', 'a1']);
    expect(collapseOf(out, 'shell')).toEqual({
      turnId: 'shell',
      collapsed: true,
      hiddenCount: 1,
      toolCallCount: 2,
    });
  });

  it('collapsing the active turn folds to prompt + seam (no stranded line)', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      // An intermediate status line, not a final answer — the turn is still live.
      { id: 'a1', role: 'assistant', content: 'Deterministic analysis clean…' },
    ]);
    const out = collapseItems(items, {
      isResponding: true,
      overrides: new Map([['u1', false]]),
    });
    // No final answer yet, so the fold drops the intermediate text too — only
    // the prompt row plus its standalone seam survive.
    expect(rowIds(out)).toEqual(['u1', 'tc-u1']);
    expect(collapseOf(out, 0)?.collapsed).toBe(true);
  });

  it('unmounts collapsed content', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items, {
      overrides: new Map([['u1', false]]),
    });

    expect(collapseOf(out, 0)?.collapsed).toBe(true);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
  });

  it('keeps a step-less reply step-less while it streams', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: '你好', timestamp: 1_000 },
      {
        id: 'a1',
        role: 'assistant',
        content: '你好！',
        timestamp: 1_500,
        usage: { inputTokens: 100, outputTokens: 20 },
      },
    ]);
    const head = collapseOf(collapseItems(items, { isResponding: true }), 0);
    // The streamed answer is provisional, not a step → nothing to fold, so no
    // chevron flashes in then out when the turn completes.
    expect(head?.hiddenCount).toBe(0);
  });

  it('marks the active turn live with its prompt timestamp', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'g1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'in_progress' }],
        timestamp: 2_000,
      },
    ]);
    const head = collapseOf(collapseItems(items, { isResponding: true }), 0);
    expect(head?.liveStartedAt).toBe(1_000);
  });

  it('marks a prompt-only active turn live with its prompt timestamp', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
    ]);
    const head = collapseOf(collapseItems(items, { isResponding: true }), 0);
    expect(head).toMatchObject({
      collapsed: false,
      hiddenCount: 0,
      liveStartedAt: 1_000,
    });
  });

  it('marks a prompt-only active turn live without a prompt timestamp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const items = groupParallelAgents([
        { id: 'u1', role: 'user', content: 'hi' },
      ]);
      const head = collapseOf(collapseItems(items, { isResponding: true }), 0);
      expect(head).toMatchObject({
        collapsed: false,
        hiddenCount: 0,
        liveStartedAt: 10_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not mark a completed turn live', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'g1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'completed' }],
        timestamp: 2_000,
      },
      { id: 'a1', role: 'assistant', content: 'done', timestamp: 3_000 },
    ]);
    expect(collapseOf(collapseItems(items), 0)?.liveStartedAt).toBeUndefined();
  });

  it('collapses earlier turns but leaves the active last turn expanded', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
      makeUserMessage('u2'),
      makeMultiToolGroup('g2'),
    ]);
    const out = collapseItems(items, { isResponding: true });
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1', 'u2', 'tc-u2', 'g2']);
    expect(collapseOf(out, 0)?.collapsed).toBe(true);
    expect(collapseOf(out, 'u2')?.collapsed).toBe(false);
  });

  it('shows live metrics on the active turn without collapsing it', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'g1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'in_progress' }],
        timestamp: 3_000,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'working',
        timestamp: 3_500,
        usage: { inputTokens: 120, outputTokens: 30 },
      },
    ]);
    const out = collapseItems(items, { isResponding: true });
    // Active turn stays fully expanded, yet the seam carries live metrics.
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'g1', 'a1']);
    const head = collapseOf(out, 0);
    expect(head?.collapsed).toBe(false);
    expect(head?.elapsedMs).toBe(2_500);
    expect(head?.inputTokens).toBe(120);
    expect(head?.outputTokens).toBe(30);
  });

  it('does not tag a turn with no intermediate steps', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'a1']);
    expect(collapseOf(out, 0)).toBeUndefined();
  });

  it('keeps a turn with no final answer expanded by default', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeMultiToolGroup('g2'),
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'g1', 'g2']);
    expect(collapseOf(out, 0)).toEqual({
      turnId: 'u1',
      collapsed: false,
      hiddenCount: 2,
      toolCallCount: 4,
    });
  });

  it('keeps a completed main turn expanded while a background agent is pending', () => {
    const firstAgent = makeBackgroundAgentToolGroup('a1');
    const secondAgent = makeBackgroundAgentToolGroup('a2');
    if (firstAgent.role !== 'tool_group' || secondAgent.role !== 'tool_group') {
      throw new Error('Expected background agent tool groups');
    }
    firstAgent.tools[0] = {
      ...firstAgent.tools[0],
      status: 'completed',
    };

    const items = groupParallelAgents([
      makeUserMessage('u1'),
      firstAgent,
      secondAgent,
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);

    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'par-a1', 'a1']);
    expect(collapseOf(out, 'u1')?.collapsed).toBe(false);
  });

  it('keeps a completed main turn expanded while one background agent is pending', () => {
    const agent = makeBackgroundAgentToolGroup('a1');
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      agent,
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);

    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1', 'a1']);
    expect(collapseOf(out, 'u1')?.collapsed).toBe(false);
  });

  it('collapses a completed main turn once its only background agent finishes', () => {
    const agent = makeBackgroundAgentToolGroup('a1');
    if (agent.role !== 'tool_group') {
      throw new Error('Expected a background agent tool group');
    }
    agent.tools[0] = { ...agent.tools[0], status: 'completed' };

    const items = groupParallelAgents([
      makeUserMessage('u1'),
      agent,
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);

    expect(collapseOf(out, 'u1')?.collapsed).toBe(true);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
  });

  it('does not await a background launch core rejected before it started', () => {
    const user = { ...makeUserMessage('u1'), timestamp: 1_000 };
    const rejected = makeBackgroundAgentToolGroup('a2', 'failed');
    if (rejected.role !== 'tool_group') {
      throw new Error('Expected a background agent tool group');
    }
    // A rejected launch has no runtime output and never registered a
    // background task, so no completion notification can ever match it.
    delete rejected.tools[0].rawOutput;
    const notified = [
      user,
      makeBackgroundAgentToolGroup('a1', 'completed'),
      rejected,
      makeBackgroundNotification('notification-a1', 'call-a1'),
    ];
    const summarized = [...notified, makeAssistantMessage('summary')];

    const collapseState = (messages: Message[]) =>
      collapseOf(collapseItems(groupParallelAgents(messages)), 'u1');

    expect(collapseState(notified)?.collapsed).toBe(false);
    expect(collapseState(summarized)?.collapsed).toBe(true);
    expect(collapseState(summarized)?.liveStartedAt).toBeUndefined();
  });

  it('keeps a terminal agent group open during automatic expansion cleanup', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('answer'),
    ]);

    const out = collapseItems(items, {
      automaticallyExpandedAgentKeys: new Set(['par-a1']),
    });

    expect(collapseOf(out, 'u1')?.collapsed).toBe(false);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'par-a1', 'answer']);
  });

  it('keeps the turn open while a completed background agent awaits its summary', () => {
    const user = { ...makeUserMessage('u1'), timestamp: 1_000 };
    const activeMessages = [
      user,
      makeBackgroundAgentToolGroup('a1'),
      makeBackgroundAgentToolGroup('a2'),
    ];
    const completedMessages = [
      user,
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeBackgroundNotification('notification-a1', 'call-a1'),
      makeBackgroundNotification('notification-a2', 'call-a2'),
    ];
    const summarizedMessages = [
      ...completedMessages,
      makeAssistantMessage('summary'),
    ];

    const collapseState = (messages: Message[], isResponding: boolean) =>
      collapseOf(
        collapseItems(groupParallelAgents(messages), { isResponding }),
        'u1',
      );

    const active = collapseState(activeMessages, true);
    const awaitingSummary = collapseState(completedMessages, false);
    const receivingSummary = collapseState(summarizedMessages, true);
    const finished = collapseState(summarizedMessages, false);

    expect([
      active?.collapsed,
      awaitingSummary?.collapsed,
      receivingSummary?.collapsed,
      finished?.collapsed,
    ]).toEqual([false, false, false, true]);
    expect(awaitingSummary?.liveStartedAt).toBe(1_000);
  });

  it('stays open between staggered background agent completions', () => {
    const user = { ...makeUserMessage('u1'), timestamp: 1_000 };
    const launched = [
      user,
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('launched'),
    ];
    const waitingForSecond = [
      ...launched,
      makeBackgroundNotification('notification-a1', 'call-a1'),
      makeAssistantMessage('still-waiting'),
    ];
    const awaitingSummary = [
      ...waitingForSecond,
      makeBackgroundNotification('notification-a2', 'call-a2'),
    ];
    const summarized = [...awaitingSummary, makeAssistantMessage('summary')];

    const collapseState = (messages: Message[]) =>
      collapseOf(collapseItems(groupParallelAgents(messages)), 'u1');

    expect([
      collapseState(waitingForSecond)?.collapsed,
      collapseState(awaitingSummary)?.collapsed,
      collapseState(summarized)?.collapsed,
    ]).toEqual([false, false, true]);
  });

  it('stays open between staggered completions without tool-use metadata', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('launched'),
      makeBackgroundNotification('notification-a1'),
      makeAssistantMessage('still-waiting'),
    ]);

    expect(collapseOf(collapseItems(items), 'u1')?.collapsed).toBe(false);
  });

  it('counts a metadata-less completion before later waiting narration', () => {
    const notification = makeBackgroundNotification('notification-a1');
    delete notification.data;
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('launched'),
      notification,
      makeAssistantMessage('still-waiting'),
    ]);

    expect(collapseOf(collapseItems(items), 'u1')?.collapsed).toBe(false);
  });

  it('does not count an explicitly non-agent background notification', () => {
    const notification = makeBackgroundNotification('notification-monitor');
    notification.data = { kind: 'monitor', status: 'completed' };
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('launched'),
      notification,
      makeAssistantMessage('monitor-finished'),
    ]);

    expect(collapseOf(collapseItems(items), 'u1')?.collapsed).toBe(true);
  });

  it('does not consume an agent completion for a metadata-less monitor', () => {
    const monitorNotification = makeBackgroundNotification(
      'notification-monitor',
    );
    monitorNotification.content = 'Monitor completed.';
    delete monitorNotification.data;
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('launched'),
      makeBackgroundNotification('notification-a1', 'call-a1'),
      monitorNotification,
      makeAssistantMessage('monitor-finished'),
    ]);

    expect(collapseOf(collapseItems(items), 'u1')?.collapsed).toBe(false);
  });

  it('reconciles an anonymous completion before a known completion', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('launched'),
      makeBackgroundNotification('notification-a2'),
      makeAssistantMessage('still-waiting'),
      makeBackgroundNotification('notification-a1', 'call-a1'),
      makeAssistantMessage('summary'),
    ]);

    expect(collapseOf(collapseItems(items), 'u1')?.collapsed).toBe(true);
  });

  it('does not consume a later-launched agent for an earlier anonymous completion', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeAssistantMessage('launched'),
      makeBackgroundNotification('notification-anonymous'),
      makeAssistantMessage('launching-another'),
      makeBackgroundAgentToolGroup('b1', 'completed'),
      makeBackgroundNotification('notification-a1', 'call-a1'),
      makeAssistantMessage('summary'),
    ]);

    expect(collapseOf(collapseItems(items), 'u1')?.collapsed).toBe(false);
  });

  it('counts background agents launched after an earlier notification', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundNotification('notification-a1'),
      makeAssistantMessage('launching-another'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('still-waiting'),
    ]);

    expect(collapseOf(collapseItems(items), 'u1')?.collapsed).toBe(false);
  });

  it('correlates an older batch notification after a newer batch launches', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('old-a1', 'completed'),
      makeBackgroundAgentToolGroup('old-a2', 'completed'),
      makeAssistantMessage('old-launched'),
      makeUserMessage('u2'),
      makeBackgroundAgentToolGroup('new-a1', 'completed'),
      makeBackgroundNotification('notification-new', 'call-new-a1'),
      makeAssistantMessage('new-completed'),
      makeBackgroundNotification('notification-old', 'call-old-a1'),
      makeAssistantMessage('still-waiting-for-old-a2'),
    ]);

    expect(collapseOf(collapseItems(items), 'u2')?.collapsed).toBe(false);
  });

  it('does not pin the final turn open for a lost agent from an older turn', () => {
    const monitorNotification = makeBackgroundNotification(
      'notification-monitor',
    );
    monitorNotification.data = { kind: 'monitor', status: 'completed' };
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('launched'),
      makeBackgroundNotification('notification-a1', 'call-a1'),
      makeAssistantMessage('summarized'),
      makeUserMessage('u2'),
      monitorNotification,
      makeAssistantMessage('final-answer'),
    ]);

    // a2's notification never arrives, but the non-agent notification in the
    // answered final turn must not sweep in the older turn's launches.
    expect(collapseOf(collapseItems(items), 'u2')?.collapsed).toBe(true);
    expect(collapseOf(collapseItems(items), 'u1')?.collapsed).toBe(true);
  });

  it('lets a newer background notification supersede an earlier cancellation', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      {
        id: 'cancelled',
        role: 'system',
        content: 'cancelled',
        variant: 'info',
        source: 'prompt_cancelled',
      },
      makeBackgroundNotification('notification-a1', 'call-a1'),
      makeAssistantMessage('still-waiting'),
    ]);

    expect(collapseOf(collapseItems(items), 'u1')?.collapsed).toBe(false);
  });

  it('releases the pending background summary when the next user turn starts', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeBackgroundNotification('notification'),
      makeUserMessage('u2'),
    ]);

    const out = collapseItems(items, { isResponding: true });

    expect(collapseOf(out, 'u1')?.collapsed).toBe(true);
  });

  it('keeps the current turn open when an earlier turn background agent finishes', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('first-summary'),
      { ...makeUserMessage('u2'), timestamp: 2_000 },
      makeThinkingMessage('waiting'),
      makeBackgroundNotification('notification', 'call-a1'),
      makeAssistantMessage('still-waiting'),
    ]);

    const out = collapseItems(items);
    const currentTurn = collapseOf(out, 'u2');

    expect(currentTurn?.collapsed).toBe(false);
    expect(currentTurn?.liveStartedAt).toBe(2_000);
  });

  it('keeps a replayed turn open when its background notification has no metadata', () => {
    const notification = makeBackgroundNotification('notification');
    delete notification.data;
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeAssistantMessage('first-summary'),
      { ...makeUserMessage('u2'), timestamp: 2_000 },
      makeThinkingMessage('waiting'),
      notification,
    ]);

    const out = collapseItems(items);
    const currentTurn = collapseOf(out, 'u2');

    expect(currentTurn?.collapsed).toBe(false);
    expect(currentTurn?.liveStartedAt).toBe(2_000);
  });

  it('collapses the latest turn once the unmatched-completion grace expires', () => {
    const items = groupParallelAgents([
      { ...makeUserMessage('u1'), timestamp: 1_000 },
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundAgentToolGroup('a2', 'completed'),
      makeAssistantMessage('launched'),
      makeBackgroundNotification('notification-a1', 'call-a1'),
    ]);

    // While the grace window is active the unmatched sibling keeps the turn
    // open.
    const held = collapseOf(collapseItems(items), 'u1');
    expect(held?.collapsed).toBe(false);
    expect(held?.liveStartedAt).toBe(1_000);

    // Once the grace expires the turn collapses even though the final
    // narration precedes the notification.
    const released = collapseOf(
      collapseItems(items, { waitForUnmatchedAgentCompletions: false }),
      'u1',
    );
    expect(released?.collapsed).toBe(true);
    expect(released?.liveStartedAt).toBeUndefined();
  });

  it('releases a background summary wait when its grace period expires', () => {
    const items = groupParallelAgents([
      { ...makeUserMessage('u1'), timestamp: 1_000 },
      makeBackgroundAgentToolGroup('a1', 'completed'),
      makeBackgroundNotification('notification'),
    ]);

    const out = collapseItems(items, {
      backgroundSummaryGraceActive: false,
    });
    const turn = collapseOf(out, 'u1');

    expect(turn?.collapsed).toBe(true);
    expect(turn?.liveStartedAt).toBeUndefined();
  });

  it.each([
    ['turn_error', false],
    ['prompt_cancelled', true],
  ] as const)(
    'releases the pending background summary on %s',
    (source, collapsed) => {
      const items = groupParallelAgents([
        { ...makeUserMessage('u1'), timestamp: 1_000 },
        makeBackgroundAgentToolGroup('a1', 'completed'),
        makeBackgroundAgentToolGroup('a2', 'completed'),
        makeBackgroundNotification('notification'),
        {
          id: 'terminal',
          role: 'system',
          content: source,
          variant: 'error',
          source,
        },
      ]);

      const out = collapseItems(items);
      const turn = collapseOf(out, 'u1');

      expect(turn?.collapsed).toBe(collapsed);
      expect(turn?.liveStartedAt).toBeUndefined();
    },
  );

  it('lets an explicit user collapse win over an active background agent', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items, {
      overrides: new Map([['u1', false]]),
    });

    expect(collapseOf(out, 'u1')?.collapsed).toBe(true);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
  });

  it('does not pin a completed turn open for a pending non-agent tool', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      {
        id: 'g1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'pending' }],
      },
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);

    expect(collapseOf(out, 'u1')?.collapsed).toBe(true);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
  });

  it('keeps an earlier turn open for a pending agent while later turns complete', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundAgentToolGroup('a1'),
      makeAssistantMessage('ans1'),
      makeUserMessage('u2'),
      makeMultiToolGroup('g2'),
      makeAssistantMessage('ans2'),
    ]);
    const out = collapseItems(items);

    expect(collapseOf(out, 'u1')?.collapsed).toBe(false);
    expect(rowIds(out)).toEqual([
      'u1',
      'tc-u1',
      'a1',
      'ans1',
      'u2',
      'tc-u2',
      'ans2',
    ]);
    expect(collapseOf(out, 'u2')?.collapsed).toBe(true);
  });

  it('keeps a completed turn open while its background shell is running', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundShellToolGroup('shell', 'bg_1234abcd'),
      makeAssistantMessage('launched'),
    ]);

    const turn = collapseOf(collapseItems(items), 'u1');
    expect(turn?.collapsed).toBe(false);
    expect(turn?.liveStartedAt).toBeUndefined();
  });

  it('uses a terminal task snapshot when the shell notification is missing', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundShellToolGroup('shell', 'bg_1234abcd'),
      makeAssistantMessage('launched'),
    ]);

    const out = collapseItems(items, {
      terminalBackgroundShellTaskIds: new Set(['bg_1234abcd']),
    });

    expect(collapseOf(out, 'u1')?.collapsed).toBe(true);
  });

  it('releases the launch turn when its background shell notification arrives', () => {
    const running = [
      makeUserMessage('u1'),
      makeBackgroundShellToolGroup('shell', 'bg_1234abcd'),
      makeAssistantMessage('launched'),
    ];
    const notified = [
      ...running,
      makeBackgroundShellNotification('shell-done', 'bg_1234abcd'),
    ];
    const summarized = [...notified, makeAssistantMessage('summary')];

    expect(
      collapseOf(collapseItems(groupParallelAgents(running)), 'u1')?.collapsed,
    ).toBe(false);
    expect(
      collapseOf(collapseItems(groupParallelAgents(notified)), 'u1')?.collapsed,
    ).toBe(false);
    expect(
      collapseOf(collapseItems(groupParallelAgents(summarized)), 'u1')
        ?.collapsed,
    ).toBe(true);
  });

  it('matches a shell completion back to its original turn', () => {
    const running = [
      makeUserMessage('u1'),
      makeBackgroundShellToolGroup('shell', 'bg_1234abcd'),
      makeAssistantMessage('launched'),
      makeUserMessage('u2'),
      makeMultiToolGroup('other'),
      makeAssistantMessage('other-answer'),
    ];
    const completed = [
      ...running,
      makeBackgroundShellNotification('shell-done', 'bg_1234abcd'),
      makeAssistantMessage('summary'),
    ];

    const before = collapseItems(groupParallelAgents(running));
    expect(collapseOf(before, 'u1')?.collapsed).toBe(false);
    expect(collapseOf(before, 'u2')?.collapsed).toBe(true);

    const after = collapseItems(groupParallelAgents(completed));
    expect(collapseOf(after, 'u1')?.collapsed).toBe(true);
    expect(collapseOf(after, 'u2')?.collapsed).toBe(true);
  });

  it('ignores malformed background shell notifications', () => {
    const running = [
      makeUserMessage('u1'),
      makeBackgroundShellToolGroup('shell', 'bg_1234abcd'),
      makeAssistantMessage('launched'),
    ];
    const malformed = [
      {
        ...makeBackgroundShellNotification('bad-data', 'bg_1234abcd'),
        data: 'oops',
      },
      {
        ...makeBackgroundShellNotification('bad-kind', 'bg_1234abcd'),
        data: { kind: 'agent', taskId: 'bg_1234abcd' },
      },
      {
        ...makeBackgroundShellNotification('bad-task-id', 'bg_1234abcd'),
        data: { kind: 'shell', taskId: 42 },
      },
    ];

    for (const notification of malformed) {
      const items = groupParallelAgents([...running, notification]);
      expect(collapseOf(collapseItems(items), 'u1')?.collapsed).toBe(false);
    }
  });

  it('still allows manually collapsing a turn with no final answer', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeMultiToolGroup('g2'),
    ]);
    const out = collapseItems(items, {
      overrides: new Map([['u1', false]]),
    });
    expect(rowIds(out)).toEqual(['u1', 'tc-u1']);
    expect(collapseOf(out, 0)?.collapsed).toBe(true);
  });

  it('keeps a turn with a turn error expanded by default', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      {
        id: 's1',
        role: 'system',
        content: 'The turn failed.',
        variant: 'error',
        source: 'turn_error',
      },
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'g1', 's1']);
    expect(collapseOf(out, 0)).toEqual({
      turnId: 'u1',
      collapsed: false,
      hiddenCount: 1,
      toolCallCount: 2,
    });
  });

  it('keeps a turn error expanded even when a final answer is present', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
      {
        id: 's1',
        role: 'system',
        content: 'The turn failed.',
        variant: 'error',
        source: 'turn_error',
      },
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'g1', 'a1', 's1']);
    expect(collapseOf(out, 0)).toEqual({
      turnId: 'u1',
      collapsed: false,
      hiddenCount: 1,
      toolCallCount: 2,
    });
  });

  it('collapses a failed turn after a newer turn starts', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      {
        id: 's1',
        role: 'system',
        content: 'The turn failed.',
        variant: 'error',
        source: 'turn_error',
      },
      makeUserMessage('u2'),
      makeMultiToolGroup('g2'),
      makeAssistantMessage('a2'),
    ]);

    const out = collapseItems(items);

    expect(collapseOf(out, 'u1')?.collapsed).toBe(true);
  });

  it('collapses a turn with no final answer after a newer turn starts', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('interim'),
      makeMultiToolGroup('g2'),
      makeUserMessage('u2'),
      makeAssistantMessage('a2'),
    ]);

    const out = collapseItems(items);

    expect(collapseOf(out, 'u1')?.collapsed).toBe(true);
  });

  it('folds thinking separately from the final answer', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeThinkingMessage('t1'),
      { id: 'a1', role: 'assistant', content: 'final answer' },
    ]);
    const collapsed = collapseItems(items);
    expect(rowIds(collapsed)).toEqual(['u1', 'tc-u1', 'a1']);
    expect(collapseOf(collapsed, 0)?.thinkingCount).toBe(1);
    const collapsedAnswer = messageById(collapsed, 'a1').message;
    expect(collapsedAnswer.role).toBe('assistant');
    if (collapsedAnswer.role === 'assistant') {
      expect(collapsedAnswer.content).toBe('final answer');
    }

    const expanded = collapseItems(items, {
      overrides: new Map([['u1', true]]),
    });
    expect(rowIds(expanded)).toEqual(['u1', 'tc-u1', 'g1', 't1', 'a1']);
  });

  it('passes through rows that precede the first turn', () => {
    const items = groupParallelAgents([
      makeAssistantMessage('pre'),
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['pre', 'u1', 'tc-u1', 'a1']);
    expect(collapseOf(out, 0)).toBeUndefined();
    expect(collapseOf(out, 1)?.collapsed).toBe(true);
  });

  it('keeps system rows (errors/output) visible while hiding tool steps', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeSystemMessage('s1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 's1', 'a1']);
    expect(collapseOf(out, 0)?.hiddenCount).toBe(1);
  });

  it('keeps mid-turn injected user messages visible with collapsed tool steps', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      {
        id: 's1',
        role: 'system',
        content: 'hi',
        variant: 'info',
        source: 'mid_turn_message_injected',
      },
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 's1', 'a1']);
    expect(collapseOf(out, 0)?.hiddenCount).toBe(1);
  });

  it('does not collapse a turn whose only response is a system row', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeSystemMessage('s1'),
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 's1']);
    expect(collapseOf(out, 0)).toBeUndefined();
  });

  it('hides mid-turn assistant narration but keeps the final answer', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeAssistantMessage('mid'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
    expect(collapseOf(out, 0)?.hiddenCount).toBe(2);
  });

  it('hides plan rows', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makePlanMessage('p1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
    expect(collapseOf(out, 0)?.hiddenCount).toBe(1);
  });

  it('counts a grouped parallel-agents row as one hidden step', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeAgentToolGroup('x1'),
      makeAgentToolGroup('x2'),
      makeAssistantMessage('a1'),
    ]);
    // x1/x2 collapse into a single parallel_agents row upstream.
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
    expect(collapseOf(out, 0)?.hiddenCount).toBe(1);
  });

  it('treats an assistant row with undefined content as a non-answer without crashing', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      // Daemon SSE can leave content undefined despite the `string` type.
      { id: 'x', role: 'assistant', content: undefined as unknown as string },
    ]);
    const out = collapseItems(items);
    // No assistant-with-content → no final answer → stays expanded.
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'g1', 'x']);
    expect(collapseOf(out, 0)?.hiddenCount).toBe(2);
  });

  it('force-expands a completed turn that holds a pending approval', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    // call-g1-a belongs to g1's tool group → the turn must stay expanded so
    // its inline approve/reject UI is reachable.
    const out = collapseItems(items, { pendingApprovalCallId: 'call-g1-a' });
    expect(rowIds(out)).toEqual(['u1', 'g1', 'a1']);
    expect(collapseOf(out, 0)).toBeUndefined();
  });

  it('still collapses when the pending approval is in a different turn', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    const out = collapseItems(items, { pendingApprovalCallId: 'call-other' });
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
    expect(collapseOf(out, 0)?.collapsed).toBe(true);
  });

  it('records elapsed (prompt → last step) and token usage on the head', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'g1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'completed' }],
        timestamp: 2_000,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'final',
        timestamp: 5_000,
        usage: { inputTokens: 3100, outputTokens: 5100 },
      },
    ]);
    const out = collapseItems(items);
    expect(collapseOf(out, 0)).toEqual({
      turnId: 'u1',
      collapsed: true,
      hiddenCount: 1,
      elapsedMs: 4_000,
      inputTokens: 3100,
      outputTokens: 5100,
      toolCallCount: 1,
    });
  });

  it('ignores non-step system timestamps when recording elapsed', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'g1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'completed' }],
        timestamp: 2_000,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'final',
        timestamp: 5_000,
      },
      {
        id: 's1',
        role: 'system',
        content: 'late title refresh',
        variant: 'info',
        timestamp: 100_000,
      },
    ]);
    const head = collapseOf(collapseItems(items), 0);
    expect(head?.elapsedMs).toBe(4_000);
  });

  it('ignores replay-stamped step timestamps after the final answer', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'g1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'completed' }],
        timestamp: 2_000,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'final',
        timestamp: 5_000,
      },
      {
        id: 'p1',
        role: 'plan',
        todos: [],
        timestamp: 100_000,
      },
      { id: 'u2', role: 'user', content: 'next', timestamp: 6_000 },
    ]);
    const head = collapseOf(collapseItems(items), 'u1');
    expect(head?.elapsedMs).toBe(4_000);
  });

  it('ignores empty assistant usage rows when recording elapsed', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'a0',
        role: 'assistant',
        content: '',
        timestamp: 100_000,
        usage: { inputTokens: 100, outputTokens: 10 },
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'final',
        timestamp: 3_000,
      },
      { id: 'u2', role: 'user', content: 'next', timestamp: 4_000 },
    ]);
    const head = collapseOf(collapseItems(items), 'u1');
    expect(head?.elapsedMs).toBe(2_000);
    expect(head?.inputTokens).toBe(100);
    expect(head?.outputTokens).toBe(10);
  });

  it('omits elapsed when there is no assistant content timestamp', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'g1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'completed' }],
        timestamp: 100_000,
      },
      {
        id: 'p1',
        role: 'plan',
        todos: [],
        timestamp: 100_000,
      },
    ]);
    const head = collapseOf(collapseItems(items), 'u1');
    expect(head?.elapsedMs).toBeUndefined();
  });

  it('uses turn error time when the turn fails', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'a1',
        role: 'assistant',
        content: 'partial',
        timestamp: 3_000,
      },
      {
        id: 'e1',
        role: 'system',
        content: 'failed',
        variant: 'error',
        source: 'turn_error',
        timestamp: 5_000,
      },
    ]);
    const head = collapseOf(collapseItems(items), 'u1');
    expect(head?.elapsedMs).toBe(4_000);
  });

  it('uses prompt cancelled time when the turn is cancelled', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'a1',
        role: 'assistant',
        content: 'partial',
        timestamp: 3_000,
      },
      {
        id: 'c1',
        role: 'system',
        content: 'cancelled',
        variant: 'info',
        source: 'prompt_cancelled',
        timestamp: 6_000,
      },
    ]);
    const head = collapseOf(collapseItems(items), 'u1');
    expect(head?.elapsedMs).toBe(5_000);
  });

  it('sums token usage across a turn (hidden mid-turn text + final answer)', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'a0',
        role: 'assistant',
        content: 'mid-turn note',
        timestamp: 2_000,
        usage: { inputTokens: 100, outputTokens: 50 },
      },
      {
        id: 'g1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'completed' }],
        timestamp: 3_000,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'final',
        timestamp: 4_000,
        usage: { inputTokens: 200, outputTokens: 80 },
      },
    ]);
    const head = collapseOf(collapseItems(items), 0);
    expect(head?.inputTokens).toBe(300);
    expect(head?.outputTokens).toBe(130);
    expect(head?.elapsedMs).toBe(3_000);
    expect(head?.toolCallCount).toBe(1);
  });

  it('counts visible tool calls across regular and grouped agent rows', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'g1',
        role: 'tool_group',
        tools: [
          { callId: 'c1', toolName: 'Read', status: 'completed' },
          { callId: 'c2', toolName: 'Write', status: 'completed' },
        ],
        timestamp: 2_000,
      },
      {
        id: 'agent-1',
        role: 'tool_group',
        tools: [
          {
            callId: 'a1',
            toolName: 'agent',
            status: 'completed',
            subTools: [
              { callId: 'a1-read', toolName: 'Read', status: 'completed' },
              {
                callId: 'a1-shell',
                toolName: 'Shell',
                status: 'completed',
                subTools: [
                  {
                    callId: 'a1-shell-child',
                    toolName: 'Parse',
                    status: 'completed',
                  },
                ],
              },
            ],
          },
        ],
        timestamp: 3_000,
      },
      {
        id: 'agent-2',
        role: 'tool_group',
        tools: [
          {
            callId: 'a2',
            toolName: 'agent',
            status: 'completed',
          },
        ],
        timestamp: 4_000,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'final',
        timestamp: 5_000,
      },
    ]);
    const head = collapseOf(collapseItems(items), 0);
    expect(head?.toolCallCount).toBe(4);
  });

  it('omits elapsed/usage when the turn carries no timestamps or usage', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeAssistantMessage('a1'),
    ]);
    const head = collapseOf(collapseItems(items), 0);
    expect(head).toEqual({
      turnId: 'u1',
      collapsed: true,
      hiddenCount: 1,
      toolCallCount: 2,
    });
  });

  it('shows a chevron-less metrics seam on a step-less turn', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: '你好', timestamp: 1_000 },
      {
        id: 'a1',
        role: 'assistant',
        content: '你好！有什么可以帮你的吗？',
        timestamp: 1_900,
        usage: { inputTokens: 1200, outputTokens: 45 },
      },
    ]);
    const out = collapseItems(items);
    // Nothing foldable, but the metrics still surface and all rows stay visible.
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
    const head = collapseOf(out, 0);
    expect(head?.hiddenCount).toBe(0);
    expect(head?.collapsed).toBe(false);
    expect(head?.elapsedMs).toBe(900);
    expect(head?.inputTokens).toBe(1200);
    expect(head?.outputTokens).toBe(45);
  });

  it("folds the final answer's thinking even without tool steps", () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: '你好', timestamp: 1_000 },
      {
        id: 't1',
        role: 'thinking',
        content: 'The user sent a simple greeting.',
        timestamp: 1_900,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: '你好！有什么可以帮你的？',
        timestamp: 1_900,
        usage: { inputTokens: 1200, outputTokens: 45 },
      },
    ]);
    const out = collapseItems(items);
    expect(rowIds(out)).toEqual(['u1', 'tc-u1', 'a1']);
    const head = collapseOf(out, 0);
    expect(head?.hiddenCount).toBe(1);
    expect(head?.collapsed).toBe(true);
    expect(head?.thinkingCount).toBe(1);
    const collapsedAnswer = messageById(out, 'a1').message;
    expect(collapsedAnswer.role).toBe('assistant');
    if (collapsedAnswer.role === 'assistant') {
      expect(collapsedAnswer.content).toBe('你好！有什么可以帮你的？');
    }
  });

  it('sums cached-read tokens across the turn', () => {
    const items = groupParallelAgents([
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1_000 },
      {
        id: 'g1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'completed' }],
        timestamp: 2_000,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'done',
        timestamp: 3_000,
        usage: { inputTokens: 2000, outputTokens: 100, cachedTokens: 1800 },
      },
    ]);
    expect(collapseOf(collapseItems(items), 0)?.cachedTokens).toBe(1800);
  });
});

describe('findTurnIdForIndex', () => {
  it('maps each row to the prompt that heads its turn', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeUserMessage('u2'),
      makeMultiToolGroup('g2'),
    ]);
    expect(findTurnIdForIndex(items, 0)).toBe('u1');
    expect(findTurnIdForIndex(items, 1)).toBe('u1');
    expect(findTurnIdForIndex(items, 2)).toBe('u2');
    expect(findTurnIdForIndex(items, 3)).toBe('u2');
  });

  it('returns null for rows before the first turn', () => {
    const items = groupParallelAgents([
      makeAssistantMessage('pre'),
      makeUserMessage('u1'),
    ]);
    expect(findTurnIdForIndex(items, 0)).toBeNull();
  });

  it('precomputes turn ids for display rows', () => {
    const items = groupParallelAgents([
      makeAssistantMessage('pre'),
      makeUserMessage('u1'),
      makeMultiToolGroup('g1'),
      makeUserShellMessage('shell'),
      makeMultiToolGroup('g2'),
    ]);
    expect(getTurnIdByDisplayIndex(items)).toEqual([
      null,
      'u1',
      'u1',
      'shell',
      'shell',
    ]);
  });
});

it('retains a complete main reply when a later background tool-only execution ends', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('main-reply'),
    {
      id: 'marker',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'Background result',
    },
    makeMultiToolGroup('automatic-read'),
    makeUserMessage('u2'),
    makeAssistantMessage('next-reply'),
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'main-reply',
    ),
  ).toBe(true);
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'marker',
    ),
  ).toBe(false);
  const ordinary = collapseItems(
    groupParallelAgents(messages.filter((message) => message.id !== 'marker')),
  );
  expect(
    ordinary.some(
      (item) => item.type === 'message' && item.message.id === 'main-reply',
    ),
  ).toBe(false);
});

it('retains the main reply when a background task ack follows the notification marker', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    {
      id: 'marker',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'shell',
      backgroundTurn: {
        turnId: 'auto-task',
        taskId: 'task',
        kind: 'shell',
        startedAt: 100,
      },
    },
    makeAckMessage('ack'),
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'report',
    ),
  ).toBe(true);
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'ack'),
  ).toBe(false);
});

it('folds a restored shell ack whose tag the adapter re-derives from the turn envelope', () => {
  // Restored transcript shape: the persisted record keeps the turn's
  // `backgroundTurn` envelope but no `_meta.source` on the ack, so the
  // adapter must re-derive the tag or the fold would lose the report.
  const turn = {
    turnId: 'auto-task',
    taskId: 'task',
    kind: 'shell' as const,
    sourceTurnId: 'u1',
    startedAt: 100,
  };
  const messages = transcriptBlocksToDaemonMessages([
    {
      id: 'u1',
      kind: 'user',
      text: 'run the check',
      streaming: false,
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'report',
      kind: 'assistant',
      text: 'All checks passed.',
      streaming: false,
      clientReceivedAt: 2,
      createdAt: 2,
      updatedAt: 2,
    },
    {
      id: 'notification',
      kind: 'user',
      text: '<task-notification>done</task-notification>',
      streaming: false,
      clientReceivedAt: 3,
      createdAt: 3,
      updatedAt: 3,
      meta: {
        source: 'background_notification',
        backgroundTask: { kind: 'shell', taskId: 'task', status: 'completed' },
      },
      backgroundTurn: turn,
    },
    {
      id: 'ack',
      kind: 'assistant',
      text: 'Background task finished.',
      streaming: false,
      clientReceivedAt: 4,
      createdAt: 4,
      updatedAt: 4,
      backgroundTurn: turn,
    },
  ]);
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'report',
    ),
  ).toBe(true);
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'ack'),
  ).toBe(false);
});

it('keeps the last ordinary reply final when no background marker is present', () => {
  const rows = collapseItems(
    groupParallelAgents([
      makeUserMessage('u1'),
      makeAssistantMessage('mid'),
      makeAssistantMessage('last'),
    ]),
  );
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'last'),
  ).toBe(true);
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'mid'),
  ).toBe(false);
});

it('keeps the post-marker summary final for an agent completion', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('launch-ack'),
    {
      id: 'marker',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'agent',
      backgroundTurn: {
        turnId: 'auto-task',
        taskId: 'task',
        kind: 'agent',
        sourceTurnId: 'u1',
        startedAt: 100,
      },
    },
    makeThinkingMessage('bg-thinking'),
    makeAssistantMessage('summary'),
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'summary',
    ),
  ).toBe(true);
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'launch-ack',
    ),
  ).toBe(false);
});

it('keeps the reply final when further work follows the shell marker', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    {
      id: 'marker',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'shell',
      backgroundTurn: {
        turnId: 'auto-task',
        taskId: 'task',
        kind: 'shell',
        startedAt: 100,
      },
    },
    makeAgentToolGroup('more-work'),
    makeAssistantMessage('reply'),
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'reply'),
  ).toBe(true);
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'report',
    ),
  ).toBe(false);
});

it('keeps the reply final when the user steers after the shell marker', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    {
      id: 'marker',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'shell',
      backgroundTurn: {
        turnId: 'auto-task',
        taskId: 'task',
        kind: 'shell',
        startedAt: 100,
      },
    },
    {
      id: 'steering',
      role: 'system',
      source: 'mid_turn_message_injected',
      variant: 'info',
      content: 'Verify',
    },
    makeAssistantMessage('reply'),
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'reply'),
  ).toBe(true);
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'report',
    ),
  ).toBe(false);
});

it('keeps the reply final when the shell task it answers failed', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('started'),
    makeBackgroundTurnMarker('marker', 'shell', 'failed'),
    makeThinkingMessage('bg-thinking'),
    {
      ...makeAckMessage('analysis'),
      content:
        'The build failed. 14 tests errored in packages/core; ' +
        'the first failure is a missing fixture.',
    },
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'analysis',
    ),
  ).toBe(true);
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'started',
    ),
  ).toBe(false);
});

it('keeps the main reply final when only the raw notification follows the marker', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeBackgroundTurnMarker('marker'),
    makeBackgroundNotificationRow(
      'notification',
      '<task-notification>Background shell finished.</task-notification>',
    ),
  ];
  // After the summary grace window the turn may collapse; the raw
  // notification row must be demoted so the main reply stays final.
  const rows = collapseItems(groupParallelAgents(messages), {
    backgroundSummaryGraceActive: false,
  });
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'report',
    ),
  ).toBe(true);
});

it('folds the tagged ack past a task-completed status row after the marker', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeBackgroundTurnMarker('marker'),
    {
      id: 'task-completed',
      role: 'system',
      variant: 'info',
      source: 'background_task_completed',
      content: 'Background shell bg_1234abcd finished',
      data: {
        kind: 'shell',
        taskId: 'bg_1234abcd',
        status: 'completed',
      },
    },
    makeAckMessage('ack'),
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'report',
    ),
  ).toBe(true);
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'ack'),
  ).toBe(false);
});

it('keeps the tagged ack final when the user steers after it', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeBackgroundTurnMarker('marker'),
    makeAckMessage('ack'),
    {
      id: 'steering',
      role: 'system',
      source: 'mid_turn_message_injected',
      variant: 'info',
      content: 'Verify',
    },
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'ack'),
  ).toBe(true);
});

it.each(['agent', 'monitor', 'shell', 'workflow', 'peer'] as const)(
  'folds only the shell ack after a %s completion marker',
  (kind) => {
    const messages: Message[] = [
      makeUserMessage('u1'),
      makeAssistantMessage('report'),
      makeBackgroundTurnMarker('marker', kind),
      makeAckMessage('ack'),
    ];
    const rows = collapseItems(groupParallelAgents(messages));
    const has = (id: string) =>
      rows.some((item) => item.type === 'message' && item.message.id === id);
    if (kind === 'shell') {
      expect(has('report')).toBe(true);
      expect(has('ack')).toBe(false);
    } else {
      expect(has('ack')).toBe(true);
      expect(has('report')).toBe(false);
    }
  },
);

it('folds the ack after the second marker when the turn answered before it', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeBackgroundTurnMarker('marker-1'),
    makeAssistantMessage('report'),
    makeBackgroundTurnMarker('marker-2'),
    makeAckMessage('ack'),
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'report',
    ),
  ).toBe(true);
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'ack'),
  ).toBe(false);
});

it('folds a tagged ack the model writes after a thinking block', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeBackgroundTurnMarker('marker'),
    makeThinkingMessage('bg-thinking'),
    makeAckMessage('ack'),
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'report',
    ),
  ).toBe(true);
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'ack'),
  ).toBe(false);
});

it('folds the tagged ack after the later shell marker, not the earlier agent one', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeBackgroundTurnMarker('marker-agent', 'agent'),
    makeBackgroundTurnMarker('marker-shell', 'shell'),
    makeAckMessage('ack'),
  ];
  const rows = collapseItems(groupParallelAgents(messages));
  expect(
    rows.some(
      (item) => item.type === 'message' && item.message.id === 'report',
    ),
  ).toBe(true);
  expect(
    rows.some((item) => item.type === 'message' && item.message.id === 'ack'),
  ).toBe(false);
});

it('shows the main reply, not the tagged ack, in the session timeline detail', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    {
      ...makeAssistantMessage('report'),
      content: 'The deliverable report.',
    },
    makeBackgroundTurnMarker('marker'),
    {
      ...makeAckMessage('ack'),
      content: 'Done.',
    },
  ];
  const entries = getSessionTimelineEntries(messages);
  expect(entries).toHaveLength(1);
  expect(entries[0].detail).toContain('The deliverable report.');
  expect(entries[0].detail).not.toContain('Done.');
});

it('keeps the main reply final when a turn outputs card follows the ack', () => {
  const changes: TurnOutputFileChange[] = [
    {
      path: 'src/app.ts',
      status: 'modified',
      toolCallId: 'call-a1',
      isArtifact: false,
      diffs: [{ oldText: 'one\n', newText: 'two\n' }],
    },
  ];
  const items = attachTurnOutputs(
    groupParallelAgents([
      makeUserMessage('u1'),
      makeAssistantMessage('report'),
      makeBackgroundTurnMarker('marker'),
      makeAckMessage('ack'),
    ]),
    false,
    new Map([['u1', changes]]),
  );
  const rows = collapseItems(items);
  expect(rowIds(rows)).toContain('report');
  expect(rowIds(rows)).not.toContain('ack');
});

it('keeps the main reply final when a local recap trails the ack', () => {
  // A local recap splices after the turn's last message; it is the
  // turn's trailing chrome, so it must not veto the ack fold — or the
  // collapsed turn would show the bookkeeping ack and hide the report.
  const items = groupParallelAgents([
    makeUserMessage('u1'),
    {
      ...makeAssistantMessage('report'),
      content: '## RLS-26042 — shard-router v29\n' + 'x'.repeat(1200),
    },
    makeBackgroundTurnMarker('marker'),
    makeAckMessage('ack'),
    {
      id: 'recap',
      role: 'system',
      variant: 'info',
      source: 'recap',
      content: 'You are shipping the shard-router v29 rollout.',
    },
  ]);
  const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
  expect(rowIds(rows)).toContain('report');
  expect(rowIds(rows)).not.toContain('ack');
});

it('collapses a completed shell turn when the tagged ack follows the raw notification', () => {
  const items = groupParallelAgents([
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeBackgroundTurnMarker('marker'),
    makeBackgroundNotificationRow(
      'notification',
      '<task-notification>Background shell finished.</task-notification>',
    ),
    makeAckMessage('ack'),
  ]);
  const rows = collapseItems(items);
  // The tagged ack counts as the landed summary, so the head collapses
  // with a frozen span, not a live one.
  expect(collapseOf(rows, 'u1')).toMatchObject({ collapsed: true });
  expect(collapseOf(rows, 'u1')?.liveStartedAt).toBeUndefined();
  expect(rowIds(rows)).toContain('report');
  expect(rowIds(rows)).not.toContain('ack');
});

it('keeps the main reply, not the raw notification, final when the ack follows it', () => {
  const items = groupParallelAgents([
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeBackgroundTurnMarker('marker'),
    makeBackgroundNotificationRow(
      'notification',
      '<task-notification>Background shell finished.</task-notification>',
    ),
    makeAckMessage('ack'),
  ]);
  const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
  expect(rowIds(rows)).toContain('report');
  expect(rowIds(rows)).not.toContain('notification');
  expect(rowIds(rows)).not.toContain('ack');
});

it('does not let the raw notification license the ack fold', () => {
  const items = groupParallelAgents([
    makeUserMessage('u1'),
    makeBackgroundNotificationRow(
      'notification',
      '<task-notification>Background shell finished.</task-notification>',
    ),
    makeBackgroundTurnMarker('marker'),
    makeAckMessage('ack'),
  ]);
  const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
  expect(rowIds(rows)).toContain('ack');
  expect(rowIds(rows)).not.toContain('notification');
});

it('folds both acks of consecutive background completions', () => {
  const taskCompleted = (id: string): Message => ({
    id,
    role: 'system',
    variant: 'info',
    source: 'background_task_completed',
    content: 'Background shell finished',
    data: { kind: 'shell', taskId: id, status: 'completed' },
  });
  const items = groupParallelAgents([
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeBackgroundTurnMarker('marker-1'),
    taskCompleted('task-1'),
    makeAckMessage('ack-1'),
    makeBackgroundTurnMarker('marker-2'),
    taskCompleted('task-2'),
    makeAckMessage('ack-2'),
  ]);
  const rows = collapseItems(items);
  expect(rowIds(rows)).toContain('report');
  expect(rowIds(rows)).not.toContain('ack-1');
  expect(rowIds(rows)).not.toContain('ack-2');
});

it('keeps the tagged ack final when the turn answered nothing before the marker', () => {
  const items = groupParallelAgents([
    makeUserMessage('u1'),
    makeBackgroundTurnMarker('marker'),
    makeAckMessage('ack'),
  ]);
  const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
  expect(rowIds(rows)).toContain('ack');
});

it('folds the tagged ack when the marker carries a completed task status', () => {
  const items = groupParallelAgents([
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeBackgroundTurnMarker('marker', 'shell', 'completed'),
    makeAckMessage('ack'),
  ]);
  const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
  expect(rowIds(rows)).toContain('report');
  expect(rowIds(rows)).not.toContain('ack');
});

it('keeps the tagged ack final when work follows the main answer', () => {
  // Work between the main answer and the marker disqualifies the answer as
  // the prior one, so the ack is not bookkeeping and stands as the final
  // answer; the turn collapses onto it. Exact shape: if the work projection
  // dies, the ack folds, no final answer remains and the turn stays open
  // (report reappears).
  const items = groupParallelAgents([
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeMultiToolGroup('work'),
    makeBackgroundTurnMarker('marker'),
    makeAckMessage('ack'),
  ]);
  const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
  expect(rowIds(rows)).toEqual(['u1', 'tc-u1', 'ack']);
});

it('keeps the tagged ack final when a parallel-agent group follows the main answer', () => {
  // Same disqualification through the parallel_agents projection (the
  // grouped item counts as execution work). If that projection dies, the
  // ack folds, no final answer remains and the turn stays open, which
  // re-exposes the report.
  const items = groupParallelAgents([
    makeUserMessage('u1'),
    makeAssistantMessage('report'),
    makeAgentToolGroup('a1'),
    makeAgentToolGroup('a2'),
    makeBackgroundTurnMarker('marker'),
    makeAckMessage('ack'),
  ]);
  const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
  expect(rowIds(rows)).toContain('ack');
  expect(rowIds(rows)).not.toContain('report');
});

it('shows the tagged ack, not the raw notification, in the timeline when no answer precedes the marker', () => {
  const messages: Message[] = [
    makeUserMessage('u1'),
    makeBackgroundNotificationRow(
      'notification',
      '<task-notification>Background shell finished.</task-notification>',
    ),
    makeBackgroundTurnMarker('marker'),
    { ...makeAckMessage('ack'), content: 'Done.' },
  ];
  const entries = getSessionTimelineEntries(messages);
  expect(entries).toHaveLength(1);
  expect(entries[0].detail).toContain('Done.');
  expect(entries[0].detail).not.toContain('<task-notification>');
});

describe('turn-collapse deliverable final answer', () => {
  // A collapsed turn must show its report, not a short closer that
  // follows a substantial answer (a guard or todo-stop line). The final
  // candidate stands only if it is a deliverable: an ordinary assistant
  // reply (never an agent reply) with at least 1000 characters. A
  // Markdown heading is not required: reports often open with a plain
  // summary line or a pipe table. Otherwise the nearest preceding
  // deliverable in the turn stands; with none, the original candidate
  // stands (fail-toward-showing-more, so nothing extra is hidden).

  const report = '## RLS-26042 — shard-router v29\n' + 'x'.repeat(1200);

  it('shows the report, not the short closer that follows it', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      { ...makeAssistantMessage('report'), content: report },
      makeAssistantMessage('closer'),
    ]);
    const rows = collapseItems(items);
    expect(collapseOf(rows, 'u1')).toMatchObject({ collapsed: true });
    expect(rowIds(rows)).toContain('report');
    expect(rowIds(rows)).not.toContain('closer');
  });

  it('shows the long log, not the short closer, when the log carries no heading', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      { ...makeAssistantMessage('log'), content: 'y'.repeat(1500) },
      makeAssistantMessage('done'),
    ]);
    const rows = collapseItems(items);
    expect(collapseOf(rows, 'u1')).toMatchObject({ collapsed: true });
    expect(rowIds(rows)).toContain('log');
    expect(rowIds(rows)).not.toContain('done');
  });

  it('keeps a heading-less long final even when a headed plan precedes it', () => {
    // Regression: a report that opens with a plain line (no Markdown
    // heading) used to be folded in favor of an earlier headed plan,
    // hiding the actual result.
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      {
        ...makeAssistantMessage('plan'),
        content: '## Plan\n' + 'p'.repeat(3200),
      },
      {
        ...makeAssistantMessage('final'),
        content: 'Done. Summary:\n' + 'f'.repeat(1300),
      },
    ]);
    const rows = collapseItems(items);
    expect(collapseOf(rows, 'u1')).toMatchObject({ collapsed: true });
    expect(rowIds(rows)).toContain('final');
    expect(rowIds(rows)).not.toContain('plan');
  });

  it('keeps the deliverable final when a plain interim note precedes it', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeAssistantMessage('mid'),
      { ...makeAssistantMessage('report'), content: report },
    ]);
    const rows = collapseItems(items);
    expect(rowIds(rows)).toContain('report');
    expect(rowIds(rows)).not.toContain('mid');
  });

  it('keeps the last deliverable when several stand in the turn', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      {
        ...makeAssistantMessage('first'),
        content: '## one\n' + 'a'.repeat(1100),
      },
      makeAssistantMessage('mid'),
      {
        ...makeAssistantMessage('second'),
        content: '## two\n' + 'b'.repeat(1100),
      },
    ]);
    const rows = collapseItems(items);
    expect(rowIds(rows)).toContain('second');
    expect(rowIds(rows)).not.toContain('first');
  });

  it('keeps the short final line when the only headed reply is below the length floor', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      { ...makeAssistantMessage('mini'), content: '## mini\nshort' },
      makeAssistantMessage('closer'),
    ]);
    const rows = collapseItems(items);
    expect(rowIds(rows)).toContain('closer');
    expect(rowIds(rows)).not.toContain('mini');
  });

  it('folds the tagged shell ack, not the report, when both stand in the turn', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      { ...makeAssistantMessage('report'), content: report },
      makeBackgroundTurnMarker('marker'),
      makeAckMessage('ack'),
    ]);
    const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
    expect(rowIds(rows)).toContain('report');
    expect(rowIds(rows)).not.toContain('ack');
  });

  it('never treats an agent reply as the deliverable', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeThinkingMessage('thought'),
      {
        ...makeAssistantMessage('agent'),
        content: report,
        agentMessage: { kind: 'agent_message' },
      },
      makeAssistantMessage('closer'),
    ]);
    const rows = collapseItems(items);
    expect(collapseOf(rows, 'u1')).toMatchObject({ collapsed: true });
    expect(rowIds(rows)).toContain('agent');
    expect(rowIds(rows)).toContain('closer');
  });

  it('accepts a deliverable at exactly the length floor', () => {
    // '## exact\n' is 9 characters, so 991 fillers make exactly 1000.
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      {
        ...makeAssistantMessage('exact'),
        content: '## exact\n' + 'z'.repeat(991),
      },
      makeAssistantMessage('closer'),
    ]);
    const rows = collapseItems(items);
    expect(rowIds(rows)).toContain('exact');
    expect(rowIds(rows)).not.toContain('closer');
  });

  it('does not promote a deliverable past a user steering row', () => {
    // The back-scan must stop at user mid-turn steering: the reply after
    // the steering is the answer to it, and the report before it was
    // superseded by the steering itself.
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      { ...makeAssistantMessage('report'), content: report },
      {
        id: 'steer',
        role: 'system',
        variant: 'info',
        source: 'mid_turn_message_injected',
        content: 'Verify the fix',
      },
      makeAssistantMessage('reply'),
    ]);
    const rows = collapseItems(items);
    expect(rowIds(rows)).toContain('reply');
    expect(rowIds(rows)).not.toContain('report');
  });

  it('does not promote a deliverable past an execution work step', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      { ...makeAssistantMessage('report'), content: report },
      makeMultiToolGroup('work'),
      makeAssistantMessage('final'),
    ]);
    const rows = collapseItems(items);
    expect(rowIds(rows)).toContain('final');
    expect(rowIds(rows)).not.toContain('report');
  });

  it('keeps every segment of a completion-split answer visible', () => {
    // A passive completion splits one streamed answer into segments
    // around the completion row; the deliverable resolution re-pointing
    // the answer to the first segment must not hide the ones that follow.
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      { ...makeAssistantMessage('seg1'), content: 's'.repeat(1200) },
      {
        id: 'completed',
        role: 'system',
        variant: 'info',
        source: 'background_task_completed',
        content: 'Background shell finished',
        data: { kind: 'shell', taskId: 'task', status: 'completed' },
      },
      makeAssistantMessage('seg2'),
    ]);
    const rows = collapseItems(items);
    expect(rowIds(rows)).toContain('seg1');
    expect(rowIds(rows)).toContain('seg2');
  });

  it('keeps a report-length tagged reply as the final answer, not an ack', () => {
    // The daemon stamps the tag on the model's whole response to a
    // background notification: a substantive reply stays the turn's final
    // answer even though it carries the ack tag.
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeAssistantMessage('interim'),
      makeBackgroundTurnMarker('marker'),
      { ...makeAckMessage('long-reply'), content: 'r'.repeat(1200) },
    ]);
    const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
    expect(rowIds(rows)).toContain('long-reply');
    expect(rowIds(rows)).not.toContain('interim');
  });

  it('keeps the rescued report final when a headed plan precedes the marker', () => {
    // The ack fold rescued the report as the turn's answer; the deliverable
    // back-scan must stop at the marker instead of promoting the plan.
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      {
        ...makeAssistantMessage('plan'),
        content: '## Plan\n' + 'p'.repeat(1500),
      },
      { ...makeAssistantMessage('report'), content: 'r'.repeat(700) },
      makeBackgroundTurnMarker('marker'),
      makeAckMessage('ack'),
    ]);
    const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
    expect(rowIds(rows)).toContain('report');
    expect(rowIds(rows)).not.toContain('plan');
  });

  it('keeps the last ack final when no substantive reply precedes the second completion', () => {
    // A bookkeeping ack never stands as the turn's main answer, so it must
    // not license the next ack's fold: a two-completion turn with no prose
    // would otherwise present the first shell's outcome as the answer.
    const taskCompleted = (id: string): Message => ({
      id,
      role: 'system',
      variant: 'info',
      source: 'background_task_completed',
      content: 'Background shell finished',
      data: { kind: 'shell', taskId: id, status: 'completed' },
    });
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundTurnMarker('marker-1'),
      taskCompleted('tc-1'),
      makeAckMessage('ack-1'),
      makeBackgroundTurnMarker('marker-2'),
      taskCompleted('tc-2'),
      makeAckMessage('ack-2'),
    ]);
    const rows = collapseItems(items, { backgroundSummaryGraceActive: false });
    expect(rowIds(rows)).toContain('ack-2');
    expect(rowIds(rows)).not.toContain('ack-1');
  });

  it('binds the turn footer to the tail segment of a completion-split answer', () => {
    // The deliverable resolution re-points the answer to the first segment
    // while the split walk keeps the tail visible; the footer and metrics
    // must follow the end of the displayed range, not its start.
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      makeBackgroundTurnMarker('marker'),
      makeMultiToolGroup('work'),
      { ...makeAssistantMessage('head'), content: 'h'.repeat(1200) },
      {
        id: 'completed',
        role: 'system',
        variant: 'info',
        source: 'background_task_completed',
        content: 'Background shell finished',
        data: { kind: 'shell', taskId: 'task', status: 'completed' },
      },
      makeAssistantMessage('tail'),
    ]);
    const rows = collapseItems(items);
    const footed = rows.filter(
      (item) =>
        item.type === 'message' &&
        item.message.role === 'assistant' &&
        item.turnCollapse !== undefined,
    );
    expect(footed).toHaveLength(1);
    expect(footed[0]!.message.id).toBe('tail');
  });
});

describe('background completion markers', () => {
  it.each(['agent', 'shell', 'peer'] as const)(
    'folds a %s result marker even when it is the only step',
    (kind) => {
      const items = groupParallelAgents([
        makeUserMessage('u1'),
        {
          id: 'result',
          role: 'system',
          source: 'background_notification_turn_started',
          variant: 'info',
          content: 'Task result',
          backgroundTurn: {
            turnId: 'auto-task',
            taskId: 'task',
            kind,
            startedAt: 100,
          },
        },
        makeAssistantMessage('answer'),
      ]);
      const collapsed = collapseItems(items);
      expect(rowIds(collapsed)).toEqual(['u1', 'tc-u1', 'answer']);
      expect(collapseOf(collapsed, 'u1')).toMatchObject({
        collapsed: true,
        hiddenCount: 1,
      });
      expect(
        rowIds(collapseItems(items, { overrides: new Map([['u1', true]]) })),
      ).toEqual(['u1', 'tc-u1', 'result', 'answer']);
    },
  );

  it.each(['agent', 'shell'] as const)(
    'reconciles a consumed %s completion from the transcript producer without a task record',
    async (kind) => {
      const {
        normalizeDaemonEvent,
        createDaemonTranscriptState,
        reduceDaemonTranscriptEvents,
      } = await import('@qwen-code/sdk/daemon');
      const { transcriptBlocksToDaemonMessages } = await import(
        '../adapters/transcriptToMessages'
      );
      const backgroundTurn = {
        turnId: 'auto-without-task-record',
        taskId: 'bg_1234abcd',
        kind,
        toolUseId: 'call-a1',
        startedAt: 100,
      };
      const state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        normalizeDaemonEvent({
          v: 1,
          id: 1,
          type: 'session_update',
          promptId: backgroundTurn.turnId,
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Task result received' },
              _meta: {
                source: 'background_notification_turn_started',
                backgroundTurn,
              },
            },
          },
        }),
        { now: 100 },
      );
      const markers = transcriptBlocksToDaemonMessages(state.blocks);
      expect(markers).toHaveLength(1);
      expect(markers[0]).toMatchObject({
        source: 'background_notification_turn_started',
        data: { ...backgroundTurn, backgroundTask: undefined },
      });
      const launch =
        kind === 'agent'
          ? makeBackgroundAgentToolGroup('a1')
          : makeBackgroundShellToolGroup('shell', backgroundTurn.taskId);
      const messages: Message[] = [
        makeUserMessage('u1'),
        launch,
        makeAssistantMessage('launched'),
        makeUserMessage('u2'),
        makeMultiToolGroup('other'),
        makeAssistantMessage('other-answer'),
      ];
      expect(
        collapseOf(collapseItems(groupParallelAgents(messages)), 'u1')
          ?.collapsed,
      ).toBe(false);
      const collapsed = collapseItems(
        groupParallelAgents([
          ...messages,
          ...markers,
          makeAssistantMessage('summary'),
        ]),
      );
      expect(collapseOf(collapsed, 'u1')?.collapsed).toBe(true);
      expect(rowIds(collapsed)).not.toContain(markers[0]!.id);
      // The untagged post-marker reply is the turn's deliverable; the
      // pre-marker answer must stay hidden behind the fold.
      expect(rowIds(collapsed)).toContain('summary');
      expect(rowIds(collapsed)).not.toContain('other-answer');
    },
  );

  it.each(['agent', 'shell'] as const)(
    'reconciles a consumed %s completion from marker metadata',
    (kind) => {
      const launch =
        kind === 'agent'
          ? makeBackgroundAgentToolGroup('a1')
          : makeBackgroundShellToolGroup('shell', 'bg_1234abcd');
      const messages: Message[] = [
        makeUserMessage('u1'),
        launch,
        makeAssistantMessage('launched'),
        makeUserMessage('u2'),
        makeMultiToolGroup('other'),
        makeAssistantMessage('other-answer'),
      ];
      expect(
        collapseOf(collapseItems(groupParallelAgents(messages)), 'u1')
          ?.collapsed,
      ).toBe(false);
      messages.push(
        {
          id: 'marker',
          role: 'system',
          source: 'background_notification_turn_started',
          variant: 'info',
          content: 'Task completed',
          data: {
            backgroundTask: {
              kind,
              status: 'completed',
              toolUseId: 'call-a1',
              taskId: 'bg_1234abcd',
            },
          },
        },
        makeAssistantMessage('summary'),
      );
      const collapsed = collapseItems(groupParallelAgents(messages));
      expect(collapseOf(collapsed, 'u1')?.collapsed).toBe(true);
      expect(collapseOf(collapsed, 'u2')?.collapsed).toBe(true);
      expect(rowIds(collapsed)).not.toContain('marker');
    },
  );

  function backgroundTurn(taskId: string) {
    return {
      turnId: `auto-${taskId}`,
      taskId,
      kind: 'agent' as const,
      sourceTurnId: 'user-1',
      toolUseId: `tool-${taskId}`,
      startedAt: 100,
    };
  }

  function marker(taskId: string): Message {
    return {
      id: `marker-${taskId}`,
      role: 'system',
      source: 'background_notification_turn_started',
      variant: 'info',
      content: `${taskId} completed`,
      backgroundTurn: backgroundTurn(taskId),
    };
  }

  it('hides completion markers and keeps only the last parent reply when collapsed', () => {
    const messages: Message[] = [
      makeUserMessage('user-1'),
      makeMultiToolGroup('launch-tools'),
      makeAssistantMessage('launch-ack'),
      marker('baidu'),
      makeThinkingMessage('baidu-thinking'),
      makeAssistantMessage('baidu-reply'),
      marker('alibaba'),
      makeMultiToolGroup('comparison-tools'),
      makeAssistantMessage('comparison-final'),
    ];
    const items = groupParallelAgents(messages);
    const collapsed = collapseItems(items);
    expect(rowIds(collapsed)).toEqual([
      'user-1',
      'tc-user-1',
      'comparison-final',
    ]);
    expect(collapseOf(collapsed, 'user-1')).toMatchObject({
      collapsed: true,
      hiddenCount: 7,
    });
    expect(
      getSessionTimelineEntries(messages).map((entry) => entry.id),
    ).toEqual(['user-1']);
    expect(getTurnTimelineNode(messageById(items, 'marker-baidu')).kind).toBe(
      'none',
    );
    expect(new Set(getTurnIdByDisplayIndex(items))).toEqual(
      new Set(['user-1']),
    );
    expect(
      rowIds(collapseItems(items, { overrides: new Map([['user-1', true]]) })),
    ).toEqual(['user-1', 'tc-user-1', ...rowIds(items).slice(1)]);
  });

  it('keeps user interleaving chronological without turning old-task results into prompts', () => {
    const messages: Message[] = [
      makeUserMessage('user-1'),
      makeAssistantMessage('launch-ack'),
      makeUserMessage('user-2'),
      makeAssistantMessage('second-answer'),
      marker('baidu'),
      {
        id: 'steering',
        role: 'system',
        source: 'mid_turn_message_injected',
        variant: 'info',
        content: 'Verify',
      },
      makeAssistantMessage('auto-answer'),
    ];
    const items = groupParallelAgents(messages);
    expect(findTurnIdForIndex(items, 1)).toBe('user-1');
    expect(findTurnIdForIndex(items, 4)).toBe('user-2');
    expect(findTurnIdForIndex(items, 6)).toBe('user-2');
    expect(
      getSessionTimelineEntries(messages).map((entry) => entry.id),
    ).toEqual(['user-1', 'user-2']);
    expect(rowIds(collapseItems(items))).toEqual([
      'user-1',
      'launch-ack',
      'user-2',
      'tc-user-2',
      'steering',
      'auto-answer',
    ]);
  });
});

describe('completion during a streamed final answer', () => {
  it.each(['shell', 'agent-loaded', 'agent-unloaded'])(
    'preserves both answer segments around %s completion',
    async (kind) => {
      const { normalizeDaemonEvent } = await import('@qwen-code/sdk/daemon');
      const { createDaemonTranscriptState, reduceDaemonTranscriptEvents } =
        await import('@qwen-code/sdk/daemon');
      const { transcriptBlocksToDaemonMessages } = await import(
        '../adapters/transcriptToMessages'
      );
      let state = createDaemonTranscriptState({ now: 1 });
      let id = 0;
      const push = (update: Record<string, unknown>, promptId = 'new-user') => {
        state = reduceDaemonTranscriptEvents(
          state,
          normalizeDaemonEvent({
            v: 1,
            id: ++id,
            type: 'session_update',
            promptId,
            data: { update },
          }),
          { now: id },
        );
      };
      const user = (text: string, promptId: string) =>
        push(
          {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text },
          },
          promptId,
        );
      const answer = (text: string, promptId = 'new-user') =>
        push(
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
          promptId,
        );
      user('Old question', 'old-user');
      if (kind === 'agent-loaded')
        push(
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'old-tool',
            status: 'completed',
            title: 'Agent old',
            rawInput: { subagent_type: 'Explore', description: 'Old task' },
            rawOutput: { task_id: 'old-task' },
            _meta: { toolName: 'Task' },
          },
          'old-user',
        );
      answer('Old reply', 'old-user');
      user('New question', 'new-user');
      answer('Answer first half. ');
      push({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Old task completed' },
        _meta: {
          source: 'background_task_completed',
          backgroundTask: {
            taskId: 'old-task',
            kind: kind === 'shell' ? 'shell' : 'agent',
            toolUseId: 'old-tool',
            status: 'completed',
            description: 'Old task',
          },
        },
      });
      answer('Answer second half.');
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          v: 1,
          id: ++id,
          type: 'turn_complete',
          promptId: 'new-user',
          data: { stopReason: 'end_turn' },
        }),
        { now: id },
      );
      const blocks = state.blocks;
      const messages = transcriptBlocksToDaemonMessages(blocks);
      const items = groupParallelAgents(messages);
      const collapsed = collapseItems(items, {
        backgroundSummaryGraceActive: false,
      });
      const visible = collapsed
        .filter((x) => x.type === 'message')
        .map((x) => x.message.content);
      if (kind === 'agent-loaded')
        expect(visible).toContain('Answer first half. Answer second half.');
      else {
        expect(visible).toContain('Answer second half.');
        expect(visible).toContain('Answer first half. ');
        expect(visible).not.toContain('Old task completed');
        expect(visible.indexOf('Answer first half. ')).toBeLessThan(
          visible.indexOf('Answer second half.'),
        );
        const expanded = collapseItems(items, {
          overrides: new Map([
            [messages.find((m) => m.content === 'New question')!.id, true],
          ]),
          backgroundSummaryGraceActive: false,
        });
        expect(
          expanded
            .filter((item) => item.type === 'message')
            .map((item) => item.message.content),
        ).toContain('Old task completed');
      }
    },
  );
});

describe('applyBackgroundRoundCollapse', () => {
  function shellRound(
    n: number,
    options?: {
      status?: 'completed' | 'failed';
      kind?: 'shell' | 'monitor' | 'agent' | 'peer';
      editTool?: boolean;
      toolKind?: ACPToolCall['kind'];
      toolName?: string;
      toolRawOutput?: unknown;
      toolCount?: number;
      streaming?: boolean;
      agentReply?: boolean;
      fromSession?: { sessionId: string };
      approvalCallId?: string;
    },
  ): Message[] {
    const kind = options?.kind ?? 'shell';
    const startedAt = 1_795_940_000_000 + n * 600_000;
    const label = `Capture review-pr completion (stage ${n})`;
    const marker: Message = {
      id: `bg-marker-${n}`,
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: label,
      timestamp: startedAt,
      backgroundTurn: {
        turnId: `bg-turn-${n}`,
        taskId: `bg_${n}`,
        kind,
        label,
        toolUseId: `call_prev_${n}`,
        startedAt,
      },
      data: {
        turnId: `bg-turn-${n}`,
        taskId: `bg_${n}`,
        kind,
        label,
        toolUseId: `call_prev_${n}`,
        startedAt,
        backgroundTask: {
          status: options?.status ?? 'completed',
          ...(options?.fromSession ? { fromSession: options.fromSession } : {}),
        },
      },
    };
    const count = options?.toolCount ?? 1;
    const tools = Array.from({ length: count }, (_, idx) => ({
      callId:
        idx === 0 && options?.approvalCallId
          ? options.approvalCallId
          : `call_${n}_${idx}`,
      toolName:
        idx === 0 && options?.toolName
          ? options.toolName
          : options?.editTool && idx === 0
            ? 'edit'
            : 'run_shell_command',
      kind:
        idx === 0 && options?.toolKind
          ? options.toolKind
          : ((options?.editTool && idx === 0 ? 'edit' : 'execute') as
              | 'edit'
              | 'execute'),
      status: 'completed' as const,
      title: `stage ${n}`,
      rawOutput:
        idx === 0 && options?.toolRawOutput !== undefined
          ? options.toolRawOutput
          : `Background shell bg_${n + 1} started (pid 100${n}).`,
    }));
    return [
      marker,
      {
        id: `think-${n}`,
        role: 'thinking',
        content: `checking stage ${n}`,
        isStreaming: false,
      },
      {
        id: `tool-${n}`,
        role: 'tool_group',
        tools,
      },
      {
        id: `asst-${n}`,
        role: 'assistant',
        content: `Stage ${n} running`,
        isStreaming: options?.streaming ?? false,
        ...(options?.agentReply
          ? {
              agentMessage: {
                kind: 'agent_message' as const,
                author: {
                  agentId: 'agent-1',
                  name: 'Worker',
                },
              },
            }
          : {}),
      },
    ];
  }

  it('does not fold fewer than 3 consecutive background rounds (trailing or before substantive work)', () => {
    const trailingTwo = groupParallelAgents([
      makeUserMessage('u1'),
      ...shellRound(1),
      ...shellRound(2),
    ]);
    expect(applyBackgroundRoundCollapse(trailingTwo)).toBe(trailingTwo);

    // Pins MIN_FOLDED_BACKGROUND_ROUNDS = 3 on an early run (where
    // `foldedSegs.length >= 2` would otherwise allow a 2-round fold).
    const earlyTwo = groupParallelAgents([
      makeUserMessage('u1'),
      ...shellRound(1),
      ...shellRound(2),
      ...shellRound(3, { editTool: true }),
    ]);
    expect(applyBackgroundRoundCollapse(earlyTwo)).toBe(earlyTwo);
  });

  it('returns the exact same array reference when disabled', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      ...shellRound(1),
      ...shellRound(2),
      ...shellRound(3),
      ...shellRound(4),
    ]);
    expect(applyBackgroundRoundCollapse(items, { enabled: false })).toBe(items);
  });

  it('folds the preceding N-1 rounds of a trailing run and keeps the latest round visible', () => {
    const messages: Message[] = [makeUserMessage('u1')];
    for (let i = 1; i <= 5; i++) messages.push(...shellRound(i));
    const items = groupParallelAgents(messages);

    const collapsed = applyBackgroundRoundCollapse(items);
    const foldRow = collapsed.find(
      (item) => item.type === 'background_round_collapse',
    );
    expect(foldRow?.type).toBe('background_round_collapse');
    if (foldRow?.type !== 'background_round_collapse') throw new Error();

    expect(foldRow.backgroundRoundCollapse).toMatchObject({
      groupId: 'bg-marker-1',
      turnId: 'u1',
      roundCount: 4,
      kind: 'shell',
      label: 'Capture review-pr completion (stage 4)',
      collapsed: true,
    });
    expect(
      foldRow.backgroundRoundCollapse.lastStartedAt! -
        foldRow.backgroundRoundCollapse.firstStartedAt!,
    ).toBe(3 * 600_000);
    expect(foldRow.backgroundRoundCollapse.hiddenToolCallIds).toContain(
      'call_1_0',
    );
    expect(foldRow.backgroundRoundCollapse.hiddenToolCallIds).toContain(
      'call_4_0',
    );

    const visibleIds = collapsed
      .filter((item) => item.type === 'message')
      .map((item) => item.message.id);
    expect(visibleIds).toEqual([
      'u1',
      'bg-marker-5',
      'think-5',
      'tool-5',
      'asst-5',
    ]);
  });

  it('keeps the newest background round visible when a trailing turn_outputs and recap end the turn', () => {
    const recapMsg: Message = {
      id: 'local-recap-1',
      role: 'system',
      variant: 'info',
      source: 'recap',
      content: 'Session recap',
    };
    const changes: TurnOutputFileChange[] = [
      {
        path: 'src/app.ts',
        status: 'modified',
        toolCallId: 'call_1_0',
        isArtifact: false,
        diffs: [{ oldText: 'one\n', newText: 'two\n' }],
      },
    ];
    // Build [turn_outputs, recap] via attachTurnOutputs (production order:
    // turn_outputs sits ABOVE a trailing recap row).
    const fiveRounds: Message[] = [makeUserMessage('u1')];
    for (let i = 1; i <= 5; i++) fiveRounds.push(...shellRound(i));
    fiveRounds.push(recapMsg);
    const withOutputsAndRecap = attachTurnOutputs(
      groupParallelAgents(fiveRounds),
      false,
      new Map([['u1', changes]]),
    );
    expect(withOutputsAndRecap.slice(-2).map((i) => i.type)).toEqual([
      'turn_outputs',
      'message',
    ]);
    const collapsedFive = applyBackgroundRoundCollapse(withOutputsAndRecap);
    const foldFive = collapsedFive.find(
      (item) => item.type === 'background_round_collapse',
    );
    expect(foldFive?.backgroundRoundCollapse).toMatchObject({
      groupId: 'bg-marker-1',
      roundCount: 4,
      collapsed: true,
    });
    const visibleFiveIds = collapsedFive
      .filter((item) => item.type === 'message')
      .map((item) => item.message.id);
    expect(visibleFiveIds).toEqual([
      'u1',
      'bg-marker-5',
      'think-5',
      'tool-5',
      'asst-5',
      'local-recap-1',
    ]);
    expect(collapsedFive.some((item) => item.type === 'turn_outputs')).toBe(
      true,
    );

    // 3-round boundary with [turn_outputs, recap] AND standalone [recap].
    const threeRounds: Message[] = [
      makeUserMessage('u1'),
      ...shellRound(1),
      ...shellRound(2),
      ...shellRound(3),
      recapMsg,
    ];
    const threeWithBoth = attachTurnOutputs(
      groupParallelAgents(threeRounds),
      false,
      new Map([['u1', changes]]),
    );
    expect(threeWithBoth.slice(-2).map((i) => i.type)).toEqual([
      'turn_outputs',
      'message',
    ]);
    for (const candidate of [threeWithBoth, groupParallelAgents(threeRounds)]) {
      const collapsedThree = applyBackgroundRoundCollapse(candidate);
      const foldThree = collapsedThree.find(
        (item) => item.type === 'background_round_collapse',
      );
      expect(foldThree?.backgroundRoundCollapse).toMatchObject({
        groupId: 'bg-marker-1',
        roundCount: 2,
        collapsed: true,
      });
      const visibleThreeIds = collapsedThree
        .filter((item) => item.type === 'message')
        .map((item) => item.message.id);
      expect(visibleThreeIds).toEqual([
        'u1',
        'bg-marker-3',
        'think-3',
        'tool-3',
        'asst-3',
        'local-recap-1',
      ]);
    }
  });

  it('folds replayed background shell rounds whose replayed tool kind is other', () => {
    const messages: Message[] = [makeUserMessage('u1')];
    for (let i = 1; i <= 4; i++) {
      messages.push(...shellRound(i, { toolKind: 'other' }));
    }
    const items = groupParallelAgents(messages);
    const collapsed = applyBackgroundRoundCollapse(items);
    const foldRow = collapsed.find(
      (item) => item.type === 'background_round_collapse',
    );
    expect(foldRow?.backgroundRoundCollapse).toMatchObject({
      groupId: 'bg-marker-1',
      roundCount: 3,
      collapsed: true,
    });
  });

  it('folds all rounds before a single-tool edit round and folds trailing rounds separately', () => {
    const messages: Message[] = [
      makeUserMessage('u1'),
      ...shellRound(1),
      ...shellRound(2),
      ...shellRound(3),
      ...shellRound(4, { editTool: true }),
      ...shellRound(5),
      ...shellRound(6),
      ...shellRound(7),
    ];
    const items = groupParallelAgents(messages);
    const collapsed = applyBackgroundRoundCollapse(items);

    const foldRows = collapsed.filter(
      (item) => item.type === 'background_round_collapse',
    );
    expect(foldRows).toHaveLength(2);
    expect(foldRows[0]!.backgroundRoundCollapse).toMatchObject({
      groupId: 'bg-marker-1',
      roundCount: 3,
      collapsed: true,
    });
    expect(foldRows[1]!.backgroundRoundCollapse).toMatchObject({
      groupId: 'bg-marker-5',
      roundCount: 2,
      collapsed: true,
    });

    const visibleIds = collapsed
      .filter((item) => item.type === 'message')
      .map((item) => item.message.id);
    expect(visibleIds).toContain('bg-marker-4');
    expect(visibleIds).toContain('tool-4');
    expect(visibleIds).toContain('bg-marker-7');
    expect(visibleIds).not.toContain('bg-marker-1');
    expect(visibleIds).not.toContain('bg-marker-5');
  });

  it('breaks folding on failed tasks, streaming rounds, pending approvals, large tool bursts, MCP write/app cards, agent replies, and peer/cross-session replies', () => {
    const cases: Array<{ name: string; badRound: Message[] }> = [
      { name: 'failed', badRound: shellRound(2, { status: 'failed' }) },
      { name: 'streaming', badRound: shellRound(2, { streaming: true }) },
      {
        name: 'compact-streaming-thought',
        badRound: shellRound(2).map((m) =>
          m.role === 'tool_group'
            ? {
                ...m,
                thoughts: [{ content: 'thinking live', isStreaming: true }],
              }
            : m,
        ),
      },
      { name: 'large-burst', badRound: shellRound(2, { toolCount: 13 }) },
      {
        name: 'pending-approval',
        badRound: shellRound(2, { approvalCallId: 'approve-me' }),
      },
      {
        name: 'execute-write-image-gen',
        badRound: shellRound(2, {
          toolName: 'image_gen',
          toolKind: 'execute',
        }),
      },
      {
        name: 'execute-write-autofix-pr',
        badRound: shellRound(2, {
          toolName: 'autofix_pr',
          toolKind: 'execute',
        }),
      },
      {
        name: 'mcp-other-kind',
        badRound: shellRound(2, {
          toolName: 'mcp__fs__write_file',
          toolKind: 'other',
        }),
      },
      {
        name: 'mcp-app-card',
        badRound: shellRound(2, {
          toolName: 'mcp__ui__chart',
          toolKind: 'read',
          toolRawOutput: {
            type: 'mcp_app',
            serverName: 'ui-server',
            resourceUri: 'ui://chart/1',
            html: '<div>chart</div>',
            toolResult: { content: [] },
            toolArguments: {},
            fallbackText: 'chart fallback',
          },
        }),
      },
      {
        name: 'agent-reply',
        badRound: shellRound(2, { agentReply: true }),
      },
      { name: 'peer', badRound: shellRound(2, { kind: 'peer' }) },
      {
        name: 'cross-session',
        badRound: shellRound(2, {
          fromSession: { sessionId: 'other-session' },
        }),
      },
      {
        name: 'in-segment-from-session-completion',
        badRound: [
          ...shellRound(2).slice(0, 1),
          {
            id: 'in-seg-from-session',
            role: 'system',
            variant: 'info',
            source: 'background_task_completed',
            content: 'Cross-session completion',
            data: {
              backgroundTask: {
                status: 'completed',
                fromSession: { sessionId: 'other-session' },
              },
            },
          },
          ...shellRound(2).slice(1),
        ],
      },
      {
        name: 'in-segment-peer-completion',
        badRound: [
          ...shellRound(2).slice(0, 1),
          {
            id: 'in-seg-peer',
            role: 'system',
            variant: 'info',
            source: 'background_task_completed',
            content: 'Peer completion',
            backgroundTurn: {
              turnId: 'peer-turn-in-seg',
              taskId: 'peer-1',
              kind: 'peer',
              startedAt: 1_795_940_000_000,
            },
          },
          ...shellRound(2).slice(1),
        ],
      },
      {
        name: 'in-segment-flat-failed-completion',
        badRound: [
          ...shellRound(2).slice(0, 1),
          {
            id: 'in-seg-flat-failed',
            role: 'system',
            variant: 'info',
            source: 'background_task_completed',
            content: 'Task failed',
            data: {
              taskId: 'bg_other_failed',
              kind: 'shell',
              status: 'failed',
              awaitingProcessing: true,
            },
          },
          ...shellRound(2).slice(1),
        ],
      },
      {
        name: 'in-segment-flat-cancelled-completion',
        badRound: [
          ...shellRound(2).slice(0, 1),
          {
            id: 'in-seg-flat-cancelled',
            role: 'system',
            variant: 'info',
            source: 'background_task_completed',
            content: 'Task cancelled',
            data: {
              taskId: 'bg_other_cancelled',
              kind: 'shell',
              status: 'cancelled',
              awaitingProcessing: true,
            },
          },
          ...shellRound(2).slice(1),
        ],
      },
      {
        name: 'in-segment-flat-from-session-completion',
        badRound: [
          ...shellRound(2).slice(0, 1),
          {
            id: 'in-seg-flat-from-session',
            role: 'system',
            variant: 'info',
            source: 'background_task_completed',
            content: 'Cross-session notice',
            data: {
              taskId: 'bg_other_session',
              kind: 'shell',
              status: 'completed',
              fromSession: { sessionId: 'other-session' },
              awaitingProcessing: true,
            },
          },
          ...shellRound(2).slice(1),
        ],
      },
      {
        name: 'in-segment-flat-peer-completion',
        badRound: [
          ...shellRound(2).slice(0, 1),
          {
            id: 'in-seg-flat-peer',
            role: 'system',
            variant: 'info',
            source: 'background_task_completed',
            content: 'Peer notice',
            data: {
              taskId: 'peer-flat-1',
              kind: 'peer',
              status: 'completed',
              awaitingProcessing: true,
            },
          },
          ...shellRound(2).slice(1),
        ],
      },
    ];

    // 4-round fixture (round 1, bad round 2, round 3, round 4): ensures a
    // peer or cross-session round is never swallowed into round 1 either.
    for (const { badRound } of cases) {
      const items = groupParallelAgents([
        makeUserMessage('u1'),
        ...shellRound(1),
        ...badRound,
        ...shellRound(3),
        ...shellRound(4),
      ]);
      const collapsed = applyBackgroundRoundCollapse(items, {
        pendingApprovalCallId: 'approve-me',
      });
      expect(
        collapsed.some((item) => item.type === 'background_round_collapse'),
      ).toBe(false);
      const visibleIds = collapsed
        .filter((item) => item.type === 'message')
        .map((item) => item.message.id);
      expect(visibleIds).toContain('bg-marker-2');
      expect(visibleIds).toContain('asst-2');
    }
  });

  it('folds a round with exactly 12 tools (inclusive cap) and exposes hiddenMessageIds', () => {
    const items = groupParallelAgents([
      makeUserMessage('u1'),
      ...shellRound(1),
      ...shellRound(2, { toolCount: 12 }),
      ...shellRound(3),
      ...shellRound(4),
    ]);
    const collapsed = applyBackgroundRoundCollapse(items);
    const foldRow = collapsed.find(
      (item) => item.type === 'background_round_collapse',
    );
    expect(foldRow?.backgroundRoundCollapse).toMatchObject({
      groupId: 'bg-marker-1',
      roundCount: 3,
      collapsed: true,
    });
    expect(foldRow?.backgroundRoundCollapse.hiddenMessageIds).toContain(
      'bg-marker-2',
    );
    expect(foldRow?.backgroundRoundCollapse.hiddenMessageIds).toContain(
      'asst-2',
    );
  });

  it('keeps an expanded group open when new trailing rounds append, the user prompt prepends, or older rounds of the same run prepend', () => {
    const preamble = groupParallelAgents([
      ...shellRound(4),
      ...shellRound(5),
      ...shellRound(6),
    ]);
    const preambleCollapsed = applyBackgroundRoundCollapse(preamble);
    const preambleRow = preambleCollapsed.find(
      (i) => i.type === 'background_round_collapse',
    );
    expect(preambleRow?.backgroundRoundCollapse.groupId).toBe('bg-marker-4');

    const overrides = new Map([['bg-marker-4', true]]);
    const expanded1 = applyBackgroundRoundCollapse(preamble, { overrides });
    expect(
      expanded1.find((i) => i.type === 'background_round_collapse')
        ?.backgroundRoundCollapse.collapsed,
    ).toBe(false);

    // Prepending the real user message AND earlier rounds 1..3 of the same run
    // AND appending round 7 must keep the expanded group open.
    const withEarlierAndLater = groupParallelAgents([
      makeUserMessage('u1'),
      ...shellRound(1),
      ...shellRound(2),
      ...shellRound(3),
      ...shellRound(4),
      ...shellRound(5),
      ...shellRound(6),
      ...shellRound(7),
    ]);
    const expanded2 = applyBackgroundRoundCollapse(withEarlierAndLater, {
      overrides,
    });
    const row = expanded2.find((i) => i.type === 'background_round_collapse');
    expect(row?.backgroundRoundCollapse).toMatchObject({
      groupId: 'bg-marker-1',
      turnId: 'u1',
      roundCount: 6,
      collapsed: false,
    });
    expect(
      expanded2.some(
        (i) => i.type === 'message' && i.message.id === 'bg-marker-4',
      ),
    ).toBe(true);
    expect(
      expanded2.some(
        (i) => i.type === 'message' && i.message.id === 'bg-marker-6',
      ),
    ).toBe(true);
  });
});
