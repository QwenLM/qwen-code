// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonGoal } from '@qwen-code/web-shell/daemon-react-sdk';
import { useGoalFilters } from './GoalFilters';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

type Goal = NonNullable<DaemonGoal['snapshot']['goal']>;
function item(
  sessionId: string,
  setAt: number,
  fields: Partial<Goal> = {},
): DaemonGoal {
  return {
    sessionId,
    setAt,
    displayName: null,
    condition: '',
    iterations: 0,
    hasActivePrompt: false,
    workspaceCwd: '/a',
    snapshot: {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: sessionId,
        revision: 1,
        objective: 'Ship it',
        status: 'active',
        evidenceCursor: { recordId: null },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: setAt,
        updatedAt: setAt,
        ...fields,
      },
    },
  };
}

function Harness({ goals }: { goals: DaemonGoal[] }) {
  const { filters, visibleGoals } = useGoalFilters(
    goals,
    (cwd) => `Project ${cwd}`,
  );
  return (
    <>
      {filters}
      <output>{visibleGoals.map((g) => g.sessionId).join(',')}</output>
    </>
  );
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
function render(goals: DaemonGoal[]) {
  act(() => root.render(<Harness goals={goals} />));
}
function visible() {
  return container.querySelector('output')!.textContent;
}
function click(text: string) {
  const target = Array.from(
    document.querySelectorAll<HTMLElement>('button,[role="menuitemradio"]'),
  ).find((el) => el.textContent === text);
  if (!target) throw new Error(`Missing control: ${text}`);
  act(() => target.click());
}
async function choose(label: string, value: string) {
  const trigger = container.querySelector(`button[aria-label^="${label}:"]`)!;
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  click(value);
}

it('prioritizes attention by default without mutating the input and supports newest first', async () => {
  const goals = [
    item('new', 4),
    item('blocked', 1, { status: 'blocked' }),
    item('limited', 2, { status: 'usage_limited' }),
    item('paused', 3, { status: 'paused' }),
  ];
  render(goals);
  expect(visible()).toBe('limited,blocked,new,paused');
  expect(goals[0].sessionId).toBe('new');
  await choose('goals.sort', 'goals.newest');
  expect(visible()).toBe('new,paused,limited,blocked');
  click('goals.attention 2');
  expect(visible()).toBe('limited,blocked');
  click('goal.status.paused 1');
  expect(visible()).toBe('paused');
});

it('counts after workspace and text search, keeps filters during partial refresh and resets', async () => {
  const verifying = item('a', 1, { objective: 'Deploy docs' });
  verifying.snapshot.activity = 'verifying';
  const named = {
    ...item('b', 2, { status: 'paused' }),
    displayName: 'Deploy agent',
  };
  const other = { ...item('deploy-id', 3), workspaceCwd: '/b' };
  const cleared = item('cleared', 4);
  cleared.snapshot.goal = null;
  const goals = [verifying, named, other, cleared, item('d', 5)];
  render(goals);
  const input = container.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, ' DEPLOY ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(visible()).toBe('deploy-id,b,a');
  await choose('goals.workspace', 'Project /a');
  expect(visible()).toBe('b,a');
  click('goals.filterActive 1');
  expect(visible()).toBe('a');
  click('goal.activity.verifying 1');
  expect(visible()).toBe('a');
  expect(container.textContent).toContain('goals.filterAll 2');
  render([other]);
  expect(visible()).toBe('');
  expect(container.textContent).toContain('Project /a');
  render(goals);
  expect(visible()).toBe('a');
  click('goals.reset');
  expect(visible()).toBe('d,deploy-id,b,a');
  expect(input.value).toBe('');
});

it('sorts by the highest known budget fraction, placing unknown usage after zero', async () => {
  render([
    item('unknown', 5, { tokenBudget: 100 }),
    item('zero', 4, { turnBudget: 5 }),
    item('time', 3, {
      status: 'paused',
      activeTimeMs: 60,
      activeTimeBudgetMs: 100,
    }),
    item('tokens', 2, { turnBudget: 10, tokensUsed: 8, tokenBudget: 10 }),
    item('turns', 1, { turnCount: 9, turnBudget: 10 }),
  ]);
  await choose('goals.sort', 'goals.budgetSort');
  expect(visible()).toBe('turns,tokens,time,zero,unknown');
});
