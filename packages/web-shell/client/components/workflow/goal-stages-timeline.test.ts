import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionArtifact,
  DaemonSessionGoalStage,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import type { Message } from '../../adapters/types';
import { adaptGoalStages } from './goal-stages-adapter';
import {
  buildGoalStageLogEntries,
  buildGoalStageTimelineFrames,
} from './goal-stages-timeline';

const sampleStages: DaemonSessionGoalStage[] = [
  {
    id: '1',
    subject: 'Analyze codebase',
    description: 'Inspect layout and summarize findings',
    status: 'completed',
    blocks: ['2'],
    blockedBy: [],
    summary: 'Overview written to overview.md',
    artifactIds: ['overview.md'],
  },
  {
    id: '2',
    subject: 'Draft rollout plan',
    description: 'Propose phased rollout and wait for review',
    status: 'completed',
    blocks: [],
    blockedBy: ['1'],
    summary: 'Plan ready for confirmation',
    artifactIds: ['plan.md'],
    pendingAction: 'Review plan.md and confirm next stage',
  },
];

const sampleArtifacts = [
  {
    id: 'art-overview',
    kind: 'document',
    status: 'available',
    title: '目录概览 overview.md',
    updatedAt: '2026-12-23T06:00:00.000Z',
  },
  {
    id: 'art-plan',
    kind: 'document',
    status: 'available',
    title: '实施方案 plan.md',
    updatedAt: '2026-12-23T06:05:00.000Z',
  },
] as DaemonSessionArtifact[];

const sampleGoal: GoalSnapshotV2 = {
  v: 2,
  activity: 'idle',
  goal: {
    goalId: 'goal-1',
    revision: 2,
    objective: 'Complete repository audit and rollout plan',
    status: 'paused',
    evidenceCursor: { recordId: null },
    turnCount: 3,
    activeTimeMs: 45_000,
    createdAt: 1_000,
    updatedAt: 4_000,
  },
};

