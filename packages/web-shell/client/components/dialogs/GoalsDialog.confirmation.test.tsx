// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { GoalSnapshotV2 } from '@qwen-code/sdk/daemon';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface MockGoal {
  sessionId: string;
  displayName: string | null;
  condition: string;
  iterations: number;
  setAt: number;
  lastReason?: string;
  hasActivePrompt: boolean;
  readOnly?: boolean;
  snapshot: {
    v: 2;
    activity: 'idle' | 'running' | 'verifying';
    goal: {
      goalId: string;
      revision: number;
      objective: string;
      status: 'active' | 'paused' | 'blocked' | 'usage_limited' | 'complete';
      evidenceCursor: { recordId: string | null };
      turnCount: number;
      activeTimeMs: number;
      turnBudget?: number;
      activeTimeBudgetMs?: number;
      tokensUsed?: number;
      tokenBudget?: number;
      createdAt: number;
      updatedAt: number;
      lastReason?: string;
      limitKind?: NonNullable<GoalSnapshotV2['goal']>['limitKind'];
    };
  };
}

const { actions } = vi.hoisted(() => ({
  actions: {
    listGoals: vi.fn(),
    clearGoal: vi.fn(),
    controlGoal: vi.fn(),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => actions,
}));

const { GoalsDialog } = await import('./GoalsDialog');
const { I18nProvider } = await import('../../i18n');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function click(el: Element | null | undefined) {
  if (!el) throw new Error('click target not found');
  act(() => {
    el.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );
  });
}

function menuTrigger() {
  return document.querySelector<HTMLButtonElement>(
    'button[aria-label^="More actions"]',
  );
}

function menuItem(label: string) {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.trim() === label);
}

async function openMore() {
  const trigger = menuTrigger();
  if (!trigger) throw new Error('More actions trigger not found');
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

async function clickMoreAction(label: string) {
  await openMore();
  const item = menuItem(label);
  if (!item) throw new Error(`Missing menu item: ${label}`);
  click(item);
}

function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  );
}

async function mount(
  goals: MockGoal[],
  opts: {
    onError?: (error: unknown, message: string) => void;
    workspaces?: Array<{
      id: string;
      cwd: string;
      primary: boolean;
      trusted: boolean;
      displayName?: string;
    }>;
    listGoalsImpl?: (workspaceId?: string) => Promise<{
      goals: MockGoal[];
      droppedCount: number;
    }>;
  } = {},
) {
  if (opts.listGoalsImpl) {
    actions.listGoals.mockImplementation(opts.listGoalsImpl);
  } else {
    actions.listGoals.mockResolvedValue({ goals, droppedCount: 0 });
  }
  actions.clearGoal.mockResolvedValue({ cleared: true });
  actions.controlGoal.mockResolvedValue({
    snapshot: { v: 2, activity: 'idle', goal: null },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <GoalsDialog
          onCreateGoal={vi.fn()}
          onOpenSession={vi.fn()}
          onError={opts.onError ?? vi.fn()}
          {...(opts.workspaces ? { workspaces: opts.workspaces } : {})}
        />
      </I18nProvider>,
    );
  });
  await flush();
}

const baseGoal = (over: Partial<MockGoal> = {}): MockGoal => {
  const setAt = over.setAt ?? Date.now() - 5000;
  const condition = over.condition ?? 'all tests pass';
  const hasActivePrompt = over.hasActivePrompt ?? false;
  return {
    sessionId: 'sess-1',
    displayName: 'fix-ci',
    condition,
    iterations: 0,
    setAt,
    hasActivePrompt,
    ...over,
    snapshot: over.snapshot ?? {
      v: 2,
      activity: hasActivePrompt ? 'running' : 'idle',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: condition,
        status: 'active',
        evidenceCursor: { recordId: 'cursor-1' },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: setAt,
        updatedAt: setAt,
      },
    },
  };
};

const stopped = (
  over: Partial<MockGoal['snapshot']['goal']> = {},
): MockGoal => {
  const base = baseGoal();
  return {
    ...base,
    snapshot: {
      ...base.snapshot,
      goal: { ...base.snapshot.goal, status: 'usage_limited', ...over },
    },
  };
};

