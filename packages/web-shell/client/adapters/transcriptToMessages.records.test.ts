/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages';

const block = (value: Record<string, unknown>) =>
  value as unknown as DaemonTranscriptBlock;

describe('per-tool records identity', () => {
  const tool = (
    id: string,
    toolCallId: string,
    segmentId?: string,
    status = 'completed',
  ) =>
    block({
      id,
      kind: 'tool',
      toolCallId,
      segmentId,
      status,
      toolName: 'read_file',
      title: 'Read',
      preview: { kind: 'generic' },
      sourceRecordIds: [id],
    });

  it.each([true, false])(
    'separates replayed calls across turns (segments: %s)',
    (segments) => {
      const groups = transcriptBlocksToDaemonMessages([
        block({ kind: 'user', id: 'u1', text: 'first' }),
        tool('x1', 'X', segments ? 'first' : undefined),
        tool('y', 'Y'),
        block({ kind: 'assistant', id: 'a', text: 'done' }),
        block({ kind: 'user', id: 'u2', text: 'second' }),
        tool('x2', 'X', segments ? 'second' : undefined, 'failed'),
        tool('z', 'Z'),
      ]).filter((m) => m.role === 'tool_group');
      expect(
        groups.map((group) =>
          group.tools.map((call) => [
            call.toolCallId ?? call.callId,
            call.status,
            call.sourceRecordIds,
          ]),
        ),
      ).toEqual([
        [
          ['X', 'completed', ['x1']],
          ['Y', 'completed', ['y']],
        ],
        [
          ['X', 'failed', ['x2']],
          ['Z', 'completed', ['z']],
        ],
      ]);
    },
  );

  it('joins late updates to the matching segment and keeps unsegmented split frames together', () => {
    const [group] = transcriptBlocksToDaemonMessages([
      tool('a', 'X', 'one', 'running'),
      tool('b', 'X', 'two', 'failed'),
      tool('c', 'X', 'one'),
      tool('start', 'Y', undefined, 'running'),
      tool('end', 'Y'),
    ]);
    expect(group).toMatchObject({
      tools: [
        { status: 'completed', sourceRecordIds: ['a', 'c'] },
        { status: 'failed', sourceRecordIds: ['b'] },
        { status: 'completed', sourceRecordIds: ['start', 'end'] },
      ],
    });
  });

  it('keeps server clocks and permission placeholders local to the reused call', () => {
    const input = [
      block({
        ...tool('one', 'X', 'first', 'running'),
        toolName: 'shell',
        serverTimestamp: 10,
      }),
      block({
        ...tool('two', 'X', 'second', 'running'),
        toolName: 'shell',
        serverTimestamp: 30,
      }),
      block({
        kind: 'permission',
        id: 'approve',
        toolCallId: 'X',
        resolved: 'approved',
        toolCall: { id: 'X', name: 'shell' },
        sourceRecordIds: ['approval'],
      }),
      block({
        ...tool('finish', 'X', 'second'),
        toolName: 'shell',
        updatedAt: 42,
      }),
    ];
    const [group] = transcriptBlocksToDaemonMessages(input);
    expect(group).toMatchObject({
      tools: [
        { callId: 'X', startTime: 10, sourceRecordIds: ['one'] },
        {
          toolCallId: 'X',
          status: 'completed',
          sourceRecordIds: ['two', 'approval', 'finish'],
        },
      ],
    });
    expect(input[1]).toMatchObject({ toolCallId: 'X' });
  });

  it.each(['completed', 'failed', 'cancelled'])(
    'applies the %s producer notification to the background agent, not a prior read',
    (status) => {
      const messages = transcriptBlocksToDaemonMessages([
        block({ ...tool('first', 'X', 'one'), rawOutput: 'original' }),
        block({ kind: 'user', id: 'u', text: 'again' }),
        block({
          ...tool('second', 'X', 'two'),
          toolName: 'agent',
          background: true,
          rawOutput: { status: 'background' },
        }),
        block({
          kind: 'status',
          id: 'done',
          source: 'background_task_completed',
          text: 'done',
          data: {
            kind: 'agent',
            taskId: 'bg',
            status,
            toolUseId: 'X',
          },
        }),
      ]);
      const calls = messages.flatMap((m) =>
        m.role === 'tool_group' ? m.tools : [],
      );
      expect(calls[0]).toMatchObject({
        status: 'completed',
        rawOutput: 'original',
      });
      expect(calls[0].backgroundResultPending).toBeUndefined();
      expect(calls[1]).toMatchObject({
        toolCallId: 'X',
        status: status === 'failed' ? 'failed' : 'completed',
        ...(status === 'cancelled' && { rawOutput: { status: 'cancelled' } }),
        backgroundResultPending: true,
      });
    },
  );

  it('does not absorb a later recorded call into a rejected permission', () => {
    const messages = transcriptBlocksToDaemonMessages([
      block({
        kind: 'permission',
        id: 'denied',
        resolved: 'rejected',
        toolCallId: 'X',
        toolCall: { id: 'X', name: 'read_file', args: { file_path: 'old' } },
      }),
      block({ kind: 'user', id: 'user', text: 'new turn' }),
      block({
        ...tool('second', 'X', 'second'),
        rawInput: { file_path: 'new' },
      }),
    ]);
    expect(messages).toMatchObject([
      { tools: [{ status: 'failed', args: { file_path: 'old' } }] },
      { role: 'user' },
      { tools: [{ status: 'completed', args: { file_path: 'new' } }] },
    ]);
  });

  it('keeps an unrecorded approval in the new turn', () => {
    const first = block({
      ...tool('first', 'X', 'first'),
      rawInput: { file_path: 'old' },
    });
    const messages = transcriptBlocksToDaemonMessages(
      [
        first,
        block({ kind: 'user', id: 'user', text: 'new turn' }),
        block({
          kind: 'permission',
          id: 'permission',
          resolved: 'approved',
          toolCallId: 'X',
          toolCall: { id: 'X', name: 'read_file', args: { file_path: 'new' } },
        }),
        tool('second', 'X', 'second'),
      ],
      { includeSourceIdentity: true },
    );
    expect(messages).toMatchObject([
      { tools: [{ args: { file_path: 'old' }, sourceBlockIds: ['first'] }] },
      { role: 'user' },
      {
        tools: [
          {
            toolCallId: 'X',
            args: { file_path: 'new' },
            sourceBlockIds: ['permission', 'second'],
          },
        ],
      },
    ]);
  });

  it('unions the approval and tool blocks of the own call, not sub-agent blocks', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        block({
          id: 'perm-b',
          kind: 'permission',
          requestId: 'req-1',
          toolCallId: 'call_1',
          resolved: 'approved',
          title: 'ReadFile',
          options: [],
          preview: {},
          toolCall: {
            id: 'call_1',
            kind: 'read_file',
            name: 'read_file',
            args: { file_path: 'note.txt' },
          },
          sourceRecordIds: ['perm-1'],
        }),
        block({
          id: 'tool-b',
          kind: 'tool',
          toolCallId: 'call_1',
          title: 'ReadFile',
          status: 'completed',
          preview: {},
          sourceRecordIds: ['tool-1'],
        }),
        block({
          id: 'child-b',
          kind: 'tool',
          toolCallId: 'child-call',
          parentToolCallId: 'call_1',
          title: 'Child',
          status: 'completed',
          preview: {},
          sourceRecordIds: ['child-1'],
        }),
      ],
      { includeSourceIdentity: true },
    );
    const group = messages.find((message) => message.role === 'tool_group');
    const tool = group?.tools[0];
    expect(tool?.callId).toBe('call_1');
    expect(tool?.sourceRecordIds).toEqual(['perm-1', 'tool-1']);
    // Sub-nodes carry their own call's records so nested locate can read them.
    expect(tool?.subTools?.[0]?.sourceRecordIds).toEqual(['child-1']);
  });

  it('stamps records from the own-call tool block', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        block({
          id: 'tool-b',
          kind: 'tool',
          toolCallId: 'call_1',
          title: 'ReadFile',
          status: 'completed',
          preview: {},
          sourceRecordIds: ['tool-1'],
        }),
      ],
      { includeSourceIdentity: true },
    );
    const group = messages.find((message) => message.role === 'tool_group');
    expect(group?.tools[0]?.sourceRecordIds).toEqual(['tool-1']);
  });
});

