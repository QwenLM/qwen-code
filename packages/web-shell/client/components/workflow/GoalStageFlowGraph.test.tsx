// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { adaptGoalStages } from './goal-stages-adapter';
import { GoalStageFlowGraph } from './GoalStageFlowGraph';
import { buildSessionWorkflowProjection } from './session-workflow-model';

describe('GoalStageFlowGraph', () => {
  it('renders layered stage cards with status tones, artifact counts, summaries, and selection callbacks', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSelectStage = vi.fn();

    const adapted = adaptGoalStages(
      [
        {
          id: '1',
          subject: 'Audit architecture',
          description: 'Map services',
          status: 'completed',
          blocks: ['2', '3'],
          blockedBy: [],
          summary: 'Architecture documented.',
          artifactIds: ['overview.md'],
        },
        {
          id: '2',
          subject: 'Approve migration plan',
          description: 'Wait for review',
          status: 'in_progress',
          blocks: [],
          blockedBy: ['1'],
          artifactIds: ['plan.md'],
          pendingAction: 'Review plan.md before rollout',
        },
        {
          id: '3',
          subject: 'Verify rollout metrics',
          description: 'Check SLOs',
          status: 'pending',
          blocks: [],
          blockedBy: ['1'],
        },
      ],
      { goalStatus: 'blocked' },
    );
    const projection = buildSessionWorkflowProjection(adapted.todos, [], [], {
      pendingActionTodoIds: adapted.pendingActionStageIds,
    });
    const artifacts = [
      {
        id: 'art-overview',
        kind: 'document',
        status: 'available',
        title: 'Overview',
        workspacePath: 'overview.md',
      },
      {
        id: 'art-plan',
        kind: 'document',
        status: 'available',
        title: 'Plan',
        workspacePath: 'plan.md',
      },
    ] as DaemonSessionArtifact[];

    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStageFlowGraph
            todos={adapted.todos}
            projection={projection}
            stageDetails={adapted.stageDetails}
            artifacts={artifacts}
            selectedTodoId="2"
            onSelectStage={onSelectStage}
            variant="inspector"
          />
        </I18nProvider>,
      );
    });

    const graph = container.querySelector(
      '[data-testid="goal-stage-flow-graph"]',
    );
    expect(graph?.getAttribute('data-variant')).toBe('inspector');
    expect(graph?.getAttribute('data-multi-layer')).toBe('true');

    const node1 = container.querySelector<HTMLButtonElement>(
      '[data-plan-node-id="1"]',
    );
    const node2 = container.querySelector<HTMLButtonElement>(
      '[data-plan-node-id="2"]',
    );
    const node3 = container.querySelector<HTMLButtonElement>(
      '[data-plan-node-id="3"]',
    );

    expect(node1?.getAttribute('data-status')).toBe('completed');
    expect(node1?.getAttribute('aria-pressed')).toBe('false');
    expect(node1?.textContent).toContain('01');
    expect(node1?.textContent).toContain('Architecture documented.');
    expect(
      container.querySelector('[data-testid="goal-stage-node-artifacts-1"]')
        ?.textContent,
    ).toBe('1');

    expect(node2?.getAttribute('data-status')).toBe('attention');
    expect(node2?.getAttribute('aria-pressed')).toBe('true');
    expect(node3?.getAttribute('data-status')).toBe('pending');
    expect(container.textContent).not.toContain('Depends on:');

    act(() => node1?.click());
    expect(onSelectStage).toHaveBeenCalledWith('1');

    act(() => root.unmount());
    container.remove();
  });

  it('omits summary footers in compact variant and marks single-node graphs cleanly', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const adapted = adaptGoalStages([
      {
        id: '1',
        subject: 'Solo stage',
        description: 'Run task',
        status: 'in_progress',
        blocks: [],
        blockedBy: [],
        summary: 'Working on task',
      },
    ]);
    const projection = buildSessionWorkflowProjection(adapted.todos, [], []);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStageFlowGraph
            todos={adapted.todos}
            projection={projection}
            stageDetails={adapted.stageDetails}
            variant="compact"
            flush
          />
        </I18nProvider>,
      );
    });

    const graph = container.querySelector(
      '[data-testid="goal-stage-flow-graph"]',
    );
    expect(graph?.getAttribute('data-variant')).toBe('compact');
    expect(graph?.getAttribute('data-single-node')).toBe('true');
    expect(graph?.getAttribute('data-flush')).toBe('true');
    const node1 = container.querySelector<HTMLButtonElement>(
      '[data-plan-node-id="1"]',
    );
    expect(node1?.getAttribute('data-status')).toBe('running');
    expect(node1?.textContent).not.toContain('Working on task');

    act(() => root.unmount());
    container.remove();
  });
});
