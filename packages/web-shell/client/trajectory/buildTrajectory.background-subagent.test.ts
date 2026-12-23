/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptTimingMeta,
} from '@qwen-code/sdk/daemon';
import { buildTrajectory } from './buildTrajectory';
import type {
  TrajectoryEntry,
  TrajectoryRequestRow,
  TrajectoryRow,
  TrajectoryToolRow,
} from './types';

const SESSION = 'session-1';
const backgroundPromptId = (subagentId: string) => `${SESSION}#${subagentId}#1`;

let seq = 0;
const nextId = () => `b${(seq += 1)}`;

function textBlock(
  kind: 'user' | 'assistant' | 'thought',
  over: Partial<DaemonTextTranscriptBlock> = {},
): DaemonTextTranscriptBlock {
  const id = over.id ?? nextId();
  return {
    id,
    kind,
    text: `${kind} text`,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    segmentId: `${id}:0`,
    sourceRecordIds: [id],
    ...over,
  };
}

function toolBlock(
  toolCallId: string,
  over: Partial<DaemonToolTranscriptBlock> = {},
): DaemonToolTranscriptBlock {
  const id = over.id ?? nextId();
  return {
    id,
    kind: 'tool',
    toolCallId,
    title: `Tool ${toolCallId}`,
    status: 'completed',
    toolName: 'read_file',
    preview: { kind: 'file_read', path: 'note.txt' },
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    sourceRecordIds: [id],
    ...over,
  };
}

const block = (
  b: DaemonTextTranscriptBlock | DaemonToolTranscriptBlock,
): TrajectoryEntry => ({ kind: 'block', block: b });

const requestTiming = (
  over: Partial<DaemonTranscriptTimingMeta>,
): TrajectoryEntry => ({
  kind: 'timing',
  timing: {
    kind: 'request',
    durationMs: 100,
    startedAt: 1_000_000,
    ttftMs: 50,
    status: 'ok',
    model: 'qwen3.8-max',
    promptId: `${SESSION}########1`,
    ...over,
  },
});

const toolTiming = (
  callId: string,
  over: Partial<DaemonTranscriptTimingMeta> = {},
): TrajectoryEntry => ({
  kind: 'timing',
  timing: {
    kind: 'tool',
    durationMs: 20,
    callId,
    toolName: 'read_file',
    toolStatus: 'success',
    promptId: `${SESSION}########1`,
    ...over,
  },
});

function toolRow(rows: TrajectoryRow[], callId: string): TrajectoryToolRow {
  const found = rows.find(
    (row): row is TrajectoryToolRow =>
      row.kind === 'tool' && row.block.toolCallId === callId,
  );
  expect(found).toBeDefined();
  return found!;
}