async function expectFocusOnList() {
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(
      document.querySelector('[role="list"]'),
    ),
  );
}

beforeEach(() => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('GoalsDialog confirmation edge cases', () => {
  it('requires a fresh confirmation after the budget revision changes and restores list focus', async () => {
    const onError = vi.fn();
    const goal = stopped({
      limitKind: 'turn_budget',
      turnCount: 20,
      turnBudget: 20,
    });
    await mount([goal], { onError });
    click(findButton('Authorize and resume'));
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(actions.controlGoal).not.toHaveBeenCalled();
    actions.listGoals.mockResolvedValue({
      goals: [stopped({ ...goal.snapshot.goal, revision: 2 })],
      droppedCount: 0,
    });
    click(findButton('Refresh'));
    await flush();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'The goal changed. Review it and try again.',
      }),
      'The goal changed. Review it and try again.',
    );
    await expectFocusOnList();
    click(findButton('Authorize and resume'));
    click(document.querySelector('[data-slot="alert-dialog-action"]'));
    await flush();
    expect(actions.controlGoal).toHaveBeenCalledWith('sess-1', {
      action: 'resume',
      expectedGoalId: 'goal-1',
      expectedRevision: 2,
    });
  });

  it.each([
    ['goalId', { goalId: 'goal-2' }],
    ['status', { status: 'paused' as const }],
    ['limitKind', { limitKind: 'turn_budget' as const }],
  ])(
    'closes a budget resume confirmation when %s changes',
    async (_label, override) => {
      const onError = vi.fn();
      const goal = stopped({ limitKind: 'token_budget' });
      await mount([goal], { onError });
      click(findButton('Authorize and resume'));
      expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
      actions.listGoals.mockResolvedValue({
        goals: [stopped({ ...goal.snapshot.goal, ...override })],
        droppedCount: 0,
      });
      click(findButton('Refresh'));
      await flush();
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'The goal changed. Review it and try again.',
        }),
        'The goal changed. Review it and try again.',
      );
      await expectFocusOnList();
    },
  );

  it('closes a clear confirmation when limitKind changes', async () => {
    const onError = vi.fn();
    const goal = stopped({ limitKind: 'token_budget' });
    await mount([goal], { onError });
    await clickMoreAction('Clear goal');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    actions.listGoals.mockResolvedValue({
      goals: [stopped({ ...goal.snapshot.goal, limitKind: 'turn_budget' })],
      droppedCount: 0,
    });
    click(findButton('Refresh'));
    await flush();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'The goal changed. Review it and try again.',
      }),
      'The goal changed. Review it and try again.',
    );
  });

  it.each([
    ['goalId', { goalId: 'goal-2' }],
    ['revision', { revision: 2 }],
  ])(
    'closes a clear confirmation when its %s changes',
    async (_label, override) => {
      const onError = vi.fn();
      const goal = stopped({ limitKind: 'token_budget' });
      await mount([goal], { onError });
      await clickMoreAction('Clear goal');
      expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
      actions.listGoals.mockResolvedValue({
        goals: [stopped({ ...goal.snapshot.goal, ...override })],
        droppedCount: 0,
      });
      click(findButton('Refresh'));
      await flush();
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'The goal changed. Review it and try again.',
        }),
        'The goal changed. Review it and try again.',
      );
    },
  );

  it('keeps a clear confirmation when only the goal status changes', async () => {
    const onError = vi.fn();
    await mount([baseGoal()], { onError });
    await clickMoreAction('Clear goal');
    actions.listGoals.mockResolvedValue({
      goals: [
        baseGoal({
          snapshot: {
            ...baseGoal().snapshot,
            goal: { ...baseGoal().snapshot.goal, status: 'paused' },
          },
        }),
      ],
      droppedCount: 0,
    });
    click(findButton('Refresh'));
    await flush();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it('closes and reports when a reliable refresh drops the goal', async () => {
    const onError = vi.fn();
    const goal = stopped({ limitKind: 'token_budget' });
    await mount([goal], { onError });
    click(findButton('Authorize and resume'));
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    actions.listGoals.mockResolvedValue({ goals: [], droppedCount: 0 });
    click(findButton('Refresh'));
    await flush();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'The goal changed. Review it and try again.',
      }),
      'The goal changed. Review it and try again.',
    );
    await expectFocusOnList();
  });

  it('keeps a confirmation open after an incomplete refresh that actually ran', async () => {
    const onError = vi.fn();
    await mount([baseGoal()], { onError });
    await clickMoreAction('Clear goal');
    expect(document.querySelector('[data-testid="goals-dropped"]')).toBeNull();
    actions.listGoals.mockResolvedValue({ goals: [], droppedCount: 1 });
    const before = actions.listGoals.mock.calls.length;
    click(findButton('Refresh'));
    await flush();
    expect(actions.listGoals.mock.calls.length).toBeGreaterThan(before);
    expect(
      document.querySelector('[data-testid="goals-dropped"]'),
    ).not.toBeNull();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it('closes a confirmation when skipped workspaces coexist and its goal disappears', async () => {
    const onError = vi.fn();
    let primaryGoals: MockGoal[] = [stopped({ limitKind: 'token_budget' })];
    await mount([], {
      onError,
      workspaces: [
        {
          id: 'ws-primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'ws-untrusted',
          cwd: '/work/untrusted',
          primary: false,
          trusted: false,
        },
      ],
      listGoalsImpl: async (workspaceId) =>
        workspaceId === undefined
          ? { goals: primaryGoals, droppedCount: 0 }
          : { goals: [], droppedCount: 0 },
    });
    expect(
      document.querySelector('[data-testid="goals-skipped"]'),
    ).not.toBeNull();
    click(findButton('Authorize and resume'));
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    primaryGoals = [];
    click(findButton('Refresh'));
    await flush();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'The goal changed. Review it and try again.',
      }),
      'The goal changed. Review it and try again.',
    );
  });

  it('closes a healthy workspace confirmation when another workspace fails', async () => {
    const onError = vi.fn();
    let primaryGoals: MockGoal[] = [stopped({ limitKind: 'token_budget' })];
    await mount([], {
      onError,
      workspaces: [
        {
          id: 'ws-primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
          displayName: 'Primary',
        },
        {
          id: 'ws-second',
          cwd: '/work/second',
          primary: false,
          trusted: true,
          displayName: 'Second',
        },
      ],
      listGoalsImpl: async (workspaceId) => {
        if (workspaceId === undefined) {
          return { goals: primaryGoals, droppedCount: 0 };
        }
        throw new Error('bridge down');
      },
    });
    click(findButton('Authorize and resume'));
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    primaryGoals = [];
    click(findButton('Refresh'));
    await flush();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'The goal changed. Review it and try again.',
      }),
      'The goal changed. Review it and try again.',
    );
  });

  it('closes a confirmation when its goal becomes read-only', async () => {
    const onError = vi.fn();
    const goal = stopped({ limitKind: 'token_budget' });
    await mount([goal], { onError });
    click(findButton('Authorize and resume'));
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    actions.listGoals.mockResolvedValue({
      goals: [{ ...goal, readOnly: true }],
      droppedCount: 0,
    });
    click(findButton('Refresh'));
    await flush();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'The goal changed. Review it and try again.',
      }),
      'The goal changed. Review it and try again.',
    );
  });

  it('keeps a confirmation open when the polling refresh rejects', async () => {
    const onError = vi.fn();
    const goal = stopped({ limitKind: 'token_budget' });
    await mount([goal], { onError });
    click(findButton('Authorize and resume'));
    actions.listGoals.mockRejectedValueOnce(new Error('poll failed'));
    click(findButton('Refresh'));
    await flush();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it('falls back to the goal list when an edit form closes after its card disappeared', async () => {
    const onError = vi.fn();
    await mount([baseGoal()], { onError });
    await clickMoreAction('Edit goal');
    expect(document.querySelector('textarea')).not.toBeNull();
    actions.listGoals.mockResolvedValue({ goals: [], droppedCount: 0 });
    click(findButton('Refresh'));
    await flush();
    expect(document.querySelector('[role="listitem"]')).toBeNull();
    click(findButton('Cancel'));
    await flush();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    await expectFocusOnList();
  });
});
