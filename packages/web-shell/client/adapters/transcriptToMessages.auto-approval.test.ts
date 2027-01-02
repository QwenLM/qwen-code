/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  type DaemonToolTranscriptBlock,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages.js';

function toolBlock(
  id: string,
  toolCallId: string,
  status: DaemonToolTranscriptBlock['status'],
  timestamp: number,
  overrides: Partial<DaemonToolTranscriptBlock> = {},
): DaemonToolTranscriptBlock {
  return {
    id,
    kind: 'tool',
    promptId: 'prompt-1',
    toolCallId,
    toolName: 'run_shell_command',
    title: 'run_shell_command',
    status,
    clientReceivedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    preview: { kind: 'command', command: 'pwd' },
    rawInput: { command: 'pwd' },
    ...overrides,
  };
}

describe('transcriptBlocksToDaemonMessages autoApproval', () => {
  it('preserves shell fast-path metadata through normalization and projection', () => {
    const autoApproval = {
      id: '00000000-0000-4000-8000-000000000001',
      source: 'fast-path:shell',
      result: 'approved',
      stages: [],
    };
    const events = [
      { sessionUpdate: 'tool_call', title: 'pwd', status: 'in_progress' },
      {
        sessionUpdate: 'tool_call_update',
        _meta: { toolName: 'run_shell_command', autoApproval },
      },
    ].flatMap((update) =>
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'test',
          update: { ...update, toolCallId: 'shell-1' },
        },
      }),
    );
    const { blocks } = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );
    expect(transcriptBlocksToDaemonMessages(blocks)).toMatchObject([
      { role: 'tool_group', tools: [{ autoApproval }] },
    ]);
  });

  function approvalUpdate(overrides: Record<string, unknown>) {
    return normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'test',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'shell-1',
          _meta: {
            toolName: 'run_shell_command',
            autoApproval: {
              id: '00000000-0000-4000-8000-000000000001',
              source: 'classifier',
              result: 'blocked',
              stages: [],
              ...overrides,
            },
          },
        },
      },
    });
  }

  it.each([
    { source: 'future-source' },
    { id: 'not-a-uuid' },
    { id: '------------------------------------' },
    { result: 'future-result' },
    { stages: 'not-an-array' },
    { stages: [null] },
    {
      stages: [
        { stage: 'future', model: 'm', status: 'running', startedAt: 1 },
      ],
    },
    {
      stages: [{ stage: 'fast', model: 123, status: 'running', startedAt: 1 }],
    },
    {
      stages: [{ stage: 'fast', model: 'm', status: 'future', startedAt: 1 }],
    },
    {
      stages: [{ stage: 'fast', model: 'm', status: 'running', startedAt: -1 }],
    },
    {
      stages: [
        {
          stage: 'fast',
          model: 'm'.repeat(257),
          status: 'running',
          startedAt: 1,
        },
      ],
    },
  ])('drops invalid approval %j without creating a card', (invalid) => {
    const events = approvalUpdate(invalid);
    expect(events).toMatchObject([{ type: 'tool.update', nameOnly: true }]);
    expect(events[0]).not.toHaveProperty('autoApproval');
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );
    expect(state.blocks).toHaveLength(0);
    expect(transcriptBlocksToDaemonMessages(state.blocks)).toHaveLength(0);
  });

  it('omits an unknown reason code without dropping the approval', () => {
    const events = approvalUpdate({ reasonCode: 'future-reason' });
    expect(events).toMatchObject([{ autoApproval: { result: 'blocked' } }]);
    expect(events[0]).not.toHaveProperty('autoApproval.reasonCode');
  });

  it('falls back to _meta.toolName when lifecycle metadata cannot supply a name', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'test',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'life-1',
          _meta: {
            toolName: 'Read',
            toolLifecycle: { callId: 'life-1' },
          },
        },
      },
    });
    expect(events).toMatchObject([
      {
        type: 'tool.update',
        toolCallId: 'life-1',
        toolName: 'Read',
        nameOnly: true,
      },
    ]);
  });

  it('keeps content-bearing rawInput frames with an approval snapshot', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'test',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'shell-1',
          rawInput: { command: 'pwd' },
          _meta: {
            toolName: 'run_shell_command',
            autoApproval: {
              id: '00000000-0000-4000-8000-000000000001',
              source: 'classifier',
              result: 'approved',
              stages: [],
            },
          },
        },
      },
    });
    expect(events).toMatchObject([
      {
        type: 'tool.update',
        toolCallId: 'shell-1',
        rawInput: { command: 'pwd' },
        autoApproval: { result: 'approved' },
      },
    ]);
    expect(events[0]).not.toHaveProperty('nameOnly');
  });

  it('projects and replaces auto approval snapshots on one tool call', () => {
    const reviewing = {
      id: '00000000-0000-4000-8000-000000000001',
      source: 'classifier' as const,
      result: 'reviewing' as const,
      stages: [
        {
          stage: 'fast' as const,
          model: 'fast-model',
          status: 'running' as const,
          startedAt: 10,
        },
      ],
    };
    const approved = {
      ...reviewing,
      result: 'approved' as const,
      stages: [{ ...reviewing.stages[0], status: 'completed' as const }],
      durationMs: 25,
    };
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('tool-start', 'call-1', 'in_progress', 10, {
        autoApproval: reviewing,
        startedAt: 10,
      }),
      toolBlock('tool-end', 'call-1', 'completed', 20, {
        autoApproval: approved,
        startedAt: 10,
        completedAt: 20,
      }),
    ]);
    const group = messages[0];
    expect(group.role).toBe('tool_group');
    if (group.role !== 'tool_group') return;
    expect(group.tools).toHaveLength(1);
    expect(group.tools[0]).toMatchObject({
      startTime: 10,
      endTime: 20,
      args: { command: 'pwd' },
    });
    expect(group.tools[0].autoApproval).toEqual(approved);
  });

  it('keeps old tool projections without auto approval unchanged', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('tool-old', 'call-old', 'completed', 10),
    ]);
    const group = messages[0];
    expect(group.role).toBe('tool_group');
    if (group.role !== 'tool_group') return;
    expect(group.tools[0].autoApproval).toBeUndefined();
  });

  it('retains an existing auto approval when a later block for the same call has none', () => {
    const approval = {
      id: '00000000-0000-4000-8000-000000000001',
      source: 'classifier' as const,
      result: 'approved' as const,
      stages: [],
    };
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('tool-start', 'call-retain', 'in_progress', 10, {
        autoApproval: approval,
      }),
      toolBlock('tool-end', 'call-retain', 'completed', 20),
    ]);
    const group = messages[0];
    expect(group.role).toBe('tool_group');
    if (group.role !== 'tool_group') return;
    expect(group.tools).toHaveLength(1);
    expect(group.tools[0].autoApproval).toEqual(approval);
  });
});
