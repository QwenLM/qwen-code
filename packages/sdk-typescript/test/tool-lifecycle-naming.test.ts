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

    it('bounds parked auto approval snapshots and evicts the oldest call id', () => {
      const autoApproval = {
        id: '2f000000-0000-4000-8000-000000000009',
        source: 'classifier',
        result: 'approved',
        stages: [],
      };
      let state = createDaemonTranscriptState({ now: 1 });
      for (let i = 0; i < 300; i += 1) {
        state = reduceDaemonTranscriptEvents(
          state,
          normalizeDaemonEvent({
            v: 1,
            id: i + 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: `cap-${i}`,
                _meta: { autoApproval },
              },
            },
          }),
          { now: i + 1 },
        );
      }

      expect(Object.keys(state.pendingAutoApprovalByCallId)).toHaveLength(256);
      expect(
        state.pendingAutoApprovalByCallId[JSON.stringify([null, 'cap-0'])],
      ).toBeUndefined();
      expect(
        state.pendingAutoApprovalByCallId[JSON.stringify([null, 'cap-299'])],
      ).toEqual(autoApproval);
      expect(Object.keys(state.pendingToolNameByCallId)).toHaveLength(0);
    });

    it('refreshes an already-parked auto approval snapshot in place at capacity', () => {
      const autoApproval = {
        id: '2f000000-0000-4000-8000-000000000010',
        source: 'classifier',
        result: 'reviewing',
        stages: [],
      };
      const refreshedApproval = {
        ...autoApproval,
        result: 'approved',
      };
      let state = createDaemonTranscriptState({ now: 1 });
      const frame = (id: number, callId: string, approval: object) =>
        normalizeDaemonEvent({
          v: 1,
          id,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: callId,
              _meta: { autoApproval: approval },
            },
          },
        });
      for (let i = 0; i < 256; i += 1) {
        state = reduceDaemonTranscriptEvents(
          state,
          frame(i + 1, `cap-${i}`, autoApproval),
          { now: i + 1 },
        );
      }
      state = reduceDaemonTranscriptEvents(
        state,
        frame(999, 'cap-10', refreshedApproval),
        { now: 2 },
      );

      expect(Object.keys(state.pendingAutoApprovalByCallId)).toHaveLength(256);
      expect(
        state.pendingAutoApprovalByCallId[JSON.stringify([null, 'cap-0'])],
      ).toEqual(autoApproval);
      expect(
        state.pendingAutoApprovalByCallId[JSON.stringify([null, 'cap-10'])],
      ).toEqual(refreshedApproval);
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

    it('clears pendingToolNameByCallId on rewind rebuild and freezes the map on returned snapshots', () => {
      const withUserAndParked = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        [
          { type: 'user.text.delta', text: 'hello' },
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

  it('preserves rawInput and locations on status-less updates carrying _meta.autoApproval', () => {
    const rawInputEvents = normalizeDaemonEvent({
      v: 1,
      id: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'hybrid-1',
          rawInput: { command: 'ls' },
          _meta: {
            toolName: 'Bash',
            autoApproval: {
              id: '2f000000-0000-4000-8000-000000000011',
              source: 'classifier',
              result: 'approved',
              stages: [],
            },
          },
        },
      },
    });
    expect(rawInputEvents).toHaveLength(1);
    expect(rawInputEvents[0]).toMatchObject({
      type: 'tool.update',
      toolCallId: 'hybrid-1',
      rawInput: { command: 'ls' },
      autoApproval: { source: 'classifier', result: 'approved' },
    });
    expect(
      (rawInputEvents[0] as { nameOnly?: boolean }).nameOnly,
    ).toBeUndefined();

    const locationsEvents = normalizeDaemonEvent({
      v: 1,
      id: 2,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'hybrid-2',
          locations: [{ path: '/repo/a.ts', line: 5 }],
          _meta: {
            toolName: 'Read',
            autoApproval: {
              id: '2f000000-0000-4000-8000-000000000012',
              source: 'policy',
              result: 'approved',
              stages: [],
            },
          },
        },
      },
    });
    expect(locationsEvents).toHaveLength(1);
    expect(locationsEvents[0]).toMatchObject({
      type: 'tool.update',
      toolCallId: 'hybrid-2',
      locations: [{ path: '/repo/a.ts', line: 5 }],
      autoApproval: { source: 'policy', result: 'approved' },
    });
    expect(
      (locationsEvents[0] as { nameOnly?: boolean }).nameOnly,
    ).toBeUndefined();
  });
});
