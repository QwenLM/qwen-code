// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoalSnapshotV2 } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import {
  GoalStatusStrip,
  getGoalActiveTimeMs,
  goalStatusTone,
} from './GoalStatusStrip';

function snapshot(
  status: NonNullable<GoalSnapshotV2['goal']>['status'],
  overrides: Partial<NonNullable<GoalSnapshotV2['goal']>> = {},
): GoalSnapshotV2 {
  return {
    v: 2,
    activity: status === 'active' ? 'running' : 'idle',
    goal: {
      goalId: 'goal-1',
      revision: 2,
      objective: 'ship every surface',
      status,
      evidenceCursor: { recordId: null },
      turnCount: 3,
      activeTimeMs: 4000,
      createdAt: 1000,
      updatedAt: 5000,
      ...overrides,
    },
  };
}

describe('GoalStatusStrip', () => {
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

  function render(
    status: NonNullable<GoalSnapshotV2['goal']>['status'],
    overrides: Partial<NonNullable<GoalSnapshotV2['goal']>> = {},
    props: { busy?: boolean; readOnly?: boolean } = {},
  ) {
    const handlers = {
      onEdit: vi.fn(),
      onPause: vi.fn(),
      onResume: vi.fn(),
      onClear: vi.fn(),
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={snapshot(status, overrides)}
            {...handlers}
            {...props}
          />
        </I18nProvider>,
      );
    });
    return handlers;
  }

  it('keeps the goal-status attribute on the outermost element for the stack CSS', () => {
    render('active');
    // ComposerStatusStack.module.css selects `.root > [data-web-shell-goal-status]`
    // and the adjacent-sibling divider, so the attribute must ride on the strip's
    // outermost element. I18nProvider renders no DOM node, so the container's
    // first element child is the strip itself; querySelector would match at any
    // depth and miss an extra wrapper that breaks the direct-child contract.
    const strip = container.firstElementChild as HTMLElement | null;
    expect(strip?.getAttribute('data-testid')).toBe('goal-status-strip');
    expect(strip?.hasAttribute('data-web-shell-goal-status')).toBe(true);
  });

  function click(selector: string) {
    act(() => document.querySelector<HTMLButtonElement>(selector)!.click());
  }

  it('reveals the stop reason and usage, resetting disclosure for another goal', () => {
    const handlers = render('blocked', { lastReason: 'Needs input' });
    const toggle = container.querySelector('button[aria-expanded]')!;
    const details = document.getElementById(
      toggle.getAttribute('aria-controls')!,
    )!;
    expect(details.hidden).toBe(true);
    click('button[aria-expanded="false"]');
    expect(details.hidden).toBe(false);
    expect(details.textContent).toContain('Needs input');
    expect(details.textContent).toContain('4s');
    click('[aria-label="Resume goal"]');
    expect(handlers.onResume).toHaveBeenCalledOnce();
    expect(handlers.onResume).toHaveBeenCalledWith();
    render('active', { goalId: 'another' });
    expect(
      container.querySelector('button[aria-expanded="false"]'),
    ).not.toBeNull();
  });

  it('hides turn and token figures with the collapsed panel and shows them when expanded', () => {
    render('paused', {
      turnCount: 2,
      turnBudget: 20,
      tokensUsed: 1234,
      tokenBudget: 5000,
    });
    const turns = container.querySelector('[data-testid="goal-active-turns"]')!;
    const tokens = container.querySelector(
      '[data-testid="goal-active-tokens"]',
    )!;
    expect(turns.closest('[hidden]')).not.toBeNull();
    expect(tokens.closest('[hidden]')).not.toBeNull();

    click('button[aria-expanded="false"]');
    expect(turns.closest('[hidden]')).toBeNull();
    expect(tokens.closest('[hidden]')).toBeNull();
    expect(turns.textContent).toContain('2');
    expect(tokens.textContent).toContain('1.2k');
  });

  it.each(['token_budget', 'time_budget', 'turn_budget'] as const)(
    'confirms %s renewal and discards a stale confirmation',
    (limitKind) => {
      const first = render('usage_limited', { limitKind });
      click('[aria-label="Authorize and resume"]');
      expect(
        document.querySelector('[role="alertdialog"]')?.textContent,
      ).toContain('ship every surface');
      expect(
        document
          .querySelector('[data-goal-focus-owner]')
          ?.getAttribute('data-goal-focus-owner'),
      ).toBe('goal-1');
      expect(first.onResume).not.toHaveBeenCalled();
      const next = render('usage_limited', { limitKind, revision: 3 });
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      click('[aria-label="Authorize and resume"]');
      click('[data-slot="alert-dialog-action"]');
      expect(next.onResume).toHaveBeenCalledOnce();
      expect(next.onResume).toHaveBeenCalledWith({
        goalId: 'goal-1',
        revision: 3,
        status: 'usage_limited',
        limitKind,
      });
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    },
  );

  it('drops a pending confirmation when the goal changes without a revision bump', () => {
    render('usage_limited', { limitKind: 'token_budget' });
    click('[aria-label="Authorize and resume"]');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    render('active');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    const current = render('usage_limited', { limitKind: 'turn_budget' });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    click('[aria-label="Authorize and resume"]');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    click('[data-slot="alert-dialog-action"]');
    expect(current.onResume).toHaveBeenCalledOnce();
    expect(current.onResume).toHaveBeenCalledWith({
      goalId: 'goal-1',
      revision: 2,
      status: 'usage_limited',
      limitKind: 'turn_budget',
    });
  });

  it('keeps a pending clear confirmation when only the goal status changes', () => {
    render('active');
    click('button[aria-expanded="false"]');
    click('[aria-label="Clear goal"]');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    const paused = render('paused');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(paused.onClear).not.toHaveBeenCalled();
  });

  it('shows pause for an active Goal and wires actions', () => {
    const handlers = render('active');
    click('button[aria-expanded="false"]');
    expect(container.textContent).toContain('In progress');
    expect(container.textContent).toContain('ship every surface');

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Edit goal"]')!
        .click();
      container
        .querySelector<HTMLButtonElement>('[aria-label="Pause goal"]')!
        .click();
      container
        .querySelector<HTMLButtonElement>('[aria-label="Clear goal"]')!
        .click();
    });

    expect(handlers.onEdit).toHaveBeenCalledOnce();
    expect(handlers.onPause).toHaveBeenCalledOnce();
    click('[data-slot="alert-dialog-cancel"]');
    expect(handlers.onClear).not.toHaveBeenCalled();
    click('[aria-label="Clear goal"]');
    click('[data-slot="alert-dialog-action"]');
    expect(handlers.onClear).toHaveBeenCalledOnce();
    expect(handlers.onClear).toHaveBeenCalledWith(
      {
        goalId: 'goal-1',
        revision: 2,
        status: 'active',
        limitKind: undefined,
      },
      expect.anything(),
    );
    expect(container.querySelector('[aria-label="Resume goal"]')).toBeNull();
  });

  it('focuses the summary when a confirmed control removes its trigger', () => {
    render('usage_limited', { limitKind: 'token_budget' });
    click('[aria-label="Authorize and resume"]');
    click('[data-slot="alert-dialog-action"]');
    render('active');
    expect(document.activeElement).toBe(
      container.querySelector('button[aria-expanded="false"]'),
    );
  });

  it('does not reopen a confirmation after a failed control attempt', () => {
    const handlers = render('usage_limited', { limitKind: 'token_budget' });
    click('[aria-label="Authorize and resume"]');
    click('[data-slot="alert-dialog-action"]');
    expect(handlers.onResume).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    render('usage_limited', { limitKind: 'token_budget' }, { busy: true });
    render('usage_limited', { limitKind: 'token_budget' }, { busy: false });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('closes a pending confirmation and focuses the summary when readOnly turns on', () => {
    render('usage_limited', { limitKind: 'token_budget' });
    click('[aria-label="Authorize and resume"]');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    render('usage_limited', { limitKind: 'token_budget' }, { readOnly: true });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('button[aria-expanded="false"]'),
    );
  });

  it('focuses the summary after direct resume and pause controls disappear', () => {
    render('blocked');
    const resume = container.querySelector<HTMLButtonElement>(
      '[aria-label="Resume goal"]',
    )!;
    resume.focus();
    act(() => resume.click());
    render('active');
    expect(document.activeElement).toBe(
      container.querySelector('button[aria-expanded="false"]'),
    );

    const pause = container.querySelector<HTMLButtonElement>(
      '[aria-label="Pause goal"]',
    )!;
    pause.focus();
    act(() => pause.click());
    render('paused');
    expect(document.activeElement).toBe(
      container.querySelector('button[aria-expanded="false"]'),
    );
  });

  it('clears a confirmation when the goal is replaced and keeps focus usable', () => {
    render('usage_limited', { limitKind: 'token_budget' });
    click('[aria-label="Authorize and resume"]');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    (document.activeElement as HTMLElement).blur();
    render('usage_limited', { goalId: 'goal-2', limitKind: 'token_budget' });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('button[aria-expanded="false"]'),
    );
  });

  it('moves focus to the summary when a replacement collapses focused details', () => {
    render('active');
    click('button[aria-expanded="false"]');
    const clear = container.querySelector<HTMLButtonElement>(
      '[aria-label="Clear goal"]',
    )!;
    clear.focus();
    render('active', { goalId: 'goal-2' });
    expect(
      container.querySelector('button[aria-expanded="false"]'),
    ).not.toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('button[aria-expanded="false"]'),
    );
  });

  it('shows resume for recoverable stopped states and hides completed Goals', () => {
    render('blocked');
    expect(
      container.querySelector('[aria-label="Resume goal"]'),
    ).not.toBeNull();
    expect(container.querySelector('[aria-label="Pause goal"]')).toBeNull();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={snapshot('complete')}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="goal-status-strip"]'),
    ).toBeNull();
  });

  it('offers resume for an evidence-limited Goal', () => {
    const limited = snapshot('usage_limited');
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={{
              ...limited,
              goal: { ...limited.goal!, limitKind: 'evidence_catalog' },
            }}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[aria-label="Resume goal"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="goal-status-strip"]'),
    ).not.toBeNull();
  });

  it('offers resume for a Goal evidence-limited before `limitKind` existed', () => {
    // The sentinel prose shipped before the `limitKind` field did, so a Goal
    // persisted in that window restores as `usage_limited` with no `limitKind`
    // at all. The strip does not parse the prose -- resumability is decided by
    // status alone -- so one representative sentinel is enough here.
    const limited = snapshot('usage_limited');
    const lastReason =
      'The current Goal revision exceeded the bounded evidence catalog. Automatic retries cannot recover. Edit or replace the Goal before resuming it.';
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={{ ...limited, goal: { ...limited.goal!, lastReason } }}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[aria-label="Resume goal"]'),
    ).not.toBeNull();
  });

  it('still offers resume for an ordinary usage-limited stop', () => {
    // Reverse control for the test above: operational stops carry prose in
    // `lastReason` too and the reducer resumes them, so the fallback must not
    // widen into "any usage_limited Goal with a reason".
    const limited = snapshot('usage_limited');
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={{
              ...limited,
              goal: {
                ...limited.goal!,
                lastReason: 'The provider rate-limited this account.',
              },
            }}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[aria-label="Resume goal"]'),
    ).not.toBeNull();
  });

  it('adds current active time only while active', () => {
    expect(getGoalActiveTimeMs(snapshot('active'), 8000)).toBe(7000);
    expect(getGoalActiveTimeMs(snapshot('paused'), 8000)).toBe(4000);
  });

  it('shows spend against the budget once a turn has billed', () => {
    render('active', { tokensUsed: 1_234, tokenBudget: 30_000_000 });

    expect(
      container.querySelector('[data-testid="goal-active-tokens"]')
        ?.textContent,
    ).toBe('1.2k / 30.0M tokens');
  });

  it('shows spend alone when the Goal has no budget', () => {
    render('active', { tokensUsed: 1_234 });

    expect(
      container.querySelector('[data-testid="goal-active-tokens"]')
        ?.textContent,
    ).toBe('1.2k tokens');
  });

  it('shows nothing for a Goal that has not billed a turn', () => {
    render('active', { tokensUsed: 0, tokenBudget: 30_000_000 });

    expect(
      container.querySelector('[data-testid="goal-active-tokens"]'),
    ).toBeNull();
  });

  it('shows nothing for a daemon that does not report spend', () => {
    // An older daemon's snapshot carries neither field.
    render('active');

    expect(
      container.querySelector('[data-testid="goal-active-tokens"]'),
    ).toBeNull();
  });

  it('keeps showing what a stopped Goal spent', () => {
    render('paused', { tokensUsed: 2_500_000, tokenBudget: 30_000_000 });

    expect(
      container.querySelector('[data-testid="goal-active-tokens"]')
        ?.textContent,
    ).toBe('2.5M / 30.0M tokens');
  });

  it('shows active time against its ceiling when the Goal has one', () => {
    render('paused', { activeTimeMs: 723_000, activeTimeBudgetMs: 1_800_000 });

    expect(
      container.querySelector('[data-testid="goal-active-elapsed"]')
        ?.textContent,
    ).toBe('12m 3s / 30m 0s');
  });

  it('shows active time alone when the Goal has no time ceiling', () => {
    render('paused', { activeTimeMs: 723_000 });

    expect(
      container.querySelector('[data-testid="goal-active-elapsed"]')
        ?.textContent,
    ).toBe('12m 3s');
  });

  it('shows finished turns against the turn ceiling', () => {
    render('active', { turnCount: 3, turnBudget: 20 });

    expect(
      container.querySelector('[data-testid="goal-active-turns"]')?.textContent,
    ).toBe('3 / 20 turns');
  });

  it('shows no turn figure without a turn ceiling, or before a turn finishes', () => {
    render('active', { turnCount: 3 });
    expect(
      container.querySelector('[data-testid="goal-active-turns"]'),
    ).toBeNull();

    render('active', { turnCount: 0, turnBudget: 20 });
    expect(
      container.querySelector('[data-testid="goal-active-turns"]'),
    ).toBeNull();
  });

  it('shows no checkpoint streak, even for a snapshot an older daemon filled in', () => {
    render('active', {
      checkpointStalls: 2,
      lastCheckpointFailure: 'Error: provider failed',
    });

    expect(
      container.querySelector('[data-testid="goal-checkpoint-stalls"]'),
    ).toBeNull();
  });

  it('opens the goals page when the affordance is wired', () => {
    const onOpenGoals = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={snapshot('active')}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
            onOpenGoals={onOpenGoals}
          />
        </I18nProvider>,
      );
    });

    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-open-goals"]',
    );
    expect(button).not.toBeNull();
    // Navigation wears the link cue, not the grey control class: the blue
    // tint itself is painted-proofed in the goals E2E; here pin the class
    // wiring so dropping it reds a unit case too.
    expect(button!.className).toContain('goalsAction');
    act(() => button!.click());
    expect(onOpenGoals).toHaveBeenCalledOnce();
  });

  it('hides the goals-page affordance when the page is unavailable', () => {
    render('active');

    expect(
      container.querySelector('[data-testid="goal-open-goals"]'),
    ).toBeNull();
  });

  it('keeps the Goals jump enabled while a control is in flight', () => {
    // Navigation is not a control: the busy gate that locks edit/pause/
    // clear must never lock the jump to the Goals page.
    const onOpenGoals = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={snapshot('active')}
            busy
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
            onOpenGoals={onOpenGoals}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Edit goal"]')
        ?.disabled,
    ).toBe(true);
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-open-goals"]',
    );
    expect(button?.disabled).toBe(false);
    act(() => button!.click());
    expect(onOpenGoals).toHaveBeenCalledOnce();
  });

  it('tones the status text by lifecycle state', () => {
    render('active');
    expect(container.querySelector('[data-status="running"]')).not.toBeNull();

    render('paused');
    expect(container.querySelector('[data-status="attention"]')).not.toBeNull();
  });

  it('maps every lifecycle state onto the shared status tones', () => {
    expect(goalStatusTone('active')).toBe('running');
    expect(goalStatusTone('paused')).toBe('attention');
    expect(goalStatusTone('blocked')).toBe('attention');
    expect(goalStatusTone('usage_limited')).toBe('attention');
    expect(goalStatusTone('complete')).toBe('done');
  });

  it('opens stage progress when onOpenStages is wired and hides it otherwise', () => {
    render('active');
    expect(
      container.querySelector('[data-testid="goal-open-stages"]'),
    ).toBeNull();

    const onOpenStages = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={snapshot('active')}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
            onOpenStages={onOpenStages}
          />
        </I18nProvider>,
      );
    });

    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-open-stages"]',
    );
    expect(button).not.toBeNull();
    act(() => button!.click());
    expect(onOpenStages).toHaveBeenCalledOnce();
  });

  it('hides edit, pause, resume, and clear controls when readOnly is true', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={snapshot('paused')}
            readOnly
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
            onOpenGoals={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="goal-open-goals"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Edit goal"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Pause goal"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Resume goal"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Clear goal"]'),
    ).toBeNull();

    render('paused');
    expect(
      container.querySelector('button[aria-label="Edit goal"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Resume goal"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Clear goal"]'),
    ).not.toBeNull();
  });
});
