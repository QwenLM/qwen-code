/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { normalizeDaemonEvent } from '../src/daemon/ui/normalizer.js';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '../src/daemon/ui/transcript.js';
import type {
  DaemonToolTranscriptBlock,
  DaemonUiEvent,
} from '../src/daemon/ui/types.js';

function lifecycleEnvelope(opts: {
  id?: number;
  callId: string;
  toolName: string;
  phase?: 'started' | 'ended';
  subagentId?: string;
  parentToolCallId?: string;
}) {
  const phase = opts.phase ?? 'started';
  return {
    v: 1 as const,
    id: opts.id ?? 1,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: 'tool_call_update' as const,
        toolCallId: opts.callId,
        _meta: {
          ...(opts.parentToolCallId
            ? { parentToolCallId: opts.parentToolCallId }
            : {}),
          toolLifecycle: {
            v: 1,
            kind: 'tool',
            sessionId: 'session',
            executionId: `exec-${opts.callId}-${opts.subagentId ?? 'main'}`,
            callId: opts.callId,
            toolName: opts.toolName,
            ...(opts.subagentId ? { subagentId: opts.subagentId } : {}),
            phase,
            executionStatus: phase === 'started' ? 'running' : 'success',
            startedAt: 100,
            ...(phase === 'ended'
              ? { endedAt: 120, executionDurationMs: 20, outcome: 'success' }
              : {}),
          },
        },
      },
    },
  };
}

it('retains only bounded AUTO fields through ordinary tool updates', () => {
  const id = '2f000000-0000-4000-8000-000000000001';
  const stage = {
    stage: 'fast',
    model: 'small',
    status: 'completed',
    startedAt: 4,
    inputTokens: 0,
  };
  const approval = {
    id,
    source: 'classifier',
    result: 'approved',
    stages: [stage],
  };
  const events = [
    { status: 'pending' },
    {
      _meta: {
        autoApproval: {
          ...approval,
          reasonCode: 'private',
          stages: [{ ...stage, thinking: 'private', outputTokens: -1 }],
        },
      },
    },
    { _meta: { autoApproval: { ...approval, stages: [stage, stage, stage] } } },
    { status: 'completed' },
  ].flatMap((data, i) =>
    normalizeDaemonEvent({
      v: 1,
      id: i + 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'one',
          ...data,
        },
      },
    }),
  );
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState({ now: 1 }),
    events,
    { now: 2 },
  );
  expect(state.blocks).toHaveLength(1);
  expect(state.blocks[0]).toMatchObject({
    kind: 'tool',
    status: 'completed',
    autoApproval: approval,
  });
  expect(JSON.stringify(events)).not.toContain('private');
  expect(JSON.stringify(events)).not.toContain('outputTokens');
});

it('retains shell fast-path AUTO approval snapshots', () => {
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'shell-fast-path',
        _meta: {
          autoApproval: {
            id: '2f000000-0000-4000-8000-000000000002',
            source: 'fast-path:shell',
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
      toolCallId: 'shell-fast-path',
      autoApproval: {
        source: 'fast-path:shell',
        result: 'approved',
        stages: [],
      },
    },
  ]);
});

