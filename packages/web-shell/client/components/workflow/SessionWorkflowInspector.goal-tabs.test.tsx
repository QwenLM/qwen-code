// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { GoalSnapshotV2 } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { adaptGoalStages } from './goal-stages-adapter';
import { SessionWorkflowInspector } from './SessionWorkflowInspector';
import { buildSessionWorkflowProjection } from './session-workflow-model';

describe('SessionWorkflowInspector Goal tabs accessibility', () => {
  it('links tabs and tabpanels via aria-controls/aria-labelledby and supports Arrow/Home/End roving tabindex', () => {
    const stages = [
      {
        id: '1',
        subject: 'Inspect repo',
        description: 'Survey layout',
        status: 'completed' as const,
        blocks: ['2'],
        blockedBy: [],
      },
      {
        id: '2',
        subject: 'Ship fix',
        description: 'Apply patch',
        status: 'in_progress' as const,
        blocks: [],
        blockedBy: ['1'],
      },
    ];
    const adapted = adaptGoalStages(stages, { goalStatus: 'active' });
    const projection = buildSessionWorkflowProjection(adapted.todos, [], []);
    const goalSnapshot: GoalSnapshotV2 = {
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-a11y',
        revision: 1,
        objective: 'Verify tablist keyboard navigation',
        status: 'active',
        evidenceCursor: { recordId: null },
        turnCount: 1,
        activeTimeMs: 5_000,
        createdAt: 1_000,
        updatedAt: 2_000,
      },
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionWorkflowInspector
            todos={adapted.todos}
            tools={[]}
            tasks={[]}
            projection={projection}
            artifacts={[]}
            selectedTodoId="2"
            onSelectedTodoIdChange={vi.fn()}
            onExpandGraph={vi.fn()}
            onOpenSubagent={vi.fn()}
            goalContext={{
              snapshot: goalSnapshot,
              stageDetails: adapted.stageDetails,
              stages,
            }}
          />
        </I18nProvider>,
      );
    });

    const overviewTab = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-tab-overview"]',
    )!;
    const logTab = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-tab-log"]',
    )!;
    const graphTab = container.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-tab-graph"]',
    )!;
    const overviewPanel = container.querySelector<HTMLElement>(
      '[data-testid="workflow-panel-overview"]',
    )!;

    expect(overviewTab.tabIndex).toBe(0);
    expect(logTab.tabIndex).toBe(-1);
    expect(graphTab.tabIndex).toBe(-1);
    expect(overviewTab.getAttribute('aria-controls')).toBe(overviewPanel.id);
    expect(overviewPanel.getAttribute('aria-labelledby')).toBe(overviewTab.id);

    act(() => {
      overviewTab.focus();
      overviewTab.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(logTab.getAttribute('aria-selected')).toBe('true');
    expect(logTab.tabIndex).toBe(0);
    expect(document.activeElement).toBe(logTab);
    const logPanel = container.querySelector<HTMLElement>(
      '[data-testid="workflow-panel-log"]',
    )!;
    expect(logTab.getAttribute('aria-controls')).toBe(logPanel.id);
    expect(logPanel.getAttribute('aria-labelledby')).toBe(logTab.id);

    act(() => {
      logTab.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      );
    });
    expect(graphTab.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(graphTab);

    act(() => {
      graphTab.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
      );
    });
    expect(overviewTab.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(overviewTab);

    act(() => root.unmount());
    container.remove();
  });
});
