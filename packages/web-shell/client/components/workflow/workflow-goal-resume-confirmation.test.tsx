// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoalSnapshotV2 } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { adaptGoalStages } from './goal-stages-adapter';
import { SessionWorkflowInspector } from './SessionWorkflowInspector';
import { useGoalResumeConfirmation } from './useGoalResumeConfirmation';

function limitedSnapshot(
  revision: number,
  limitKind: NonNullable<GoalSnapshotV2['goal']>['limitKind'] = 'token_budget',
): GoalSnapshotV2 {
  return {
    v: 2,
    activity: 'idle',
    goal: {
      goalId: 'goal-limited',
      revision,
      objective: 'Finish the migration',
      status: 'usage_limited',
      limitKind,
      evidenceCursor: { recordId: null },
      turnCount: 2,
      activeTimeMs: 12_000,
      createdAt: 1_000,
      updatedAt: 2_000,
    },
  };
}

function FocusFallbackHarness({
  snapshot,
  readOnly = false,
}: {
  snapshot: GoalSnapshotV2;
  readOnly?: boolean;
}) {
  const { requestResume, confirmDialog } = useGoalResumeConfirmation({
    goal: snapshot.goal,
    onResume: readOnly ? undefined : vi.fn(),
    readOnly,
    focusFallback: () =>
      document.querySelector<HTMLElement>(
        '[data-testid="workflow-focus-fallback"]',
      ),
  });
  return (
    <div>
      {!readOnly && snapshot.goal?.status === 'usage_limited' && (
        <button data-testid="workflow-resume-trigger" onClick={requestResume}>
          Resume
        </button>
      )}
      <button data-testid="workflow-focus-fallback" type="button">
        Fallback
      </button>
      {confirmDialog}
    </div>
  );
}

function ConfirmedFocusHarness() {
  const [snapshot, setSnapshot] = useState(limitedSnapshot(2));
  const { requestResume, confirmDialog } = useGoalResumeConfirmation({
    goal: snapshot.goal,
    onResume: () => {
      const active = limitedSnapshot(3);
      active.goal = {
        ...active.goal!,
        status: 'active',
        limitKind: undefined,
      };
      setSnapshot(active);
    },
    focusFallback: () =>
      document.querySelector<HTMLElement>(
        '[data-testid="workflow-focus-fallback"]',
      ),
  });
  return (
    <div>
      {snapshot.goal?.status === 'usage_limited' && (
        <button data-testid="workflow-resume-trigger" onClick={requestResume}>
          Resume
        </button>
      )}
      <button data-testid="workflow-focus-fallback" type="button">
        Fallback
      </button>
      {confirmDialog}
    </div>
  );
}

