// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getByRole } from '@testing-library/dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionShellTaskStatus,
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionWorkflowTaskStatus,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { ComposerTaskChips } from './ComposerTaskChips';

function makeWorkflow(
  overrides: Partial<DaemonSessionWorkflowTaskStatus> = {},
): DaemonSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id: 'wf-blocking',
    label: 'Release verification workflow',
    description: 'Release verification workflow',
    status: 'running',
    startTime: 10_000,
    runtimeMs: 0,
    isBackgrounded: false,
    currentPhase: 'verify',
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 2,
    agentsCompleted: 1,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    ...overrides,
  };
}

function makeShell(
  overrides: Partial<DaemonSessionShellTaskStatus> = {},
): DaemonSessionShellTaskStatus {
  return {
    kind: 'shell',
    id: 'bg_watch',
    label: 'gh-pr-watch',
    description: 'Watch PR #20346 CI',
    command:
      'export PATH="/home/u/opt/node/bin:$PATH" && node ~/.qwen/scripts/gh-pr-watch.mjs 20346',
    cwd: '/tmp/repo',
    status: 'running',
    startTime: 10_000,
    runtimeMs: 0,
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<DaemonSessionAgentTaskStatus> = {},
): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id: 'agent-1',
    label: 'Explore',
    description: 'Inspect sidebar status badges',
    status: 'running',
    startTime: 10_000,
    runtimeMs: 0,
    isBackgrounded: true,
    ...overrides,
  };
}

