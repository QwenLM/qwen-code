/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Message } from '../adapters/types';
import {
  displayItemMatchesLocateTarget,
  findCollapsedBackgroundRoundGroupId,
  findDisplayItemIndex,
  groupParallelAgents,
  type DisplayItem,
} from './MessageList';

function makeUserMessage(id: string): Extract<Message, { role: 'user' }> {
  return { id, role: 'user', content: 'hello' };
}

function makeAgentToolGroup(
  id: string,
): Extract<Message, { role: 'tool_group' }> {
  return {
    id,
    role: 'tool_group',
    tools: [
      {
        callId: `call-${id}`,
        toolName: 'Agent',
        status: 'completed',
        args: { description: `task ${id}` },
      },
    ],
  };
}

function makeAssistantMessage(
  id: string,
  records: string[],
): Extract<Message, { role: 'assistant' }> {
  return {
    id,
    role: 'assistant',
    sourceRecordIds: records,
    content: `answer ${id}`,
  };
}

describe('findDisplayItemIndex occurrence identity', () => {
  it('reaches a split sibling segment instead of segment zero', () => {
    const segment0: Message = {
      id: 'mixed',
      role: 'tool_group',
      sourceRecordIds: ['rec-m'],
      tools: [
        { callId: 'read', toolName: 'Read', status: 'completed' },
        { callId: 'edit', toolName: 'Edit', status: 'completed' },
      ],
    };
    const segment1: Message = {
      id: 'mixed-app',
      role: 'tool_group',
      sourceRecordIds: ['rec-m'],
      tools: [{ callId: 'app', toolName: 'mcp__demo__x', status: 'completed' }],
    };
    const items = groupParallelAgents([segment0, segment1]);
    expect(findDisplayItemIndex(items, 'mixed', 'app')).toBe(1);
    expect(findDisplayItemIndex(items, 'mixed', 'app', ['rec-m'])).toBe(1);
    expect(findDisplayItemIndex(items, 'mixed')).toBe(0);
  });
  it('returns -1 when records exclude every visible call-id hit', () => {
    const g1: Message = {
      id: 'g-1',
      role: 'tool_group',
      sourceRecordIds: ['rec-a'],
      tools: [{ callId: 'call_1', toolName: 'Read', status: 'completed' }],
    };
    const items: DisplayItem[] = [
      { type: 'message', key: 'msg-u1', message: makeUserMessage('u1') },
      {
        type: 'turn_collapse',
        key: 'tc-u1',
        tools: [],
        turnCollapse: { turnId: 'u1', collapsed: true, hiddenCount: 1 },
      },
      { type: 'message', key: 'msg-g-1', message: g1 },
    ];
    // g-2 (rec-b) hides inside the collapsed turn: reporting g-1 as a hit
    // would claim a successful jump to the wrong occurrence.
    expect(findDisplayItemIndex(items, 'g-2', 'call_1', ['rec-b'])).toBe(-1);
    expect(findDisplayItemIndex(items, 'g-1', 'call_1', ['rec-a'])).toBe(2);
  });
  it('matches records inside parallel agents rows', () => {
    const g1: Message = {
      id: 'g-1',
      role: 'tool_group',
      sourceRecordIds: ['rec-a'],
      tools: [{ callId: 'call_1', toolName: 'Read', status: 'completed' }],
    };
    const a1: Message = {
      id: 'a-1',
      role: 'tool_group',
      sourceRecordIds: ['rec-b'],
      tools: [
        {
          callId: 'call_1',
          toolName: 'Agent',
          status: 'completed',
          args: { description: 'task a-1' },
          // attachDeletionIdentity stamps records per tool and parallel rows
          // keep the tool object, so this is what the records guard reads.
          sourceRecordIds: ['rec-b'],
        },
      ],
    };
    const items = groupParallelAgents([g1, a1, makeAgentToolGroup('a-2')]);
    expect(items[1].type).toBe('parallel_agents');
    expect(findDisplayItemIndex(items, 'a-1', 'call_1', ['rec-b'])).toBe(1);
    expect(findDisplayItemIndex(items, 'gone', undefined, ['rec-b'])).toBe(1);
    expect(findDisplayItemIndex(items, 'a-1', 'call_1', ['rec-a'])).toBe(0);
  });
});