describe('workflow Goal resume confirmation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function click(selector: string) {
    act(() => document.querySelector<HTMLButtonElement>(selector)?.click());
  }

  it('requires confirmation for a budget-limited Goal with no stages yet', () => {
    const onResume = vi.fn();
    const render = (snapshot: GoalSnapshotV2) => {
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
              goalContext={{ snapshot, onResume }}
            />
          </I18nProvider>,
        );
      });
    };

    render(limitedSnapshot(3));
    expect(
      container.querySelector('[data-testid="workflow-inspector-goal-empty"]'),
    ).toBeTruthy();

    click('[data-testid="workflow-goal-resume"]');
    expect(
      document.querySelector('[role="alertdialog"]')?.textContent,
    ).toContain('Finish the migration');
    expect(onResume).not.toHaveBeenCalled();

    click('[data-slot="alert-dialog-cancel"]');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onResume).not.toHaveBeenCalled();

    click('[data-testid="workflow-goal-resume"]');
    click('[data-slot="alert-dialog-action"]');
    expect(onResume).toHaveBeenCalledOnce();
    expect(onResume).toHaveBeenCalledWith({
      goalId: 'goal-limited',
      revision: 3,
      status: 'usage_limited',
      limitKind: 'token_budget',
    });
  });

  it('requires confirmation in GoalWorkflowInspector and drops a stale renewal', () => {
    const onResume = vi.fn();
    const adapted = adaptGoalStages([
      {
        id: '1',
        subject: 'Audit repository',
        description: 'Inspect layout',
        status: 'completed',
        blocks: [],
        blockedBy: [],
      },
    ]);
    const render = (snapshot: GoalSnapshotV2) => {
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
                snapshot,
                onResume,
                stageDetails: adapted.stageDetails,
              }}
            />
          </I18nProvider>,
        );
      });
    };

    render(limitedSnapshot(2, 'turn_budget'));
    click('[data-testid="workflow-goal-resume"]');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(onResume).not.toHaveBeenCalled();

    render(limitedSnapshot(3, 'turn_budget'));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    click('[data-testid="workflow-goal-resume"]');
    click('[data-slot="alert-dialog-action"]');
    expect(onResume).toHaveBeenCalledOnce();
    expect(onResume).toHaveBeenCalledWith({
      goalId: 'goal-limited',
      revision: 3,
      status: 'usage_limited',
      limitKind: 'turn_budget',
    });
  });

  it('restores fallback focus after confirming a budget renewal', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ConfirmedFocusHarness />
        </I18nProvider>,
      );
    });
    click('[data-testid="workflow-resume-trigger"]');
    click('[data-slot="alert-dialog-action"]');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="workflow-focus-fallback"]'),
    );
  });

  it('closes a renewal confirmation and restores fallback focus when the surface becomes read-only', () => {
    const render = (snapshot: GoalSnapshotV2, readOnly = false) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <FocusFallbackHarness snapshot={snapshot} readOnly={readOnly} />
          </I18nProvider>,
        );
      });
    };

    render(limitedSnapshot(2));
    click('[data-testid="workflow-resume-trigger"]');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    render(limitedSnapshot(2), true);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="workflow-focus-fallback"]'),
    );
  });

  it('restores fallback focus when an external state change invalidates the confirmation', () => {
    const render = (snapshot: GoalSnapshotV2) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <FocusFallbackHarness snapshot={snapshot} />
          </I18nProvider>,
        );
      });
    };

    render(limitedSnapshot(2));
    click('[data-testid="workflow-resume-trigger"]');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    const active = limitedSnapshot(3);
    active.goal = {
      ...active.goal!,
      status: 'active',
      limitKind: undefined,
    };
    render(active);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="workflow-focus-fallback"]'),
    );
  });

  it('focuses the empty inspector when an external clear removes the goal under a confirmation', () => {
    const render = (snapshot: GoalSnapshotV2) => {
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
              goalContext={{ snapshot, onResume: vi.fn() }}
            />
          </I18nProvider>,
        );
      });
    };

    render(limitedSnapshot(2));
    click('[data-testid="workflow-goal-resume"]');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    render({ ...limitedSnapshot(3), goal: null });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="workflow-inspector-empty"]'),
    );
  });

  it('hides pause and resume controls in workflow surfaces for read-only goals', () => {
    const onResume = vi.fn();
    const onPause = vi.fn();
    const adapted = adaptGoalStages([
      {
        id: '1',
        subject: 'Audit repository',
        description: 'Inspect layout',
        status: 'completed',
        blocks: [],
        blockedBy: [],
      },
    ]);
    const render = (snapshot: GoalSnapshotV2) => {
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
                snapshot,
                onResume,
                onPause,
                readOnly: true,
                stageDetails: adapted.stageDetails,
              }}
            />
          </I18nProvider>,
        );
      });
    };

    render(limitedSnapshot(2));
    expect(
      container.querySelector('[data-testid="workflow-goal-resume"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-goal-pause"]'),
    ).toBeNull();

    const active = limitedSnapshot(3);
    active.goal = { ...active.goal!, status: 'active', limitKind: undefined };
    render(active);
    expect(
      container.querySelector('[data-testid="workflow-goal-pause"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-goal-resume"]'),
    ).toBeNull();
  });

  it('hides confirm-continue actions in workflow surfaces for read-only goals', () => {
    const onConfirmContinue = vi.fn();
    const blocked = limitedSnapshot(2);
    blocked.goal = {
      ...blocked.goal!,
      status: 'blocked',
      lastReason: 'Review plan.md and confirm execution',
    };
    const render = (
      todos: ReturnType<typeof adaptGoalStages>['todos'],
      stageDetails?: ReturnType<typeof adaptGoalStages>['stageDetails'],
    ) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionWorkflowInspector
              todos={todos}
              tools={[]}
              tasks={[]}
              artifacts={[]}
              onSelectedTodoIdChange={vi.fn()}
              onExpandGraph={vi.fn()}
              onOpenSubagent={vi.fn()}
              goalContext={{
                snapshot: blocked,
                onResume: vi.fn(),
                onPause: vi.fn(),
                onConfirmContinue,
                readOnly: true,
                stageDetails,
              }}
            />
          </I18nProvider>,
        );
      });
    };

    render([]);
    expect(
      container.querySelector('[data-testid="workflow-goal-confirm-continue"]'),
    ).toBeNull();

    const pendingAdapted = adaptGoalStages(
      [
        {
          id: '1',
          subject: 'Review plan',
          description: 'Review plan before edits',
          status: 'in_progress',
          blocks: [],
          blockedBy: [],
          pendingAction: 'Review plan.md and confirm execution',
        },
      ],
      { goalStatus: 'blocked' },
    );
    render(pendingAdapted.todos, pendingAdapted.stageDetails);
    expect(
      container.querySelector('[data-testid="workflow-confirm-continue-1"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="workflow-goal-confirm-continue"]'),
    ).toBeNull();

    const completedAdapted = adaptGoalStages([
      {
        id: '1',
        subject: 'Audit repository',
        description: 'Inspect layout',
        status: 'completed',
        blocks: [],
        blockedBy: [],
      },
    ]);
    render(completedAdapted.todos, completedAdapted.stageDetails);
    expect(
      container.querySelector('[data-testid="workflow-goal-confirm-continue"]'),
    ).toBeNull();
  });
});
