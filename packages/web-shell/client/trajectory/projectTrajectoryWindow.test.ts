/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { createTranscriptReplayMachine } from '@qwen-code/acp-bridge/transcriptReplay';
import { buildTrajectory } from './buildTrajectory';
import {
  buildTrajectoryLayout,
  trajectoryRowsInRange,
  visibleTrajectoryRows,
} from './buildTrajectoryLayout';
import { projectTrajectoryWindow } from './projectTrajectoryWindow';
import { chatTarget, trajectoryTarget } from './trajectory-links';
import type {
  TrajectoryEntry,
  TrajectoryRequestRow,
  TrajectoryToolRow,
} from './types';
import type { DaemonMessage } from '../adapters/messageTypes';
import transcriptPage from './__fixtures__/transcript-page.json' with { type: 'json' };

/**
 * One page of a real session, fetched from `GET /session/:id/transcript` on a
 * `qwen serve` daemon: a prompt, two model rounds, two tool calls and the
 * managed memory extractor's delegated round.
 */
const REAL_PAGE = transcriptPage.events as unknown as DaemonEvent[];

function sessionUpdate(update: Record<string, unknown>): DaemonEvent {
  return { v: 1, type: 'session_update', data: update };
}

function text(
  role: 'user_message_chunk' | 'agent_message_chunk',
  value: string,
  recordId = 'rec-1',
): DaemonEvent {
  return sessionUpdate({
    sessionUpdate: role,
    content: { type: 'text', text: value },
    _meta: {
      qwenTranscript: {
        sourceRecordIds: [recordId],
        segmentId: `${recordId}:0`,
      },
      'qwen.session.recordId': recordId,
    },
  });
}

function timingFrame(
  timing: Record<string, unknown>,
  recordId = 'rec-timing',
): DaemonEvent {
  return sessionUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: { timing, 'qwen.session.recordId': recordId },
  });
}

function toolCall(
  kind: 'tool_call' | 'tool_call_update',
  callId: string,
  recordId: string,
  fields: Record<string, unknown>,
): DaemonEvent {
  return sessionUpdate({
    sessionUpdate: kind,
    toolCallId: callId,
    _meta: {
      qwenTranscript: {
        sourceRecordIds: [recordId],
        segmentId: recordId,
      },
      'qwen.session.recordId': recordId,
    },
    ...fields,
  });
}

const timings = (entries: readonly TrajectoryEntry[]) =>
  entries.flatMap((entry) => (entry.kind === 'timing' ? [entry] : []));

const shapeOf = (entries: readonly TrajectoryEntry[]) =>
  entries.map((entry) =>
    entry.kind === 'timing'
      ? `timing:${entry.timing.kind}`
      : entry.kind === 'usage'
        ? 'usage'
        : `block:${entry.block.kind}`,
  );