describe('findDisplayItemIndex exact identity outranks records', () => {
  it('keeps a thought or assistant row instead of the tool card sharing its record', () => {
    const thought: Message = {
      id: 'th-1',
      role: 'thinking',
      sourceRecordIds: ['rec-1'],
      content: 'hmm',
    };
    const answer: Message = {
      id: 'a-1',
      role: 'assistant',
      sourceRecordIds: ['rec-2'],
      content: 'done',
    };
    const group: Message = {
      id: 'g-1',
      role: 'tool_group',
      sourceRecordIds: ['rec-1', 'rec-2'],
      tools: [{ callId: 'call_1', toolName: 'Read', status: 'completed' }],
    };
    const items = groupParallelAgents([thought, answer, group]);
    expect(findDisplayItemIndex(items, 'th-1', undefined, ['rec-1'])).toBe(0);
    expect(findDisplayItemIndex(items, 'a-1', undefined, ['rec-2'])).toBe(1);
    // Folded thought: the standalone row is gone, records resolve the group.
    const folded = groupParallelAgents([group]);
    expect(findDisplayItemIndex(folded, 'th-1', undefined, ['rec-1'])).toBe(0);
    const answerTarget = { messageId: 'a-1', records: ['rec-2'] };
    expect(displayItemMatchesLocateTarget(items[1]!, answerTarget, items)).toBe(
      true,
    );
    expect(displayItemMatchesLocateTarget(items[2]!, answerTarget, items)).toBe(
      false,
    );
  });
});

describe('findDisplayItemIndex persisted-record ownership', () => {
  it('finds an assistant row by record after history pagination rewrites its id', () => {
    const items: DisplayItem[] = [
      {
        type: 'message',
        key: 'msg-a1',
        message: makeAssistantMessage('history-page-1:a1', ['rec-a1']),
      },
    ];
    expect(findDisplayItemIndex(items, 'a1', undefined, ['rec-a1'])).toBe(0);
    expect(
      displayItemMatchesLocateTarget(items[0]!, {
        messageId: 'a1',
        records: ['rec-a1'],
      }),
    ).toBe(true);
  });
  it('rejects a reused display id whose record belongs to another reply', () => {
    const items: DisplayItem[] = [
      {
        type: 'message',
        key: 'msg-new',
        message: makeAssistantMessage('a1', ['rec-new']),
      },
      {
        type: 'message',
        key: 'msg-old',
        message: makeAssistantMessage('history-page-2:a1', ['rec-old']),
      },
    ];
    expect(findDisplayItemIndex(items, 'a1', undefined, ['rec-old'])).toBe(1);
    expect(
      displayItemMatchesLocateTarget(items[0]!, {
        messageId: 'a1',
        records: ['rec-old'],
      }),
    ).toBe(false);
    expect(
      displayItemMatchesLocateTarget(items[1]!, {
        messageId: 'a1',
        records: ['rec-old'],
      }),
    ).toBe(true);
  });
});

