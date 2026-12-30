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

it('keeps manual and automatic skill metadata on their own rows', () => {
  const messages = transcriptBlocksToDaemonMessages([
    block({
      id: 'u',
      kind: 'user',
      text: '/demo',
      meta: {
        skillActivation: {
          trigger: 'manual',
          source: 'project',
          args: 'private',
        },
      },
    }),
    block({
      id: 't',
      kind: 'tool',
      toolName: 'skill',
      toolCallId: 'c',
      title: 'Skill',
      status: 'completed',
      preview: {},
      skillActivation: { kind: 'reused', trigger: 'auto' },
    }),
  ]);
  expect(messages).toMatchObject([
    { role: 'user', skillActivation: { trigger: 'manual', source: 'project' } },
    {
      role: 'tool_group',
      tools: [{ skillActivation: { kind: 'reused', trigger: 'auto' } }],
    },
  ]);
  expect(JSON.stringify(messages)).not.toContain('private');
});

it.each([0, 37, undefined, -1, Infinity, NaN])(
  'only projects measured Skill time: %s',
  (durationMs) => {
    const [message] = transcriptBlocksToDaemonMessages([
      block({
        id: 't',
        kind: 'tool',
        toolName: 'skill',
        toolCallId: 'c',
        title: 'Skill',
        status: 'completed',
        preview: {},
        createdAt: 100,
        updatedAt: 999,
        durationMs,
      }),
    ]);
    expect(message.role).toBe('tool_group');
    if (message.role === 'tool_group')
      expect(message.tools[0].skillDurationMs).toBe(
        durationMs === 0 || durationMs === 37 ? durationMs : undefined,
      );
  },
);

it('does not copy an older skill duration onto a reused call ID in another turn', () => {
  const skill = {
    kind: 'tool',
    toolName: 'skill',
    toolCallId: 'call_0',
    title: 'Skill',
    status: 'completed',
    preview: {},
    rawInput: { skill: 'probe' },
  };
  const messages = transcriptBlocksToDaemonMessages([
    block({ ...skill, id: 'one', durationMs: 37, sourceRecordIds: ['first'] }),
    block({ kind: 'user', id: 'next', text: 'again' }),
    block({ ...skill, id: 'two', sourceRecordIds: ['second'] }),
  ]);
  expect(
    messages.flatMap((m) =>
      m.role === 'tool_group' ? m.tools.map((t) => t.skillDurationMs) : [],
    ),
  ).toEqual([37, undefined]);
});

describe('per-tool records identity', () => {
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
