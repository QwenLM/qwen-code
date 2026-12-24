import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionArtifact,
  DaemonSessionGoalStage,
} from '@qwen-code/sdk/daemon';
import {
  adaptGoalStages,
  matchStageArtifacts,
  pruneAcknowledgedPendingActions,
  shouldAutoResumeGoalAfterConfirmation,
  stripAcknowledgedPendingActions,
} from './goal-stages-adapter';

describe('adaptGoalStages', () => {
  it('converts goal stages into workflow todos, synthesizes bidirectional blocks edges, and retains pendingAction until goal completes', () => {
    const stages: DaemonSessionGoalStage[] = [
      {
        id: '1',
        subject: 'Research requirements',
        description: 'Read docs and collect constraints',
        status: 'completed',
        blocks: ['2'],
        blockedBy: [],
        summary: 'Captured all 4 API constraints',
        artifactIds: ['art-spec', '  '],
      },
      {
        id: '2',
        subject: 'Draft rollout plan',
        description: 'Prepare migration plan for user review',
        status: 'completed',
        blocks: ['3', 'missing-id', '2'],
        blockedBy: [],
        artifactIds: ['plan.md'],
        pendingAction: 'Review plan.md before proceeding to stage 3',
      },
      {
        id: '3',
        subject: 'Verify metrics',
        description: 'Check p95 latency',
        status: 'pending',
        blocks: [],
        blockedBy: ['2', '2'],
      },
    ];

    const adapted = adaptGoalStages(stages, { goalStatus: 'blocked' });

    expect(adapted.todos).toEqual([
      { id: '1', content: 'Research requirements', status: 'completed' },
      {
        id: '2',
        content: 'Draft rollout plan',
        status: 'completed',
        blockedBy: ['1'],
      },
      {
        id: '3',
        content: 'Verify metrics',
        status: 'pending',
        blockedBy: ['2'],
      },
    ]);

    expect(adapted.stageDetails.get('1')).toEqual({
      description: 'Read docs and collect constraints',
      summary: 'Captured all 4 API constraints',
      artifactIds: ['art-spec'],
      needsAttention: false,
    });
    expect(adapted.stageDetails.get('2')).toEqual({
      description: 'Prepare migration plan for user review',
      artifactIds: ['plan.md'],
      pendingAction: 'Review plan.md before proceeding to stage 3',
      needsAttention: true,
    });
    expect([...adapted.pendingActionStageIds]).toEqual(['2']);

    // Once the overall Goal is complete, historical pendingAction notes stop surfacing as attention.
    const completedGoal = adaptGoalStages(stages, { goalStatus: 'complete' });
    expect(completedGoal.pendingActionStageIds.size).toBe(0);
    expect(completedGoal.stageDetails.get('2')?.needsAttention).toBe(false);
  });

  it('returns empty collections for empty input', () => {
    const adapted = adaptGoalStages([]);
    expect(adapted.todos).toEqual([]);
    expect(adapted.stageDetails.size).toBe(0);
    expect(adapted.pendingActionStageIds.size).toBe(0);
  });
});

describe('matchStageArtifacts', () => {
  it('matches artifacts by id, display filename, title, or workspace path and deduplicates by id', () => {
    const artifacts = [
      {
        id: '7a4a3d7638d25c93',
        kind: 'document',
        status: 'available',
        title: 'Project Overview',
        workspacePath: 'docs/overview.md',
      },
      {
        id: 'art-plan',
        kind: 'document',
        status: 'available',
        title: 'Rollout Plan',
        workspacePath: 'plan.md',
      },
      {
        id: 'art-link',
        kind: 'link',
        status: 'available',
        title: 'Dashboard Link',
      },
    ] as DaemonSessionArtifact[];

    const matched = matchStageArtifacts(
      ['7a4a3d7638d25c93', 'overview.md', 'PLAN.MD', 'dashboard link', 'none'],
      artifacts,
    );

    expect(matched.map((artifact) => artifact.id)).toEqual([
      '7a4a3d7638d25c93',
      'art-plan',
      'art-link',
    ]);
  });

  it('matches titled artifacts containing a delimited filename token without false partial matches', () => {
    const artifacts = [
      {
        id: 'art-overview',
        kind: 'document',
        status: 'available',
        title: '目录概览 overview.md',
      },
      {
        id: 'art-plan',
        kind: 'document',
        status: 'available',
        title: '实施方案 plan.md',
      },
      {
        id: 'art-sub-plan',
        kind: 'document',
        status: 'available',
        title: 'Backup sub-plan.md',
      },
      {
        id: 'art-bak',
        kind: 'document',
        status: 'available',
        title: 'Old plan.md.bak',
      },
      {
        id: 'art-dot',
        kind: 'document',
        status: 'available',
        title: 'Backup.plan.md',
      },
    ] as DaemonSessionArtifact[];

    expect(
      matchStageArtifacts(
        ['art-overview', 'overview.md', 'plan.md'],
        artifacts,
      ).map((artifact) => artifact.id),
    ).toEqual(['art-overview', 'art-plan']);

    // Partial/prefix-colliding filenames must not match unrelated artifacts.
    expect(
      matchStageArtifacts(
        ['plan.md'],
        [artifacts[2]!, artifacts[3]!, artifacts[4]!],
      ),
    ).toEqual([]);
  });

  it('prefers exact case-sensitive paths and skips ambiguous case-folded or basename collisions', () => {
    const artifacts = [
      {
        id: 'art-lower',
        kind: 'document',
        status: 'available',
        title: 'Lowercase Report',
        workspacePath: 'reports/report.md',
      },
      {
        id: 'art-upper',
        kind: 'document',
        status: 'available',
        title: 'Uppercase Report',
        workspacePath: 'Reports/report.md',
      },
    ] as DaemonSessionArtifact[];

    expect(
      matchStageArtifacts(['Reports/report.md'], artifacts).map(
        (artifact) => artifact.id,
      ),
    ).toEqual(['art-upper']);
    expect(
      matchStageArtifacts(['reports/report.md'], artifacts).map(
        (artifact) => artifact.id,
      ),
    ).toEqual(['art-lower']);

    // Ambiguous folded path or colliding basename must not silently pick the first artifact.
    expect(matchStageArtifacts(['REPORTS/REPORT.MD'], artifacts)).toEqual([]);
    expect(matchStageArtifacts(['report.md'], artifacts)).toEqual([]);
  });
});

