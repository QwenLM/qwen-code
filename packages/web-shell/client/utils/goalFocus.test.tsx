// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoalRecord } from '@qwen-code/sdk/daemon';
import { useGoalFocusFallback } from './goalFocus';

type Goal = Pick<GoalRecord, 'goalId' | 'status'>;

function Harness({
  goal,
  fallback,
}: {
  goal: Goal | null | undefined;
  fallback: () => void;
}) {
  useGoalFocusFallback(goal, fallback);
  return goal ? (
    <div data-testid="goal-status-strip" data-goal-id={goal.goalId}>
      <button id="strip-button" type="button">
        strip control
      </button>
    </div>
  ) : (
    <button id="outside-button" type="button">
      outside
    </button>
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
    (document.activeElement as HTMLElement | null)?.blur();

    render({ goalId: 'g1', status: 'complete' }, fallback);
    expect(fallback).not.toHaveBeenCalled();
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
