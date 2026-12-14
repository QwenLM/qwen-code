// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionShellTaskStatus,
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

    mount(
      <ComposerTaskChips
        tasks={[makeShell()]}
        includeAgents
        mainPromptIdle
        onSelectTask={vi.fn()}
      />,
    );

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
    expect(srNode?.textContent).toContain('Watch PR #20346 CI');
    expect(srNode?.textContent).toContain(
      'Main chat idle · background task running',
    );

    // Advance clock by 1 minute and confirm live timer updates smoothly.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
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
          }),
        ]}
        includeAgents
        mainPromptIdle
        onSelectTask={vi.fn()}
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
});