describe('split assistant segments sharing one persisted record', () => {
  const splitItems = (prefix: string): DisplayItem[] => [
    {
      type: 'message',
      key: 'msg-before',
      message: makeAssistantMessage(`${prefix}block-t-0`, ['rec-split']),
    },
    {
      type: 'message',
      key: 'msg-middle',
      message: makeAssistantMessage(`${prefix}block-t-1`, ['rec-split']),
    },
    {
      type: 'message',
      key: 'msg-after',
      message: makeAssistantMessage(`${prefix}block-t-2`, ['rec-split']),
    },
  ];
  it('resolves the matching segment after history pagination rewrites display ids', () => {
    const items = splitItems('history-page-1:');
    expect(
      findDisplayItemIndex(items, 'block-t-2', undefined, ['rec-split']),
    ).toBe(2);
    const target = { messageId: 'block-t-2', records: ['rec-split'] };
    expect(displayItemMatchesLocateTarget(items[0]!, target)).toBe(false);
    expect(displayItemMatchesLocateTarget(items[1]!, target)).toBe(false);
    expect(displayItemMatchesLocateTarget(items[2]!, target)).toBe(true);
  });
  it('flashes only the target segment when display ids stay unchanged', () => {
    const items = splitItems('');
    expect(
      findDisplayItemIndex(items, 'block-t-2', undefined, ['rec-split']),
    ).toBe(2);
    const target = { messageId: 'block-t-2', records: ['rec-split'] };
    expect(displayItemMatchesLocateTarget(items[0]!, target)).toBe(false);
    expect(displayItemMatchesLocateTarget(items[2]!, target)).toBe(true);
  });
  it('resolves the target segment after another history page advances the block ordinal', () => {
    const items: DisplayItem[] = [
      {
        type: 'message',
        key: 'msg-before',
        message: makeAssistantMessage('history-page-2:assistant-4-t-0', [
          'rec-split',
        ]),
      },
      {
        type: 'message',
        key: 'msg-ready',
        message: makeAssistantMessage('history-page-2:assistant-4-ir-0', [
          'rec-split',
        ]),
      },
      {
        type: 'message',
        key: 'msg-after',
        message: makeAssistantMessage('history-page-2:assistant-4-t-1', [
          'rec-split',
        ]),
      },
    ];
    expect(
      findDisplayItemIndex(items, 'assistant-2-t-1', undefined, ['rec-split']),
    ).toBe(2);
    expect(
      findDisplayItemIndex(items, 'history-page-1:assistant-2-t-1', undefined, [
        'rec-split',
      ]),
    ).toBe(2);
    const target = { messageId: 'assistant-2-t-1', records: ['rec-split'] };
    expect(displayItemMatchesLocateTarget(items[0]!, target)).toBe(false);
    expect(displayItemMatchesLocateTarget(items[1]!, target)).toBe(false);
    expect(displayItemMatchesLocateTarget(items[2]!, target)).toBe(true);
  });
  it('matches an unsuffixed renumbered assistant row that owns the record', () => {
    const items: DisplayItem[] = [
      {
        type: 'message',
        key: 'msg-plain',
        message: makeAssistantMessage('history-page-2:assistant-4', [
          'rec-plain',
        ]),
      },
    ];
    expect(
      findDisplayItemIndex(items, 'assistant-2', undefined, ['rec-plain']),
    ).toBe(0);
    expect(
      displayItemMatchesLocateTarget(items[0]!, {
        messageId: 'assistant-2',
        records: ['rec-plain'],
      }),
    ).toBe(true);
  });
  it('does not fall back to index 0 or flash both same-record rows', () => {
    const row = (id: string, key: string): DisplayItem => ({
      type: 'message',
      key,
      message: makeAssistantMessage(id, ['rec-two']),
    });
    const items = [
      row('history-page-2:assistant-4', 'msg-thought'),
      row('history-page-2:assistant-5', 'msg-answer'),
    ];
    const target = {
      messageId: 'history-page-1:assistant-5',
      records: ['rec-two'],
    };
    const indexOf = (list: DisplayItem[], id: string) =>
      findDisplayItemIndex(list, id, undefined, target.records);
    expect(indexOf(items, target.messageId)).toBe(1);
    expect(indexOf(items, 'history-page-1:assistant-9')).toBe(-1);
    expect(displayItemMatchesLocateTarget(items[0]!, target, items)).toBe(
      false,
    );
    expect(displayItemMatchesLocateTarget(items[1]!, target, items)).toBe(true);
    const single = [items[0]!];
    expect(indexOf(single, 'history-page-1:assistant-9')).toBe(0);
    expect(displayItemMatchesLocateTarget(single[0]!, target, single)).toBe(
      true,
    );
  });
});

describe('hidden split segments do not match sibling records', () => {
  it('rejects a visible sibling segment when the target segment is hidden', () => {
    const visible: DisplayItem[] = [
      {
        type: 'message',
        key: 'm',
        message: makeAssistantMessage('history-page-2:block-t-1', [
          'rec-split',
        ]),
      },
    ];
    const target = { messageId: 'block-t-0', records: ['rec-split'] };
    expect(
      findDisplayItemIndex(visible, target.messageId, undefined, ['rec-split']),
    ).toBe(-1);
    expect(displayItemMatchesLocateTarget(visible[0]!, target)).toBe(false);
  });
});

