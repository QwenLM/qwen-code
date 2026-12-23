import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionArtifact,
  DaemonSessionGoalStage,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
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
});
