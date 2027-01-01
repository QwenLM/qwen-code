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

  it('matches persisted web preview snapshots across daemon restarts via publishedUrl ID, full URL, managedId, and linked source metadata', () => {
    const persistedSnapshots = [
      {
        id: '5fed556e5c7a5e9c',
        kind: 'html',
        storage: 'published',
        source: 'tool',
        status: 'available',
        title: '工作区概览 overview.md',
        managedId: 'preview-11111111-1111-4111-8111-111111111111',
        url: 'file:///runtime/artifacts/snapshots/11111111-1111-4111-8111-111111111111/index.html',
        metadata: {
          artifactType: 'web_preview_snapshot',
          publishedUrl:
            'file:///Users/dev/.qwen/artifacts/62d6cfcf8ea2a68a/index.html',
          'qwen.published.sourceArtifactId': 'ws-overview-html',
          'qwen.published.sourceWorkspacePath': 'reports/overview.html',
        },
        createdAt: '2026-12-24T01:00:00.000Z',
        updatedAt: '2026-12-24T01:00:00.000Z',
      },
      {
        id: '85c5b462a616593e',
        kind: 'html',
        storage: 'published',
        source: 'tool',
        status: 'available',
        title: '后续计划 plan.md',
        managedId: 'preview-22222222-2222-4222-8222-222222222222',
        url: 'file:///runtime/artifacts/snapshots/22222222-2222-4222-8222-222222222222/index.html',
        metadata: {
          artifactType: 'web_preview_snapshot',
          publishedUrl:
            'file:///Users/dev/.qwen/artifacts/b05aba10e5191508/index.html',
        },
        createdAt: '2026-12-24T01:01:00.000Z',
        updatedAt: '2026-12-24T01:01:00.000Z',
      },
    ] as unknown as DaemonSessionArtifact[];

    // Exact opaque hex IDs captured from Artifact tool output survive restart
    expect(
      matchStageArtifacts(
        ['62d6cfcf8ea2a68a', 'b05aba10e5191508'],
        persistedSnapshots,
      ).map((artifact) => artifact.id),
    ).toEqual(['5fed556e5c7a5e9c', '85c5b462a616593e']);

    // Full publishedUrl, snapshot managedId, sourceArtifactId, and sourceWorkspacePath also resolve
    expect(
      matchStageArtifacts(
        [
          'file:///Users/dev/.qwen/artifacts/b05aba10e5191508/index.html',
          'preview-11111111-1111-4111-8111-111111111111',
        ],
        persistedSnapshots,
      ).map((artifact) => artifact.id),
    ).toEqual(['85c5b462a616593e', '5fed556e5c7a5e9c']);

    expect(
      matchStageArtifacts(['ws-overview-html'], persistedSnapshots).map(
        (artifact) => artifact.id,
      ),
    ).toEqual(['5fed556e5c7a5e9c']);

    expect(
      matchStageArtifacts(['reports/overview.html'], persistedSnapshots).map(
        (artifact) => artifact.id,
      ),
    ).toEqual(['5fed556e5c7a5e9c']);

    // A recorded basename without its workspace directory still resolves
    expect(
      matchStageArtifacts(['overview.html'], persistedSnapshots).map(
        (artifact) => artifact.id,
      ),
    ).toEqual(['5fed556e5c7a5e9c']);
  });

  it('disambiguates republished snapshots of the same publishedUrl by recency without hiding live matches or unrelated collisions', () => {
    const livePublished = {
      id: 'live-pub-id',
      kind: 'html',
      storage: 'published',
      status: 'available',
      title: 'Overview',
      managedId: '62d6cfcf8ea2a68a',
      url: 'file:///Users/dev/.qwen/artifacts/62d6cfcf8ea2a68a/index.html',
    } as DaemonSessionArtifact;
    const snapV1 = {
      id: 'snap-v1',
      kind: 'html',
      storage: 'published',
      status: 'available',
      title: 'Overview',
      managedId: 'preview-11111111-1111-4111-8111-111111111111',
      url: 'file:///runtime/artifacts/snapshots/11111111-1111-4111-8111-111111111111/index.html',
      metadata: {
        artifactType: 'web_preview_snapshot',
        publishedUrl:
          'file:///Users/dev/.qwen/artifacts/62d6cfcf8ea2a68a/index.html',
      },
      createdAt: '2026-12-24T01:00:00.000Z',
      // Re-referencing an older snapshot bumps updatedAt without making it newer.
      updatedAt: '2026-12-24T01:10:00.000Z',
    } as unknown as DaemonSessionArtifact;
    const snapV2 = {
      id: 'snap-v2',
      kind: 'html',
      storage: 'published',
      status: 'available',
      title: 'Overview',
      managedId: 'preview-22222222-2222-4222-8222-222222222222',
      url: 'file:///runtime/artifacts/snapshots/22222222-2222-4222-8222-222222222222/index.html',
      metadata: {
        artifactType: 'web_preview_snapshot',
        publishedUrl:
          'file:///Users/dev/.qwen/artifacts/62d6cfcf8ea2a68a/index.html',
      },
      createdAt: '2026-12-24T01:05:00.000Z',
      updatedAt: '2026-12-24T01:05:00.000Z',
    } as unknown as DaemonSessionArtifact;
    const unrelatedSameIdDifferentUrl = {
      id: 'snap-other',
      kind: 'html',
      storage: 'published',
      status: 'available',
      title: 'Other Host Overview',
      managedId: 'preview-33333333-3333-4333-8333-333333333333',
      url: 'file:///runtime/artifacts/snapshots/33333333-3333-4333-8333-333333333333/index.html',
      metadata: {
        artifactType: 'web_preview_snapshot',
        publishedUrl:
          'https://other.example.com/artifacts/62d6cfcf8ea2a68a/index.html',
      },
      createdAt: '2026-12-24T01:10:00.000Z',
      updatedAt: '2026-12-24T01:10:00.000Z',
    } as unknown as DaemonSessionArtifact;

    // Live session with both live published artifact and snapshot resolves without ambiguity
    expect(
      matchStageArtifacts(['62d6cfcf8ea2a68a'], [livePublished, snapV1]).map(
        (artifact) => artifact.id,
      ),
    ).toEqual(['live-pub-id']);

    // Post-restart with two republished snapshots of the same publishedUrl resolves to the latest snapshot
    expect(
      matchStageArtifacts(['62d6cfcf8ea2a68a'], [snapV1, snapV2]).map(
        (artifact) => artifact.id,
      ),
    ).toEqual(['snap-v2']);
    expect(
      matchStageArtifacts(['62d6cfcf8ea2a68a'], [snapV2, snapV1]).map(
        (artifact) => artifact.id,
      ),
    ).toEqual(['snap-v2']);

    // Distinct publishedUrls sharing the same 16-hex segment remain ambiguous and return empty
    expect(
      matchStageArtifacts(
        ['62d6cfcf8ea2a68a'],
        [snapV1, unrelatedSameIdDifferentUrl],
      ),
    ).toEqual([]);

    // Exact full URL must match the exact URL artifact rather than an unrelated artifact sharing the 16-hex managedId
    const otherHostManaged = {
      id: 'other-host-managed',
      kind: 'html',
      storage: 'published',
      status: 'available',
      title: 'Other Host',
      managedId: '62d6cfcf8ea2a68a',
      url: 'https://other.example.com/artifacts/62d6cfcf8ea2a68a/index.html',
    } as DaemonSessionArtifact;
    const localUrlOnly = {
      id: 'local-url-only',
      kind: 'html',
      storage: 'published',
      status: 'available',
      title: 'Local File',
      url: 'file:///Users/dev/.qwen/artifacts/62d6cfcf8ea2a68a/index.html',
    } as DaemonSessionArtifact;
    expect(
      matchStageArtifacts(
        ['file:///Users/dev/.qwen/artifacts/62d6cfcf8ea2a68a/index.html'],
        [otherHostManaged, localUrlOnly],
      ).map((artifact) => artifact.id),
    ).toEqual(['local-url-only']);

    // Untrusted non-published artifact with spoofed web_preview_snapshot metadata is ignored
    const spoofedClientArtifact = {
      id: 'spoofed-client',
      kind: 'html',
      storage: 'external_url',
      source: 'client',
      status: 'available',
      title: 'Spoofed',
      metadata: {
        artifactType: 'web_preview_snapshot',
        publishedUrl:
          'file:///Users/dev/.qwen/artifacts/62d6cfcf8ea2a68a/index.html',
      },
    } as unknown as DaemonSessionArtifact;
    expect(
      matchStageArtifacts(['62d6cfcf8ea2a68a'], [spoofedClientArtifact]),
    ).toEqual([]);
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

  it('returns true when goal revision is unchanged, status is blocked/paused, stages exist (including all completed), and no pendingAction remains', () => {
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
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: blockedGoal,
        afterGoal: { ...blockedGoal },
        stages: [{ status: 'completed' }, { status: 'completed' }],
      }),
    ).toBe(true);
    expect(
      shouldAutoResumeGoalAfterConfirmation({
        beforeGoal: pausedGoal,
        afterGoal: { ...pausedGoal },
        stages: [{ status: 'completed' }, { status: 'completed' }],
      }),
    ).toBe(true);
  });

  it('returns false when goal is missing, changed id/revision, already active/complete, stages are empty, or a new pendingAction exists', () => {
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
        stages: [],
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