describe('goal-stages-timeline', () => {
  it('keeps grouped stage events separate from tool execution intervals', () => {
    const stages = sampleStages.slice(0, 1);
    const adapted = adaptGoalStages(stages, { goalStatus: 'paused' });
    const times = [1000, 65_000];
    const messages = transcriptBlocksToDaemonMessages(
      times.map((time, i) => ({
        kind: 'tool',
        id: `block-${i}`,
        toolCallId: `update-${i}`,
        toolName: 'task_update',
        title: 'Update stage',
        preview: { kind: 'generic' },
        rawInput: { taskId: '1', status: i ? 'completed' : 'in_progress' },
        status: 'completed',
        createdAt: time,
        updatedAt: time,
        clientReceivedAt: time,
      })),
    );
    expect(messages).toHaveLength(1);
    const [group] = messages;
    if (group.role !== 'tool_group') throw new Error('Expected a tool group');
    expect(group.tools).toHaveLength(2);
    for (const tool of group.tools) {
      expect(tool.startTime).toBeUndefined();
      expect(tool.endTime).toBeUndefined();
      expect(tool.durationMs).toBeUndefined();
    }
    const log = buildGoalStageLogEntries(messages, stages, [], null);
    const frames = buildGoalStageTimelineFrames(
      messages,
      stages,
      adapted.todos,
      adapted.pendingActionStageIds,
    );
    expect(log.map((entry) => entry.timestamp)).toEqual(times);
    expect(frames.map((frame) => frame.timestamp)).toEqual(times);
  });

  it('extracts chronological log entries and progressive replay frames from transcript tool calls', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'tool_group',
        timestamp: 1_500,
        tools: [
          {
            callId: 'c1',
            toolName: 'task_create',
            status: 'completed',
            args: {
              subject: 'Analyze codebase',
              description: 'Inspect layout',
            },
            rawOutput: { task: { id: '1' } },
          },
          {
            callId: 'c2',
            toolName: 'task_create',
            status: 'completed',
            args: {
              subject: 'Draft rollout plan',
              description: 'Propose rollout',
            },
            rawOutput: { task: { id: '2' } },
          },
        ],
      },
      {
        id: 'm2',
        role: 'tool_group',
        timestamp: 2_500,
        tools: [
          {
            callId: 'c3',
            toolName: 'artifact',
            status: 'completed',
            args: { title: '目录概览 overview.md' },
          },
          {
            callId: 'c4',
            toolName: 'task_update',
            status: 'completed',
            args: {
              taskId: '1',
              status: 'completed',
              metadata: { summary: 'Overview written to overview.md' },
            },
          },
          {
            callId: 'c5',
            toolName: 'task_update',
            status: 'completed',
            args: {
              taskId: '2',
              status: 'completed',
              metadata: {
                pendingAction: 'Review plan.md and confirm next stage',
              },
            },
          },
        ],
      },
    ];

    const log = buildGoalStageLogEntries(
      messages,
      sampleStages,
      sampleArtifacts,
      sampleGoal,
    );
    expect(log.map((entry) => entry.seq)).toEqual(
      log.map((_, index) => index + 1),
    );
    expect(
      log.some((entry) => entry.kind === 'stage' && entry.stageId === '1'),
    ).toBe(true);
    expect(
      log.some(
        (entry) =>
          entry.kind === 'gate' &&
          entry.stageId === '2' &&
          entry.detail === 'Review plan.md and confirm next stage',
      ),
    ).toBe(true);
    expect(
      log.some(
        (entry) =>
          entry.kind === 'artifact' && entry.artifactId === 'art-overview',
      ),
    ).toBe(true);

    const adapted = adaptGoalStages(sampleStages, { goalStatus: 'paused' });
    const frames = buildGoalStageTimelineFrames(
      messages,
      sampleStages,
      adapted.todos,
      adapted.pendingActionStageIds,
    );
    expect(frames.length).toBeGreaterThanOrEqual(3);
    expect(frames[0]!.todos.length).toBe(1);
    const liveFrame = frames.at(-1)!;
    expect(liveFrame.todos).toEqual(adapted.todos);
    expect([...liveFrame.pendingActionTodoIds]).toEqual(['2']);
  });

  it('falls back to synthetic log entries and milestone replay frames when transcript messages are sparse', () => {
    const log = buildGoalStageLogEntries(
      [],
      sampleStages,
      sampleArtifacts,
      sampleGoal,
    );
    expect(log.map((entry) => entry.kind)).toEqual([
      'goal',
      'stage',
      'stage',
      'gate',
      'artifact',
      'artifact',
    ]);
    expect(log[3]!.detail).toBe('Review plan.md and confirm next stage');

    const adapted = adaptGoalStages(sampleStages, { goalStatus: 'paused' });
    const frames = buildGoalStageTimelineFrames(
      [],
      sampleStages,
      adapted.todos,
      adapted.pendingActionStageIds,
    );
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames[0]!.todos[0]!.status).toBe('in_progress');
    expect(frames[0]!.todos[1]!.status).toBe('pending');
    expect(frames.at(-1)!.todos).toEqual(adapted.todos);
    expect([...frames.at(-1)!.pendingActionTodoIds]).toEqual(['2']);
  });

  it('merges missing stages, goal, and gate entries when transcript messages are partially compacted', () => {
    const partialMessages: Message[] = [
      {
        id: 'm1',
        role: 'tool_group',
        timestamp: 1_500,
        tools: [
          {
            callId: 'c1',
            toolName: 'task_create',
            status: 'completed',
            args: {
              subject: 'Analyze codebase',
              description: 'Inspect layout',
            },
            rawOutput: { task: { id: '1' } },
          },
        ],
      },
    ];

    const log = buildGoalStageLogEntries(
      partialMessages,
      sampleStages,
      sampleArtifacts,
      sampleGoal,
    );

    expect(log.filter((entry) => entry.stageId === '1')).toHaveLength(1);
    expect(
      log.some((entry) => entry.kind === 'stage' && entry.stageId === '2'),
    ).toBe(true);
    expect(log.some((entry) => entry.kind === 'goal')).toBe(true);
    expect(
      log.some(
        (entry) =>
          entry.kind === 'gate' &&
          entry.stageId === '2' &&
          entry.detail === 'Review plan.md and confirm next stage',
      ),
    ).toBe(true);
  });

  it('ignores failed and in-flight task mutations in both log entries and timeline replay frames', () => {
    const stages: DaemonSessionGoalStage[] = [
      {
        id: '1',
        subject: 'Validate schema',
        description: 'Run checks',
        status: 'pending',
        blocks: [],
        blockedBy: [],
      },
      {
        id: '2',
        subject: 'Deploy release',
        description: 'Ship build',
        status: 'pending',
        blocks: [],
        blockedBy: ['1'],
      },
    ];
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'tool_group',
        timestamp: 1_000,
        tools: [
          {
            callId: 'c1',
            toolName: 'task_create',
            status: 'completed',
            args: { subject: 'Validate schema' },
            rawOutput: { task: { id: '1' } },
          },
          {
            callId: 'c2',
            toolName: 'task_create',
            status: 'completed',
            args: { subject: 'Deploy release' },
            rawOutput: { task: { id: '2' } },
          },
          {
            callId: 'c-fail',
            toolName: 'task_update',
            status: 'failed',
            args: {
              taskId: '1',
              status: 'completed',
              metadata: {
                summary: 'Rejected self-dependency update',
                pendingAction: 'Should not appear',
              },
            },
          },
          {
            callId: 'c-inflight',
            toolName: 'task_update',
            status: 'in_progress',
            args: {
              taskId: '2',
              status: 'completed',
            },
          },
        ],
      },
    ];

    const log = buildGoalStageLogEntries(messages, stages, [], null);
    expect(log.some((entry) => entry.id === 'tool-c-fail')).toBe(false);
    expect(log.some((entry) => entry.id === 'tool-c-inflight')).toBe(false);
    expect(log.some((entry) => entry.kind === 'gate')).toBe(false);

    const adapted = adaptGoalStages(stages);
    const frames = buildGoalStageTimelineFrames(
      messages,
      stages,
      adapted.todos,
      adapted.pendingActionStageIds,
    );
    for (const frame of frames) {
      expect(frame.todos.every((todo) => todo.status === 'pending')).toBe(true);
      expect(frame.pendingActionTodoIds.size).toBe(0);
    }
  });

  it('never fabricates completion for earlier pending or in-progress parallel stages in sparse replay', () => {
    const parallelStages: DaemonSessionGoalStage[] = [
      {
        id: '1',
        subject: 'Branch A',
        description: 'Still waiting',
        status: 'pending',
        blocks: [],
        blockedBy: [],
      },
      {
        id: '2',
        subject: 'Branch B',
        description: 'Finished independently',
        status: 'completed',
        blocks: [],
        blockedBy: [],
      },
    ];
    const adaptedPending = adaptGoalStages(parallelStages);
    const framesPending = buildGoalStageTimelineFrames(
      [],
      parallelStages,
      adaptedPending.todos,
      adaptedPending.pendingActionStageIds,
    );
    expect(framesPending.length).toBeGreaterThanOrEqual(2);
    for (const frame of framesPending) {
      expect(frame.todos.find((todo) => todo.id === '1')?.status).toBe(
        'pending',
      );
    }
    expect(framesPending.at(-1)?.todos).toEqual(adaptedPending.todos);

    const mixedParallelStages: DaemonSessionGoalStage[] = [
      { ...parallelStages[0]!, status: 'in_progress' },
      parallelStages[1]!,
    ];
    const adaptedMixed = adaptGoalStages(mixedParallelStages);
    const framesMixed = buildGoalStageTimelineFrames(
      [],
      mixedParallelStages,
      adaptedMixed.todos,
      adaptedMixed.pendingActionStageIds,
    );
    for (const frame of framesMixed) {
      expect(frame.todos.find((todo) => todo.id === '1')?.status).not.toBe(
        'completed',
      );
    }
    expect(framesMixed.at(-1)?.todos).toEqual(adaptedMixed.todos);
  });
});
