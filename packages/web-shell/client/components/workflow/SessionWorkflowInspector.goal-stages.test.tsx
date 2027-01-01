// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionArtifact,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { adaptGoalStages } from './goal-stages-adapter';
import { SessionWorkflowInspector } from './SessionWorkflowInspector';

describe('SessionWorkflowInspector Goal Stages', () => {
  it('renders Goal controls, pendingAction confirm, stage summary, and stage deliverables when goalContext is present', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onPause = vi.fn();
    const onConfirmContinue = vi.fn();
    const onOpenArtifact = vi.fn();
    const adapted = adaptGoalStages([
      {
        id: '1',
        subject: 'Investigate failure',
        description: 'Collect logs and isolate root cause',
        status: 'completed',
        blocks: ['2'],
        blockedBy: [],
        summary: 'Root cause isolated to retry backoff overflow.',
        artifactIds: ['art-rca'],
      },
      {
        id: '2',
        subject: 'Apply production patch',
        description: 'Patch retry backoff and roll out',
        status: 'in_progress',
        blocks: [],
        blockedBy: ['1'],
        artifactIds: ['art-diff'],
        pendingAction: 'Approve rollout to production cluster',
      },
    ]);
    const goalSnapshot: GoalSnapshotV2 = {
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: 'Stabilize payment retries',
        status: 'active',
        evidenceCursor: { recordId: null },
        turnCount: 2,
        activeTimeMs: 30_000,
        createdAt: 1_000,
        updatedAt: 2_000,
      },
    };
    const artifacts = [
      {
        id: 'art-rca',
        kind: 'document',
        status: 'available',
        title: 'Root Cause Analysis',
        workspacePath: 'rca.md',
      },
      {
        id: 'art-diff',
        kind: 'document',
        status: 'available',
        title: 'Rollout Plan',
        workspacePath: 'rollout-plan.md',
      },
    ] as DaemonSessionArtifact[];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={artifacts}
            selectedTodoId="2"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            onOpenArtifact={onOpenArtifact}
            goalContext={{
              snapshot: goalSnapshot,
              onPause,
              onResume: vi.fn(),
              onConfirmContinue,
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="workflow-goal-status"]')
        ?.textContent,
    ).toBe('In progress');
    expect(container.textContent).toContain('Stabilize payment retries');

    const pauseBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-goal-pause"]',
    );
    expect(pauseBtn).toBeTruthy();
    act(() => pauseBtn?.click());
    expect(onPause).toHaveBeenCalledOnce();

    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-confirm-continue-2"]',
    );
    expect(confirmBtn).toBeTruthy();
    expect(container.textContent).toContain(
      'Approve rollout to production cluster',
    );
    act(() => confirmBtn?.click());
    expect(onConfirmContinue).toHaveBeenCalledWith(
      '2',
      'Approve rollout to production cluster',
    );

    // Stage 2 has no summary yet, so it falls back to description and lists its stage-scoped deliverable.
    expect(
      container.querySelector('[data-testid="workflow-stage-summary"]')
        ?.textContent,
    ).toContain('Patch retry backoff and roll out');
    const stageDeliverables = container.querySelector(
      '[data-testid="workflow-stage-deliverables"]',
    );
    expect(stageDeliverables?.textContent).toContain('rollout-plan.md');
    expect(stageDeliverables?.textContent).not.toContain('rca.md');

    const stageArtifactBtn = stageDeliverables?.querySelector('button');
    act(() => stageArtifactBtn?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('art-diff');

    // Selecting stage 1 shows its summary and its own deliverable.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={artifacts}
            selectedTodoId="1"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            onOpenArtifact={onOpenArtifact}
            goalContext={{
              snapshot: goalSnapshot,
              onPause,
              onResume: vi.fn(),
              onConfirmContinue,
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="workflow-stage-summary"]')
        ?.textContent,
    ).toContain('Root cause isolated to retry backoff overflow.');
    expect(
      container.querySelector('[data-testid="workflow-stage-deliverables"]')
        ?.textContent,
    ).toContain('rca.md');

    act(() => root.unmount());
    container.remove();
  });

  it('replaces zero-value agent noise with a clean completion summary when all Goal stages finish', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const adapted = adaptGoalStages([
      {
        id: '1',
        subject: 'Research',
        description: 'Done',
        status: 'completed',
        blocks: [],
        blockedBy: [],
        summary: 'Research finished',
      },
      {
        id: '2',
        subject: 'Deliver report',
        description: 'Done',
        status: 'completed',
        blocks: [],
        blockedBy: ['1'],
        summary: 'Report published',
        artifactIds: ['art-1'],
      },
    ]);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={[
              {
                id: 'art-1',
                kind: 'document',
                status: 'available',
                title: 'Final Report',
                workspacePath: 'report.md',
              } as DaemonSessionArtifact,
            ]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-1',
                  revision: 2,
                  objective: 'Publish quarterly report',
                  status: 'complete',
                  evidenceCursor: { recordId: null },
                  turnCount: 4,
                  activeTimeMs: 90_000,
                  createdAt: 1_000,
                  updatedAt: 5_000,
                },
              },
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="workflow-goal-completed-summary"]')
        ?.textContent,
    ).toContain('2 stages completed · 1 deliverable');
    expect(container.textContent).not.toContain('0 active Agents');
    expect(container.textContent).not.toContain('0 need attention');

    act(() => root.unmount());
    container.remove();
  });

  it('renders Goal objective and resume control when no stages exist yet', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onResume = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={[]}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-2',
                  revision: 1,
                  objective: 'Migrate legacy jobs',
                  status: 'paused',
                  evidenceCursor: { recordId: null },
                  turnCount: 1,
                  activeTimeMs: 5_000,
                  createdAt: 1_000,
                  updatedAt: 2_000,
                },
              },
              onResume,
            }}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="workflow-inspector-goal-empty"]'),
    ).toBeTruthy();
    expect(container.textContent).toContain('Migrate legacy jobs');
    expect(
      container.querySelector('[data-testid="workflow-goal-status"]')
        ?.textContent,
    ).toBe('Paused');
    const resumeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-goal-resume"]',
    );
    expect(resumeBtn).toBeTruthy();
    act(() => resumeBtn?.click());
    expect(onResume).toHaveBeenCalledOnce();
    expect(onResume).toHaveBeenCalledWith();

    act(() => root.unmount());
    container.remove();
  });

  it('shows Needs attention instead of Completed when a completed stage still carries pendingAction on an incomplete Goal', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onConfirmContinue = vi.fn();
    const onOpenArtifact = vi.fn();
    const adapted = adaptGoalStages(
      [
        {
          id: '1',
          subject: 'Analyze codebase',
          description: 'Produce overview',
          status: 'completed',
          blocks: ['2'],
          blockedBy: [],
          summary: 'Overview written.',
          artifactIds: ['7a4a3d7638d25c93', 'overview.md'],
        },
        {
          id: '2',
          subject: 'Draft migration plan',
          description: 'Wait for review',
          status: 'completed',
          blocks: [],
          blockedBy: [],
          summary: 'Plan ready for review.',
          artifactIds: ['plan.md'],
          pendingAction: 'Review plan.md and confirm to continue',
        },
      ],
      { goalStatus: 'blocked' },
    );
    const artifacts = [
      {
        id: '7a4a3d7638d25c93',
        kind: 'document',
        status: 'available',
        title: 'Overview',
        workspacePath: 'overview.md',
      },
      {
        id: 'art-plan',
        kind: 'document',
        status: 'available',
        title: 'Migration Plan',
        workspacePath: 'plan.md',
      },
    ] as DaemonSessionArtifact[];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={artifacts}
            selectedTodoId="2"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            onOpenArtifact={onOpenArtifact}
            goalContext={{
              snapshot: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-blocked',
                  revision: 2,
                  objective: 'Ship migration safely',
                  status: 'blocked',
                  evidenceCursor: { recordId: null },
                  turnCount: 3,
                  activeTimeMs: 12_000,
                  createdAt: 1_000,
                  updatedAt: 2_000,
                },
              },
              onConfirmContinue,
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });

    // Must not render the green completion-only summary while attention is pending.
    expect(
      container.querySelector(
        '[data-testid="workflow-goal-completed-summary"]',
      ),
    ).toBeNull();
    expect(container.textContent).toContain('Needs attention');
    expect(container.textContent).toContain(
      'Review plan.md and confirm to continue',
    );

    // Quick deliverable chip inside Attention opens the filename-matched artifact.
    const attentionChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-attention-deliverables-2"] button',
    );
    expect(attentionChip?.textContent).toContain('plan.md');
    act(() => attentionChip?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('art-plan');

    // Confirm & Continue works on completed stage with pendingAction.
    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-confirm-continue-2"]',
    );
    expect(confirmBtn).toBeTruthy();
    act(() => confirmBtn?.click());
    expect(onConfirmContinue).toHaveBeenCalledWith(
      '2',
      'Review plan.md and confirm to continue',
    );

    // Bidirectional synthesis connected stage 2's upstream dependency to stage 1.
    expect(
      container.querySelector('[data-testid="workflow-dependency-1"]'),
    ).toBeTruthy();

    act(() => root.unmount());
    container.remove();
  });

  it('supports AGY-style Overview/Log/Graph/Members tabs, clamped objective toggle, log filtering, and timeline scrubbing', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onOpenArtifact = vi.fn();
    const onOpenSubagent = vi.fn();
    const stages = [
      {
        id: '1',
        subject: 'Audit repository',
        description: 'Inspect layout',
        status: 'completed' as const,
        blocks: ['2'],
        blockedBy: [],
        summary: 'Audit complete',
        artifactIds: ['overview.md'],
      },
      {
        id: '2',
        subject: 'Ship migration',
        description: 'Implement updates across services',
        status: 'in_progress' as const,
        blocks: [],
        blockedBy: ['1'],
      },
    ];
    const adapted = adaptGoalStages(stages, { goalStatus: 'active' });
    const workerAgent: ACPToolCall = {
      callId: 'agent-run-1',
      toolName: 'Agent',
      title: 'Migration Worker',
      status: 'in_progress',
      args: { todo_id: '2', subagent_type: 'worker' },
    };
    const tasks = [
      {
        kind: 'agent' as const,
        id: 'task-worker-1',
        label: 'Migration Worker',
        description: 'Patching endpoints',
        status: 'running' as const,
        startTime: 1_000,
        runtimeMs: 4_000,
        isBackgrounded: true,
        toolUseId: 'agent-run-1',
      },
    ];
    const artifacts = [
      {
        id: 'art-overview',
        kind: 'document',
        status: 'available',
        title: '目录概览 overview.md',
        updatedAt: '2026-12-23T06:00:00.000Z',
      },
    ] as DaemonSessionArtifact[];
    const longObjective =
      'Audit the full service repository, prepare an architecture overview, coordinate staged rollout across all microservices, and verify post-deploy SLO health.';

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[workerAgent]}
            tasks={tasks}
            artifacts={artifacts}
            selectedTodoId="2"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={onOpenSubagent}
            onOpenArtifact={onOpenArtifact}
            goalContext={{
              snapshot: {
                v: 2,
                activity: 'running',
                goal: {
                  goalId: 'goal-tabs',
                  revision: 1,
                  objective: longObjective,
                  status: 'active',
                  evidenceCursor: { recordId: null },
                  turnCount: 2,
                  activeTimeMs: 10_000,
                  createdAt: 1_000,
                  updatedAt: 2_000,
                },
              },
              stageDetails: adapted.stageDetails,
              stages,
              messages: [],
            }}
          />
        </I18nProvider>,
      );
    });

    // Overview tab: clamped objective toggle + Running spotlight card.
    expect(
      container.querySelector('[data-testid="workflow-panel-overview"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-testid="workflow-spotlight-running"]'),
    ).toBeTruthy();
    const objectiveToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-goal-objective-toggle"]',
    );
    expect(objectiveToggle?.textContent).toBe('Show full');
    act(() => objectiveToggle?.click());
    expect(objectiveToggle?.textContent).toBe('Collapse');

    // Log tab: chronological entries + search filter + clickable artifact jump.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="workflow-tab-log"]')
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="workflow-panel-log"]'),
    ).toBeTruthy();
    expect(container.textContent).toContain('Audit repository');
    expect(container.textContent).toContain('overview.md');

    const artifactLogBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid^="workflow-log-entry-"]',
      ),
    ).find((button) => button.textContent?.includes('overview.md'));
    act(() => artifactLogBtn?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('art-overview');

    // Graph tab: timeline scrubber rewinds to frame 1 and jumps back to Live.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="workflow-tab-graph"]')
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="workflow-panel-graph"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-testid="workflow-timeline-readout"]')
        ?.textContent,
    ).toContain('Live');
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="workflow-timeline-first"]',
        )
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="workflow-timeline-readout"]')
        ?.textContent,
    ).toContain('1 /');
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="workflow-timeline-live"]',
        )
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="workflow-timeline-readout"]')
        ?.textContent,
    ).toContain('Live');

    // Members tab: grouped WORKING list opens linked subagent.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="workflow-tab-members"]',
        )
        ?.click();
    });
    const workingGroup = container.querySelector(
      '[data-testid="workflow-members-working"]',
    );
    expect(workingGroup?.textContent).toContain('Migration Worker');
    act(() => workingGroup?.querySelector('button')?.click());
    expect(onOpenSubagent).toHaveBeenCalledWith(workerAgent);

    act(() => root.unmount());
    container.remove();
  });

  it('shows running status, hides Continue execution, and suppresses blocked banner when turn is running or acknowledged', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const adapted = adaptGoalStages(
      [
        {
          id: '1',
          subject: 'Analyze repository',
          description: 'Done',
          status: 'completed',
          blocks: [],
          blockedBy: [],
        },
      ],
      { goalStatus: 'blocked' },
    );
    const blockedSnapshot: GoalSnapshotV2 = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-blocked',
        revision: 2,
        objective: 'Ship migration',
        status: 'blocked',
        lastReason: 'Need approval before rollout',
        evidenceCursor: { recordId: null },
        turnCount: 2,
        activeTimeMs: 10_000,
        createdAt: 1_000,
        updatedAt: 2_000,
      },
    };

    // Active turn overrides stale Paused/Blocked header and suppresses blocked banner + Resume button.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: blockedSnapshot,
              isTurnRunning: true,
              onResume: vi.fn(),
              onConfirmContinue: vi.fn(),
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });
    const statusBadge = container.querySelector(
      '[data-testid="workflow-goal-status"]',
    );
    expect(statusBadge?.textContent).toBe('In progress');
    expect(statusBadge?.getAttribute('data-status')).toBe('running');
    expect(
      container.querySelector('[data-testid="workflow-goal-resume"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-spotlight-attention"]'),
    ).toBeNull();

    // Acknowledged blocked banner remains suppressed when turn settles.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: blockedSnapshot,
              isTurnRunning: false,
              blockedBannerAcknowledged: true,
              onResume: vi.fn(),
              onConfirmContinue: vi.fn(),
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="workflow-goal-attention"]'),
    ).toBeNull();

    act(() => root.unmount());
    container.remove();
  });

  it('keeps the Log query and the pinned Graph frame across tab switches', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const stages = [
      {
        id: '1',
        subject: 'Audit repository',
        description: 'Inspect layout',
        status: 'completed' as const,
        blocks: ['2'],
        blockedBy: [],
      },
      {
        id: '2',
        subject: 'Ship migration',
        description: 'Implement updates',
        status: 'in_progress' as const,
        blocks: [],
        blockedBy: ['1'],
      },
    ];
    const adapted = adaptGoalStages(stages, { goalStatus: 'active' });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: {
                v: 2,
                activity: 'running',
                goal: {
                  goalId: 'goal-tab-state',
                  revision: 1,
                  objective: 'Ship the migration',
                  status: 'active',
                  evidenceCursor: { recordId: null },
                  turnCount: 1,
                  activeTimeMs: 5_000,
                  createdAt: 1_000,
                  updatedAt: 2_000,
                },
              },
              stageDetails: adapted.stageDetails,
              stages,
              messages: [],
            }}
          />
        </I18nProvider>,
      );
    });

    const clickTab = (tab: string) => {
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            `[data-testid="workflow-tab-${tab}"]`,
          )
          ?.click();
      });
    };
    const logSearch = () =>
      container.querySelector<HTMLInputElement>(
        '[data-testid="workflow-log-search"]',
      );
    const timelineReadout = () =>
      container.querySelector('[data-testid="workflow-timeline-readout"]')
        ?.textContent;

    clickTab('log');
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(logSearch(), 'Ship');
      logSearch()!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(logSearch()!.value).toBe('Ship');
    clickTab('overview');
    clickTab('log');
    expect(logSearch()!.value).toBe('Ship');

    clickTab('graph');
    expect(timelineReadout()).toContain('Live');
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="workflow-timeline-first"]',
        )
        ?.click();
    });
    expect(timelineReadout()).toContain('1 /');
    clickTab('overview');
    clickTab('graph');
    expect(timelineReadout()).toContain('1 /');

    act(() => root.unmount());
    container.remove();
  });

  it('wires dismiss controls across stage pendingAction, blocked Goal without stage action, and empty-stage blocked notices', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onConfirmContinue = vi.fn();
    const onDismissConfirmation = vi.fn();

    const blockedGoal: GoalSnapshotV2 = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-blocked-dismiss',
        revision: 4,
        objective: 'Resolve review blocker',
        status: 'blocked',
        lastReason: 'Waiting on owner verdict',
        evidenceCursor: { recordId: null },
        turnCount: 3,
        activeTimeMs: 20_000,
        createdAt: 1_000,
        updatedAt: 4_000,
      },
    };

    const withPendingAction = adaptGoalStages(
      [
        {
          id: '2',
          subject: 'Confirm rollout',
          description: 'Review before proceeding',
          status: 'in_progress',
          blocks: [],
          blockedBy: [],
          pendingAction: 'Approve rollout to staging',
        },
      ],
      { goalStatus: 'blocked' },
    );

    // 1. Stage pendingAction row in GoalWorkflowInspector
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={withPendingAction.todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            selectedTodoId="2"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: blockedGoal,
              onResume: vi.fn(),
              onConfirmContinue,
              onDismissConfirmation,
              stageDetails: withPendingAction.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });
    const stageDismissBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-dismiss-confirmation-2"]',
    );
    expect(stageDismissBtn?.textContent).toBe('Dismiss');
    act(() => stageDismissBtn?.click());
    expect(onDismissConfirmation).toHaveBeenCalledWith(
      '2',
      'Approve rollout to staging',
    );
    expect(onConfirmContinue).not.toHaveBeenCalled();

    // 2. Blocked Goal without stage pendingAction in GoalWorkflowInspector
    const withoutPendingAction = adaptGoalStages(
      [
        {
          id: '1',
          subject: 'Prepare build',
          description: 'Done',
          status: 'completed',
          blocks: [],
          blockedBy: [],
        },
      ],
      { goalStatus: 'blocked' },
    );
    onDismissConfirmation.mockClear();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={withoutPendingAction.todos}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            selectedTodoId="1"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: blockedGoal,
              onResume: vi.fn(),
              onConfirmContinue,
              onDismissConfirmation,
              stageDetails: withoutPendingAction.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });
    const goalDismissBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-goal-dismiss-confirmation"]',
    );
    expect(goalDismissBtn?.textContent).toBe('Dismiss');
    act(() => goalDismissBtn?.click());
    expect(onDismissConfirmation).toHaveBeenCalledWith('', undefined);
    expect(onConfirmContinue).not.toHaveBeenCalled();

    // 3. Empty-stage blocked Goal notice in SessionWorkflowInspector (GoalEmptyInspector)
    onDismissConfirmation.mockClear();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={[]}
            tools={[]}
            tasks={[]}
            artifacts={[]}
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: blockedGoal,
              onResume: vi.fn(),
              onConfirmContinue,
              onDismissConfirmation,
            }}
          />
        </I18nProvider>,
      );
    });
    const emptyDismissBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-goal-dismiss-confirmation"]',
    );
    expect(emptyDismissBtn?.textContent).toBe('Dismiss');
    act(() => emptyDismissBtn?.click());
    expect(onDismissConfirmation).toHaveBeenCalledWith('', undefined);
    expect(onConfirmContinue).not.toHaveBeenCalled();

    act(() => root.unmount());
    container.remove();
  });
});
