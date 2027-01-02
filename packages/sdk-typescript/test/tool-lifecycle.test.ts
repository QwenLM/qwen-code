/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { normalizeDaemonEvent } from '../src/daemon/ui/normalizer.js';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '../src/daemon/ui/transcript.js';
import { describe, expect, it } from 'vitest';
import {
  createToolLifecycleState,
  extractToolLifecycle,
  reduceToolLifecycle,
} from '../src/daemon/ui/tool-lifecycle.js';
const started = {
  v: 1,
  kind: 'tool',
  sessionId: 's',
  executionId: 'e',
  callId: 'c',
  toolName: 'shell',
  phase: 'started',
  executionStatus: 'running',
  startedAt: 100,
};
const ended = {
  ...started,
  phase: 'ended',
  executionStatus: 'success',
  endedAt: 120,
  executionDurationMs: 20,
  outcome: 'error',
};
const frame = (event: unknown) => ({
  sessionUpdate: 'tool_call_update',
  toolCallId: 'c',
  _meta: { toolLifecycle: event },
});
describe('tool lifecycle', () => {
  it('does not create or overwrite Chat cards for metadata-only updates, including unknown versions', () => {
    for (const payload of [started, { ...started, v: 2 }]) {
      const events = normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: { update: frame(payload) },
      });
      // A recognised lifecycle frame carries the late name for an existing
      // block; neither case may create a card.
      expect(
        reduceDaemonTranscriptEvents(createDaemonTranscriptState(), events)
          .blocks,
      ).toHaveLength(0);
    }
    expect(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: { update: frame({ ...started, v: 2 }) },
      }),
    ).toEqual([]);
    expect(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: { update: frame(started) },
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'tool.update',
        toolCallId: 'c',
        toolName: 'shell',
        nameOnly: true,
      }),
    ]);
    expect(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            ...frame(started),
            status: 'completed',
            title: 'Output retained',
          },
        },
      }),
    ).toHaveLength(1);
  });
  it('keeps metadata-only autoApproval frames out of cards and attaches them on create', () => {
    const autoApproval = {
      id: '2f000000-0000-4000-8000-000000000003',
      source: 'classifier',
      result: 'approved',
      stages: [],
    };
    const metadata = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c',
          _meta: { toolName: 'shell', autoApproval },
        },
      },
    });
    expect(metadata).toEqual([
      expect.objectContaining({
        type: 'tool.update',
        toolCallId: 'c',
        toolName: 'shell',
        autoApproval,
        nameOnly: true,
      }),
    ]);
    expect(
      reduceDaemonTranscriptEvents(createDaemonTranscriptState(), metadata)
        .blocks,
    ).toHaveLength(0);

    const text = (id: number, value: string) =>
      normalizeDaemonEvent({
        id,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: value },
          },
        },
      });
    const create = normalizeDaemonEvent({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c',
          status: 'in_progress',
          kind: 'execute',
          title: 'Run shell',
        },
      },
    });
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      ...text(2, 'before '),
      ...metadata,
      ...text(3, 'after'),
      ...create,
    ]);
    expect(
      state.blocks.filter((block) => block.kind === 'assistant'),
    ).toHaveLength(1);
    expect(state.blocks.filter((block) => block.kind === 'tool')).toEqual([
      expect.objectContaining({
        toolCallId: 'c',
        status: 'in_progress',
        toolName: 'shell',
        autoApproval,
      }),
    ]);
  });

  it('drops metadata-only frames without a call id or without a name or snapshot', () => {
    const autoApproval = {
      id: '2f000000-0000-4000-8000-000000000004',
      source: 'classifier',
      result: 'approved',
      stages: [],
    };
    expect(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            _meta: { toolName: 'Bash', autoApproval },
          },
        },
      }),
    ).toEqual([]);
    expect(
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'abc',
            _meta: { toolLifecycle: { v: 1, kind: 'tool' } },
          },
        },
      }),
    ).toEqual([]);
  });

  it('names a status-bearing frame from the lifecycle metadata alone', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c',
          status: 'completed',
          _meta: { toolLifecycle: { ...ended, toolName: 'read_file' } },
        },
      },
    });
    const { blocks } = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: 'tool', toolName: 'read_file' });
  });
  it('validates execution boundaries and preserves independent call outcome', () => {
    expect(extractToolLifecycle(frame(ended))).toMatchObject({
      executionStatus: 'success',
      outcome: 'error',
    });
    for (const event of [
      { ...started, v: 2 },
      { ...started, startedAt: Infinity },
      { ...started, endedAt: 120 },
      { ...ended, endedAt: 99 },
      { ...ended, executionDurationMs: -1 },
      { ...ended, executionStatus: 'not_started' },
    ])
      expect(extractToolLifecycle(frame(event))).toBeUndefined();
    const noExecution = {
      v: 1,
      kind: 'tool',
      sessionId: 's',
      executionId: 'n',
      callId: 'c',
      toolName: 'shell',
      phase: 'ended',
      executionStatus: 'not_started',
      endedAt: 120,
      outcome: 'cancelled',
    };
    expect(extractToolLifecycle(frame(noExecution))).toEqual(noExecution);
  });
  it('keeps replay unknown, terminals sticky, duplicates inert and conflicts explicit', () => {
    let state = reduceToolLifecycle(
      createToolLifecycleState(),
      frame(started),
      { source: 'replay' },
    );
    expect([...state.entries.values()][0]?.status).toBe('unknown');
    state = reduceToolLifecycle(state, frame(ended), { source: 'live' });
    expect(reduceToolLifecycle(state, frame(started), { source: 'live' })).toBe(
      state,
    );
    expect(reduceToolLifecycle(state, frame(ended), { source: 'replay' })).toBe(
      state,
    );
    const conflict = reduceToolLifecycle(
      state,
      frame({ ...ended, outcome: 'success' }),
      { source: 'live' },
    );
    expect([...conflict.entries.values()][0]).toMatchObject({
      event: ended,
      conflicted: true,
    });
    const terminalFirst = reduceToolLifecycle(
      createToolLifecycleState(),
      frame(ended),
      { source: 'replay' },
    );
    expect(
      reduceToolLifecycle(terminalFirst, frame(started), { source: 'live' }),
    ).toBe(terminalFirst);
  });
  it('marks not-started versus observed execution as conflicting in either arrival order', () => {
    const { startedAt: _start, ...base } = started;
    const notStarted = {
      ...base,
      phase: 'ended',
      executionStatus: 'not_started',
      endedAt: 120,
      outcome: 'cancelled',
    };
    for (const pair of [
      [started, notStarted],
      [notStarted, started],
    ]) {
      let state = createToolLifecycleState();
      for (const event of pair)
        state = reduceToolLifecycle(state, frame(event), { source: 'replay' });
      expect([...state.entries.values()][0]?.conflicted).toBe(true);
    }
  });
  it('isolates owner, subagent and occurrences with reused call IDs and bounds memory', () => {
    let state = createToolLifecycleState();
    for (const event of [
      started,
      { ...started, subagentId: 'child' },
      { ...started, sessionId: 'other' },
      { ...started, executionId: 'next-round' },
    ])
      state = reduceToolLifecycle(state, frame(event), { source: 'live' });
    expect(state.entries.size).toBe(4);
    for (let i = 0; i < 300; i++)
      state = reduceToolLifecycle(
        state,
        frame({ ...started, executionId: `${i}` }),
        { source: 'replay' },
      );
    expect(state.entries.size).toBe(256);
  });

  it('forwards subagentId and caps oversized toolName on name-only lifecycle events', () => {
    const longName = `mcp__server__${'a'.repeat(500)}`;
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c',
          _meta: {
            parentToolCallId: 'parent-1',
            toolLifecycle: {
              ...started,
              subagentId: 'subagent-9',
              toolName: longName,
            },
          },
        },
      },
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'tool.update',
        toolCallId: 'c',
        subagentId: 'subagent-9',
        parentToolCallId: 'parent-1',
        nameOnly: true,
        toolName: longName.slice(0, 256),
      }),
    ]);
  });

  it('ignores a late reviewing autoApproval frame after a terminal decision for the same review', () => {
    const reviewId = '2f000000-0000-4000-8000-000000000031';
    const reviewing = {
      id: reviewId,
      source: 'classifier' as const,
      result: 'reviewing' as const,
      stages: [],
    };
    const approved = { ...reviewing, result: 'approved' as const };
    const nextReviewing = {
      ...reviewing,
      id: '2f000000-0000-4000-8000-000000000032',
    };
    let state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      ...normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'c',
            status: 'in_progress',
            kind: 'execute',
            title: 'Run',
          },
        },
      }),
      ...normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c',
            status: 'completed',
            _meta: { autoApproval: approved },
          },
        },
      }),
      ...normalizeDaemonEvent({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c',
            _meta: { autoApproval: reviewing },
          },
        },
      }),
    ]);
    const toolBlock = () => state.blocks.find((block) => block.kind === 'tool');
    expect(toolBlock()).toMatchObject({
      status: 'completed',
      autoApproval: approved,
    });

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 4,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c',
            status: 'completed',
            _meta: { autoApproval: reviewing },
          },
        },
      }),
    );
    expect(toolBlock()).toMatchObject({ autoApproval: approved });

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 5,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c',
            _meta: { autoApproval: nextReviewing },
          },
        },
      }),
    );
    expect(toolBlock()).toMatchObject({ autoApproval: nextReviewing });
  });

  it('keeps terminal parked autoApproval snapshots over late reviewing frames', () => {
    const reviewId = '2f000000-0000-4000-8000-000000000033';
    const reviewing = {
      id: reviewId,
      source: 'classifier' as const,
      result: 'reviewing' as const,
      stages: [],
    };
    const approved = { ...reviewing, result: 'approved' as const };
    const metadata = (id: number, autoApproval: object) =>
      normalizeDaemonEvent({
        id,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c',
            _meta: { autoApproval },
          },
        },
      });
    let state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      ...metadata(1, reviewing),
      ...metadata(2, approved),
      ...metadata(3, reviewing),
    ]);
    expect(
      state.pendingAutoApprovalByCallId[JSON.stringify([null, 'c'])],
    ).toEqual(approved);

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 4,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c',
            status: 'in_progress',
            kind: 'execute',
            title: 'Run',
            _meta: { autoApproval: reviewing },
          },
        },
      }),
    );
    expect(state.blocks.find((block) => block.kind === 'tool')).toMatchObject({
      autoApproval: approved,
    });

    const nextReviewing = {
      ...reviewing,
      id: '2f000000-0000-4000-8000-000000000034',
    };
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 5,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c',
            _meta: { autoApproval: nextReviewing },
          },
        },
      }),
    );
    expect(state.blocks.find((block) => block.kind === 'tool')).toMatchObject({
      autoApproval: nextReviewing,
    });
  });
});
