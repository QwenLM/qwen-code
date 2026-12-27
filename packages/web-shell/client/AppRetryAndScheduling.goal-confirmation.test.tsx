// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  activeGoalSnapshot,
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
} from './test/app-fixture';

describe('App /goal confirmation guard', () => {
  it('does not resume a newer Goal after the confirmed budget goal changes', async () => {
    const goalA = activeGoalSnapshot('first goal', 2);
    const limitedA = {
      ...goalA,
      goal: {
        ...goalA.goal!,
        status: 'usage_limited' as const,
        limitKind: 'token_budget' as const,
      },
    };
    const goalB = {
      ...limitedA,
      goal: {
        ...limitedA.goal,
        goalId: 'goal-b',
        objective: 'replacement goal',
      },
    };
    mockConnection.goalState = limitedA;
    mockSessionActions.getGoal.mockResolvedValueOnce({ snapshot: goalB });
    const onToast = vi.fn();
    const { container } = renderApp({ language: 'en', onToast });
    await flush();

    const resume = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Authorize and resume"]',
    );
    if (!resume) throw new Error('renew control was not rendered');
    act(() => resume.click());
    const action = document.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-action"]',
    );
    if (!action) throw new Error('confirmation action was not rendered');
    act(() => action.click());

    await vi.waitFor(() => expect(onToast).toHaveBeenCalled());
    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'The goal changed. Review it and try again.',
    );
  });

  it('rejects a Goal whose status changed under the same revision', async () => {
    const goalA = activeGoalSnapshot('first goal', 2);
    const limitedA = {
      ...goalA,
      goal: {
        ...goalA.goal!,
        status: 'usage_limited' as const,
        limitKind: 'token_budget' as const,
      },
    };
    const pausedA = {
      ...limitedA,
      goal: { ...limitedA.goal, status: 'paused' as const },
    };
    mockConnection.goalState = limitedA;
    mockSessionActions.getGoal.mockResolvedValueOnce({ snapshot: pausedA });
    const onToast = vi.fn();
    const { container } = renderApp({ language: 'en', onToast });
    await flush();

    const resume = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Authorize and resume"]',
    );
    if (!resume) throw new Error('renew control was not rendered');
    act(() => resume.click());
    const action = document.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-action"]',
    );
    if (!action) throw new Error('confirmation action was not rendered');
    act(() => action.click());

    await vi.waitFor(() => expect(onToast).toHaveBeenCalled());
    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'The goal changed. Review it and try again.',
    );
  });

  it('rejects a Goal whose revision changed under the open confirmation', async () => {
    const goalA = activeGoalSnapshot('first goal', 2);
    const limitedA = {
      ...goalA,
      goal: {
        ...goalA.goal!,
        status: 'usage_limited' as const,
        limitKind: 'token_budget' as const,
      },
    };
    const revisedA = {
      ...limitedA,
      goal: { ...limitedA.goal, revision: 3 },
    };
    mockConnection.goalState = limitedA;
    mockSessionActions.getGoal.mockResolvedValueOnce({ snapshot: revisedA });
    const onToast = vi.fn();
    const { container } = renderApp({ language: 'en', onToast });
    await flush();

    const resume = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Authorize and resume"]',
    );
    if (!resume) throw new Error('renew control was not rendered');
    act(() => resume.click());
    const action = document.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-action"]',
    );
    if (!action) throw new Error('confirmation action was not rendered');
    act(() => action.click());

    await vi.waitFor(() => expect(onToast).toHaveBeenCalled());
    expect(mockSessionActions.controlGoal).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'The goal changed. Review it and try again.',
    );
  });
});
