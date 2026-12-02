// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionShellTaskRuntime,
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
} from '@qwen-code/sdk/daemon';
import type { ComposerChipTask } from '../utils/composerTasks';
import { I18nProvider } from '../i18n';
import {
  ComposerTaskChips,
  type ComposerTaskChipsHandle,
} from './ComposerTaskChips';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Status = DaemonSessionTaskWithWorkflowStatus['status'];

function workflow(
  id: string,
  status: Status = 'running',
): DaemonSessionTaskWithWorkflowStatus {
  return {
    kind: 'workflow',
    id,
    label: `run ${id}`,
    description: `run ${id}`,
    status,
    startTime: 1_000,
    runtimeMs: 65_000,
    isBackgrounded: true,
    currentPhase: null,
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
  };
}

function shell(
  id: string,
  status: Status = 'running',
): DaemonSessionTaskWithWorkflowStatus {
  return {
    kind: 'shell',
    id,
    label: 'npm run dev',
    description: 'npm run dev',
    status,
    startTime: 1_000,
    runtimeMs: 1_000,
    command: 'npm run dev',
    cwd: '/workspace',
  };
}

function sent(
  id: string,
  status: DaemonSessionSubSessionTaskStatus['status'] = 'running',
): DaemonSessionSubSessionTaskStatus {
  return {
    kind: 'session',
    id,
    sessionId: id,
    workspaceCwd: '/work/b',
    label: `look at ${id}`,
    status,
    startTime: 1_000,
    runtimeMs: 2_000,
    byPerson: true,
  };
}