describe('nested call identity inside parallel agents', () => {
  const nestedAgent = (
    id: string,
    childRecords?: string[],
  ): Extract<Message, { role: 'tool_group' }> => ({
    id,
    role: 'tool_group',
    sourceRecordIds: [`rec-${id}`],
    tools: [
      {
        callId: `parent-${id}`,
        toolName: 'Agent',
        status: 'completed',
        args: { description: `task ${id}` },
        sourceRecordIds: [`rec-${id}`],
        subTools: [
          {
            callId: 'nested',
            toolName: 'Read',
            status: 'completed',
            ...(childRecords ? { sourceRecordIds: childRecords } : {}),
          },
        ],
      },
    ],
  });
  it('reads the records of the sub-node that owns the call id', () => {
    const items = groupParallelAgents([
      nestedAgent('a-1', ['rec-child']),
      nestedAgent('a-2', ['rec-child']),
    ]);
    expect(items[0].type).toBe('parallel_agents');
    expect(findDisplayItemIndex(items, 'a-1', 'nested', ['rec-child'])).toBe(0);
    // Another occurrence's child records must not land on this row.
    expect(findDisplayItemIndex(items, 'a-1', 'nested', ['rec-other'])).toBe(
      -1,
    );
  });
  it('flashes the nested row only for the owning occurrence', () => {
    const items = groupParallelAgents([
      nestedAgent('a-1', ['rec-child']),
      nestedAgent('a-2', ['rec-child']),
    ]);
    expect(
      displayItemMatchesLocateTarget(items[0]!, {
        messageId: 'a-1',
        callId: 'nested',
        records: ['rec-child'],
      }),
    ).toBe(true);
    expect(
      displayItemMatchesLocateTarget(items[0]!, {
        messageId: 'a-1',
        callId: 'nested',
        records: ['rec-other'],
      }),
    ).toBe(false);
  });
  it('falls back to id-only when the sub-node carries no records', () => {
    const items = groupParallelAgents([nestedAgent('a-1'), nestedAgent('a-2')]);
    expect(findDisplayItemIndex(items, 'a-1', 'nested', ['rec-x'])).toBe(0);
  });
});

describe('findCollapsedBackgroundRoundGroupId', () => {
  const hidden = (groupId: string, messageId: string): DisplayItem => ({
    type: 'background_round_collapse',
    key: groupId,
    backgroundRoundCollapse: {
      groupId,
      turnId: `turn-${groupId}`,
      roundCount: 1,
      collapsed: true,
      markerIds: [`${groupId}-marker`],
      hiddenMessageIds: [messageId],
      hiddenToolCallIds: ['call_1'],
      hiddenMessageIdSet: new Set([messageId]),
      hiddenToolCallIdSet: new Set(['call_1']),
    },
  });
  const source = (id: string, records: string[]): DisplayItem => ({
    type: 'message',
    key: `msg-${id}`,
    message: {
      id,
      role: 'tool_group',
      sourceRecordIds: records,
      tools: [{ callId: 'call_1', toolName: 'Read', status: 'completed' }],
    },
  });
  const items = [hidden('group-a', 'g-1'), hidden('group-b', 'g-2')];
  const sources = [source('g-1', ['rec-a']), source('g-2', ['rec-b'])];
  it('opens the container whose hidden records match the target', () => {
    expect(
      findCollapsedBackgroundRoundGroupId(
        items,
        'g-2',
        'call_1',
        ['rec-b'],
        sources,
      ),
    ).toBe('group-b');
    // Renamed/merged-away id: the call id hits both containers, records decide.
    expect(
      findCollapsedBackgroundRoundGroupId(
        items,
        'gone',
        'call_1',
        ['rec-b'],
        sources,
      ),
    ).toBe('group-b');
    expect(findCollapsedBackgroundRoundGroupId(items, 'gone', 'call_1')).toBe(
      'group-a',
    );
    expect(findCollapsedBackgroundRoundGroupId(items, 'g-2', 'call_1')).toBe(
      'group-b',
    );
    // Records-only target: neither id nor call id sits in the hidden sets.
    expect(
      findCollapsedBackgroundRoundGroupId(
        items,
        'gone',
        undefined,
        ['rec-b'],
        sources,
      ),
    ).toBe('group-b');
  });
});
