// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoalRecord } from '@qwen-code/sdk/daemon';
import { useGoalFocusFallback } from './goalFocus';
import { hasVisibleGoal } from './goalGate';
import { GoalEditDialog } from '../components/dialogs/GoalEditDialog';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../themeContext';
import { WebShellPortalRootContext } from '../portalRoot';

type Goal = Pick<GoalRecord, 'goalId' | 'status'>;

function Harness({
  goal,
  fallback,
}: {
  goal: Goal | null | undefined;
  fallback: () => void;
}) {
  useGoalFocusFallback(goal, fallback);
  return (
    <>
      {hasVisibleGoal(goal) ? (
        <div data-testid="goal-status-strip" data-goal-id={goal.goalId}>
          <button id="strip-button" type="button">
            strip control
          </button>
        </div>
      ) : null}
      <button id="outside-button" type="button">
        outside
      </button>
    </>
  );
}

function EditOwnerHarness({
  goal,
  fallback,
}: {
  goal: Goal | null | undefined;
  fallback: () => void;
}) {
  useGoalFocusFallback(goal, fallback);
  return (
    <>
      {hasVisibleGoal(goal) ? (
        <GoalEditDialog
          objective="ship it"
          saving={false}
          goalFocusOwner={goal.goalId}
          onSave={vi.fn()}
          onClose={vi.fn()}
        />
      ) : null}
      <button id="outside-button" type="button">
        outside
      </button>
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

function render(goal: Goal | null | undefined, fallback: () => void) {
  act(() => root.render(<Harness goal={goal} fallback={fallback} />));
}

describe('useGoalFocusFallback', () => {
  it('restores focus when the focused strip control disappears with the goal', () => {
    const fallback = vi.fn();
    render({ goalId: 'g1', status: 'active' }, fallback);
    const button = container.querySelector<HTMLButtonElement>('#strip-button')!;
    act(() => button.focus());
    expect(document.activeElement).toBe(button);

    render({ goalId: 'g1', status: 'complete' }, fallback);
    expect(fallback).toHaveBeenCalledOnce();
  });

  it('does not pull focus into the composer when the user was reading elsewhere', () => {
    const fallback = vi.fn();
    render({ goalId: 'g1', status: 'active' }, fallback);
    const outside =
      container.querySelector<HTMLButtonElement>('#outside-button')!;
    act(() => outside.focus());

    render({ goalId: 'g1', status: 'complete' }, fallback);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('does not restore when a reliable completion leaves focus on body', () => {
    const fallback = vi.fn();
    render({ goalId: 'g1', status: 'active' }, fallback);
    expect(document.activeElement).toBe(document.body);

    render({ goalId: 'g1', status: 'complete' }, fallback);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('tracks focus inside a real GoalEditDialog owned by the goal', async () => {
    const fallback = vi.fn();
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    const renderEdit = (goal: Goal) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ThemeProvider value="dark">
              <WebShellPortalRootContext.Provider value={portalRoot}>
                <EditOwnerHarness goal={goal} fallback={fallback} />
              </WebShellPortalRootContext.Provider>
            </ThemeProvider>
          </I18nProvider>,
        );
      });
    };

    renderEdit({ goalId: 'g1', status: 'active' });
    const textarea = document.querySelector('textarea')!;
    await act(async () => {
      textarea.focus();
      await Promise.resolve();
    });
    renderEdit({ goalId: 'g1', status: 'complete' });
    expect(fallback).toHaveBeenCalledOnce();
    portalRoot.remove();
  });

  it('does not restore focus after the focused strip control blurs to body', async () => {
    const fallback = vi.fn();
    render({ goalId: 'g1', status: 'active' }, fallback);
    const button = container.querySelector<HTMLButtonElement>('#strip-button')!;
    await act(async () => {
      button.focus();
      button.blur();
      await Promise.resolve();
    });
    render({ goalId: 'g1', status: 'complete' }, fallback);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('tracks focus inside a strip mounted in a shadow root', async () => {
    const fallback = vi.fn();
    render({ goalId: 'g1', status: 'active' }, fallback);
    const host = document.body.appendChild(document.createElement('div'));
    const shadow = host.attachShadow({ mode: 'open' });
    const strip = document.createElement('div');
    strip.dataset.testid = 'goal-status-strip';
    strip.dataset.goalId = 'g1';
    const button = document.createElement('button');
    strip.appendChild(button);
    shadow.appendChild(strip);
    await act(async () => {
      button.focus();
      await Promise.resolve();
    });
    render({ goalId: 'g1', status: 'complete' }, fallback);
    expect(fallback).toHaveBeenCalledOnce();
    host.remove();
  });

  it('tracks focus inside a portaled dialog owned by the goal', async () => {
    const fallback = vi.fn();
    render({ goalId: 'g1', status: 'active' }, fallback);
    const dialog = document.createElement('div');
    dialog.dataset.goalFocusOwner = 'g1';
    const button = document.createElement('button');
    dialog.appendChild(button);
    document.body.appendChild(dialog);
    await act(async () => {
      button.focus();
      await Promise.resolve();
    });
    render({ goalId: 'g1', status: 'complete' }, fallback);
    expect(fallback).toHaveBeenCalledOnce();
    dialog.remove();
  });

  it('does not restore focus after the user moved focus outside the strip', () => {
    const fallback = vi.fn();
    render({ goalId: 'g1', status: 'active' }, fallback);
    const button = container.querySelector<HTMLButtonElement>('#strip-button')!;
    const outside =
      container.querySelector<HTMLButtonElement>('#outside-button')!;
    act(() => button.focus());
    act(() => outside.focus());
    render({ goalId: 'g1', status: 'complete' }, fallback);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('clears strip focus ownership on an outside pointer press', () => {
    const fallback = vi.fn();
    render({ goalId: 'g1', status: 'active' }, fallback);
    const button = container.querySelector<HTMLButtonElement>('#strip-button')!;
    act(() => button.focus());
    act(() => {
      document.body.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true }),
      );
    });
    render({ goalId: 'g1', status: 'complete' }, fallback);
    expect(fallback).not.toHaveBeenCalled();
  });
});