describe('tool lifecycle naming follow-ups (#16442)', () => {
  describe('subagentId isolation and colliding call ids', () => {
    const autoApproval = {
      id: '2f000000-0000-4000-8000-000000000003',
      source: 'classifier',
      result: 'blocked',
      stages: [],
    };

    function sharedCallEvents(...updates: Array<Record<string, unknown>>) {
      return updates.flatMap((data, i) =>
        normalizeDaemonEvent({
          v: 1,
          id: i + 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: i === 0 ? 'tool_call' : 'tool_call_update',
              toolCallId: 'shared',
              ...data,
            },
          },
        }),
      );
    }

    it.each([true, false])(
      'isolates approval-only frames with a shared call id (retainSubagentBlocks=%s)',
      (retainSubagentBlocks) => {
        const events = sharedCallEvents(
          { status: 'in_progress', _meta: { toolName: 'read_file' } },
          {
            _meta: {
              subagentId: 'child',
              toolName: 'write_file',
              autoApproval,
            },
          },
          { subagentId: 'other', _meta: { autoApproval } },
        );
        const state = reduceDaemonTranscriptEvents(
          createDaemonTranscriptState({ now: 1, retainSubagentBlocks }),
          events,
          { now: 2 },
        );
        expect(state.blocks).toHaveLength(1);
        expect(state.blocks[0]).toMatchObject({ toolName: 'read_file' });
        expect(state.blocks[0]).not.toHaveProperty('autoApproval');
        expect(state.pendingAutoApprovalByCallId).toEqual(
          retainSubagentBlocks
            ? {
                [JSON.stringify(['child', 'shared'])]: autoApproval,
                [JSON.stringify(['other', 'shared'])]: autoApproval,
              }
            : {},
        );
      },
    );

    it('keeps the owner learned from an approval even when the child tool is already named', () => {
      const parentToolCallId = 'parent';
      const approved = { ...autoApproval, result: 'approved' };
      const events = sharedCallEvents(
        {
          status: 'in_progress',
          _meta: { parentToolCallId, toolName: 'read_file' },
        },
        {
          _meta: {
            parentToolCallId,
            subagentId: 'child',
            autoApproval: approved,
          },
        },
        { _meta: { subagentId: 'other', autoApproval } },
      );
      const state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        events,
      );
      expect(state.blocks).toMatchObject([
        { subagentId: 'child', toolName: 'read_file', autoApproval: approved },
      ]);
      expect(
        state.pendingAutoApprovalByCallId[JSON.stringify(['other', 'shared'])],
      ).toEqual(autoApproval);
    });

    it('prevents a subagent lifecycle frame from renaming a main-session block with the same call id', () => {
      const created = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        normalizeDaemonEvent({
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-1',
              status: 'in_progress',
            },
          },
        }),
        { now: 1 },
      );

      const afterSubagentLifecycle = reduceDaemonTranscriptEvents(
        created,
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 2,
            callId: 'call-1',
            toolName: 'grep_search',
            subagentId: 'subagent-9',
          }),
        ),
        { now: 2 },
      );

      expect(afterSubagentLifecycle.blocks).toHaveLength(1);
      expect(
        (afterSubagentLifecycle.blocks[0] as DaemonToolTranscriptBlock)
          .toolName,
      ).toBeUndefined();
      expect(
        afterSubagentLifecycle.pendingToolNameByCallId[
          JSON.stringify(['subagent-9', 'call-1'])
        ],
      ).toBe('grep_search');
    });

    it('prevents a main-session lifecycle frame from renaming a subagent block and isolates distinct subagents', () => {
      const subagentBlock = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        normalizeDaemonEvent({
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-1',
              status: 'in_progress',
              _meta: {
                parentToolCallId: 'task-1',
                subagentType: 'explorer',
              },
            },
          },
        }),
        { now: 1 },
      );

      // Main-session nameOnly frame must not touch the subagent block.
      const afterMainLifecycle = reduceDaemonTranscriptEvents(
        subagentBlock,
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 2,
            callId: 'call-1',
            toolName: 'shell',
          }),
        ),
        { now: 2 },
      );
      expect(
        (afterMainLifecycle.blocks[0] as DaemonToolTranscriptBlock).toolName,
      ).toBeUndefined();

      // Matching subagent lifecycle frame names the subagent block and stamps subagentId.
      const afterSubagentA = reduceDaemonTranscriptEvents(
        afterMainLifecycle,
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 3,
            callId: 'call-1',
            toolName: 'grep_search',
            subagentId: 'sub-A',
          }),
        ),
        { now: 3 },
      );
      expect(afterSubagentA.blocks[0]).toMatchObject({
        kind: 'tool',
        toolName: 'grep_search',
        subagentId: 'sub-A',
      });

      // Another subagent's lifecycle frame with the same callId parks separately.
      const afterSubagentB = reduceDaemonTranscriptEvents(
        afterSubagentA,
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 4,
            callId: 'call-1',
            toolName: 'read_file',
            subagentId: 'sub-B',
          }),
        ),
        { now: 4 },
      );
      expect(afterSubagentB.blocks[0]).toMatchObject({
        kind: 'tool',
        toolName: 'grep_search',
        subagentId: 'sub-A',
      });
      expect(
        afterSubagentB.pendingToolNameByCallId[
          JSON.stringify(['sub-B', 'call-1'])
        ],
      ).toBe('read_file');
    });

    it('keeps parked subagent names isolated from main-session creates and vice versa', () => {
      const parked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 1,
            callId: 'call-1',
            toolName: 'grep_search',
            subagentId: 'sub-9',
          }),
        ),
        { now: 1 },
      );

      const afterMainCreate = reduceDaemonTranscriptEvents(
        parked,
        normalizeDaemonEvent({
          v: 1,
          id: 2,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'call-1',
              status: 'completed',
            },
          },
        }),
        { now: 2 },
      );
      expect(
        (afterMainCreate.blocks[0] as DaemonToolTranscriptBlock).toolName,
      ).toBeUndefined();
      expect(
        afterMainCreate.pendingToolNameByCallId[
          JSON.stringify(['sub-9', 'call-1'])
        ],
      ).toBe('grep_search');

      // A parentToolCallId-scoped nameOnly event without subagentId also stays
      // isolated from main-session creates with the same callId.
      const parentScoped = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-parent-only',
            toolName: 'grep_search',
            parentToolCallId: 'task-1',
            nameOnly: true,
          },
          {
            type: 'tool.update',
            toolCallId: 'call-parent-only',
            status: 'completed',
          },
        ],
        { now: 2 },
      );
      expect(
        (parentScoped.blocks[0] as DaemonToolTranscriptBlock).toolName,
      ).toBeUndefined();
    });

    it('does not discard a main-session block when a colliding subagent nameOnly arrives with retainSubagentBlocks=false', () => {
      const created = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1, retainSubagentBlocks: false }),
        normalizeDaemonEvent({
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-1',
              status: 'in_progress',
            },
          },
        }),
        { now: 1 },
      );

      const afterSubagentNameOnly = reduceDaemonTranscriptEvents(
        created,
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 2,
            callId: 'call-1',
            toolName: 'grep_search',
            subagentId: 'sub-9',
            parentToolCallId: 'task-1',
          }),
        ),
        { now: 2 },
      );

      expect(afterSubagentNameOnly.blocks).toHaveLength(1);
      expect(
        (afterSubagentNameOnly.blocks[0] as DaemonToolTranscriptBlock).toolName,
      ).toBeUndefined();
    });
  });

  describe('name-aware previews and unified title policy', () => {
    it('passes the seeded toolName to both preview builders and preserves it across rawInput updates', () => {
      const parked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 1,
            callId: 'read-1',
            toolName: 'read_file',
          }),
        ),
        { now: 1 },
      );

      const created = reduceDaemonTranscriptEvents(
        parked,
        normalizeDaemonEvent({
          v: 1,
          id: 2,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'read-1',
              status: 'in_progress',
              rawInput: { file_path: '/work/src/app.ts' },
            },
          },
        }),
        { now: 2 },
      );

      expect(created.blocks[0]).toMatchObject({
        kind: 'tool',
        toolName: 'read_file',
        title: 'Tool',
        preview: { kind: 'file_read', path: '/work/src/app.ts' },
      });

      // Subsequent update carrying new rawInput without toolName keeps file_read preview.
      const updated = reduceDaemonTranscriptEvents(
        created,
        normalizeDaemonEvent({
          v: 1,
          id: 3,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'read-1',
              status: 'completed',
              rawInput: { file_path: '/work/src/next.ts' },
            },
          },
        }),
        { now: 3 },
      );

      expect(updated.blocks[0]).toMatchObject({
        kind: 'tool',
        toolName: 'read_file',
        title: 'Tool',
        preview: { kind: 'file_read', path: '/work/src/next.ts' },
      });
    });

    it('passes seeded todo_write toolName to createDaemonToolResultPreview', () => {
      const parked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 1,
            callId: 'todo-1',
            toolName: 'todo_write',
          }),
        ),
        { now: 1 },
      );

      const created = reduceDaemonTranscriptEvents(
        parked,
        normalizeDaemonEvent({
          v: 1,
          id: 2,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'todo-1',
              status: 'completed',
              rawOutput: {
                todos: [{ id: '1', content: 'Ship fix', status: 'completed' }],
              },
            },
          },
        }),
        { now: 2 },
      );

      expect(created.blocks[0]).toMatchObject({
        kind: 'tool',
        toolName: 'todo_write',
        title: 'Tool',
        resultPreview: {
          kind: 'todo_list',
          entries: [{ id: '1', content: 'Ship fix', status: 'completed' }],
        },
      });
    });

    it('upgrades preview and resultPreview on the rename arm with the same title policy as seeding', () => {
      const created = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        normalizeDaemonEvent({
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'read-2',
              status: 'in_progress',
              rawInput: { file_path: '/work/src/late.ts' },
            },
          },
        }),
        { now: 1 },
      );
      expect(
        (created.blocks[0] as DaemonToolTranscriptBlock).preview.kind,
      ).toBe('key_value');

      const renamed = reduceDaemonTranscriptEvents(
        created,
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 2,
            callId: 'read-2',
            toolName: 'read_file',
            phase: 'ended',
          }),
        ),
        { now: 2 },
      );

      expect(renamed.blocks[0]).toMatchObject({
        kind: 'tool',
        toolName: 'read_file',
        title: 'Tool',
        preview: { kind: 'file_read', path: '/work/src/late.ts' },
      });
    });
  });

  describe('toolName length bound, FIFO numeric eviction, and lifecycle invariants', () => {
    it('bounds toolName length in both normalizer and parked map without splitting surrogate pairs', () => {
      const withSurrogateAtBoundary = `${'a'.repeat(255)}\uD83D\uDE80tail`;
      const events = normalizeDaemonEvent(
        lifecycleEnvelope({
          id: 1,
          callId: 'cap-1',
          toolName: withSurrogateAtBoundary,
        }),
      );
      const emitted = events[0] as Extract<
        DaemonUiEvent,
        { type: 'tool.update' }
      >;
      expect(emitted.toolName).toBe('a'.repeat(255));
      expect(emitted.toolName!.length).toBeLessThanOrEqual(256);

      // Direct reducer call bypassing normalizer is also bounded.
      const state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'cap-2',
            toolName: 'x'.repeat(10_000),
            nameOnly: true,
          },
        ],
        { now: 1 },
      );
      expect(
        state.pendingToolNameByCallId[JSON.stringify([null, 'cap-2'])]?.length,
      ).toBe(256);
    });

    it('evicts the oldest numeric-string call id rather than the numerically smallest key', () => {
      let state = createDaemonTranscriptState({ now: 1 });
      const numericIds = [
        '1000',
        '2',
        '1',
        '0',
        ...Array.from({ length: 253 }, (_, i) => String(i + 10)),
      ];
      expect(numericIds).toHaveLength(257);

      for (let i = 0; i < numericIds.length; i += 1) {
        state = reduceDaemonTranscriptEvents(
          state,
          normalizeDaemonEvent(
            lifecycleEnvelope({
              id: i + 1,
              callId: numericIds[i]!,
              toolName: `tool_${numericIds[i]}`,
            }),
          ),
          { now: i + 1 },
        );
      }

      expect(Object.keys(state.pendingToolNameByCallId)).toHaveLength(256);
      expect(
        state.pendingToolNameByCallId[JSON.stringify([null, '1000'])],
      ).toBeUndefined();
      expect(state.pendingToolNameByCallId[JSON.stringify([null, '0'])]).toBe(
        'tool_0',
      );
      expect(state.pendingToolNameByCallId[JSON.stringify([null, '1'])]).toBe(
        'tool_1',
      );
      expect(state.pendingToolNameByCallId[JSON.stringify([null, '2'])]).toBe(
        'tool_2',
      );
    });

    it('refreshes an already-parked call id in place at capacity without evicting the oldest entry', () => {
      let state = createDaemonTranscriptState({ now: 1 });
      for (let i = 0; i < 256; i += 1) {
        state = reduceDaemonTranscriptEvents(
          state,
          normalizeDaemonEvent(
            lifecycleEnvelope({
              id: i + 1,
              callId: `call-${i}`,
              toolName: 'read_file',
            }),
          ),
          { now: 1 },
        );
      }

      const refreshed = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 999,
            callId: 'call-10',
            toolName: 'grep_search',
          }),
        ),
        { now: 2 },
      );

      expect(Object.keys(refreshed.pendingToolNameByCallId)).toHaveLength(256);
      expect(
        refreshed.pendingToolNameByCallId[JSON.stringify([null, 'call-0'])],
      ).toBe('read_file');
      expect(
        refreshed.pendingToolNameByCallId[JSON.stringify([null, 'call-10'])],
      ).toBe('grep_search');
    });

    it('consumes a parked name exactly once so a later create occurrence stays unnamed', () => {
      const parked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        normalizeDaemonEvent(
          lifecycleEnvelope({
            id: 1,
            callId: 'call-once',
            toolName: 'read_file',
          }),
        ),
        { now: 1 },
      );

      const firstCreate = reduceDaemonTranscriptEvents(
        parked,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-once',
            status: 'completed',
            segmentId: 'seg-1',
          },
        ],
        { now: 2 },
      );
      expect(firstCreate.blocks[0]).toMatchObject({
        kind: 'tool',
        toolName: 'read_file',
      });
      expect(Object.keys(firstCreate.pendingToolNameByCallId)).toHaveLength(0);

      const secondCreate = reduceDaemonTranscriptEvents(
        firstCreate,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-once',
            status: 'completed',
            segmentId: 'seg-2',
          },
        ],
        { now: 3 },
      );
      expect(secondCreate.blocks).toHaveLength(2);
      expect(
        (secondCreate.blocks[1] as DaemonToolTranscriptBlock).toolName,
      ).toBeUndefined();
    });

    it('does not leak a segment-scoped parked approval into another segment with the same call id', () => {
      const approval = {
        id: '2f000000-0000-4000-8000-000000000004',
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const parked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-seg',
            nameOnly: true,
            segmentId: 'seg-1',
            autoApproval: approval,
          },
        ],
        { now: 1 },
      );
      expect(Object.keys(parked.pendingAutoApprovalByCallId)).toHaveLength(1);

      const otherSegment = reduceDaemonTranscriptEvents(
        parked,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-seg',
            status: 'completed',
            segmentId: 'seg-2',
          },
        ],
        { now: 2 },
      );
      expect(otherSegment.blocks[0]).not.toHaveProperty('autoApproval');
      expect(
        Object.keys(otherSegment.pendingAutoApprovalByCallId),
      ).toHaveLength(1);

      const sameSegment = reduceDaemonTranscriptEvents(
        otherSegment,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-seg',
            status: 'completed',
            segmentId: 'seg-1',
          },
        ],
        { now: 3 },
      );
      expect(sameSegment.blocks[1]).toMatchObject({
        autoApproval: approval,
      });
      expect(Object.keys(sameSegment.pendingAutoApprovalByCallId)).toHaveLength(
        0,
      );
    });

    it('drops a stale unsegmented approval with the same review id once a segmented create consumes it', () => {
      const approvalId = '2f000000-0000-4000-8000-000000000004';
      const reviewing = {
        id: approvalId,
        source: 'policy' as const,
        result: 'reviewing' as const,
        stages: [],
      };
      const approved = {
        id: approvalId,
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const mixed = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-mixed',
            nameOnly: true,
            toolName: 'read_file',
            autoApproval: reviewing,
          },
          {
            type: 'tool.update',
            toolCallId: 'call-mixed',
            nameOnly: true,
            toolName: 'read_file',
            segmentId: 'seg-A',
            autoApproval: approved,
          },
        ],
        { now: 1 },
      );

      const segA = reduceDaemonTranscriptEvents(
        mixed,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-mixed',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 2 },
      );
      expect(segA.blocks[0]).toMatchObject({
        toolName: 'read_file',
        autoApproval: approved,
      });
      expect(Object.keys(segA.pendingAutoApprovalByCallId)).toHaveLength(0);
      expect(Object.keys(segA.pendingToolNameByCallId)).toHaveLength(0);

      const segB = reduceDaemonTranscriptEvents(
        segA,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-mixed',
            status: 'completed',
            segmentId: 'seg-B',
          },
        ],
        { now: 3 },
      );
      expect(segB.blocks[1]).not.toHaveProperty('autoApproval');
      expect(segB.blocks[1]).not.toHaveProperty('toolName');
    });

    it('does not fall back to a stale unsegmented entry before the matching segment is created', () => {
      const approvalId = '2f000000-0000-4000-8000-000000000004';
      const reviewing = {
        id: approvalId,
        source: 'policy' as const,
        result: 'reviewing' as const,
        stages: [],
      };
      const approved = {
        id: approvalId,
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const mixed = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-reverse',
            nameOnly: true,
            toolName: 'read_file',
            autoApproval: reviewing,
          },
          {
            type: 'tool.update',
            toolCallId: 'call-reverse',
            nameOnly: true,
            toolName: 'read_file',
            segmentId: 'seg-A',
            autoApproval: approved,
          },
        ],
        { now: 1 },
      );

      const segB = reduceDaemonTranscriptEvents(
        mixed,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-reverse',
            status: 'completed',
            segmentId: 'seg-B',
          },
        ],
        { now: 2 },
      );
      expect(segB.blocks[0]).not.toHaveProperty('autoApproval');
      expect(segB.blocks[0]).not.toHaveProperty('toolName');

      const segA = reduceDaemonTranscriptEvents(
        segB,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-reverse',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 3 },
      );
      expect(segA.blocks[1]).toMatchObject({
        toolName: 'read_file',
        autoApproval: approved,
      });
      expect(Object.keys(segA.pendingAutoApprovalByCallId)).toHaveLength(0);
      expect(Object.keys(segA.pendingToolNameByCallId)).toHaveLength(0);
    });

    it('ignores a late unsegmented snapshot when a segmented review already exists', () => {
      const approvalId = '2f000000-0000-4000-8000-000000000004';
      const reviewing = {
        id: approvalId,
        source: 'policy' as const,
        result: 'reviewing' as const,
        stages: [],
      };
      const approved = {
        id: approvalId,
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const withSegmented = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-late',
            nameOnly: true,
            toolName: 'read_file',
            segmentId: 'seg-A',
            autoApproval: approved,
          },
        ],
        { now: 1 },
      );
      const withLate = reduceDaemonTranscriptEvents(
        withSegmented,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-late',
            nameOnly: true,
            toolName: 'read_file',
            autoApproval: reviewing,
          },
        ],
        { now: 2 },
      );
      expect(Object.keys(withLate.pendingAutoApprovalByCallId)).toHaveLength(1);
      expect(Object.keys(withLate.pendingToolNameByCallId)).toHaveLength(1);

      const segB = reduceDaemonTranscriptEvents(
        withLate,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-late',
            status: 'completed',
            segmentId: 'seg-B',
          },
        ],
        { now: 3 },
      );
      expect(segB.blocks[0]).not.toHaveProperty('autoApproval');
      expect(segB.blocks[0]).not.toHaveProperty('toolName');

      const segA = reduceDaemonTranscriptEvents(
        segB,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-late',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 4 },
      );
      expect(segA.blocks[1]).toMatchObject({
        toolName: 'read_file',
        autoApproval: approved,
      });
      expect(Object.keys(segA.pendingAutoApprovalByCallId)).toHaveLength(0);
      expect(Object.keys(segA.pendingToolNameByCallId)).toHaveLength(0);
    });

    it('upgrades a legacy approval to its segmented key at capacity without evicting an unrelated entry', () => {
      const approvals = [
        ...Array.from({ length: 255 }, (_, i) => pendingApproval(`other-${i}`)),
        pendingApproval('call-upgrade'),
      ];
      const full = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        approvals,
      );
      expect(Object.keys(full.pendingAutoApprovalByCallId)).toHaveLength(256);

      const upgraded = reduceDaemonTranscriptEvents(full, [
        {
          type: 'tool.update',
          toolCallId: 'call-upgrade',
          nameOnly: true,
          segmentId: 'seg-up',
          autoApproval: {
            id: '2f000000-0000-4000-8000-000000000004',
            source: 'policy',
            result: 'approved',
            stages: [],
          },
        },
      ]);
      const pending = upgraded.pendingAutoApprovalByCallId;
      expect(Object.keys(pending)).toHaveLength(256);
      expect(pending[JSON.stringify([null, 'other-0'])]).toBeDefined();
      expect(pending[JSON.stringify([null, 'call-upgrade'])]).toBeUndefined();
      expect(
        pending[
          JSON.stringify([null, 'call-upgrade', { segmentId: 'seg-up' }])
        ],
      ).toMatchObject({ result: 'approved' });
    });

    it('preserves a legacy terminal approval when a segmented refresh carries only a name or a stale review', () => {
      const approvalId = '2f000000-0000-4000-8000-000000000004';
      const approved = {
        id: approvalId,
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const reviewing = {
        id: approvalId,
        source: 'policy' as const,
        result: 'reviewing' as const,
        stages: [],
      };
      const legacy = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-migrate',
            nameOnly: true,
            autoApproval: approved,
          },
        ],
        { now: 1 },
      );
      const nameOnlyRefresh = reduceDaemonTranscriptEvents(
        legacy,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-migrate',
            nameOnly: true,
            toolName: 'read_file',
            segmentId: 'seg-A',
          },
        ],
        { now: 2 },
      );
      const staleRefresh = reduceDaemonTranscriptEvents(
        nameOnlyRefresh,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-migrate',
            nameOnly: true,
            segmentId: 'seg-A',
            autoApproval: reviewing,
          },
        ],
        { now: 3 },
      );

      const segA = reduceDaemonTranscriptEvents(
        staleRefresh,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-migrate',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 4 },
      );
      expect(segA.blocks[0]).toMatchObject({
        toolName: 'read_file',
        autoApproval: approved,
      });
      expect(Object.keys(segA.pendingAutoApprovalByCallId)).toHaveLength(0);
      expect(Object.keys(segA.pendingToolNameByCallId)).toHaveLength(0);
    });

    it('attaches a late unsegmented name to a single segmented approval target', () => {
      const approved = {
        id: '2f000000-0000-4000-8000-000000000004',
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const parked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-late-name',
            nameOnly: true,
            segmentId: 'seg-A',
            autoApproval: approved,
          },
          {
            type: 'tool.update',
            toolCallId: 'call-late-name',
            nameOnly: true,
            toolName: 'read_file',
          },
        ],
        { now: 1 },
      );
      expect(Object.keys(parked.pendingToolNameByCallId)).toHaveLength(1);

      const segB = reduceDaemonTranscriptEvents(
        parked,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-late-name',
            status: 'completed',
            segmentId: 'seg-B',
          },
        ],
        { now: 2 },
      );
      expect(segB.blocks[0]).not.toHaveProperty('autoApproval');
      expect(segB.blocks[0]).not.toHaveProperty('toolName');

      const segA = reduceDaemonTranscriptEvents(
        segB,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-late-name',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 3 },
      );
      expect(segA.blocks[1]).toMatchObject({
        toolName: 'read_file',
        autoApproval: approved,
      });
      expect(Object.keys(segA.pendingAutoApprovalByCallId)).toHaveLength(0);
      expect(Object.keys(segA.pendingToolNameByCallId)).toHaveLength(0);
    });

    it('attaches an unsegmented name to the segmented approval matching its review id', () => {
      const approvalA = {
        id: '2f000000-0000-4000-8000-000000000004',
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const approvalB = {
        id: '2f000000-0000-4000-8000-000000000005',
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const parked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-two-segments',
            nameOnly: true,
            segmentId: 'seg-A',
            autoApproval: approvalA,
          },
          {
            type: 'tool.update',
            toolCallId: 'call-two-segments',
            nameOnly: true,
            segmentId: 'seg-B',
            autoApproval: approvalB,
          },
          {
            type: 'tool.update',
            toolCallId: 'call-two-segments',
            nameOnly: true,
            toolName: 'read_file',
            autoApproval: approvalA,
          },
        ],
        { now: 1 },
      );
      expect(Object.keys(parked.pendingToolNameByCallId)).toHaveLength(1);

      const segACreated = reduceDaemonTranscriptEvents(
        parked,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-two-segments',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 2 },
      );
      expect(segACreated.blocks[0]).toMatchObject({
        toolName: 'read_file',
        autoApproval: approvalA,
      });

      const segBCreated = reduceDaemonTranscriptEvents(
        segACreated,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-two-segments',
            status: 'completed',
            segmentId: 'seg-B',
          },
        ],
        { now: 3 },
      );
      expect(segBCreated.blocks[1]).toMatchObject({
        autoApproval: approvalB,
      });
      expect(segBCreated.blocks[1]).not.toHaveProperty('toolName');
    });

    it('routes an unsegmented name by review id even when another segment already has a name', () => {
      const approvalA = {
        id: '2f000000-0000-4000-8000-000000000006',
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const approvalB = {
        id: '2f000000-0000-4000-8000-000000000007',
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const parked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-named-segments',
            nameOnly: true,
            toolName: 'read_file',
            segmentId: 'seg-A',
            autoApproval: approvalA,
          },
          {
            type: 'tool.update',
            toolCallId: 'call-named-segments',
            nameOnly: true,
            segmentId: 'seg-B',
            autoApproval: approvalB,
          },
          {
            type: 'tool.update',
            toolCallId: 'call-named-segments',
            nameOnly: true,
            toolName: 'write_file',
            autoApproval: approvalB,
          },
        ],
        { now: 1 },
      );

      const segACreated = reduceDaemonTranscriptEvents(
        parked,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-named-segments',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 2 },
      );
      const segBCreated = reduceDaemonTranscriptEvents(
        segACreated,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-named-segments',
            status: 'completed',
            segmentId: 'seg-B',
          },
        ],
        { now: 3 },
      );
      expect(segBCreated.blocks[0]).toMatchObject({
        toolName: 'read_file',
        autoApproval: approvalA,
      });
      expect(segBCreated.blocks[1]).toMatchObject({
        toolName: 'write_file',
        autoApproval: approvalB,
      });
    });

    it('keeps a terminal legacy approval when a stale unsegmented snapshot arrives later', () => {
      const approvalId = '2f000000-0000-4000-8000-000000000004';
      const approved = {
        id: approvalId,
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const reviewing = {
        id: approvalId,
        source: 'policy' as const,
        result: 'reviewing' as const,
        stages: [],
      };
      const parked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-legacy-terminal',
            nameOnly: true,
            autoApproval: approved,
          },
          {
            type: 'tool.update',
            toolCallId: 'call-legacy-terminal',
            nameOnly: true,
            autoApproval: reviewing,
          },
        ],
        { now: 1 },
      );

      const created = reduceDaemonTranscriptEvents(
        parked,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-legacy-terminal',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 2 },
      );
      expect(created.blocks[0]).toMatchObject({ autoApproval: approved });
    });

    it('updates a matching segmented pending approval instead of an already created other segment block', () => {
      const approvalId = '2f000000-0000-4000-8000-000000000004';
      const reviewing = {
        id: approvalId,
        source: 'policy' as const,
        result: 'reviewing' as const,
        stages: [],
      };
      const approved = {
        id: approvalId,
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const withPendingA = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-cross',
            nameOnly: true,
            segmentId: 'seg-A',
            autoApproval: reviewing,
          },
        ],
        { now: 1 },
      );
      const withBlockB = reduceDaemonTranscriptEvents(
        withPendingA,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-cross',
            status: 'completed',
            segmentId: 'seg-B',
          },
        ],
        { now: 2 },
      );
      const updated = reduceDaemonTranscriptEvents(
        withBlockB,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-cross',
            nameOnly: true,
            autoApproval: approved,
          },
        ],
        { now: 3 },
      );
      expect(updated.blocks[0]).not.toHaveProperty('autoApproval');

      const withBlockA = reduceDaemonTranscriptEvents(
        updated,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-cross',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 4 },
      );
      expect(withBlockA.blocks[1]).toMatchObject({ autoApproval: approved });
    });

    it('targets the existing block carrying the review id instead of another segment block', () => {
      const approvalId = '2f000000-0000-4000-8000-000000000004';
      const reviewing = {
        id: approvalId,
        source: 'policy' as const,
        result: 'reviewing' as const,
        stages: [],
      };
      const approved = {
        id: approvalId,
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const pendingA = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-block-review',
            nameOnly: true,
            segmentId: 'seg-A',
            autoApproval: reviewing,
          },
        ],
        { now: 1 },
      );
      const blockA = reduceDaemonTranscriptEvents(
        pendingA,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-block-review',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 2 },
      );
      const blockB = reduceDaemonTranscriptEvents(
        blockA,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-block-review',
            status: 'completed',
            segmentId: 'seg-B',
          },
        ],
        { now: 3 },
      );
      const updated = reduceDaemonTranscriptEvents(
        blockB,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-block-review',
            nameOnly: true,
            autoApproval: approved,
          },
        ],
        { now: 4 },
      );

      expect(updated.blocks[0]).toMatchObject({ autoApproval: approved });
      expect(updated.blocks[1]).not.toHaveProperty('autoApproval');
    });

    it('keeps a terminal approval when a stale unsegmented review updates an existing block', () => {
      const approvalId = '2f000000-0000-4000-8000-000000000004';
      const approved = {
        id: approvalId,
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const reviewing = {
        id: approvalId,
        source: 'policy' as const,
        result: 'reviewing' as const,
        stages: [],
      };
      const parked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-terminal-block',
            nameOnly: true,
            autoApproval: approved,
          },
        ],
        { now: 1 },
      );
      const created = reduceDaemonTranscriptEvents(
        parked,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-terminal-block',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 2 },
      );
      const stale = reduceDaemonTranscriptEvents(
        created,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-terminal-block',
            nameOnly: true,
            autoApproval: reviewing,
          },
          {
            type: 'tool.update',
            toolCallId: 'call-terminal-block',
            status: 'completed',
            autoApproval: reviewing,
          },
        ],
        { now: 3 },
      );

      expect(stale.blocks[0]).toMatchObject({ autoApproval: approved });
    });

    it('routes an unsegmented normal update to the block carrying the matching review id', () => {
      const approvalId = '2f000000-0000-4000-8000-000000000004';
      const reviewing = {
        id: approvalId,
        source: 'policy' as const,
        result: 'reviewing' as const,
        stages: [],
      };
      const approved = {
        id: approvalId,
        source: 'policy' as const,
        result: 'approved' as const,
        stages: [],
      };
      const pendingA = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-block-update',
            nameOnly: true,
            segmentId: 'seg-A',
            autoApproval: reviewing,
          },
        ],
        { now: 1 },
      );
      const blockA = reduceDaemonTranscriptEvents(
        pendingA,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-block-update',
            status: 'completed',
            segmentId: 'seg-A',
          },
        ],
        { now: 2 },
      );
      const blockB = reduceDaemonTranscriptEvents(
        blockA,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-block-update',
            status: 'completed',
            segmentId: 'seg-B',
          },
        ],
        { now: 3 },
      );
      const updated = reduceDaemonTranscriptEvents(
        blockB,
        [
          {
            type: 'tool.update',
            toolCallId: 'call-block-update',
            status: 'completed',
            autoApproval: approved,
          },
        ],
        { now: 4 },
      );

      expect(updated.blocks[0]).toMatchObject({ autoApproval: approved });
      expect(updated.blocks[1]).not.toHaveProperty('autoApproval');
    });

    function pendingApproval(
      toolCallId: string,
      result: 'approved' | 'blocked' = 'approved',
    ): DaemonUiEvent {
      return {
        type: 'tool.update',
        toolCallId,
        nameOnly: true,
        autoApproval: {
          id: '2f000000-0000-4000-8000-000000000004',
          source: 'policy',
          result,
          stages: [],
        },
      };
    }

    it('refreshes pending approvals in place and evicts the oldest insertion at 256', () => {
      const key = (callId: string) => JSON.stringify([null, callId]);
      const full = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
        pendingApproval('z-first'),
        ...Array.from({ length: 255 }, (_, i) => pendingApproval(String(i))),
      ]);
      expect(Object.keys(full.pendingAutoApprovalByCallId)).toHaveLength(256);
      const refreshed = reduceDaemonTranscriptEvents(full, [
        pendingApproval('0', 'blocked'),
      ]);
      const pending = refreshed.pendingAutoApprovalByCallId;
      expect(Object.keys(pending)).toEqual(
        Object.keys(full.pendingAutoApprovalByCallId),
      );
      expect(pending[key('z-first')]?.result).toBe('approved');
      expect(pending[key('0')]?.result).toBe('blocked');

      const overflow = reduceDaemonTranscriptEvents(refreshed, [
        pendingApproval('255'),
      ]);
      const remaining = overflow.pendingAutoApprovalByCallId;
      expect(Object.keys(remaining)).toHaveLength(256);
      expect(remaining[key('z-first')]).toBeUndefined();
      expect(remaining[key('0')]?.result).toBe('blocked');
      expect(remaining[key('255')]?.result).toBe('approved');
    });

    it('clears pending tool names and approvals on rewind and freezes both maps', () => {
      const withUserAndParked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          { type: 'user.text.delta', text: 'hello' },
          pendingApproval('stale-call'),
          ...normalizeDaemonEvent(
            lifecycleEnvelope({
              id: 2,
              callId: 'stale-call',
              toolName: 'read_file',
            }),
          ),
        ],
        { now: 1 },
      );

      expect(
        Object.keys(withUserAndParked.pendingAutoApprovalByCallId),
      ).toEqual([JSON.stringify([null, 'stale-call'])]);
      expect(
        Object.isFrozen(withUserAndParked.pendingAutoApprovalByCallId),
      ).toBe(true);
      expect(Object.isFrozen(withUserAndParked.pendingToolNameByCallId)).toBe(
        true,
      );
      expect(() => {
        (withUserAndParked.pendingToolNameByCallId as Record<string, string>)[
          'mutate'
        ] = 'bad';
      }).toThrow(TypeError);

      const rewound = reduceDaemonTranscriptEvents(
        withUserAndParked,
        [
          {
            type: 'session.rewound',
            targetTurnIndex: 0,
            filesChanged: [],
            filesFailed: [],
          },
        ],
        { now: 2 },
      );

      expect(Object.keys(rewound.pendingAutoApprovalByCallId)).toHaveLength(0);
      expect(Object.isFrozen(rewound.pendingAutoApprovalByCallId)).toBe(true);
      expect(Object.keys(rewound.pendingToolNameByCallId)).toHaveLength(0);
      expect(Object.isFrozen(rewound.pendingToolNameByCallId)).toBe(true);

      const afterRewindCreate = reduceDaemonTranscriptEvents(
        rewound,
        normalizeDaemonEvent({
          v: 1,
          id: 3,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'stale-call',
              status: 'completed',
            },
          },
        }),
        { now: 3 },
      );
      expect(afterRewindCreate.blocks[0]).toMatchObject({
        kind: 'tool',
        toolCallId: 'stale-call',
      });
      expect(afterRewindCreate.blocks[0]).not.toHaveProperty('autoApproval');
      expect(
        (afterRewindCreate.blocks[0] as DaemonToolTranscriptBlock).toolName,
      ).toBeUndefined();
    });
  });
});