describe('stripAcknowledgedPendingActions & pruneAcknowledgedPendingActions', () => {
  const baseStages: DaemonSessionGoalStage[] = [
    {
      id: '1',
      subject: 'Stage 1',
      description: 'First',
      status: 'completed',
      blocks: ['2'],
      blockedBy: [],
    },
    {
      id: '2',
      subject: 'Stage 2',
      description: 'Second',
      status: 'completed',
      blocks: [],
      blockedBy: ['1'],
      pendingAction: 'Review plan.md and confirm',
    },
  ];

  it('strips exact acknowledged pendingAction while keeping distinct new pendingAction', () => {
    expect(stripAcknowledgedPendingActions(baseStages, {})).toEqual(baseStages);

    const stripped = stripAcknowledgedPendingActions(baseStages, {
      '2': 'Review plan.md and confirm',
    });
    expect(stripped[1]?.pendingAction).toBeUndefined();

    // A later distinct pendingAction on the same stage must NOT be suppressed.
    const nextGate = stripAcknowledgedPendingActions(
      [
        baseStages[0]!,
        { ...baseStages[1]!, pendingAction: 'Approve production deploy' },
      ],
      { '2': 'Review plan.md and confirm' },
    );
    expect(nextGate[1]?.pendingAction).toBe('Approve production deploy');
  });

  it('prunes acknowledged keys once the server no longer reports that exact pendingAction', () => {
    expect(
      pruneAcknowledgedPendingActions(
        { '2': 'Review plan.md and confirm', '9': 'Old gate' },
        baseStages,
      ),
    ).toEqual({ '2': 'Review plan.md and confirm' });

    expect(
      pruneAcknowledgedPendingActions({ '2': 'Review plan.md and confirm' }, [
        baseStages[0]!,
        { ...baseStages[1]!, pendingAction: undefined },
      ]),
    ).toEqual({});
  });
});

describe('shouldAutoResumeGoalAfterConfirmation', () => {
  const blockedGoal = {
    goalId: 'goal-1',
    revision: 3,
    status: 'blocked' as const,
  };
  const pausedGoal = {
    goalId: 'goal-1',
    revision: 3,
    status: 'paused' as const,
  };
  const remainingStages = [
    { status: 'completed' as const },
    { status: 'in_progress' as const },
  ];

  it('returns true when goal revision is unchanged, status is blocked/paused, remaining stages exist, and no pendingAction remains', () => {
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: blockedGoal,
        afterGoal: { ...blockedGoal },
        stages: remainingStages,
      }),
    ).toBe(true);
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: pausedGoal,
        afterGoal: { ...pausedGoal },
        stages: remainingStages,
      }),
    ).toBe(true);
  });

  it('returns false when goal is missing, changed id/revision, already active/complete, all stages done, or a new pendingAction exists', () => {
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: null,
        afterGoal: blockedGoal,
        stages: remainingStages,
      }),
    ).toBe(false);
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: blockedGoal,
        afterGoal: null,
        stages: remainingStages,
      }),
    ).toBe(false);
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: blockedGoal,
        afterGoal: { ...blockedGoal, goalId: 'goal-2' },
        stages: remainingStages,
      }),
    ).toBe(false);
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: blockedGoal,
        afterGoal: { ...blockedGoal, revision: 4 },
        stages: remainingStages,
      }),
    ).toBe(false);
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: blockedGoal,
        afterGoal: { ...blockedGoal, status: 'active' },
        stages: remainingStages,
      }),
    ).toBe(false);
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: blockedGoal,
        afterGoal: { ...blockedGoal, status: 'complete' },
        stages: remainingStages,
      }),
    ).toBe(false);
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: blockedGoal,
        afterGoal: blockedGoal,
        stages: [{ status: 'completed' }, { status: 'completed' }],
      }),
    ).toBe(false);
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: blockedGoal,
        afterGoal: blockedGoal,
        stages: [
          { status: 'completed' },
          { status: 'in_progress', pendingAction: 'Need second approval' },
        ],
      }),
    ).toBe(false);
  });
});