describe('Workflow origins', () => {
  const agent = 'workflow-agent-0123456789abcdef-batch-east';
  const workflow = (
    toolCallId: string,
    overrides: Record<string, unknown> = {},
  ) =>
    sessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId,
      toolName: 'workflow',
      title: 'Workflow',
      status: 'completed',
      _meta: { agent: { kind: 'root', depth: 0, agentName: '/root' } },
      ...overrides,
    });
  const child = timingFrame(
    {
      kind: 'request',
      durationMs: 17,
      subagentId: agent,
      promptId: `s#${agent}#1`,
    },
    'child',
  );
  const read = sessionUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'read',
    toolName: 'read_file',
    title: 'Read',
    status: 'completed',
    _meta: {
      parentToolCallId: 'batch-east',
      agent: { kind: 'subagent', depth: 1, agentName: '/root/workflow' },
    },
  });
  const first = [
    text('user_message_chunk', 'launch', 'one'),
    timingFrame({ kind: 'request', durationMs: 100 }, 'launch'),
    workflow('batch-east'),
  ];
  const second = [
    text('user_message_chunk', 'follow up', 'two'),
    timingFrame({ kind: 'request', durationMs: 200 }, 'follow'),
    workflow('other'),
    child,
    read,
    timingFrame({
      kind: 'tool',
      durationMs: 3,
      callId: 'read',
      promptId: `s#${agent}#1`,
    }),
    timingFrame(
      {
        kind: 'request',
        durationMs: 23,
        subagentId: 'workflow-agent-fedcba9876543210-other',
      },
      'local',
    ),
  ];
  const replay = (events: DaemonEvent[]) =>
    buildTrajectory(projectTrajectoryWindow(events));

  it.each(['call_0', 'call_1', 'call_0:2'])(
    'keeps recorded Workflow identity when replay allocates the second ID for %s',
    (secondId) => {
      let machine = createTranscriptReplayMachine({ includeTiming: true });
      type RecordInput = Parameters<typeof machine.project>[0];
      const base = { parentUuid: null, sessionId: 's' };
      const round = (uuid: string, promptId: string): RecordInput => ({
        ...base,
        uuid,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            duration_ms: 17,
            prompt_id: promptId,
          },
        },
      });
      const launch = (turn: string, id: string): RecordInput[] => [
        {
          ...base,
          uuid: turn,
          type: 'user',
          message: { role: 'user', parts: [{ text: turn }] },
        },
        round(turn + '-request', 's########0'),
        {
          ...base,
          uuid: turn + '-launch',
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ functionCall: { name: 'workflow', id, args: {} } }],
          },
        },
      ];
      const project = (record: RecordInput) =>
        Array.from(machine.project(record), ({ update, sourceRecordId }) =>
          sessionUpdate({
            ...update,
            _meta: { ...update._meta, 'qwen.session.recordId': sourceRecordId },
          }),
        );
      const complete = (turn: string, id: string) =>
        project({
          ...base,
          uuid: turn + '-result',
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              { functionResponse: { id, name: 'workflow', response: {} } },
            ],
          },
        });
      const firstPage = launch('one', 'call_0').flatMap(project);
      machine = createTranscriptReplayMachine({
        includeTiming: true,
        initialState: machine.snapshot(),
      });
      const agentId = 'workflow-agent-0123456789abcdef-';
      const duplicate = secondId === 'call_0';
      const displayId = duplicate ? 'call_0:2' : secondId;
      const secondPage = launch('two', secondId).flatMap(project);
      if (duplicate) {
        expect(secondPage.at(-1)?.data).toMatchObject({
          sessionUpdate: 'tool_call',
          toolCallId: displayId,
          _meta: { qwenTranscript: { rawCallId: secondId } },
        });
      }
      // Persisted results address the recorded ID, not the replay display ID.
      const firstResult = complete('one', 'call_0');
      const result = complete('two', secondId);
      expect(result[0]?.data).toMatchObject({
        sessionUpdate: 'tool_call_update',
        toolCallId: displayId,
        status: 'completed',
      });
      expect(result[0]?.data).not.toHaveProperty(
        '_meta.qwenTranscript.rawCallId',
      );
      const events = [
        ...firstPage,
        ...secondPage,
        ...firstResult,
        ...result,
        ...project(round('worker', 's#' + agentId + secondId + '#1')),
        text('user_message_chunk', 'next', 'three'),
        ...project(round('earlier', 's#' + agentId + 'call_0#2')),
        ...project(round('later', 's#' + agentId + displayId + '#3')),
      ];
      const trajectory = replay(events);
      const layout = buildTrajectoryLayout(trajectory);
      const tools = trajectory.rows.filter((r) => r.kind === 'tool');
      expect(tools.map((r) => r.block.toolCallId)).toEqual([
        'call_0',
        displayId,
      ]);
      expect(tools[1]?.block.status).toBe('completed');
      expect(trajectory.turns).toHaveLength(3);
      // A literal call_0:2 is a valid origin. An allocated one is not.
      expect(layout.unresolvedParents.has('req:later')).toBe(duplicate);
      expect(layout.workflowOrigins.get('req:later')?.turnIndex).toBe(
        duplicate ? undefined : 2,
      );
      expect(tools[1]?.ambiguousCallId).toBe(duplicate ? true : undefined);
      expect(layout.workflowOrigins.has('req:worker')).toBe(false);
      expect(layout.unresolvedParents.has('req:worker')).toBe(duplicate);
      expect(
        layout.ancestors.get('req:worker')?.includes('req:two-request'),
      ).toBe(!duplicate);
      expect(layout.unresolvedParents.has('req:earlier')).toBe(duplicate);
      expect(layout.workflowOrigins.get('req:earlier')?.turnIndex).toBe(
        duplicate ? undefined : 1,
      );
    },
  );

  it('recognizes an earlier call without changing counts, row order or folds', () => {
    const trajectory = replay([...first, ...second]);
    const layout = buildTrajectoryLayout(trajectory);
    const children = ['req:child', 'tool:read'];
    expect(trajectory.turns.map((turn) => turn.requestMs)).toEqual([100, 200]);
    expect(trajectory.rows[2]).toMatchObject({
      key: 'tool:batch-east',
      subagentSummary: { requests: 1, requestMs: 17, tools: 1 },
    });
    expect(trajectory.rows[5]).toMatchObject({
      key: 'tool:other',
      subagentSummary: { requests: 1, requestMs: 23, tools: 0 },
    });
    expect(layout.rows.map((entry) => entry.key)).toEqual([
      'turn:user:one:0',
      'user:one:0',
      'req:launch',
      'tool:batch-east',
      'turn:user:two:0',
      'user:two:0',
      'req:follow',
      'tool:other',
      ...children,
      'req:local',
    ]);
    expect(layout.ancestors.get('req:local')).toEqual([
      'turn:user:two:0',
      'req:follow',
    ]);
    for (const key of children) {
      expect(layout.ancestors.get(key)).toEqual(['turn:user:two:0']);
    }
    const range = trajectoryRowsInRange(layout, new Set(children));
    expect(range.map((entry) => entry.key)).toEqual([
      'turn:user:two:0',
      'user:two:0',
      ...children,
    ]);
    expect(
      visibleTrajectoryRows(
        layout,
        range,
        new Set(['req:launch', 'turn:user:one:0']),
      ),
    ).toEqual(range);
    expect(
      visibleTrajectoryRows(layout, range, new Set(['turn:user:two:0'])).map(
        (entry) => entry.key,
      ),
    ).toEqual(['turn:user:two:0']);
    expect([...layout.unresolvedParents]).toEqual([]);
    expect([...layout.workflowOrigins.keys()]).toEqual(children);
    for (const key of children) {
      expect(layout.workflowOrigins.get(key)).toBe(trajectory.rows[2]);
    }
  });

  it('keeps a visible parent local in a partial first turn without a request group', () => {
    const trajectory = replay([workflow('batch-east'), child, read]);
    expect(trajectory.turns).toMatchObject([{ partial: true }]);
    const layout = buildTrajectoryLayout(trajectory);
    expect(layout.unresolvedParents.size).toBe(0);
    expect(layout.workflowOrigins.size).toBe(0);
    for (const key of ['req:child', 'tool:read']) {
      expect(layout.ancestors.get(key)).toEqual(['turn:ordinal:1']);
    }
  });

  it.each([
    { toolName: 'Workflow' },
    { toolName: 'tool_call', rawInput: { name: 'workflow' } },
  ])('recognizes a Workflow by its resolved tool name: %j', (wire) => {
    const trajectory = replay([
      ...first.slice(0, 2),
      workflow('batch-east', wire),
      ...second,
    ]);
    const layout = buildTrajectoryLayout(trajectory);
    expect([...layout.workflowOrigins.keys()]).toEqual([
      'req:child',
      'tool:read',
    ]);
    expect(layout.unresolvedParents.size).toBe(0);
  });

  it('recomputes origins when history enters or leaves the loaded window', () => {
    for (const prefix of [[], first, []]) {
      const layout = buildTrajectoryLayout(replay([...prefix, ...second]));
      expect([...layout.unresolvedParents]).toEqual(
        prefix.length ? [] : ['req:child', 'tool:read'],
      );
      expect(layout.workflowOrigins.size).toBe(prefix.length ? 2 : 0);
    }
  });

  it('rejects a call ID repeated even after the children in another turn', () => {
    const entries = projectTrajectoryWindow([
      ...first,
      ...second,
      text('user_message_chunk', 'third', 'three'),
    ]);
    const spawn = entries[2]!;
    if (spawn.kind !== 'block' || spawn.block.kind !== 'tool')
      throw new Error('Expected Workflow');
    entries.push({
      kind: 'block',
      block: { ...spawn.block, id: 'duplicate', toolName: 'task' },
    });
    const layout = buildTrajectoryLayout(buildTrajectory(entries));
    expect([...layout.unresolvedParents]).toEqual(['req:child', 'tool:read']);
    expect(layout.workflowOrigins.size).toBe(0);
  });

  it.each([
    { toolName: 'task' },
    { toolName: 'tool_call', rawInput: { name: 'task' } },
    { agent: { kind: 'root', depth: 1, agentName: '/root' } },
    { toolName: undefined },
    { parentToolCallId: 'outer' },
    { parentBlockId: 'outer' },
    { subagentType: 'explore' },
    { agent: { kind: 'subagent', depth: 1, agentName: '/root/explore' } },
  ])('rejects incompatible parent metadata: %j', (change) => {
    const trajectory = replay([...first, ...second]);
    const parent = trajectory.rows[2]!;
    if (parent.kind !== 'tool') throw new Error('Expected Workflow');
    Object.assign(parent.block, change);
    const layout = buildTrajectoryLayout(trajectory);
    expect(layout.workflowOrigins.size).toBe(0);
    expect(layout.unresolvedParents.has('req:child')).toBe(true);
    expect(layout.unresolvedParents.has('tool:read')).toBe(true);
  });

  it('rejects starts reusing one ID across independently replayed pages', () => {
    const start = (uuid: string) =>
      Array.from(
        createTranscriptReplayMachine().project({
          uuid,
          type: 'assistant',
          sessionId: 's',
          parentUuid: null,
          message: {
            role: 'model',
            parts: [
              {
                functionCall: { name: 'workflow', id: 'batch-east', args: {} },
              },
            ],
          },
        }),
        ({ update }) => sessionUpdate({ ...update }),
      );
    const trajectory = replay([
      ...first.slice(0, 2),
      ...start('launch-a'),
      ...second.slice(0, 2),
      ...start('launch-b'),
      text('user_message_chunk', 'third', 'three'),
      child,
      read,
    ]);
    const layout = buildTrajectoryLayout(trajectory);
    expect([...layout.unresolvedParents]).toEqual(['req:child', 'tool:read']);
    expect(layout.workflowOrigins.size).toBe(0);
  });

  it('does not let a later start claim a result-created block across pages', () => {
    const result = workflow('batch-east', {
      sessionUpdate: 'tool_call_update',
      rawOutput: { output: 'earlier result' },
    });
    const trajectory = replay([
      ...first.slice(0, 2),
      result,
      ...second.slice(0, 2),
      workflow('batch-east', { status: 'in_progress' }),
      text('user_message_chunk', 'third', 'three'),
      child,
      read,
    ]);
    expect(trajectory.rows[2]).toMatchObject({
      turnIndex: 1,
      block: { rawOutput: { output: 'earlier result' } },
    });
    const layout = buildTrajectoryLayout(trajectory);
    expect(layout.workflowOrigins.size).toBe(0);
    expect([...layout.unresolvedParents]).toEqual(['req:child', 'tool:read']);
  });

  it('allows a name-only lifecycle frame before a start and its result', () => {
    const name = sessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'batch-east',
      _meta: {
        toolLifecycle: {
          v: 1,
          kind: 'tool',
          phase: 'started',
          executionStatus: 'running',
          startedAt: 1,
          executionId: 'exec',
          sessionId: 's',
          callId: 'batch-east',
          toolName: 'workflow',
        },
      },
    });
    const trajectory = replay([
      ...first.slice(0, 2),
      name,
      workflow('batch-east', { toolName: undefined, status: 'in_progress' }),
      sessionUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'batch-east',
        status: 'completed',
      }),
      ...second,
    ]);
    const layout = buildTrajectoryLayout(trajectory);
    expect([...layout.workflowOrigins.keys()]).toEqual([
      'req:child',
      'tool:read',
    ]);
    expect(layout.unresolvedParents.size).toBe(0);
  });

  it('does not infer an origin from a result whose start left the window', () => {
    const result = workflow('batch-east', {
      sessionUpdate: 'tool_call_update',
    });
    const layout = buildTrajectoryLayout(replay([result, ...second]));
    expect(layout.workflowOrigins.size).toBe(0);
    expect([...layout.unresolvedParents]).toEqual(['req:child', 'tool:read']);
  });

  it('accepts an explicit child tool parent without agent metadata', () => {
    const legacy = toolCall('tool_call', 'legacy', 'legacy-start', {
      toolName: 'read_file',
      title: 'Read',
      status: 'completed',
      _meta: { parentToolCallId: 'batch-east' },
    });
    const layout = buildTrajectoryLayout(
      replay([...first, ...second.slice(0, 2), legacy]),
    );
    expect(layout.workflowOrigins.get('tool:legacy')?.turnIndex).toBe(1);
  });

  it('uses a unique full ID when the rollup also sees a shorter suffix', () => {
    const trajectory = replay([...first, workflow('east'), ...second]);
    const request = trajectory.rows.find((row) => row.key === 'req:child');
    expect(request).toMatchObject({ kind: 'request', subagentId: agent });
    expect(request).not.toHaveProperty('parentToolCallId');
    const layout = buildTrajectoryLayout(trajectory);
    expect(layout.workflowOrigins.get('req:child')?.block.toolCallId).toBe(
      'batch-east',
    );
    expect(layout.unresolvedParents.has('req:child')).toBe(false);
  });

  it('does not promote a shorter suffix or backfill a later call', () => {
    const suffix = replay([workflow('east'), ...second]);
    // Generic suffix matching can still count this request against 'east'.
    // Accounting is unchanged here; display requires the full 'batch-east' ID.
    const future = replay([child, read, ...first]);
    expect(future.rows[0]).not.toHaveProperty('parentToolCallId');
    expect(future.rows.at(-1)).not.toHaveProperty('subagentSummary');
    for (const trajectory of [suffix, future]) {
      const layout = buildTrajectoryLayout(trajectory);
      expect([...layout.unresolvedParents]).toEqual(['req:child', 'tool:read']);
      expect(layout.workflowOrigins.size).toBe(0);
    }
  });

  it('keeps same-turn request timing and tool backfill behavior', () => {
    const reversed = replay([
      ...first.slice(0, 2),
      child,
      read,
      workflow('batch-east'),
    ]);
    const layout = buildTrajectoryLayout(reversed);
    expect([...layout.unresolvedParents]).toEqual(['req:child']);
    expect(layout.ancestors.get('tool:read')).toEqual([
      'turn:user:one:0',
      'req:launch',
    ]);
    expect(reversed.rows.at(-1)).not.toHaveProperty('subagentSummary');
    expect(layout.workflowOrigins.size).toBe(0);
  });
});