describe('tool lifecycle naming conformance fixture', () => {
  it('terminal formatter ignores name-only events from the tool-lifecycle-name-only conformance fixture', async () => {
    const {
      DAEMON_UI_CONFORMANCE_FIXTURES,
      normalizeDaemonEvent: normalize,
      daemonUiEventToTerminalText: toTerminalText,
    } = await import('../src/daemon/ui/index.js');

    const fixture = DAEMON_UI_CONFORMANCE_FIXTURES.find(
      (fx) => fx.name === 'tool-lifecycle-name-only',
    );
    expect(fixture).toBeDefined();

    const events = fixture!.envelopes.flatMap((env) =>
      normalize(env as never, fixture!.normalizeOptions ?? {}),
    );
    const nameOnlyEvents = events.filter(
      (event) => event.type === 'tool.update' && event.nameOnly === true,
    );
    expect(nameOnlyEvents).toHaveLength(2);
    for (const event of nameOnlyEvents) {
      expect(toTerminalText(event)).toBe('');
    }
    const rendered = events.map((event) => toTerminalText(event)).join('\n');
    expect(rendered).not.toContain('ghost_tool');
    expect(rendered).not.toContain('undefined');
  });

  it('conformance fixture keeps metadata-only autoApproval frames out of cards and terminal output', async () => {
    const {
      DAEMON_UI_CONFORMANCE_FIXTURES,
      normalizeDaemonEvent: normalize,
      daemonUiEventToTerminalText: toTerminalText,
    } = await import('../src/daemon/ui/index.js');

    const fixture = DAEMON_UI_CONFORMANCE_FIXTURES.find(
      (fx) => fx.name === 'auto-approval-name-only',
    );
    expect(fixture).toBeDefined();

    const events = fixture!.envelopes.flatMap((env) =>
      normalize(env as never, fixture!.normalizeOptions ?? {}),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'tool.update',
      toolCallId: 'approval-orphan',
      toolName: 'Bash',
      nameOnly: true,
      autoApproval: { source: 'classifier', result: 'approved' },
    });
    expect(toTerminalText(events[0])).toBe('');
    const rendered = events.map(toTerminalText).join('\n');
    for (const phrase of [
      'approval-orphan',
      'Bash',
      'approved',
      'classifier',
    ]) {
      expect(rendered).not.toContain(phrase);
    }
  });
});