describe('display-only background recovery', () => {
  it('keeps display-only recovery notices without an awaiting marker', () => {
    const backgroundTask = {
      taskId: 'bg_aaaa0001',
      kind: 'shell',
      status: 'cancelled',
      displayOnly: true,
    };
    expect(
      transcriptBlocksToDaemonMessages([
        block({
          id: 'recovery-live',
          kind: 'assistant',
          text: 'Background shell bg_aaaa0001 was interrupted by daemon shutdown.',
          streaming: false,
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
          meta: {
            source: 'background_task_completed',
            qwenDiscreteMessage: true,
            backgroundTask,
          },
        }),
      ]),
    ).toMatchObject([
      {
        role: 'system',
        source: 'background_task_completed',
        data: { awaitingProcessing: false, displayOnly: true },
      },
    ]);
    expect(
      transcriptBlocksToDaemonMessages([
        block({
          id: 'recovery-history',
          kind: 'status',
          source: 'background_task_completed',
          text: 'Background shell bg_aaaa0001 was interrupted by session close.',
          data: backgroundTask,
          clientReceivedAt: 2,
          createdAt: 2,
          updatedAt: 2,
        }),
      ]),
    ).toMatchObject([
      {
        role: 'system',
        source: 'background_task_completed',
        data: { awaitingProcessing: false, displayOnly: true },
      },
    ]);
  });

  it('still suppresses a display-only agent completion when its tool card is loaded', () => {
    const messages = transcriptBlocksToDaemonMessages([
      block({
        id: 'agent-tool',
        kind: 'tool',
        toolCallId: 'call_agent_1',
        title: 'Agent',
        status: 'completed',
        preview: {},
      }),
      block({
        id: 'agent-status',
        kind: 'status',
        source: 'background_task_completed',
        text: 'Background agent completed.',
        data: {
          taskId: 'agent_1',
          kind: 'agent',
          status: 'completed',
          toolUseId: 'call_agent_1',
          displayOnly: true,
        },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      }),
    ]);
    expect(
      messages.filter((m) => m.source === 'background_task_completed'),
    ).toEqual([]);
  });

  it('keeps a display-only shell recovery notice visible even when its tool card is loaded', () => {
    const messages = transcriptBlocksToDaemonMessages([
      block({
        id: 'shell-tool',
        kind: 'tool',
        toolCallId: 'call_shell_1',
        title: 'Run shell command',
        status: 'completed',
        preview: {},
      }),
      block({
        id: 'shell-status',
        kind: 'status',
        source: 'background_task_completed',
        text: 'Background shell bg_aaaa0001 was interrupted by daemon shutdown.',
        data: {
          taskId: 'bg_aaaa0001',
          kind: 'shell',
          status: 'cancelled',
          toolUseId: 'call_shell_1',
          displayOnly: true,
        },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      }),
    ]);
    expect(
      messages.filter((m) => m.source === 'background_task_completed'),
    ).toMatchObject([
      {
        role: 'system',
        source: 'background_task_completed',
        data: { taskId: 'bg_aaaa0001', awaitingProcessing: false },
      },
    ]);
  });
});