describe('ComposerTaskChips upgraded single-task & quick-stop surfaces', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  function mount(ui: React.ReactElement, language: WebShellLanguage = 'en') {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() => {
      root!.render(<I18nProvider language={language}>{ui}</I18nProvider>);
    });
  }

  it('shows description, live ticking runtime, aria-describedby full text, and background-idle cue for a single shell', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000 + 2 * 3_600_000 + 41 * 60_000);
    const task = makeShell({ runtimeMs: 2 * 3_600_000 + 41 * 60_000 });
    const renderChips = () =>
      mount(
        <ComposerTaskChips
          tasks={[task]}
          includeAgents
          mainPromptIdle
          onSelectTask={vi.fn()}
          taskSnapshotAt={Date.now()}
        />,
      );

    renderChips();

    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-kind="shell"]',
    )!;
    expect(chip.getAttribute('data-background-idle')).toBe('true');
    expect(chip.textContent).toContain('BG');
    expect(chip.textContent).toContain('Watch PR #20346 CI');
    expect(
      container!.querySelector('[data-testid="composer-task-duration"]')
        ?.textContent,
    ).toBe('2h 41m');

    const descId = chip.getAttribute('aria-describedby');
    expect(descId).toBeTruthy();
    const srNode = document.getElementById(descId!);
    expect(srNode?.textContent).toContain('2h 41m');
    expect(srNode?.textContent).toContain(
      'Main chat idle · background task running',
    );
    expect(srNode?.textContent).not.toContain('Watch PR #20346 CI');
    expect(
      getByRole(container!, 'button', {
        name: '1 shell · Watch PR #20346 CI',
      }).textContent,
    ).toContain('Watch PR #20346 CI');

    // Advance clock by 1 minute with a fresh snapshot and confirm live timer updates smoothly.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    renderChips();
    expect(
      container!.querySelector('[data-testid="composer-task-duration"]')
        ?.textContent,
    ).toBe('2h 42m');
  });

  it('strips shell boilerplate when no description is provided and localizes zh-CN background-idle cue', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000 + 35_000);

    mount(
      <ComposerTaskChips
        tasks={[
          makeShell({
            description: '',
            command:
              'set -euo pipefail\nexport PATH="/opt/node/bin:$PATH"\nnode ~/.qwen/scripts/gh-pr-watch.mjs 20346',
            runtimeMs: 35_000,
          }),
        ]}
        includeAgents
        mainPromptIdle
        onSelectTask={vi.fn()}
        taskSnapshotAt={Date.now()}
      />,
      'zh-CN',
    );

    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-kind="shell"]',
    )!;
    expect(chip.textContent).toContain('后台');
    expect(chip.textContent).toContain(
      'node ~/.qwen/scripts/gh-pr-watch.mjs 20346',
    );
    expect(chip.textContent).not.toContain('export PATH');
    expect(
      container!.querySelector('[data-testid="composer-task-duration"]')
        ?.textContent,
    ).toBe('35s');
  });

  it('stops a background shell directly from the single-task chip and from multi-task list rows', async () => {
    const onCancelTask = vi.fn().mockResolvedValue(undefined);
    const shellA = makeShell({ id: 'bg_a', description: 'Watch PR #1' });
    const shellB = makeShell({ id: 'bg_b', description: 'Watch PR #2' });

    mount(
      <ComposerTaskChips
        tasks={[shellA]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );

    const singleStop = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-stop"][data-stop-surface="chip"]',
    )!;
    expect(singleStop).not.toBeNull();
    await act(async () => {
      singleStop.click();
      await Promise.resolve();
    });
    expect(onCancelTask).toHaveBeenCalledWith(shellA);

    // Multi-task list renders per-row stop buttons.
    onCancelTask.mockClear();
    mount(
      <ComposerTaskChips
        tasks={[shellA, shellB]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );
    const groupChip = container!.querySelector<HTMLButtonElement>(
      '[data-kind="shell"]',
    )!;
    act(() => groupChip.click());

    const rowStops = Array.from(
      container!.querySelectorAll<HTMLButtonElement>(
        '[data-testid="composer-task-stop"][data-stop-surface="row"]',
      ),
    );
    expect(rowStops).toHaveLength(2);
    await act(async () => {
      rowStops[1]!.click();
      await Promise.resolve();
    });
    expect(onCancelTask).toHaveBeenCalledWith(shellB);
  });

  it('stops a background agent immediately while requiring two-step confirmation for a blocking task and cancelling on Escape', async () => {
    const onCancelTask = vi.fn().mockResolvedValue(undefined);
    const bgAgent = makeAgent({
      id: 'agent-bg',
      isBackgrounded: true,
      description: 'Background audit agent',
    });
    const blockingWorkflow = makeWorkflow({
      id: 'wf-blocking',
      isBackgrounded: false,
    });

    mount(
      <ComposerTaskChips
        tasks={[bgAgent, blockingWorkflow]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );

    // Background agent stops directly on first click.
    const bgAgentStop = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-stop"][data-stop-kind="agent"]',
    )!;
    await act(async () => {
      bgAgentStop.click();
      await Promise.resolve();
    });
    expect(onCancelTask).toHaveBeenCalledWith(bgAgent);
    onCancelTask.mockClear();

    // Blocking task requires two-step confirmation.
    const blockingStopBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-stop"][data-stop-kind="workflow"]',
    )!;
    act(() => blockingStopBtn.click());

    // First click must NOT stop immediately; it must open confirm controls.
    expect(onCancelTask).not.toHaveBeenCalled();
    const confirmBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-confirm-stop"]',
    )!;
    expect(confirmBtn).not.toBeNull();
    expect(confirmBtn.textContent).toBe('Confirm stop');

    // Escape cancels confirmation without stopping.
    act(() => {
      confirmBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(
      container!.querySelector('[data-testid="composer-task-confirm-stop"]'),
    ).toBeNull();
    expect(onCancelTask).not.toHaveBeenCalled();

    // Re-enter confirmation and confirm stop.
    const retryStopBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-stop"][data-stop-kind="workflow"]',
    )!;
    act(() => retryStopBtn.click());
    // Clicking outside closes the inline confirmation without stopping.
    act(() => {
      document.body.dispatchEvent(
        new Event('pointerdown', { bubbles: true, composed: true }),
      );
    });
    expect(
      container!.querySelector('[data-testid="composer-task-confirm-stop"]'),
    ).toBeNull();
    expect(onCancelTask).not.toHaveBeenCalled();

    // Re-enter confirmation and confirm stop (even if onCancelTask rejects, recovers cleanly).
    onCancelTask.mockRejectedValueOnce(new Error('cancel failed'));
    const confirmOpenBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-stop"][data-stop-kind="workflow"]',
    )!;
    act(() => confirmOpenBtn.click());
    const retryConfirm = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-confirm-stop"]',
    )!;
    await act(async () => {
      retryConfirm.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onCancelTask).toHaveBeenCalledWith(blockingWorkflow);
    expect(
      container!.querySelector<HTMLButtonElement>(
        '[data-testid="composer-task-stop"][data-stop-kind="workflow"]',
      )?.disabled,
    ).toBe(false);
    expect(
      container!.querySelector('[data-testid="composer-task-stop-error"]')
        ?.textContent,
    ).toBe('cancel failed');
  });

  it('moves focus to the cancel button on arming, restores the stop control on Escape, and lands on the owning chip after confirm', async () => {
    const blockingWorkflow = makeWorkflow({
      id: 'wf-blocking',
      isBackgrounded: false,
    });
    const onCancelTask = vi.fn().mockResolvedValue(undefined);
    mount(
      <ComposerTaskChips
        tasks={[blockingWorkflow]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );

    const stopBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-stop"]',
    )!;
    stopBtn.focus();
    expect(document.activeElement).toBe(stopBtn);
    act(() => stopBtn.click());

    const cancelBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-cancel-confirm"]',
    )!;
    expect(document.activeElement).toBe(cancelBtn);
    act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(
      container!.querySelector('[data-testid="composer-task-confirm-stop"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(
      container!.querySelector('[data-testid="composer-task-stop"]'),
    );

    const rearmStopBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-stop"]',
    )!;
    act(() => rearmStopBtn.click());
    const confirmBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-confirm-stop"]',
    )!;
    confirmBtn.focus();
    expect(document.activeElement).toBe(confirmBtn);
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onCancelTask).toHaveBeenCalledWith(blockingWorkflow);
    expect(document.activeElement).toBe(
      container!.querySelector('[data-kind="workflow"]'),
    );
  });

  it('keeps focus on Confirm stop when another task finishes stopping concurrently', async () => {
    let resolveShellStop!: () => void;
    const blockingWorkflow = makeWorkflow({
      id: 'wf-confirm-stable',
      isBackgrounded: false,
    });
    const shell = makeShell({ id: 'bg-concurrent-stop' });
    const onCancelTask = vi.fn((task: { kind: string }) =>
      task.kind === 'shell'
        ? new Promise<void>((resolve) => {
            resolveShellStop = resolve;
          })
        : Promise.resolve(),
    );
    mount(
      <ComposerTaskChips
        tasks={[shell, blockingWorkflow]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-task-stop"][data-stop-kind="shell"]',
        )!
        .click();
      await Promise.resolve();
    });
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-task-stop"][data-stop-kind="workflow"]',
        )!
        .click();
    });
    const confirmBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-confirm-stop"]',
    )!;
    confirmBtn.focus();
    expect(document.activeElement).toBe(confirmBtn);
    await act(async () => {
      resolveShellStop();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(confirmBtn);
  });

  it('requires two-step confirmation on the expanded list row surface for blocking tasks', async () => {
    const onCancelTask = vi.fn().mockResolvedValue(undefined);
    const blockingWorkflow = makeWorkflow({
      id: 'wf-blocking-row',
      isBackgrounded: false,
    });
    const backgroundWorkflow = makeWorkflow({
      id: 'wf-bg-row',
      isBackgrounded: true,
    });
    mount(
      <ComposerTaskChips
        tasks={[blockingWorkflow, backgroundWorkflow]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );

    act(() => {
      container!
        .querySelector<HTMLButtonElement>('[data-kind="workflow"]')!
        .click();
    });
    const rowStops = Array.from(
      container!.querySelectorAll<HTMLButtonElement>(
        '[data-testid="composer-task-stop"][data-stop-surface="row"]',
      ),
    );
    expect(rowStops).toHaveLength(2);
    rowStops[0]!.focus();
    act(() => rowStops[0]!.click());
    expect(onCancelTask).not.toHaveBeenCalled();
    const rowConfirm = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-confirm-stop"][data-stop-surface="row"]',
    )!;
    const rowCancel = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-cancel-confirm"][data-stop-surface="row"]',
    )!;
    expect(rowConfirm).not.toBeNull();
    expect(document.activeElement).toBe(rowCancel);

    act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(
      container!.querySelector('[data-testid="composer-task-confirm-stop"]'),
    ).toBeNull();
    expect(onCancelTask).not.toHaveBeenCalled();

    // Outside click rolls the confirmation back too.
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-task-stop"][data-stop-surface="row"]',
        )!
        .click();
    });
    act(() => {
      document.body.dispatchEvent(
        new Event('pointerdown', { bubbles: true, composed: true }),
      );
    });
    expect(
      container!.querySelector('[data-testid="composer-task-confirm-stop"]'),
    ).toBeNull();
    expect(onCancelTask).not.toHaveBeenCalled();

    // Re-open the list and confirm stop invokes cancel for the blocking workflow row.
    act(() => {
      container!
        .querySelector<HTMLButtonElement>('[data-kind="workflow"]')!
        .click();
    });
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-task-stop"][data-stop-surface="row"]',
        )!
        .click();
    });
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-task-confirm-stop"]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(onCancelTask).toHaveBeenCalledWith(blockingWorkflow);
  });

  it('retires an armed confirmation when its control disappears and does not reappear pre-armed', () => {
    const onCancelTask = vi.fn().mockResolvedValue(undefined);
    const blockingWorkflow = makeWorkflow({
      id: 'wf-blocking',
      isBackgrounded: false,
    });
    const secondWorkflow = makeWorkflow({
      id: 'wf-second',
      isBackgrounded: true,
    });
    const renderTasks = (tasks: DaemonSessionWorkflowTaskStatus[]) => {
      mount(
        <ComposerTaskChips
          tasks={tasks}
          includeAgents
          onSelectTask={vi.fn()}
          onCancelTask={onCancelTask}
        />,
      );
    };

    renderTasks([blockingWorkflow]);
    act(() => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="composer-task-stop"]')!
        .click();
    });
    expect(
      container!.querySelector('[data-testid="composer-task-confirm-stop"]'),
    ).not.toBeNull();

    // Grow to two tasks: the chip stop surface unmounts and retires the confirmation.
    renderTasks([blockingWorkflow, secondWorkflow]);
    expect(
      container!.querySelector('[data-testid="composer-task-confirm-stop"]'),
    ).toBeNull();

    // Shrink back to one task: no pre-armed confirmation returns.
    renderTasks([blockingWorkflow]);
    expect(
      container!.querySelector('[data-testid="composer-task-confirm-stop"]'),
    ).toBeNull();
    act(() => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="composer-task-stop"]')!
        .click();
    });
    expect(onCancelTask).not.toHaveBeenCalled();
    expect(
      container!.querySelector('[data-testid="composer-task-confirm-stop"]'),
    ).not.toBeNull();
  });

  it('closes an open task list on Escape without cancelling a chip-surface confirmation', () => {
    const blockingWorkflow = makeWorkflow({
      id: 'wf-blocking-list',
      isBackgrounded: false,
    });
    const shellA = makeShell({ id: 'bg_a', description: 'Watch PR #1' });
    const shellB = makeShell({ id: 'bg_b', description: 'Watch PR #2' });
    mount(
      <ComposerTaskChips
        tasks={[blockingWorkflow, shellA, shellB]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={vi.fn()}
      />,
    );

    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-task-stop"][data-stop-surface="chip"][data-stop-kind="workflow"]',
        )!
        .click();
    });
    expect(
      container!.querySelector(
        '[data-testid="composer-task-confirm-stop"][data-stop-surface="chip"]',
      ),
    ).not.toBeNull();

    act(() => {
      container!
        .querySelector<HTMLButtonElement>('[data-kind="shell"]')!
        .click();
    });
    expect(
      container!.querySelector('[data-testid="composer-task-list"]'),
    ).not.toBeNull();

    const listButton = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    act(() => {
      listButton.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(
      container!.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
    expect(
      container!.querySelector(
        '[data-testid="composer-task-confirm-stop"][data-stop-surface="chip"]',
      ),
    ).not.toBeNull();
  });

  it('clears benign not_found stop races silently and localizes known daemon refusals', async () => {
    const shell = makeShell({ id: 'bg_refusal', description: 'Watch PR #9' });
    const onCancelTask = vi
      .fn()
      .mockRejectedValueOnce(new Error('not_found'))
      .mockRejectedValueOnce(new Error('disabled'))
      .mockRejectedValueOnce(new Error('cancel failed'));
    mount(
      <ComposerTaskChips
        tasks={[shell]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );

    const stop = () =>
      container!.querySelector<HTMLButtonElement>(
        '[data-testid="composer-task-stop"][data-stop-surface="chip"]',
      )!;
    await act(async () => {
      stop().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container!.querySelector('[data-testid="composer-task-stop-error"]'),
    ).toBeNull();

    await act(async () => {
      stop().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container!.querySelector('[data-testid="composer-task-stop-error"]')
        ?.textContent,
    ).toBe('Could not stop task.');

    await act(async () => {
      stop().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container!.querySelector('[data-testid="composer-task-stop-error"]')
        ?.textContent,
    ).toBe('cancel failed');
  });

  it('does not announce a paused background workflow as running while the main prompt is idle', () => {
    mount(
      <ComposerTaskChips
        tasks={[
          makeWorkflow({
            id: 'wf-paused-bg',
            status: 'paused',
            isBackgrounded: true,
          }),
        ]}
        includeAgents
        mainPromptIdle
        onSelectTask={vi.fn()}
      />,
    );
    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-kind="workflow"]',
    )!;
    expect(chip.getAttribute('data-background-idle')).toBeNull();
    expect(
      container!
        .querySelector('[data-testid="composer-task-bg-idle-tag"]')
        ?.getAttribute('data-idle'),
    ).toBe('false');
    const descId = chip.getAttribute('aria-describedby')!;
    expect(document.getElementById(descId)?.textContent).not.toContain(
      'Main chat idle · background task running',
    );
  });

  it('clears a failed-stop alert once the task it names leaves the task list', async () => {
    const shellA = makeShell({ id: 'bg_watch', description: 'Watch PR #1' });
    const shellB = makeShell({ id: 'bg_other', description: 'Watch PR #2' });
    const onCancelTask = vi
      .fn()
      .mockRejectedValueOnce(new Error('daemon refused to stop bg_watch'));

    mount(
      <ComposerTaskChips
        tasks={[shellA]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="composer-task-stop"]')!
        .click();
      await Promise.resolve();
    });
    expect(
      container!.querySelector('[data-testid="composer-task-stop-error"]')
        ?.textContent,
    ).toBe('daemon refused to stop bg_watch');

    mount(
      <ComposerTaskChips
        tasks={[shellB]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={onCancelTask}
      />,
    );
    expect(
      container!.querySelector('[data-testid="composer-task-stop-error"]'),
    ).toBeNull();
  });

  it('shows the category icon for running single tasks and the pause glyph for paused workflows', () => {
    mount(
      <ComposerTaskChips
        tasks={[makeWorkflow({ id: 'wf-run', status: 'running' })]}
        includeAgents
        onSelectTask={vi.fn()}
      />,
    );
    expect(
      container!
        .querySelector('[data-kind="workflow"] svg')
        ?.getAttribute('class'),
    ).toContain('workflow');

    mount(
      <ComposerTaskChips
        tasks={[makeWorkflow({ id: 'wf-paused', status: 'paused' })]}
        includeAgents
        onSelectTask={vi.fn()}
      />,
    );
    expect(
      container!
        .querySelector('[data-kind="workflow"] svg')
        ?.getAttribute('class'),
    ).toContain('circle-pause');
  });

  it('escapes control and bidi characters in single-chip and list-row task labels', () => {
    const hostile = 'Watch \x1b[31mCI\x1b[0m \u202egnp.exe';
    const sanitized = 'Watch \\u001b[31mCI\\u001b[0m \\u202egnp.exe';

    mount(
      <ComposerTaskChips
        tasks={[makeShell({ description: hostile })]}
        includeAgents
        onSelectTask={vi.fn()}
        taskSnapshotAt={Date.now()}
      />,
    );
    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-kind="shell"]',
    )!;
    expect(chip.textContent).toContain(sanitized);
    expect(chip.getAttribute('title')).toContain(sanitized);
    expect(chip.getAttribute('aria-label')).toContain(sanitized);
    expect(container!.innerHTML).not.toContain('\x1b');
    expect(container!.innerHTML).not.toContain('\u202e');

    mount(
      <ComposerTaskChips
        tasks={[
          makeShell({ id: 'bg_a', description: hostile }),
          makeShell({ id: 'bg_b', description: hostile }),
        ]}
        includeAgents
        onSelectTask={vi.fn()}
      />,
    );
    act(() => {
      container!
        .querySelector<HTMLButtonElement>('[data-kind="shell"]')!
        .click();
    });
    const row = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    expect(row.textContent).toContain(sanitized);
    expect(row.querySelector('span[title]')?.getAttribute('title')).toContain(
      sanitized,
    );
    expect(
      container!.querySelector('[data-testid="composer-task-list"]')!.innerHTML,
    ).not.toContain('\x1b');
    expect(
      container!.querySelector('[data-testid="composer-task-list"]')!.innerHTML,
    ).not.toContain('\u202e');
  });

  it('does not highlight the background-idle cue while the main prompt is busy', () => {
    mount(
      <ComposerTaskChips
        tasks={[makeShell()]}
        includeAgents
        mainPromptIdle={false}
        onSelectTask={vi.fn()}
      />,
    );
    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-kind="shell"]',
    )!;
    expect(chip.getAttribute('data-background-idle')).toBeNull();
    expect(
      container!
        .querySelector('[data-testid="composer-task-bg-idle-tag"]')
        ?.getAttribute('data-idle'),
    ).toBe('false');
    const descId = chip.getAttribute('aria-describedby')!;
    expect(document.getElementById(descId)?.textContent).not.toContain(
      'Main chat idle · background task running',
    );
  });

  it('escapes control and bidi characters in unknown stop failure messages', async () => {
    mount(
      <ComposerTaskChips
        tasks={[makeShell()]}
        includeAgents
        onSelectTask={vi.fn()}
        onCancelTask={vi
          .fn()
          .mockRejectedValueOnce(new Error('failed \x1b[31m \u202e'))}
      />,
    );
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="composer-task-stop"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container!.querySelector('[data-testid="composer-task-stop-error"]')
        ?.textContent,
    ).toBe('failed \\u001b[31m \\u202e');
    expect(container!.innerHTML).not.toContain('\x1b');
    expect(container!.innerHTML).not.toContain('\u202e');
  });

  it('escapes control and bidi characters in a remote-run chip title', () => {
    mount(
      <ComposerTaskChips
        tasks={[
          {
            kind: 'remote-run',
            id: 'run-remote',
            label: 'Reviewer \x1b[31m \u202e',
            status: 'running',
          },
        ]}
        onSelectTask={vi.fn()}
      />,
    );
    const chip = container!.querySelector<HTMLButtonElement>('button[title]')!;
    expect(chip).not.toBeNull();
    expect(chip.getAttribute('title')).toContain(
      'Reviewer \\u001b[31m \\u202e',
    );
    expect(container!.innerHTML).not.toContain('\x1b');
    expect(container!.innerHTML).not.toContain('\u202e');
  });

  it('keeps fleet cancel on sub-session rows and quick stop on the single shell chip', async () => {
    const shell = makeShell({ id: 'bg_fleet_side' });
    const subSessions: DaemonSessionSubSessionTaskStatus[] = ['a', 'b'].map(
      (suffix): DaemonSessionSubSessionTaskStatus => ({
        kind: 'session',
        id: `sub-${suffix}`,
        sessionId: `sess-sub-${suffix}`,
        workspaceCwd: '/tmp/repo',
        label: `Worker sub-${suffix}`,
        status: 'running',
        startTime: 10_000,
        runtimeMs: 0,
        byPerson: false,
      }),
    );
    const onCancelTask = vi.fn().mockResolvedValue(undefined);
    const onCancelSubSession = vi.fn().mockResolvedValue(undefined);
    mount(
      <ComposerTaskChips
        tasks={[shell, ...subSessions]}
        includeAgents={false}
        onSelectTask={vi.fn()}
        onCancelTask={onCancelTask}
        subSessionFleet={{ subSessions, onCancelSubSession }}
      />,
    );

    const fleetChip = container!.querySelector<HTMLButtonElement>(
      'button[data-kind="session"][data-fleet="true"]',
    )!;
    expect(fleetChip).not.toBeNull();
    const shellStop = container!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-stop"][data-stop-surface="chip"][data-stop-kind="shell"]',
    )!;
    expect(shellStop).not.toBeNull();

    act(() => fleetChip.click());
    const list = container!.querySelector(
      '[data-testid="composer-task-list"]',
    )!;
    expect(list).not.toBeNull();
    expect(
      list.querySelectorAll('[data-testid="composer-fleet-stop"]'),
    ).toHaveLength(2);
    expect(
      list.querySelectorAll('[data-testid="composer-task-stop"]'),
    ).toHaveLength(0);

    await act(async () => {
      list
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-fleet-stop"]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(onCancelSubSession).toHaveBeenCalledTimes(1);
    expect(onCancelTask).not.toHaveBeenCalled();

    await act(async () => {
      shellStop.click();
      await Promise.resolve();
    });
    expect(onCancelTask).toHaveBeenCalledWith(shell);
    expect(onCancelSubSession).toHaveBeenCalledTimes(1);
  });
});
