// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionArtifact,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { adaptGoalStages } from './goal-stages-adapter';
import { GoalStagesInlineCard } from './GoalStagesInlineCard';
import { buildSessionWorkflowProjection } from './session-workflow-model';

describe('GoalStagesInlineCard', () => {
  it('renders an inline flowchart, confirmation banner with deliverables, and stage controls', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSelectStage = vi.fn();
    const onExpandGraph = vi.fn();
    const onResume = vi.fn();
    const onConfirmContinue = vi.fn();
    const onDismissConfirmation = vi.fn();
    const onOpenArtifact = vi.fn();

    const adapted = adaptGoalStages(
      [
        {
          id: '1',
          subject: 'Analyze repository',
          description: 'Map architecture',
          status: 'completed',
          blocks: ['2'],
          blockedBy: [],
          summary: 'Architecture documented.',
          artifactIds: ['overview.md'],
        },
        {
          id: '2',
          subject: 'Approve implementation plan',
          description: 'Review plan before edits',
          status: 'completed',
          blocks: [],
          blockedBy: [],
          artifactIds: ['plan.md'],
          pendingAction: 'Review plan.md and confirm execution',
        },
      ],
      { goalStatus: 'blocked' },
    );
    const projection = buildSessionWorkflowProjection(adapted.todos, [], [], {
      pendingActionTodoIds: adapted.pendingActionStageIds,
    });
    expect(projection.taskStatusTone).toBe('attention');
    expect(projection.attentionTodos.map((todo) => todo.id)).toEqual(['2']);
    const goalSnapshot: GoalSnapshotV2 = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-inline',
        revision: 3,
        objective: 'Complete multi-stage refactor',
        status: 'blocked',
        evidenceCursor: { recordId: null },
        turnCount: 4,
        activeTimeMs: 45_000,
        createdAt: 1_000,
        updatedAt: 5_000,
      },
    };
    const artifacts = [
      {
        id: 'art-plan',
        kind: 'document',
        status: 'available',
        title: 'Implementation Plan',
        workspacePath: 'plan.md',
      },
    ] as DaemonSessionArtifact[];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStagesInlineCard
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            projection={projection}
            artifacts={artifacts}
            selectedTodoId="2"
            onSelectStage={onSelectStage}
            onExpandGraph={onExpandGraph}
            onOpenSubagent={vi.fn()}
            onOpenArtifact={onOpenArtifact}
            goalContext={{
              snapshot: goalSnapshot,
              onResume,
              onConfirmContinue,
              onDismissConfirmation,
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="goal-stages-inline-card"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-testid="goal-stages-inline-progress"]')
        ?.textContent,
    ).toBe('2/2');
    expect(
      container
        .querySelector('[data-testid="goal-stages-inline-progress"]')
        ?.getAttribute('data-status'),
    ).toBe('attention');
    expect(
      container.querySelector('[data-testid="goal-stages-inline-status"]')
        ?.textContent,
    ).toBe('Blocked');

    // Inline DAG nodes are visible immediately without the redundant overview strip or locate button.
    expect(container.textContent).not.toContain('Overall progress');
    expect(container.textContent).not.toContain('Locate current step');
    const node1 = container.querySelector<HTMLButtonElement>(
      '[data-plan-node-id="1"]',
    );
    expect(node1).toBeTruthy();
    act(() => node1?.click());
    expect(onSelectStage).toHaveBeenCalledWith('1');

    // Confirmation banner shows pendingAction, clickable deliverable chip, and Confirm & Continue button.
    const deliverableChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-stages-inline-deliverables"] button',
    );
    expect(deliverableChip?.textContent).toContain('plan.md');
    act(() => deliverableChip?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('art-plan');

    const dismissBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-stages-inline-dismiss"]',
    );
    expect(dismissBtn?.textContent).toBe('Dismiss');
    act(() => dismissBtn?.click());
    expect(onDismissConfirmation).toHaveBeenCalledWith(
      '2',
      'Review plan.md and confirm execution',
    );
    expect(onConfirmContinue).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();

    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-stages-inline-confirm"]',
    );
    act(() => confirmBtn?.click());
    expect(onConfirmContinue).toHaveBeenCalledWith(
      '2',
      'Review plan.md and confirm execution',
    );

    // Header actions wire Resume and Fullscreen flowchart.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="goal-stages-inline-resume"]',
        )
        ?.click();
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="goal-stages-inline-expand-graph"]',
        )
        ?.click();
    });
    expect(onResume).toHaveBeenCalledOnce();
    expect(onResume).toHaveBeenCalledWith();
    expect(onExpandGraph).toHaveBeenCalledOnce();

    // Collapsing hides both the flowchart body and the confirmation banner so the
    // conversation remains readable, and re-expanding restores both.
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-stages-inline-toggle"]',
    );
    act(() => toggleBtn?.click());
    expect(
      container.querySelector('[data-testid="goal-stages-inline-flowchart"]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-testid="goal-stages-inline-confirmation"]',
      ),
    ).toBeNull();
    expect(
      container
        .querySelector('[data-testid="goal-stages-inline-progress"]')
        ?.getAttribute('data-status'),
    ).toBe('attention');

    act(() => toggleBtn?.click());
    expect(
      container.querySelector('[data-testid="goal-stages-inline-flowchart"]'),
    ).toBeTruthy();
    expect(
      container.querySelector(
        '[data-testid="goal-stages-inline-confirmation"]',
      ),
    ).toBeTruthy();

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
    const projection = buildSessionWorkflowProjection(adapted.todos, [], []);
    const blockedSnapshot: GoalSnapshotV2 = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-blocked',
        revision: 2,
        objective: 'Ship changes',
        status: 'blocked',
        lastReason: 'Waiting on user confirmation',
        evidenceCursor: { recordId: null },
        turnCount: 2,
        activeTimeMs: 10_000,
        createdAt: 1_000,
        updatedAt: 2_000,
      },
    };

    // While turn is actively running: renders live running status, hides Resume & blocked banner.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStagesInlineCard
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            projection={projection}
            artifacts={[]}
            onSelectStage={vi.fn()}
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
      '[data-testid="goal-stages-inline-status"]',
    );
    expect(statusBadge?.textContent).toBe('In progress');
    expect(statusBadge?.getAttribute('data-status')).toBe('running');
    expect(
      container.querySelector('[data-testid="goal-stages-inline-resume"]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-testid="goal-stages-inline-confirmation"]',
      ),
    ).toBeNull();

    // Even once idle again, an acknowledged blocked banner stays suppressed.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStagesInlineCard
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            projection={projection}
            artifacts={[]}
            onSelectStage={vi.fn()}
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
      container.querySelector(
        '[data-testid="goal-stages-inline-confirmation"]',
      ),
    ).toBeNull();

    act(() => root.unmount());
    container.remove();
  });

  it('keeps parallel inline stages scrollable instead of clipping them with overflow hidden', () => {
    const inlineCss = readFileSync(
      resolve(__dirname, './GoalStagesInlineCard.module.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    const flowRule = inlineCss.match(/\.flowchartBody\s*\{[^}]*\}/)?.[0];
    expect(flowRule).toBeTruthy();
    expect(flowRule).toMatch(/overflow:\s*auto/);
    expect(flowRule).not.toMatch(/overflow:\s*hidden/);

    const graphCss = readFileSync(
      resolve(__dirname, './GoalStageFlowGraph.module.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    const flushRule = graphCss.match(
      /\.canvas\[data-flush='true'\]\s*\{[^}]*\}/,
    )?.[0];
    expect(flushRule).toBeTruthy();
    expect(flushRule).toMatch(/overflow:\s*visible/);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const parallelStages = Array.from({ length: 6 }, (_, index) => ({
      id: String(index + 1),
      subject: `Parallel task ${index + 1}`,
      description: `Independent stage ${index + 1}`,
      status: 'pending' as const,
      blocks: [],
      blockedBy: [],
    }));
    const adapted = adaptGoalStages(parallelStages);
    const projection = buildSessionWorkflowProjection(adapted.todos, [], []);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStagesInlineCard
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            projection={projection}
            artifacts={[]}
            onSelectStage={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: null,
              stageDetails: adapted.stageDetails,
            }}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelectorAll(
        '[data-testid="goal-stages-inline-flowchart"] [data-plan-node-id]',
      ),
    ).toHaveLength(6);

    act(() => root.unmount());
    container.remove();
  });

  it('confirms before renewing a usage-limited budget Goal and discards a stale confirmation', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onResume = vi.fn();
    const adapted = adaptGoalStages([
      {
        id: '1',
        subject: 'Analyze repository',
        description: 'Map architecture',
        status: 'completed',
        blocks: [],
        blockedBy: [],
      },
    ]);
    const projection = buildSessionWorkflowProjection(adapted.todos, [], []);
    const limitedSnapshot = (revision: number): GoalSnapshotV2 => ({
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-inline',
        revision,
        objective: 'Complete multi-stage refactor',
        status: 'usage_limited',
        limitKind: 'token_budget',
        evidenceCursor: { recordId: null },
        turnCount: 4,
        activeTimeMs: 45_000,
        createdAt: 1_000,
        updatedAt: 5_000,
      },
    });
    const renderCard = (
      snapshot: GoalSnapshotV2,
      goalContextOverrides: {
        readOnly?: boolean;
        blockedBannerAcknowledged?: boolean;
        onConfirmContinue?: (stageId: string, pendingAction?: string) => void;
        onDismissConfirmation?: (
          stageId: string,
          pendingAction?: string,
        ) => void;
      } = {},
    ) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <GoalStagesInlineCard
              todos={adapted.todos}
              tools={[]}
              tasks={[]}
              projection={projection}
              artifacts={[]}
              onSelectStage={vi.fn()}
              onExpandGraph={vi.fn()}
              onOpenSubagent={vi.fn()}
              goalContext={{
                snapshot,
                onResume,
                stageDetails: adapted.stageDetails,
                ...goalContextOverrides,
              }}
            />
          </I18nProvider>,
        );
      });
    };
    const resumeBtn = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="goal-stages-inline-resume"]',
      );
    renderCard(limitedSnapshot(4));

    act(() => resumeBtn()?.click());
    expect(
      document.querySelector('[role="alertdialog"]')?.textContent,
    ).toContain('Complete multi-stage refactor');
    expect(onResume).not.toHaveBeenCalled();

    act(() => {
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')
        ?.click();
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onResume).not.toHaveBeenCalled();

    act(() => resumeBtn()?.click());
    act(() => {
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]')
        ?.click();
    });
    expect(onResume).toHaveBeenCalledOnce();
    expect(onResume).toHaveBeenCalledWith({
      goalId: 'goal-inline',
      revision: 4,
      status: 'usage_limited',
      limitKind: 'token_budget',
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    act(() => resumeBtn()?.click());
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    renderCard(limitedSnapshot(5));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    act(() => resumeBtn()?.click());
    act(() => {
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]')
        ?.click();
    });
    expect(onResume).toHaveBeenCalledTimes(2);
    expect(onResume).toHaveBeenLastCalledWith({
      goalId: 'goal-inline',
      revision: 5,
      status: 'usage_limited',
      limitKind: 'token_budget',
    });

    renderCard(limitedSnapshot(6), { readOnly: true });
    expect(resumeBtn()).toBeNull();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    const blocked = limitedSnapshot(7);
    blocked.goal = {
      ...blocked.goal!,
      status: 'blocked',
      lastReason: 'Review plan.md and confirm execution',
    };
    const onDismissReadOnly = vi.fn();
    renderCard(blocked, {
      readOnly: true,
      onConfirmContinue: vi.fn(),
      onDismissConfirmation: onDismissReadOnly,
    });
    expect(
      container.querySelector('[data-testid="goal-stages-inline-confirm"]'),
    ).toBeNull();
    const readOnlyDismiss = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-stages-inline-dismiss"]',
    );
    expect(readOnlyDismiss).toBeTruthy();
    readOnlyDismiss?.focus();
    expect(document.activeElement).toBe(readOnlyDismiss);
    await act(async () => {
      readOnlyDismiss?.click();
      renderCard(blocked, {
        readOnly: true,
        blockedBannerAcknowledged: true,
        onDismissConfirmation: onDismissReadOnly,
      });
      await Promise.resolve();
    });
    expect(onDismissReadOnly).toHaveBeenCalledWith('', undefined);
    expect(
      container.querySelector(
        '[data-testid="goal-stages-inline-confirmation"]',
      ),
    ).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="goal-stages-inline-toggle"]'),
    );

    act(() => root.unmount());
    container.remove();
  });
});