describe('projectTrajectoryWindow', () => {
  it('reads a real transcript page', () => {
    const entries = projectTrajectoryWindow(REAL_PAGE);

    expect(timings(entries).map((entry) => entry.timing.kind)).toEqual([
      'request',
      'tool',
      'tool',
      'request',
      'request',
    ]);
    // Blocks the SDK reducer materialized: the prompt, two rounds of
    // thought + answer, and the two tool calls.
    expect(
      entries.flatMap((entry) =>
        entry.kind === 'block' ? [entry.block.kind] : [],
      ),
    ).toEqual([
      'user',
      'thought',
      'assistant',
      'tool',
      'tool',
      'thought',
      'assistant',
    ]);
  });

  it('places each frame where its telemetry record was written', () => {
    expect(shapeOf(projectTrajectoryWindow(REAL_PAGE))).toEqual([
      'block:user',
      // The round's frame precedes everything that round produced.
      'timing:request',
      'block:thought',
      'block:assistant',
      'usage',
      'block:tool',
      'block:tool',
      // Tool frames land after their calls and before the next round.
      'timing:tool',
      'timing:tool',
      'timing:request',
      'block:thought',
      'block:assistant',
      'usage',
      // The turn's delegated round, reported after the main session finished.
      'timing:request',
    ]);
  });

  it('gives tools no start time on a page recorded before starts were', () => {
    // A tool frame carries a start only when the session recorded one, and
    // this session predates that. Nothing downstream may invent one.
    const toolFrames = timings(projectTrajectoryWindow(REAL_PAGE)).filter(
      (entry) => entry.timing.kind === 'tool',
    );

    expect(toolFrames.map((frame) => frame.timing.startedAt)).toEqual([
      undefined,
      undefined,
    ]);
    for (const frame of toolFrames) {
      expect(frame.timing.durationMs).toBeGreaterThan(0);
    }
  });

  it('preserves a recorded start and measured zero duration through projection', () => {
    const timing = {
      kind: 'tool',
      callId: 'measured-call',
      startedAt: 1_760_000_000_000,
      durationMs: 0,
      toolStatus: 'cancelled',
    };
    expect(timings(projectTrajectoryWindow([timingFrame(timing)]))).toEqual([
      expect.objectContaining({ timing }),
    ]);
  });

  it('carries the record id a frame was stamped with', () => {
    const [first] = timings(projectTrajectoryWindow(REAL_PAGE));
    expect(first?.recordId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('leaves a delegated run’s token total out of the round entries', () => {
    // A subagent tool result reports the whole delegated run's tokens, tagged
    // with the tool call that spawned it. Taken as a round entry it would be
    // read as the next main-session request's counts.
    const delegated = sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        usage: { inputTokens: 900, outputTokens: 90, totalTokens: 990 },
        parentToolCallId: 'call-agent',
      },
    });
    const own = sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: { usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } },
    });

    const entries = projectTrajectoryWindow([
      text('user_message_chunk', 'go'),
      delegated,
      own,
    ]);

    expect(
      entries.flatMap((entry) =>
        entry.kind === 'usage' ? [entry.usage.inputTokens] : [],
      ),
    ).toEqual([10]);
  });

  it('keeps a frame out of the block stream', () => {
    const entries = projectTrajectoryWindow([
      text('user_message_chunk', 'hi'),
      timingFrame({ kind: 'request', durationMs: 10, status: 'ok' }),
    ]);

    expect(entries.filter((entry) => entry.kind === 'block')).toHaveLength(1);
    expect(timings(entries)).toHaveLength(1);
  });

  it('ignores a frame with no recorded duration', () => {
    const entries = projectTrajectoryWindow([
      timingFrame({ kind: 'request', status: 'ok' }),
      timingFrame({ kind: 'request', durationMs: -1 }),
      timingFrame({ kind: 'request', durationMs: 'slow' }),
      timingFrame({ kind: 'nonsense', durationMs: 5 }),
      timingFrame({ kind: 'tool', durationMs: 5, callId: 'call_a' }),
    ]);

    // A duration is the one value a frame exists to carry, so a frame without
    // a usable one is not a measurement at all.
    expect(shapeOf(entries)).toEqual(['timing:tool']);
  });

  it('pairs nothing with a tool frame that names no call', () => {
    const entries = projectTrajectoryWindow([
      timingFrame({ kind: 'tool', durationMs: 5 }),
    ]);

    expect(buildTrajectory(entries).rows).toHaveLength(0);
  });

  it('keeps the window readable around an event it cannot parse', () => {
    const entries = projectTrajectoryWindow([
      text('user_message_chunk', 'first'),
      { v: 1, type: 'session_update', data: null } as unknown as DaemonEvent,
      { v: 1, type: 'session_update' } as unknown as DaemonEvent,
      text('agent_message_chunk', 'second', 'rec-2'),
    ]);

    // The normalizer surfaces an unreadable frame as its own diagnostic row
    // rather than throwing, so both real messages still arrive intact.
    const texts = entries.flatMap((entry) =>
      entry.kind === 'block' && 'text' in entry.block ? [entry.block.text] : [],
    );
    expect(texts[0]).toBe('first');
    expect(texts.at(-1)).toBe('second');
  });

  it('holds a daemon error out of the stream unless it ended the turn', () => {
    const errorData = { message: 'boom', recoverable: false };
    const quiet = projectTrajectoryWindow([
      { v: 1, type: 'error', data: errorData } as DaemonEvent,
    ]);
    const fatal = projectTrajectoryWindow([
      { v: 1, type: 'turn_error', data: errorData } as DaemonEvent,
    ]);

    expect(quiet).toHaveLength(0);
    expect(fatal.length).toBeGreaterThan(0);
  });

  it('projects a large window', () => {
    const events: DaemonEvent[] = [];
    for (let i = 0; i < 400; i += 1) {
      events.push(
        timingFrame({ kind: 'request', durationMs: 5, status: 'ok' }, `t-${i}`),
        text('agent_message_chunk', `round ${i}`, `rec-${i}`),
      );
    }

    const entries = projectTrajectoryWindow(events);
    expect(entries).toHaveLength(800);
    expect(timings(entries)).toHaveLength(400);
  });

  describe('page boundaries', () => {
    // Index 2 is the assistant record whose request frame is the event before
    // it: the split the in-place-frame contract exists to survive. Index 7
    // lands between a round's tool calls and the frames that measured them,
    // and index 11 between a round's frame and the text it produced.
    const SPLITS = [2, 7, 11];
    const identify = (entries: readonly TrajectoryEntry[]) =>
      entries.flatMap((entry) =>
        entry.kind === 'timing'
          ? [
              `${entry.timing.kind}:${entry.timing.responseId ?? entry.timing.callId}`,
            ]
          : [],
      );

    it('loses no frame to a split, and invents none', () => {
      const whole = identify(projectTrajectoryWindow(REAL_PAGE));
      expect(whole).toHaveLength(5);

      for (const index of SPLITS) {
        // Each half is projected on its own, the way two fetched pages are
        // before the panel has both. Their frames together must be the run's.
        const older = projectTrajectoryWindow(REAL_PAGE.slice(0, index));
        const newer = projectTrajectoryWindow(REAL_PAGE.slice(index));
        expect([...identify(older), ...identify(newer)]).toEqual(whole);
      }
    });

    it('reads a half that lost the frames for what it holds', () => {
      // The older half keeps the request frame; the newer half keeps the
      // records it measured. Neither half may mis-pair what it still has.
      const older = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE.slice(0, 2)),
      );
      const newer = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE.slice(2)),
      );

      expect(older.rows.map((row) => row.kind)).toEqual(['user', 'request']);
      expect(older.turns[0]?.requestCount).toBe(1);

      // Orphaned of its frame, the round's text is still a row — with no
      // request to belong to rather than the next round's.
      expect(newer.rows[0]).toMatchObject({ kind: 'message' });
      expect(newer.rows[0]?.requestIndex).toBeUndefined();
      expect(newer.turns[0]?.partial).toBe(true);
      // The tool frames are in this half with their calls, so they still pair.
      const tools = newer.rows.filter((row) => row.kind === 'tool');
      expect(tools.map((row) => row.timing?.durationMs)).toEqual([35, 20]);
    });

    it('leaves a tool row unmeasured when its frame is on the next page', () => {
      const cut = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE.slice(0, 7)),
      );
      const tools = cut.rows.filter((row) => row.kind === 'tool');

      expect(tools).toHaveLength(2);
      expect(tools.every((row) => row.timing === undefined)).toBe(true);
    });
  });

  describe('with buildTrajectory', () => {
    it('folds the real page into turns, requests and tools', () => {
      const { turns, rows } = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE),
      );

      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({
        partial: false,
        requestCount: 2,
        toolCount: 2,
      });

      const requests = rows.filter(
        (row): row is TrajectoryRequestRow => row.kind === 'request',
      );
      expect(requests).toHaveLength(3);
      const [first, second, delegated] = requests;
      expect(first).toMatchObject({
        requestIndex: 1,
        status: 'ok',
        model: 'qwen3.8-max',
      });
      expect(first?.timing.ttftMs).toBeGreaterThan(0);
      expect(second?.requestIndex).toBe(2);
      // Each round keeps its own counts rather than the running total the
      // reducer folds onto the block.
      expect(first?.usage).toEqual({
        inputTokens: 26578,
        outputTokens: 253,
        cachedTokens: 3072,
      });
      expect(second?.usage).toEqual({
        inputTokens: 27010,
        outputTokens: 55,
        cachedTokens: 26112,
      });

      // The managed memory extractor runs as a subagent with no spawning tool
      // call, so it is a delegated row that belongs to no parent.
      expect(delegated?.subagentId).toBe(
        'managed-auto-memory-extractor-3e254eae',
      );
      expect(delegated?.depth).toBe(1);
      expect(delegated?.requestIndex).toBeUndefined();

      const tools = rows.filter((row) => row.kind === 'tool');
      expect(tools.map((row) => row.block.toolName)).toEqual([
        'read_file',
        'glob',
      ]);
      expect(tools.map((row) => row.timing)).toEqual([
        { durationMs: 35 },
        { durationMs: 20 },
      ]);
      expect(tools.map((row) => row.toolStatus)).toEqual([
        'success',
        'success',
      ]);
    });

    it('keeps row identity when an older page is prepended', () => {
      const tailKeys = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE.slice(4)),
      ).rows.map((row) => row.key);
      const wholeKeys = buildTrajectory(
        projectTrajectoryWindow(REAL_PAGE),
      ).rows.map((row) => row.key);

      expect(wholeKeys.slice(-tailKeys.length)).toEqual(tailKeys);
    });

    it('keeps repeated tool call ids in distinct rows linked per occurrence', () => {
      const frames: DaemonEvent[] = [
        text('user_message_chunk', 'first', 'rec-u1'),
        toolCall('tool_call', 'call_shared', 'rec-tool-1', {
          toolName: 'read_file',
          title: 'Read README.md',
          status: 'in_progress',
        }),
        toolCall('tool_call_update', 'call_shared', 'rec-tool-1', {
          status: 'completed',
        }),
        text('user_message_chunk', 'second', 'rec-u2'),
        toolCall('tool_call', 'call_shared', 'rec-tool-2', {
          toolName: 'grep_search',
          title: 'Search CHANGELOG.md',
          status: 'in_progress',
        }),
        toolCall('tool_call_update', 'call_shared', 'rec-tool-2', {
          status: 'completed',
        }),
      ];
      const { rows, turns } = buildTrajectory(projectTrajectoryWindow(frames));
      const tools = rows.filter(
        (row): row is TrajectoryToolRow => row.kind === 'tool',
      );

      expect(tools).toHaveLength(2);
      expect(tools.map((row) => row.block.toolCallId)).toEqual([
        'call_shared',
        'call_shared',
      ]);
      expect(tools.map((row) => row.block.title)).toEqual([
        'Read README.md',
        'Search CHANGELOG.md',
      ]);
      expect(tools.map((row) => row.block.sourceRecordIds)).toEqual([
        ['rec-tool-1'],
        ['rec-tool-2'],
      ]);
      expect(turns.map((turn) => turn.toolCount)).toEqual([1, 1]);
      expect(
        trajectoryTarget(tools, {
          callId: 'call_shared',
          records: ['rec-tool-1'],
        }),
      ).toBe(tools[0]!.key);
      expect(
        trajectoryTarget(tools, {
          callId: 'call_shared',
          records: ['rec-tool-2'],
        }),
      ).toBe(tools[1]!.key);

      const messages: DaemonMessage[] = [
        {
          id: 'msg-turn-1',
          role: 'tool_group',
          timestamp: 1,
          sourceRecordIds: ['rec-tool-1'],
          tools: [
            {
              callId: 'turn-1:item_tool_1',
              toolCallId: 'call_shared',
              toolName: 'read_file',
              status: 'completed',
              sourceRecordIds: ['rec-tool-1'],
            },
          ],
        },
        {
          id: 'msg-turn-2',
          role: 'tool_group',
          timestamp: 2,
          sourceRecordIds: ['rec-tool-2'],
          tools: [
            {
              callId: 'turn-2:item_tool_2',
              toolCallId: 'call_shared',
              toolName: 'grep_search',
              status: 'completed',
              sourceRecordIds: ['rec-tool-2'],
            },
          ],
        },
      ];
      expect(chatTarget(messages, tools[0]!)).toEqual({
        id: 'msg-turn-1',
        callId: 'turn-1:item_tool_1',
        records: ['rec-tool-1'],
      });
      expect(chatTarget(messages, tools[1]!)).toEqual({
        id: 'msg-turn-2',
        callId: 'turn-2:item_tool_2',
        records: ['rec-tool-2'],
      });
    });
  });
});