describe('buildTrajectory background subagents across turns', () => {
  it('attributes delayed background subagent telemetry to a unique parent in the prior turn', () => {
    const promptId = backgroundPromptId('worker-call_parent');
    const trajectory = buildTrajectory([
      block(textBlock('user')),
      block(
        toolBlock('call_parent', {
          toolName: 'agent',
          title: 'Launch background worker',
        }),
      ),
      block(textBlock('user', { text: 'next turn' })),
      requestTiming({ promptId, durationMs: 100 }),
      block(
        toolBlock('call_child', {
          parentToolCallId: 'call_parent',
          toolName: 'read_file',
        }),
      ),
      toolTiming('call_child', { promptId, durationMs: 20 }),
    ]);

    const parent = toolRow(trajectory.rows, 'call_parent');
    expect(parent.turnIndex).toBe(1);
    expect(parent.subagentSummary).toEqual({
      requests: 1,
      tools: 1,
      requestMs: 100,
    });

    const childRequest = trajectory.rows.find(
      (row): row is TrajectoryRequestRow =>
        row.kind === 'request' && row.depth === 1,
    );
    expect(childRequest).toMatchObject({
      turnIndex: 2,
      parentToolCallId: 'call_parent',
    });
    const childTool = toolRow(trajectory.rows, 'call_child');
    expect(childTool.turnIndex).toBe(2);
    expect(childTool.depth).toBe(1);
    expect(childTool.block.parentToolCallId).toBe('call_parent');
    expect(childTool.timing?.durationMs).toBe(20);
  });

  it('counts an unmeasured background child tool once against its prior-turn parent', () => {
    const trajectory = buildTrajectory([
      block(textBlock('user')),
      block(toolBlock('call_parent', { toolName: 'agent' })),
      block(textBlock('user')),
      block(
        toolBlock('call_child', {
          parentToolCallId: 'call_parent',
          toolName: 'read_file',
        }),
      ),
    ]);
    const parent = toolRow(trajectory.rows, 'call_parent');
    expect(parent.subagentSummary).toEqual({
      requests: 0,
      tools: 1,
      requestMs: 0,
    });
    expect(toolRow(trajectory.rows, 'call_child').timing).toBeUndefined();
  });

  it('skips window-wide fallback when the parent call id is reused ambiguously', () => {
    const promptId = backgroundPromptId('worker-call_shared');
    const trajectory = buildTrajectory([
      block(textBlock('user')),
      block(toolBlock('call_shared', { toolName: 'agent' })),
      block(textBlock('user')),
      block(toolBlock('call_shared', { toolName: 'read_file' })),
      block(textBlock('user')),
      requestTiming({ promptId, durationMs: 100 }),
      block(
        toolBlock('call_child', {
          parentToolCallId: 'call_shared',
          toolName: 'read_file',
        }),
      ),
      toolTiming('call_child', { promptId, durationMs: 20 }),
    ]);
    const parents = trajectory.rows.filter(
      (row): row is TrajectoryToolRow =>
        row.kind === 'tool' && row.block.toolCallId === 'call_shared',
    );
    expect(parents).toHaveLength(2);
    expect(parents.every((row) => row.subagentSummary === undefined)).toBe(
      true,
    );
    const childRequest = trajectory.rows.find(
      (row): row is TrajectoryRequestRow =>
        row.kind === 'request' && row.depth === 1,
    );
    expect(childRequest?.parentToolCallId).toBeUndefined();
    expect(toolRow(trajectory.rows, 'call_child').timing?.durationMs).toBe(20);
  });

  it('keeps current-turn parent matching ahead of the window-wide fallback', () => {
    const promptId = backgroundPromptId('worker-call_shared');
    const trajectory = buildTrajectory([
      block(textBlock('user')),
      block(toolBlock('call_shared', { toolName: 'agent' })),
      block(textBlock('user')),
      block(toolBlock('call_shared', { toolName: 'agent' })),
      requestTiming({ promptId, durationMs: 100 }),
    ]);
    const parents = trajectory.rows.filter(
      (row): row is TrajectoryToolRow =>
        row.kind === 'tool' && row.block.toolCallId === 'call_shared',
    );
    expect(parents[0]?.subagentSummary).toBeUndefined();
    expect(parents[1]?.subagentSummary).toEqual({
      requests: 1,
      tools: 0,
      requestMs: 100,
    });
    const childRequest = trajectory.rows.find(
      (row): row is TrajectoryRequestRow =>
        row.kind === 'request' && row.depth === 1,
    );
    expect(childRequest?.turnIndex).toBe(2);
    expect(childRequest?.parentToolCallId).toBe('call_shared');
  });

  it('attaches a background child tool timing frame that arrives a turn after the child block', () => {
    const promptId = backgroundPromptId('worker-call_parent');
    const trajectory = buildTrajectory([
      block(textBlock('user')),
      block(toolBlock('call_parent', { toolName: 'agent' })),
      block(textBlock('user', { text: 'second turn' })),
      block(
        toolBlock('call_child', {
          parentToolCallId: 'call_parent',
          toolName: 'read_file',
        }),
      ),
      block(textBlock('user', { text: 'third turn' })),
      requestTiming({ promptId, durationMs: 100 }),
      toolTiming('call_child', { promptId, durationMs: 20 }),
    ]);

    const childTool = toolRow(trajectory.rows, 'call_child');
    expect(childTool.turnIndex).toBe(2);
    expect(childTool.timing?.durationMs).toBe(20);
    expect(toolRow(trajectory.rows, 'call_parent').subagentSummary).toEqual({
      requests: 1,
      tools: 1,
      requestMs: 100,
    });
  });

  it('attaches a main-session tool phase frame that arrives after a later user turn', () => {
    const traceId = 'a'.repeat(32);
    const trajectory = buildTrajectory([
      block(textBlock('user')),
      block(toolBlock('call_main')),
      block(textBlock('user', { text: 'next turn' })),
      {
        kind: 'toolPhase',
        callId: 'call_main',
        toolName: 'read_file',
        phaseBreakdown: { approvalWaitMs: 5 },
        traceId,
      },
    ]);

    const row = toolRow(trajectory.rows, 'call_main');
    expect(row.turnIndex).toBe(1);
    expect(row.phaseBreakdown).toEqual({ approvalWaitMs: 5 });
    expect(row.traceId).toBe(traceId);
  });

  it('prefers the current-turn parent over a longer suffix that only exists on an older page', () => {
    const promptId = backgroundPromptId('my-worker-call_1');
    const trajectory = buildTrajectory([
      block(textBlock('user')),
      block(toolBlock('worker-call_1', { toolName: 'read_file' })),
      block(textBlock('user', { text: 'next turn' })),
      block(toolBlock('call_1', { toolName: 'agent' })),
      requestTiming({ promptId, durationMs: 200 }),
      block(
        toolBlock('call_child', {
          parentToolCallId: 'call_1',
          toolName: 'read_file',
        }),
      ),
    ]);

    expect(
      toolRow(trajectory.rows, 'worker-call_1').subagentSummary,
    ).toBeUndefined();
    expect(toolRow(trajectory.rows, 'call_1').subagentSummary).toEqual({
      requests: 1,
      tools: 1,
      requestMs: 200,
    });
    const childRequest = trajectory.rows.find(
      (row): row is TrajectoryRequestRow =>
        row.kind === 'request' && row.depth === 1,
    );
    expect(childRequest?.parentToolCallId).toBe('call_1');
  });

  it('resolves the current-turn parent when a longer suffix is ambiguous across the window', () => {
    const promptId = backgroundPromptId('my-worker-call_1');
    const trajectory = buildTrajectory([
      block(textBlock('user')),
      block(toolBlock('worker-call_1', { toolName: 'read_file' })),
      block(textBlock('user')),
      block(toolBlock('worker-call_1', { toolName: 'read_file' })),
      block(textBlock('user')),
      block(toolBlock('call_1', { toolName: 'agent' })),
      requestTiming({ promptId, durationMs: 200 }),
    ]);

    const older = trajectory.rows.filter(
      (row): row is TrajectoryToolRow =>
        row.kind === 'tool' && row.block.toolCallId === 'worker-call_1',
    );
    expect(older).toHaveLength(2);
    expect(older.every((row) => row.subagentSummary === undefined)).toBe(true);
    expect(toolRow(trajectory.rows, 'call_1').subagentSummary).toEqual({
      requests: 1,
      tools: 0,
      requestMs: 200,
    });
  });

  it('skips attribution when two suffix candidates each match a different older-page call', () => {
    const promptId = backgroundPromptId('my-worker-call_1');
    const trajectory = buildTrajectory([
      block(textBlock('user')),
      block(toolBlock('worker-call_1', { toolName: 'read_file' })),
      block(toolBlock('call_1', { toolName: 'agent' })),
      block(textBlock('user', { text: 'next turn' })),
      requestTiming({ promptId, durationMs: 200 }),
    ]);

    expect(
      toolRow(trajectory.rows, 'worker-call_1').subagentSummary,
    ).toBeUndefined();
    expect(toolRow(trajectory.rows, 'call_1').subagentSummary).toBeUndefined();
    const childRequest = trajectory.rows.find(
      (row): row is TrajectoryRequestRow =>
        row.kind === 'request' && row.depth === 1,
    );
    expect(childRequest?.parentToolCallId).toBeUndefined();
  });

  it('skips attribution when two suffix candidates match within the current turn', () => {
    const promptId = backgroundPromptId('my-worker-call_1');
    const trajectory = buildTrajectory([
      block(textBlock('user')),
      block(toolBlock('worker-call_1', { toolName: 'read_file' })),
      block(toolBlock('call_1', { toolName: 'agent' })),
      requestTiming({ promptId, durationMs: 200 }),
    ]);

    expect(
      toolRow(trajectory.rows, 'worker-call_1').subagentSummary,
    ).toBeUndefined();
    expect(toolRow(trajectory.rows, 'call_1').subagentSummary).toBeUndefined();
    const childRequest = trajectory.rows.find(
      (row): row is TrajectoryRequestRow =>
        row.kind === 'request' && row.depth === 1,
    );
    expect(childRequest?.parentToolCallId).toBeUndefined();
  });
});