describe('ComposerTaskChips', () => {
  let container: HTMLDivElement;
  let root: Root;
  let outsideInput: HTMLInputElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    outsideInput = document.createElement('input');
    document.body.append(outsideInput);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    outsideInput.remove();
  });

  function render(
    tasks: ComposerChipTask[],
    props: Partial<Parameters<typeof ComposerTaskChips>[0]> = {},
    ref = createRef<ComposerTaskChipsHandle>(),
  ) {
    const onSelectTask = vi.fn();
    const onReturnToInput = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ComposerTaskChips
            ref={ref}
            tasks={tasks}
            includeAgents
            onSelectTask={onSelectTask}
            onReturnToInput={onReturnToInput}
            {...props}
          />
        </I18nProvider>,
      );
    });
    return { onSelectTask, onReturnToInput, ref };
  }

  const chips = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('[data-kind]'));

  it('renders nothing when no task is unfinished', () => {
    const { ref } = render([
      workflow('done', 'completed'),
      shell('failed', 'failed'),
    ]);

    expect(container.innerHTML).toBe('');
    expect(ref.current?.focus()).toBe(false);
  });

  it('shows one chip per kind of unfinished work', () => {
    render([
      shell('shell-1'),
      workflow('wf-1'),
      workflow('wf-2', 'paused'),
      workflow('wf-3', 'completed'),
    ]);

    expect(chips().map((chip) => chip.textContent)).toEqual([
      '2 workflows',
      '1 shell',
    ]);
  });

  it('shows a message sent to another session while it runs there', () => {
    const { onSelectTask } = render([
      shell('shell-1'),
      sent('kid-1'),
      sent('kid-2', 'completed'),
    ]);
    expect(chips().map((chip) => chip.textContent)).toEqual([
      '1 other session',
      '1 shell',
    ]);
    act(() => chips()[0]!.click());
    expect(onSelectTask).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'session', sessionId: 'kid-1' }),
      true,
    );
  });

  it('says so when a session a message went to is waiting for an answer', () => {
    const { onSelectTask } = render([
      { ...sent('kid-1'), waitingForInput: true },
    ]);
    expect(chips().map((chip) => chip.textContent)).toEqual([
      '1 session needs your answer',
    ]);
    expect(chips()[0]!.hasAttribute('data-waiting')).toBe(true);
    act(() => chips()[0]!.click());
    expect(onSelectTask).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'kid-1' }),
      true,
    );
  });

  it('counts only the waiting sessions in the waiting label', () => {
    render([sent('kid-1'), { ...sent('kid-2'), waitingForInput: true }]);
    expect(chips().map((chip) => chip.textContent)).toEqual([
      '1 session needs your answer',
    ]);
    expect(sent('kid-1').waitingForInput).toBeUndefined();
    expect(chips()[0]!.hasAttribute('data-waiting')).toBe(true);
  });

  it('keeps a pausing or paused workflow as unfinished work', () => {
    render([workflow('wf-1', 'pausing')]);
    expect(chips().map((chip) => chip.textContent)).toEqual(['1 workflow']);

    render([workflow('wf-1', 'paused')]);
    expect(chips().map((chip) => chip.textContent)).toEqual(['1 workflow']);
  });

  it('opens the task directly when its chip stands for one task', () => {
    const task = workflow('wf-1');
    const { onSelectTask } = render([task]);

    act(() => chips()[0].click());

    expect(onSelectTask).toHaveBeenCalledWith(task, true);
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  it('lists the tasks of a chip that stands for several, and opens the picked one', () => {
    const first = workflow('wf-1');
    const second = workflow('wf-2', 'paused');
    const { onSelectTask } = render([first, second]);

    act(() => chips()[0].click());
    expect(chips()[0].getAttribute('aria-expanded')).toBe('true');
    const list = container.querySelector(
      '[data-testid="composer-task-list"]',
    ) as HTMLElement;
    const rows = Array.from(list.querySelectorAll('button'));
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('run wf-1'),
      // A paused run shows the runtime the snapshot recorded.
      'run wf-21m 5s',
    ]);

    act(() => rows[1].click());

    expect(onSelectTask).toHaveBeenCalledWith(second);
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  it('offers no explain button for a message sent to another session', () => {
    const onExplainTask = vi.fn();
    render([sent('kid-1'), shell('shell-1')], { onExplainTask });
    const explains = Array.from(
      container.querySelectorAll('[data-testid="composer-task-explain"]'),
    );
    expect(
      explains.map((button) => button.getAttribute('data-explain-kind')),
    ).toEqual(['shell']);

    render([sent('kid-1'), sent('kid-2')], { onExplainTask });
    act(() => chips()[0]!.click());
    expect(
      container.querySelector(
        '[data-testid="composer-task-list"] [data-testid="composer-task-explain"]',
      ),
    ).toBeNull();
  });

  it('lists several sessions by name alone, with no icon', () => {
    render([sent('kid-1'), sent('kid-2')]);
    act(() => chips()[0]!.click());
    const list = container.querySelector(
      '[data-testid="composer-task-list"]',
    ) as HTMLElement;
    const rows = Array.from(list.querySelectorAll('button'));
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('look at kid-1'),
      expect.stringContaining('look at kid-2'),
    ]);
    expect(list.querySelector('svg')).toBeNull();
  });

  it('closes the list on a click outside the chips', () => {
    render([workflow('wf-1'), workflow('wf-2')]);
    act(() => chips()[0].click());

    act(() => {
      document.body.dispatchEvent(
        // jsdom has no PointerEvent; the listener only reads the target.
        new Event('pointerdown', { bubbles: true }),
      );
    });

    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  it.each([false, true])(
    'selects a task after an inside pointerdown (shadow root: %s)',
    (useShadowRoot) => {
      let scope: ParentNode = container;
      if (useShadowRoot) {
        act(() => root.unmount());
        const shadowRoot = container.attachShadow({ mode: 'open' });
        const mount = document.createElement('div');
        shadowRoot.append(mount);
        root = createRoot(mount);
        scope = shadowRoot;
      }
      const first = workflow('wf-1');
      const second = workflow('wf-2');
      const { onSelectTask } = render([first, second]);
      const chip = scope.querySelector<HTMLButtonElement>('[data-kind]')!;
      act(() => chip.click());
      const list = scope.querySelector('[data-testid="composer-task-list"]')!;
      const row = list.querySelectorAll('button')[1];

      act(() => {
        row
          .querySelector('span')!
          .dispatchEvent(
            new Event('pointerdown', { bubbles: true, composed: true }),
          );
      });
      expect(list.isConnected).toBe(true);
      act(() => row.click());
      expect(onSelectTask).toHaveBeenCalledExactlyOnceWith(second);

      act(() => chip.click());
      act(() => {
        outsideInput.dispatchEvent(
          new Event('pointerdown', { bubbles: true, composed: true }),
        );
      });
      expect(
        scope.querySelector('[data-testid="composer-task-list"]'),
      ).toBeNull();
    },
  );

  it('preserves row focus when pressing a task button or its explanation', () => {
    render([workflow('wf-1'), workflow('wf-2')], {
      onExplainTask: vi.fn(),
    });
    act(() => chips()[0].click());
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    expect(document.activeElement).toBe(firstRow);
    const secondRow = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )[1]!;
    const secondExplain = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="composer-task-explain"]',
    )[1]!;

    for (const button of [secondRow, secondExplain]) {
      const event = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      act(() => button.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(firstRow);
    }
  });

  it('focuses the first choice on opening without stealing focus on refresh', () => {
    render([workflow('wf-1'), workflow('wf-2')]);
    act(() => chips()[0].click());

    const rows = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="composer-task-list"] button',
    );
    expect(document.activeElement).toBe(rows[0]);

    rows[1].focus();
    render([workflow('wf-1'), workflow('wf-2')]);
    expect(document.activeElement).toBe(rows[1]);

    act(() => {
      rows[1].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(chips()[0]);

    act(() => chips()[0].click());
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="composer-task-list"] button'),
    );
  });

  it('drops a chip once its task finishes', () => {
    render([workflow('wf-1'), shell('shell-1')]);
    expect(chips()).toHaveLength(2);

    render([workflow('wf-1', 'completed'), shell('shell-1')]);

    expect(chips().map((chip) => chip.textContent)).toEqual(['1 shell']);
  });

  it('closes only when focus leaves the list and chips', () => {
    render([workflow('wf-1'), workflow('wf-2')]);
    act(() => chips()[0].click());
    const list = container.querySelector('[data-testid="composer-task-list"]');
    const rows = list!.querySelectorAll('button');

    act(() => rows[1].focus());
    expect(list!.isConnected).toBe(true);
    act(() => chips()[0].focus());
    expect(list!.isConnected).toBe(true);

    act(() => outsideInput.focus());
    expect(list!.isConnected).toBe(false);
    render([workflow('wf-1'), workflow('wf-2')]);
    expect(document.activeElement).toBe(outsideInput);
  });

  it('returns selection focus to its chip before opening the task surface', () => {
    let focusAtSelection: Element | null = null;
    const onSelectTask = vi.fn(() => {
      focusAtSelection = document.activeElement;
      outsideInput.focus();
    });
    render([workflow('wf-1'), workflow('wf-2')], { onSelectTask });
    act(() => chips()[0].click());
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-task-list"] button',
        )!
        .click();
    });

    expect(onSelectTask).toHaveBeenCalledOnce();
    expect(focusAtSelection).toBe(chips()[0]);
    expect(document.activeElement).toBe(outsideInput);
  });

  it.each([2, 3])(
    'returns focus to the chip when a focused task finishes out of %i tasks',
    (count) => {
      const tasks = Array.from({ length: count }, (_, i) =>
        workflow(`wf-${i}`),
      );
      render(tasks);
      act(() => chips()[0].click());

      render([workflow('wf-0', 'completed'), ...tasks.slice(1)]);

      expect(document.activeElement).toBe(chips()[0]);
      expect(
        container.querySelector('[data-testid="composer-task-list"]') !== null,
      ).toBe(count > 2);
    },
  );

  it('returns to the composer when the last focused chip disappears', () => {
    const onReturnToInput = vi.fn(() => outsideInput.focus());
    render([workflow('wf-1')], { onReturnToInput });
    act(() => chips()[0].focus());

    render([workflow('wf-1', 'completed')], { onReturnToInput });

    expect(onReturnToInput).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(outsideInput);
  });

  it('does not reclaim outside focus when tasks finish', () => {
    const onReturnToInput = vi.fn();
    render([workflow('wf-1'), workflow('wf-2')], { onReturnToInput });
    act(() => chips()[0].click());
    act(() => outsideInput.focus());

    render([], { onReturnToInput });

    expect(onReturnToInput).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(outsideInput);
  });

  it('moves focus between chips and back to the composer from the keyboard', () => {
    const { onReturnToInput, ref } = render([
      workflow('wf-1'),
      shell('shell-1'),
    ]);

    act(() => {
      expect(ref.current?.focus()).toBe(true);
    });
    expect(document.activeElement).toBe(chips()[0]);

    act(() => {
      chips()[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(chips()[1]);

    act(() => {
      chips()[1].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(onReturnToInput).toHaveBeenCalledWith();

    act(() => {
      chips()[1].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'a', bubbles: true }),
      );
    });
    expect(onReturnToInput).toHaveBeenLastCalledWith('a');
  });

  describe('explain affordance', () => {
    const explainButtons = (scope: ParentNode = container) =>
      Array.from(
        scope.querySelectorAll<HTMLButtonElement>(
          '[data-testid="composer-task-explain"]',
        ),
      );

    it('offers a "?" beside a single-task chip that asks without opening', () => {
      const task = shell('shell-1');
      const onExplainTask = vi.fn();
      const { onSelectTask } = render([task], { onExplainTask });

      const explains = explainButtons();
      expect(explains).toHaveLength(1);
      expect(explains[0].getAttribute('aria-label')).toBe(
        'Explain task: npm run dev',
      );
      expect(explains[0].getAttribute('title')).toBe(
        'Explain what this task is doing',
      );

      act(() => explains[0].click());

      expect(onExplainTask).toHaveBeenCalledExactlyOnceWith(task);
      expect(onSelectTask).not.toHaveBeenCalled();
    });

    it('keeps the chip itself opening the task', () => {
      const task = shell('shell-1');
      const onExplainTask = vi.fn();
      const { onSelectTask } = render([task], { onExplainTask });

      act(() => chips()[0].click());

      expect(onSelectTask).toHaveBeenCalledExactlyOnceWith(task, true);
      expect(onExplainTask).not.toHaveBeenCalled();
    });

    it('offers one "?" per list row and keeps the list open on ask', () => {
      const first = workflow('wf-1');
      const second = workflow('wf-2');
      const onExplainTask = vi.fn();
      const { onSelectTask } = render([first, second], { onExplainTask });

      // The multi-task chip itself has no "?"; its rows do.
      expect(explainButtons()).toHaveLength(0);

      act(() => chips()[0].click());
      const list = container.querySelector(
        '[data-testid="composer-task-list"]',
      )!;
      const explains = explainButtons(list);
      expect(explains).toHaveLength(2);

      act(() => explains[1].click());

      expect(onExplainTask).toHaveBeenCalledExactlyOnceWith(second);
      expect(onSelectTask).not.toHaveBeenCalled();
      expect(
        container.querySelector('[data-testid="composer-task-list"]'),
      ).not.toBeNull();
    });

    it('renders no "?" when the host does not wire explanation', () => {
      // Single-task first: with a multi-task group the `multiple` operand
      // short-circuits, leaving the opt-out operand itself untested.
      render([workflow('wf-1')]);
      expect(explainButtons()).toHaveLength(0);

      render([workflow('wf-1'), workflow('wf-2')]);
      expect(explainButtons()).toHaveLength(0);

      act(() => chips()[0].click());
      expect(explainButtons()).toHaveLength(0);
    });

    it('closes the list back to its chip on Escape from a row "?"', () => {
      const onExplainTask = vi.fn();
      render([workflow('wf-1'), workflow('wf-2')], { onExplainTask });
      act(() => chips()[0].click());

      act(() => {
        explainButtons()[1].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });

      expect(
        container.querySelector('[data-testid="composer-task-list"]'),
      ).toBeNull();
      expect(document.activeElement).toBe(chips()[0]);
      expect(onExplainTask).not.toHaveBeenCalled();
    });

    it('drops back to the composer from the chip "?" keyboard', () => {
      const onExplainTask = vi.fn();
      const { onReturnToInput } = render([shell('shell-1')], { onExplainTask });
      const explain = explainButtons()[0];

      act(() => {
        explain.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
        );
      });
      expect(onReturnToInput).toHaveBeenCalledWith();

      act(() => {
        explain.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'a', bubbles: true }),
        );
      });
      expect(onReturnToInput).toHaveBeenLastCalledWith('a');
    });

    it('returns focus to the composer when the explained task finishes', () => {
      const onExplainTask = vi.fn();
      const onReturnToInput = vi.fn(() => outsideInput.focus());
      render([workflow('wf-1')], { onExplainTask, onReturnToInput });
      act(() => explainButtons()[0].focus());

      render([workflow('wf-1', 'completed')], {
        onExplainTask,
        onReturnToInput,
      });

      expect(onReturnToInput).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(outsideInput);
    });

    it('grows a chip "?" when its group shrinks to one task', () => {
      const remaining = workflow('wf-1');
      const onExplainTask = vi.fn();
      render([remaining, workflow('wf-2')], { onExplainTask });
      act(() => chips()[0].click());
      expect(explainButtons()).toHaveLength(2);

      render([remaining], { onExplainTask });

      expect(
        container.querySelector('[data-testid="composer-task-list"]'),
      ).toBeNull();
      const explains = explainButtons();
      expect(explains).toHaveLength(1);
      act(() => explains[0].click());
      expect(onExplainTask).toHaveBeenCalledExactlyOnceWith(remaining);
    });

    it('keeps the focused chip node across the 1↔2 task boundary', () => {
      const onExplainTask = vi.fn();
      const shellTask = shell('shell-1');
      render([workflow('wf-1'), shellTask], { onExplainTask });
      const shellChip = chips()[1];
      act(() => shellChip.focus());

      render([workflow('wf-1'), shellTask, shell('shell-2')], {
        onExplainTask,
      });
      expect(shellChip.isConnected).toBe(true);
      expect(document.activeElement).toBe(shellChip);

      render([workflow('wf-1'), shellTask], { onExplainTask });
      expect(shellChip.isConnected).toBe(true);
      expect(document.activeElement).toBe(shellChip);
    });

    it('keeps the aria label short for a multi-KB command label', () => {
      const onExplainTask = vi.fn();
      const command = 'echo ' + 'x'.repeat(4_000);
      render([{ ...shell('shell-1'), label: command, command }], {
        onExplainTask,
      });
      const aria = explainButtons()[0].getAttribute('aria-label') ?? '';
      expect(aria.length).toBeLessThanOrEqual(150);
      expect(aria).toContain('…');
    });

    it('renders the zh aria label and tooltip', () => {
      const onExplainTask = vi.fn();
      act(() => {
        root.render(
          <I18nProvider language="zh-CN">
            <ComposerTaskChips
              tasks={[shell('shell-1')]}
              includeAgents
              onSelectTask={vi.fn()}
              onExplainTask={onExplainTask}
            />
          </I18nProvider>,
        );
      });
      const explain = explainButtons()[0];
      expect(explain.getAttribute('aria-label')).toBe('解释任务：npm run dev');
      expect(explain.getAttribute('title')).toBe('解释这个任务在做什么');
    });

    it('reclaims focus to the owning chip when its "?" unmounts on group growth', () => {
      const onExplainTask = vi.fn();
      const shellTask = shell('shell-1');
      render([workflow('wf-1'), shellTask], { onExplainTask });
      const shellExplain = explainButtons()[1];
      act(() => shellExplain.focus());

      render([workflow('wf-1'), shellTask, shell('shell-2')], {
        onExplainTask,
      });

      expect(shellExplain.isConnected).toBe(false);
      const shellChip = chips().find((chip) =>
        chip.textContent?.includes('shells'),
      );
      expect(shellChip).toBeDefined();
      expect(document.activeElement).toBe(shellChip);
    });

    it("reclaims focus to the owning chip when a different group's list is open", () => {
      const onExplainTask = vi.fn();
      const shellTask = shell('shell-1');
      render([workflow('wf-1'), workflow('wf-2'), shellTask], {
        onExplainTask,
      });
      // Open the workflow list, then stand on the shell chip's "?" — the
      // list stays open because focus remains inside the chip row root.
      act(() => chips()[0].click());
      const shellExplain = explainButtons().find(
        (button) => button.getAttribute('data-explain-kind') === 'shell',
      );
      expect(shellExplain).toBeDefined();
      act(() => shellExplain!.focus());
      expect(
        container.querySelector('[data-testid="composer-task-list"]'),
      ).not.toBeNull();

      render(
        [workflow('wf-1'), workflow('wf-2'), shellTask, shell('shell-2')],
        {
          onExplainTask,
        },
      );

      expect(shellExplain!.isConnected).toBe(false);
      const shellChip = chips().find((chip) =>
        chip.textContent?.includes('shells'),
      );
      expect(shellChip).toBeDefined();
      expect(document.activeElement).toBe(shellChip);
    });

    it('steps ArrowLeft from the chip "?" back to its own chip', () => {
      const onExplainTask = vi.fn();
      render([workflow('wf-1'), shell('shell-1')], { onExplainTask });
      const explains = explainButtons();

      act(() => explains[0].focus());
      act(() => {
        explains[0].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
        );
      });
      expect(document.activeElement).toBe(chips()[0]);

      act(() => explains[1].focus());
      act(() => {
        explains[1].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
        );
      });
      expect(document.activeElement).toBe(chips()[1]);

      // ArrowRight keeps the chip arithmetic: from the last "?" it wraps.
      act(() => explains[1].focus());
      act(() => {
        explains[1].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
        );
      });
      expect(document.activeElement).toBe(chips()[0]);
    });

    it('mirrors the "?" arrow keys in Arabic', () => {
      const onExplainTask = vi.fn();
      act(() => {
        root.render(
          <I18nProvider language="ar">
            <ComposerTaskChips
              tasks={[workflow('wf-1'), shell('shell-1')]}
              includeAgents
              onSelectTask={vi.fn()}
              onExplainTask={onExplainTask}
            />
          </I18nProvider>,
        );
      });
      const explains = explainButtons();

      // In RTL the "?" sits at the physical left of its chip, so ArrowLeft
      // is the forward reading-order key and advances to the next chip.
      act(() => explains[0].focus());
      act(() => {
        explains[0].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
        );
      });
      expect(document.activeElement).toBe(chips()[1]);

      // ArrowRight is the backward key: it returns to the owning chip.
      act(() => explains[1].focus());
      act(() => {
        explains[1].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
        );
      });
      expect(document.activeElement).toBe(chips()[1]);
    });
  });

  it('renders a scheduled-task chip when activeScheduledCount > 0 and opens on click', () => {
    const onOpenScheduledTasks = vi.fn();
    render([], { activeScheduledCount: 2, onOpenScheduledTasks });

    const scheduledChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-scheduled-chip"]',
    );
    expect(scheduledChip).not.toBeNull();
    expect(scheduledChip?.textContent).toContain('2 scheduled tasks');
    act(() => scheduledChip?.click());
    expect(onOpenScheduledTasks).toHaveBeenCalledOnce();
  });

  it('hides the scheduled chip rather than showing a permanently disabled one', () => {
    render([], { activeScheduledCount: 1 });
    expect(container.textContent).toBe('');
  });

  it('focuses and navigates the only scheduled chip imperatively and with arrow keys', () => {
    const ref = createRef<ComposerTaskChipsHandle>();
    const onOpenScheduledTasks = vi.fn();
    render(
      [],
      {
        activeScheduledCount: 1,
        onOpenScheduledTasks,
      },
      ref,
    );

    act(() => {
      expect(ref.current?.focus()).toBe(true);
    });
    const scheduled = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-scheduled-chip"]',
    );
    expect(document.activeElement).toBe(scheduled);

    act(() => {
      scheduled?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(scheduled);
  });

  it('collapses an expanded multi-task chip when clicked again, even if blur fires with null relatedTarget', () => {
    render([shell('shell-1'), shell('shell-2')]);
    const chip = chips()[0];

    act(() => chip.click());
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-list"] button',
    );
    expect(firstRow).not.toBeNull();
    expect(document.activeElement).toBe(firstRow);

    // Simulate macOS/Safari/Firefox button click where pressing the chip
    // fires pointerdown, then blurs the focused row with relatedTarget: null
    // before click runs.
    act(() => {
      chip.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      const mousedown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      chip.dispatchEvent(mousedown);
      expect(mousedown.defaultPrevented).toBe(true);
      firstRow!.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
      chip.dispatchEvent(new Event('pointerup', { bubbles: true }));
      chip.click();
    });

    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(chip);
  });

  it('keeps the expanded list open when pressing a non-focusable part of the list', () => {
    render([workflow('wf-1'), workflow('wf-2')]);
    const chip = chips()[0];

    act(() => chip.click());
    const list = container.querySelector('[data-testid="composer-task-list"]')!;
    const firstRow = list.querySelector<HTMLButtonElement>('button')!;
    const title = list.firstElementChild as HTMLElement;

    act(() => {
      title.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      const mousedown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      title.dispatchEvent(mousedown);
      expect(mousedown.defaultPrevented).toBe(true);
      firstRow.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
      title.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(list.isConnected).toBe(true);

    // Outside click still closes after the inside pointer interaction ends.
    act(() => {
      outsideInput.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  it('keeps an inside pointer gesture protected when running tasks refresh between down and click', () => {
    render([workflow('wf-1'), workflow('wf-2', 'paused')]);
    const chip = chips()[0];

    act(() => chip.click());
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    expect(document.activeElement).toBe(firstRow);

    act(() => {
      chip.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      const mousedown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      chip.dispatchEvent(mousedown);
      expect(mousedown.defaultPrevented).toBe(true);
    });
    // A periodic tasks snapshot replaces all task objects and the open group
    // identity while the pointer is down (the real poll cadence is 3000ms).
    render([workflow('wf-1'), workflow('wf-2', 'paused')]);

    act(() => {
      firstRow.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).not.toBeNull();
    act(() => {
      chip.dispatchEvent(new Event('pointerup', { bubbles: true }));
      chip.click();
    });

    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
    expect(chip.getAttribute('aria-expanded')).toBe('false');
  });

  it('closes when keyboard focus leaves while an inside pointer is held', () => {
    render([workflow('wf-1'), workflow('wf-2', 'paused')]);
    const chip = chips()[0];

    act(() => chip.click());
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    act(() => {
      firstRow.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    act(() => {
      outsideInput.focus();
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();

    act(() => {
      document.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(document.activeElement).toBe(outsideInput);
  });

  it('closes on window blur even while an inside pointer is held', () => {
    render([workflow('wf-1'), workflow('wf-2', 'paused')]);
    const chip = chips()[0];

    act(() => chip.click());
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    act(() => {
      firstRow.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      window.dispatchEvent(new Event('blur'));
    });

    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  it('keeps the gesture open through a null blur, then closes it on release if focus is outside', () => {
    render([workflow('wf-1'), workflow('wf-2', 'paused')]);
    const chip = chips()[0];
    act(() => chip.click());
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    expect(document.activeElement).toBe(firstRow);

    act(() => {
      firstRow.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      firstRow.blur();
    });
    expect(document.activeElement).toBe(document.body);
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).not.toBeNull();

    act(() => {
      document.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  it('marks direct chip activation as toggle but forwards list-row selection without toggle', () => {
    const first = shell('shell-first');
    const second = shell('shell-second');
    const onSelectTask = vi.fn();
    render([first, second], { onSelectTask });
    act(() => chips()[0].click());
    const row = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    act(() => row.click());
    expect(onSelectTask.mock.calls).toEqual([[first]]);

    const single = shell('shell-single');
    onSelectTask.mockClear();
    render([single], { onSelectTask });
    act(() => chips()[0].click());
    expect(onSelectTask.mock.calls).toEqual([[single, true]]);
  });

  it('reflects single-task open state in aria-expanded and forwards repeat clicks', () => {
    const task = shell('shell-1');
    let open = false;
    const onSelectTask = vi.fn(() => {
      open = !open;
    });
    const isTaskOpen = (candidate: ComposerChipTask) =>
      open && candidate.kind === 'shell' && candidate.id === task.id;

    render([task], { onSelectTask, isTaskOpen });
    expect(chips()[0].getAttribute('aria-expanded')).toBe('false');

    act(() => chips()[0].click());
    render([task], { onSelectTask, isTaskOpen });
    expect(onSelectTask).toHaveBeenCalledTimes(1);
    expect(chips()[0].getAttribute('aria-expanded')).toBe('true');

    act(() => chips()[0].click());
    render([task], { onSelectTask, isTaskOpen });
    expect(onSelectTask).toHaveBeenCalledTimes(2);
    expect(chips()[0].getAttribute('aria-expanded')).toBe('false');
  });

  describe('shell hover metrics tooltip', () => {
    const tooltipContent = () =>
      document.querySelector<HTMLElement>('[data-testid="shell-task-tooltip"]');
    const tooltipCommand = () =>
      document.querySelector<HTMLElement>(
        '[data-testid="shell-task-tooltip-command"]',
      );
    const tooltipMeta = () =>
      document.querySelector<HTMLElement>(
        '[data-testid="shell-task-tooltip-meta"]',
      );

    function hoverEnter(target: HTMLElement) {
      const event = new MouseEvent('pointermove', { bubbles: true });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      target.dispatchEvent(event);
    }

    function hoverLeave(target: HTMLElement) {
      const event = new MouseEvent('pointerout', {
        bubbles: true,
        relatedTarget: document.body,
      });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      target.dispatchEvent(event);
    }

    async function hoverAndProbe(target: HTMLElement) {
      act(() => hoverEnter(target));
      act(() => {
        vi.advanceTimersByTime(300);
      });
      await act(async () => {
        vi.advanceTimersByTime(150);
        await Promise.resolve();
      });
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it('replaces the native title on a single shell chip while keeping it on non-shell chips', () => {
      render([workflow('wf-1'), shell('shell-1')]);

      expect(chips()[0].getAttribute('title')).toBe('run wf-1');
      expect(chips()[1].hasAttribute('title')).toBe(false);
    });

    it('shows command and live elapsed time on hover, then silently adds memory and output activity', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:10.000Z'));
      const nowMs = Date.now();
      const task = {
        ...shell('shell-1'),
        command: 'npm run build -- --watch',
        startTime: nowMs - 10_000,
        runtimeMs: 10_000,
      };
      const onReadShellRuntime = vi
        .fn<(taskId: string) => Promise<DaemonSessionShellTaskRuntime | null>>()
        .mockResolvedValue({
          memoryBytes: 342 * 1024 * 1024,
          outputBytes: Math.round(12.4 * 1024),
          outputModifiedAt: nowMs - 4_000,
        });

      render([task], { onReadShellRuntime });
      const chip = chips()[0];

      act(() => hoverEnter(chip));
      expect(tooltipContent()).toBeNull();

      // Opens after the 300ms tooltip delay with command + elapsed immediately.
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(tooltipCommand()?.textContent).toBe('npm run build -- --watch');
      expect(tooltipMeta()?.textContent).toBe('Running 10s');
      expect(onReadShellRuntime).not.toHaveBeenCalled();

      // Debounced runtime probe fires 150ms after open and silently enriches.
      await act(async () => {
        vi.advanceTimersByTime(150);
        await Promise.resolve();
      });
      expect(onReadShellRuntime).toHaveBeenCalledExactlyOnceWith('shell-1');
      expect(
        document.querySelectorAll('[data-testid="shell-task-tooltip-command"]'),
      ).toHaveLength(1);
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
        'npm run build -- --watch · Running 10s · Memory 342 MB · Output 12.4 KB (4s ago)',
      );
      expect(tooltipMeta()?.textContent).toBe(
        'Running 10s·Memory 342 MB·Output 12.4 KB (4s ago)',
      );

      // Elapsed time and output age both tick live while hovered.
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(tooltipMeta()?.textContent).toBe(
        'Running 12s·Memory 342 MB·Output 12.4 KB (6s ago)',
      );

      act(() => hoverLeave(chip));
      expect(tooltipContent()).toBeNull();
    });

    it('cancels the debounced probe when leaving before 150ms', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:10.000Z'));
      const onReadShellRuntime = vi.fn().mockResolvedValue({
        memoryBytes: 64 * 1024 * 1024,
      });

      render([shell('shell-1')], { onReadShellRuntime });
      const chip = chips()[0];

      act(() => hoverEnter(chip));
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(tooltipContent()).not.toBeNull();

      act(() => {
        vi.advanceTimersByTime(100);
        hoverLeave(chip);
      });
      await act(async () => {
        vi.advanceTimersByTime(200);
        await Promise.resolve();
      });

      expect(onReadShellRuntime).not.toHaveBeenCalled();
    });

    it('caches runtime for 5s and refreshes stale-while-revalidate after expiry', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:10.000Z'));
      const nowMs = Date.now();
      const task = {
        ...shell('shell-1'),
        startTime: nowMs - 5_000,
        runtimeMs: 5_000,
      };
      const onReadShellRuntime = vi
        .fn<(taskId: string) => Promise<DaemonSessionShellTaskRuntime | null>>()
        .mockResolvedValueOnce({
          memoryBytes: 128 * 1024 * 1024,
          outputBytes: 0,
        })
        .mockResolvedValueOnce({
          memoryBytes: 256 * 1024 * 1024,
          outputBytes: 2048,
          outputModifiedAt: nowMs + 7_000,
        });

      render([task], { onReadShellRuntime });
      const chip = chips()[0];

      // First hover samples runtime.
      await hoverAndProbe(chip);
      expect(onReadShellRuntime).toHaveBeenCalledTimes(1);
      expect(tooltipMeta()?.textContent).toBe(
        'Running 5s·Memory 128 MB·No output yet',
      );
      act(() => hoverLeave(chip));

      // Re-hovering within 5s serves the cached values immediately with no new call.
      act(() => {
        vi.advanceTimersByTime(2_000);
        hoverEnter(chip);
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(tooltipMeta()?.textContent).toBe(
        'Running 7s·Memory 128 MB·No output yet',
      );
      await act(async () => {
        vi.advanceTimersByTime(200);
        await Promise.resolve();
      });
      expect(onReadShellRuntime).toHaveBeenCalledTimes(1);
      act(() => hoverLeave(chip));

      // After 5s TTL, re-hovering shows prior values while revalidating, then updates.
      act(() => {
        vi.advanceTimersByTime(4_000);
        hoverEnter(chip);
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(tooltipMeta()?.textContent).toContain('Memory 128 MB');
      await act(async () => {
        vi.advanceTimersByTime(150);
        await Promise.resolve();
      });
      expect(onReadShellRuntime).toHaveBeenCalledTimes(2);
      expect(tooltipMeta()?.textContent).toBe(
        'Running 12s·Memory 256 MB·Output 2.0 KB (just now)',
      );
    });

    it('deduplicates overlapping in-flight probes for the same shell task', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:10.000Z'));
      let resolveProbe!: (value: DaemonSessionShellTaskRuntime | null) => void;
      const onReadShellRuntime = vi.fn(
        () =>
          new Promise<DaemonSessionShellTaskRuntime | null>((resolve) => {
            resolveProbe = resolve;
          }),
      );

      render([shell('shell-1')], { onReadShellRuntime });
      const chip = chips()[0];

      await hoverAndProbe(chip);
      expect(onReadShellRuntime).toHaveBeenCalledTimes(1);

      // Leave and re-enter while the first probe is still in flight.
      act(() => hoverLeave(chip));
      await hoverAndProbe(chip);
      expect(onReadShellRuntime).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveProbe({ memoryBytes: 512 * 1024 * 1024, outputBytes: 512 });
        await Promise.resolve();
      });
      expect(tooltipMeta()?.textContent).toContain('Memory 512 MB');
      expect(tooltipMeta()?.textContent).toContain('Output 512 B');
    });

    it('degrades silently on failed probes, null runtimes, outputError, or missing reader', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:10.000Z'));
      const nowMs = Date.now();
      const runningShell = {
        ...shell('shell-err'),
        startTime: nowMs - 8_000,
        runtimeMs: 8_000,
      };
      const failingReader = vi
        .fn()
        .mockRejectedValue(new Error('probe failed'));

      render([runningShell], { onReadShellRuntime: failingReader });
      await hoverAndProbe(chips()[0]);
      expect(failingReader).toHaveBeenCalledTimes(1);
      expect(tooltipMeta()?.textContent).toBe('Running 8s');

      // Failed probe is damped for the TTL window.
      act(() => hoverLeave(chips()[0]));
      await hoverAndProbe(chips()[0]);
      expect(failingReader).toHaveBeenCalledTimes(1);
      act(() => hoverLeave(chips()[0]));

      // Runtime with outputError but valid memory shows memory and omits output error.
      const partialReader = vi.fn().mockResolvedValue({
        memoryBytes: 80 * 1024 * 1024,
        outputError: 'EACCES',
      });
      render([runningShell], { onReadShellRuntime: partialReader });
      await hoverAndProbe(chips()[0]);
      expect(partialReader).toHaveBeenCalledTimes(1);
      expect(tooltipMeta()?.textContent).toBe('Running 9s·Memory 80.0 MB');
      act(() => hoverLeave(chips()[0]));

      // Null runtime omits memory and output silently.
      const nullReader = vi.fn().mockResolvedValue(null);
      render([runningShell], { onReadShellRuntime: nullReader });
      await hoverAndProbe(chips()[0]);
      expect(nullReader).toHaveBeenCalledTimes(1);
      expect(tooltipMeta()?.textContent).toBe('Running 9s');
      act(() => hoverLeave(chips()[0]));

      // Synchronous throw from the reader is caught and damped cleanly.
      const throwingReader = vi.fn(() => {
        throw new Error('sync boom');
      });
      render([runningShell], { onReadShellRuntime: throwingReader });
      await hoverAndProbe(chips()[0]);
      expect(throwingReader).toHaveBeenCalledTimes(1);
      expect(tooltipMeta()?.textContent).toBe('Running 10s');
      act(() => hoverLeave(chips()[0]));

      // Missing reader still shows command and elapsed cleanly.
      render([runningShell]);
      act(() => hoverEnter(chips()[0]));
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(tooltipCommand()?.textContent).toBe('npm run dev');
      expect(tooltipMeta()?.textContent).toBe('Running 10s');
    });

    it('clears cache and discards stale in-flight responses when onReadShellRuntime changes (session switch)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:10.000Z'));
      let resolveOld!: (value: DaemonSessionShellTaskRuntime | null) => void;
      let resolveNew!: (value: DaemonSessionShellTaskRuntime | null) => void;
      const oldReader = vi.fn(
        () =>
          new Promise<DaemonSessionShellTaskRuntime | null>((resolve) => {
            resolveOld = resolve;
          }),
      );
      const newReader = vi.fn(
        () =>
          new Promise<DaemonSessionShellTaskRuntime | null>((resolve) => {
            resolveNew = resolve;
          }),
      );

      const task = shell('shell-shared');
      render([task], { onReadShellRuntime: oldReader });
      await hoverAndProbe(chips()[0]);
      expect(oldReader).toHaveBeenCalledTimes(1);

      // Session switches before oldReader resolves; new session starts its own probe.
      render([task], { onReadShellRuntime: newReader });
      await act(async () => {
        vi.advanceTimersByTime(150);
        await Promise.resolve();
      });
      expect(newReader).toHaveBeenCalledTimes(1);

      // Late resolution from the old session must neither overwrite cache nor
      // clear the new session's in-flight dedup guard.
      await act(async () => {
        resolveOld({ memoryBytes: 999 * 1024 * 1024 });
        await Promise.resolve();
      });
      expect(tooltipMeta()?.textContent).not.toContain('999 MB');

      act(() => hoverLeave(chips()[0]));
      await hoverAndProbe(chips()[0]);
      expect(newReader).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveNew({ memoryBytes: 64 * 1024 * 1024 });
        await Promise.resolve();
      });
      expect(tooltipMeta()?.textContent).toContain('Memory 64.0 MB');
      expect(tooltipMeta()?.textContent).not.toContain('999 MB');
    });

    it('prunes cached runtime when a shell task finishes', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:10.000Z'));
      const onReadShellRuntime = vi
        .fn<(taskId: string) => Promise<DaemonSessionShellTaskRuntime | null>>()
        .mockResolvedValueOnce({ memoryBytes: 120 * 1024 * 1024 })
        .mockResolvedValueOnce({ memoryBytes: 240 * 1024 * 1024 });

      const task = shell('shell-reused');
      render([task], { onReadShellRuntime });
      await hoverAndProbe(chips()[0]);
      expect(onReadShellRuntime).toHaveBeenCalledTimes(1);
      expect(tooltipMeta()?.textContent).toContain('Memory 120 MB');
      act(() => hoverLeave(chips()[0]));

      // Task finishes, then a new running shell appears within 5s.
      render([{ ...task, status: 'completed' }], { onReadShellRuntime });
      render([task], { onReadShellRuntime });
      await hoverAndProbe(chips()[0]);
      expect(onReadShellRuntime).toHaveBeenCalledTimes(2);
      expect(tooltipMeta()?.textContent).toContain('Memory 240 MB');
    });

    it('probes only the hovered row in an expanded multi-shell list and suppresses auto-open on initial list focus', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:20.000Z'));
      const nowMs = Date.now();
      const first = {
        ...shell('shell-1'),
        command: 'vite --port 5173',
        startTime: nowMs - 20_000,
        runtimeMs: 20_000,
      };
      const second = {
        ...shell('shell-2'),
        command: 'vitest --watch',
        startTime: nowMs - 45_000,
        runtimeMs: 45_000,
      };
      const onReadShellRuntime = vi
        .fn<(taskId: string) => Promise<DaemonSessionShellTaskRuntime | null>>()
        .mockImplementation(async (taskId) =>
          taskId === 'shell-2'
            ? {
                memoryBytes: 420 * 1024 * 1024,
                outputBytes: 4096,
                outputModifiedAt: nowMs - 12_000,
              }
            : { memoryBytes: 90 * 1024 * 1024 },
        );

      render([first, second], { onReadShellRuntime });
      // Multi-shell chip itself does not open a tooltip on hover.
      act(() => hoverEnter(chips()[0]));
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(tooltipContent()).toBeNull();
      expect(onReadShellRuntime).not.toHaveBeenCalled();

      // Expanding the list focuses row 0 without auto-popping a tooltip or probing.
      act(() => chips()[0].click());
      const rows = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="composer-task-open"]',
        ),
      );
      expect(rows).toHaveLength(2);
      expect(rows[0].querySelector('span[title]')).toBeNull();
      expect(tooltipContent()).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(500);
        await Promise.resolve();
      });
      expect(onReadShellRuntime).not.toHaveBeenCalled();

      // Hovering only the second row probes only shell-2.
      await hoverAndProbe(rows[1]);
      expect(onReadShellRuntime).toHaveBeenCalledExactlyOnceWith('shell-2');
      expect(tooltipCommand()?.textContent).toBe('vitest --watch');
      expect(tooltipMeta()?.textContent).toBe(
        'Running 45s·Memory 420 MB·Output 4.0 KB (12s ago)',
      );

      // Moving hover to row 0 switches cleanly without row 1's close clearing row 0.
      act(() => hoverLeave(rows[1]));
      await hoverAndProbe(rows[0]);
      expect(onReadShellRuntime).toHaveBeenCalledTimes(2);
      expect(onReadShellRuntime).toHaveBeenLastCalledWith('shell-1');
      expect(tooltipCommand()?.textContent).toBe('vite --port 5173');
      expect(tooltipMeta()?.textContent).toBe(
        'Running 21s·Memory 90.0 MB·No output yet',
      );
    });

    it('truncates oversized commands and formats localized zh-CN and ar hover metrics', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-02T10:00:30.000Z'));
      const nowMs = Date.now();
      const longCommand = `bash -c "${'a'.repeat(700)}"`;
      const task = {
        ...shell('shell-zh'),
        command: longCommand,
        startTime: nowMs - 65_000,
        runtimeMs: 65_000,
      };
      const onReadShellRuntime = vi.fn().mockResolvedValue({
        memoryBytes: 256 * 1024 * 1024,
        outputBytes: 10 * 1024,
        outputModifiedAt: nowMs - 5_000,
      });

      act(() => {
        root.render(
          <I18nProvider language="zh-CN">
            <ComposerTaskChips
              tasks={[task]}
              includeAgents
              onSelectTask={vi.fn()}
              onReadShellRuntime={onReadShellRuntime}
            />
          </I18nProvider>,
        );
      });

      await hoverAndProbe(chips()[0]);
      const renderedCommand = tooltipCommand()?.textContent ?? '';
      expect(renderedCommand.length).toBeLessThanOrEqual(601);
      expect(renderedCommand.endsWith('…')).toBe(true);
      expect(tooltipMeta()?.textContent).toBe(
        '运行中 1m 5s·内存 256 MB·输出 10.0 KB（5s前）',
      );
      act(() => hoverLeave(chips()[0]));

      act(() => {
        root.render(
          <I18nProvider language="ar">
            <ComposerTaskChips
              tasks={[task]}
              includeAgents
              onSelectTask={vi.fn()}
              onReadShellRuntime={onReadShellRuntime}
            />
          </I18nProvider>,
        );
      });

      act(() => hoverEnter(chips()[0]));
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(tooltipMeta()?.textContent).toBe(
        'قيد التشغيل 1m 5s·الذاكرة 256 MB·المخرجات 10.0 KB (قبل 5s)',
      );
    });
  });
});
