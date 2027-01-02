// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
  DaemonSessionTaskWithWorkflowStatus,
  SessionAgentRunFrame,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import {
  getRemoteRunChipTasks,
  type ComposerChipTask,
} from '../utils/composerTasks';
import {
  ComposerTaskChips,
  type ComposerSubSessionFleetProps,
} from './ComposerTaskChips';
import { subSessionSummaryKey } from './panels/sub-session-fleet-model';

function makeSubSession(
  overrides: Partial<DaemonSessionSubSessionTaskStatus> = {},
): DaemonSessionSubSessionTaskStatus {
  const id = overrides.id ?? 'sub-1';
  return {
    kind: 'session',
    id,
    sessionId: overrides.sessionId ?? `sess-${id}`,
    workspaceCwd: '/work/qwen-code',
    label: `Worker ${id}`,
    status: 'running',
    startTime: Date.now() - 15_000,
    runtimeMs: 15_000,
    byPerson: false,
    ...overrides,
  };
}

function makeShell(id = 'shell-1'): DaemonSessionTaskWithWorkflowStatus {
  return {
    kind: 'shell',
    id,
    label: `run ${id}`,
    command: `echo ${id}`,
    cwd: '/work/qwen-code',
    status: 'running',
    startTime: Date.now() - 10_000,
    runtimeMs: 10_000,
  };
}

let container: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container.remove();
});

function renderChips(options: {
  tasks: readonly ComposerChipTask[];
  fleet: ComposerSubSessionFleetProps;
  sessionKey?: string;
  language?: WebShellLanguage;
  onSelectTask?: ReturnType<typeof vi.fn>;
  withPortalSlot?: boolean;
}) {
  const onSelectTask = options.onSelectTask ?? vi.fn();
  const slotRef = createRef<HTMLDivElement>();
  const ui = (
    <I18nProvider language={options.language ?? 'en'}>
      {options.withPortalSlot && (
        <div ref={slotRef} data-testid="portal-slot" />
      )}
      <ComposerTaskChips
        tasks={options.tasks}
        sessionKey={options.sessionKey}
        includeAgents={false}
        onSelectTask={onSelectTask}
        subSessionFleet={options.fleet}
        listContainerRef={options.withPortalSlot ? slotRef : undefined}
      />
    </I18nProvider>
  );
  act(() => {
    root!.render(ui);
  });
  return { onSelectTask, slotRef };
}

describe('ComposerTaskChips unified sub-session fleet', () => {
  it('stays in simple single-session mode for one launch and hides when all fleet items settle', () => {
    const single = makeSubSession({ id: 'one', status: 'running' });
    const { onSelectTask } = renderChips({
      tasks: [single],
      fleet: { subSessions: [single] },
    });

    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-chips"] button[data-kind="session"]',
    );
    expect(chip?.textContent).toBe('1 other session');
    expect(chip?.getAttribute('data-fleet')).toBeNull();
    act(() => chip!.click());
    expect(onSelectTask).toHaveBeenCalledWith(single, true);
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();

    const doneA = makeSubSession({ id: 'a', status: 'completed' });
    const doneB = makeSubSession({ id: 'b', status: 'cancelled' });
    renderChips({
      tasks: [doneA, doneB],
      fleet: { subSessions: [doneA, doneB] },
    });
    expect(
      container.querySelector('[data-testid="composer-task-chips"]'),
    ).toBeNull();
  });

  it('hides acknowledgement controls when no handler is supplied', () => {
    const failed = makeSubSession({ id: 'f', status: 'failed' });
    const failed2 = makeSubSession({ id: 'g', status: 'failed' });
    renderChips({
      tasks: [failed, failed2],
      fleet: { subSessions: [failed, failed2] },
    });
    act(() =>
      container.querySelector<HTMLButtonElement>('button[data-fleet]')!.click(),
    );
    expect(container.textContent).toContain('Failed');
    expect(
      Array.from(container.querySelectorAll('button')).filter((button) =>
        button.textContent?.startsWith('Acknowledge'),
      ),
    ).toHaveLength(0);
  });

  it('includes the source in the acknowledge accessible name', () => {
    const remote = makeSubSession({
      id: 'r',
      status: 'failed',
      daemonLink: 'preview',
    });
    renderChips({
      tasks: [remote],
      fleet: { subSessions: [remote], onAcknowledge: vi.fn() },
    });
    act(() =>
      container.querySelector<HTMLButtonElement>('button[data-fleet]')!.click(),
    );
    const ack = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Acknowledge')!;
    expect(ack.getAttribute('aria-label')).toBe(
      'Acknowledge · Worker r · preview',
    );
  });

  it('labels an issue-only fleet with progress counts and warning tone', () => {
    const interrupted = makeSubSession({ id: 'i', status: 'interrupted' });
    renderChips({
      tasks: [interrupted],
      fleet: { subSessions: [interrupted] },
    });
    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    expect(chip.textContent).toBe('Sub-session fleet (0/1) · Interrupted 1');
    expect(chip.hasAttribute('data-warning')).toBe(true);
    expect(chip.hasAttribute('data-failed')).toBe(false);
  });

  it('shows the reconnecting label for a waiting task whose stream dropped', () => {
    const waiting = makeSubSession({
      id: 'w',
      waitingForInput: true,
      trackingStatus: 'lost-contact',
    });
    const completed = makeSubSession({ id: 'd', status: 'completed' });
    const tasks = [waiting, completed];
    renderChips({ tasks, fleet: { subSessions: tasks } });
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[data-kind="session"]')!
        .click(),
    );
    const row = container.querySelector(
      `[data-testid="composer-task-row"][data-session-id="${waiting.sessionId}"]`,
    )!;
    expect(row.textContent).toContain('reconnecting to task stream');
    expect(row.textContent).not.toContain('Needs your answer');
  });

  it('opens the fleet list with a warning tone for a lone reconnecting waiting task', () => {
    const waiting = makeSubSession({
      id: 'w',
      waitingForInput: true,
      trackingStatus: 'lost-contact',
    });
    renderChips({ tasks: [waiting], fleet: { subSessions: [waiting] } });
    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-fleet="true"]',
    )!;
    expect(chip).not.toBeNull();
    expect(chip.hasAttribute('data-warning')).toBe(true);
    expect(chip.textContent).toContain('Reconnecting 1');
    expect(chip.getAttribute('title')).toContain('Reconnecting 1');
    act(() => chip.click());
    const row = container.querySelector(
      `[data-testid="composer-task-row"][data-session-id="${waiting.sessionId}"]`,
    )!;
    expect(row.textContent).toContain('reconnecting to task stream');
  });

  it('reclaims keyboard focus when acknowledging the focused row removes it', () => {
    const first = makeSubSession({ id: 'f1', status: 'failed' });
    const second = makeSubSession({ id: 'f2', status: 'failed' });
    const rawTasks = [first, second];
    const slotRef = createRef<HTMLDivElement>();
    function Stateful() {
      const [tasks, setTasks] = useState(rawTasks);
      return (
        <>
          <div ref={slotRef} />
          <ComposerTaskChips
            tasks={rawTasks}
            sessionKey="s"
            includeAgents={false}
            onSelectTask={vi.fn()}
            listContainerRef={slotRef}
            subSessionFleet={{
              subSessions: tasks,
              onAcknowledge: (items) =>
                setTasks((current) =>
                  current.filter((task) => !items.includes(task)),
                ),
            }}
          />
        </>
      );
    }
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <Stateful />
        </I18nProvider>,
      ),
    );
    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    act(() => chip.click());
    const list = container.querySelector('[data-testid="composer-task-list"]')!;
    expect(slotRef.current!.contains(list)).toBe(true);
    const acknowledge = Array.from(
      list.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Acknowledge')!;
    act(() => acknowledge.focus());
    expect(document.activeElement).toBe(acknowledge);
    act(() => acknowledge.click());
    expect(container.textContent).not.toContain('Worker f1');
    expect(document.activeElement).toBe(chip);
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).not.toBeNull();
  });

  it('keeps the overview reachable after acknowledging the last issue', () => {
    const failed = makeSubSession({ id: 'f', status: 'failed' });
    const onOpenOverview = vi.fn();
    renderChips({
      tasks: [failed],
      fleet: {
        subSessions: [],
        hasOverviewHistory: true,
        onOpenOverview,
      },
    });
    const button = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session-overview"]',
    );
    expect(button).not.toBeNull();
    expect(button?.getAttribute('data-testid')).toBe(
      'composer-fleet-open-overview',
    );
    expect(container.querySelector('button[data-kind="session"]')).toBeNull();
    act(() => button!.click());
    expect(onOpenOverview).toHaveBeenCalledWith(button);
  });

  it('hides the overview chip when no history exists', () => {
    renderChips({
      tasks: [],
      fleet: {
        subSessions: [],
        hasOverviewHistory: false,
        onOpenOverview: vi.fn(),
      },
    });
    expect(
      container.querySelector('button[data-kind="session-overview"]'),
    ).toBeNull();
  });

  it('returns focus to the composer when the last issue is acknowledged while overview history remains', () => {
    const failed = makeSubSession({ id: 'f', status: 'failed' });
    const rawTasks = [failed];
    const inputRef = createRef<HTMLInputElement>();
    const slotRef = createRef<HTMLDivElement>();
    const onReturnToInput = vi.fn(() => inputRef.current?.focus());
    const onOpenOverview = vi.fn();
    function Stateful() {
      const [tasks, setTasks] = useState(rawTasks);
      return (
        <>
          <input ref={inputRef} />
          <div ref={slotRef} />
          <ComposerTaskChips
            tasks={rawTasks}
            sessionKey="s"
            includeAgents={false}
            onSelectTask={vi.fn()}
            listContainerRef={slotRef}
            onReturnToInput={onReturnToInput}
            subSessionFleet={{
              subSessions: tasks,
              hasOverviewHistory: true,
              onOpenOverview,
              onAcknowledge: (items) =>
                setTasks((current) =>
                  current.filter((task) => !items.includes(task)),
                ),
            }}
          />
        </>
      );
    }
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <Stateful />
        </I18nProvider>,
      ),
    );
    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    act(() => chip.click());
    const acknowledge = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Acknowledge')!;
    act(() => acknowledge.focus());
    act(() => acknowledge.click());
    expect(onReturnToInput).toHaveBeenCalled();
    expect(document.activeElement).toBe(inputRef.current);
    expect(
      container.querySelector('button[data-kind="session-overview"]'),
    ).not.toBeNull();
  });

  it('returns focus to the composer when the last issue is acknowledged', () => {
    const failed = makeSubSession({ id: 'f', status: 'failed' });
    const rawTasks = [failed];
    const inputRef = createRef<HTMLInputElement>();
    const slotRef = createRef<HTMLDivElement>();
    const onReturnToInput = vi.fn(() => inputRef.current?.focus());
    function Stateful() {
      const [tasks, setTasks] = useState(rawTasks);
      return (
        <>
          <input ref={inputRef} />
          <div ref={slotRef} />
          <ComposerTaskChips
            tasks={rawTasks}
            sessionKey="s"
            includeAgents={false}
            onSelectTask={vi.fn()}
            listContainerRef={slotRef}
            onReturnToInput={onReturnToInput}
            subSessionFleet={{
              subSessions: tasks,
              onAcknowledge: (items) =>
                setTasks((current) =>
                  current.filter((task) => !items.includes(task)),
                ),
            }}
          />
        </>
      );
    }
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <Stateful />
        </I18nProvider>,
      ),
    );
    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    act(() => chip.click());
    const acknowledge = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Acknowledge')!;
    act(() => acknowledge.focus());
    act(() => acknowledge.click());
    expect(onReturnToInput).toHaveBeenCalled();
    expect(document.activeElement).toBe(inputRef.current);
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
    expect(container.querySelector('button[data-kind="session"]')).toBeNull();
  });

  it('draws a warning progress segment for interrupted and unknown issues', () => {
    const done = makeSubSession({ id: 'd', status: 'completed' });
    const interrupted = makeSubSession({ id: 'i', status: 'interrupted' });
    const unknown = makeSubSession({
      id: 'u',
      status: 'failed',
      lostContact: true,
    });
    const failed = makeSubSession({ id: 'f', status: 'failed' });
    const tasks = [done, interrupted, unknown, failed];
    renderChips({ tasks, fleet: { subSessions: tasks } });
    act(() =>
      container.querySelector<HTMLButtonElement>('button[data-fleet]')!.click(),
    );
    const bar = container.querySelector('[role="progressbar"]')!;
    const widths = Array.from(bar.children).map((segment) =>
      Number.parseFloat((segment as HTMLElement).style.width),
    );
    expect(widths).toEqual([25, 50, 25]);
  });

  it('keeps the reconnecting row reachable after all other issues are acknowledged', () => {
    const task = makeSubSession({ trackingStatus: 'lost-contact' });
    renderChips({ tasks: [task], fleet: { subSessions: [task] } });
    const chip =
      container.querySelector<HTMLButtonElement>('button[data-fleet]')!;
    expect(chip.hasAttribute('data-warning')).toBe(true);
    expect(chip.textContent).toContain('Reconnecting 1');
    expect(chip.getAttribute('title')).toContain('Reconnecting 1');
    act(() => chip.click());
    expect(container.textContent).toContain('reconnecting to task stream');
  });

  it('acknowledges only terminal issues, not waiting, reconnecting or cancelled rows', () => {
    const failed = makeSubSession({ id: 'f', status: 'failed' });
    const interrupted = makeSubSession({ id: 'i', status: 'interrupted' });
    const tasks = [
      failed,
      interrupted,
      makeSubSession({ id: 'w', waitingForInput: true }),
      makeSubSession({ id: 'u', trackingStatus: 'lost-contact' }),
      makeSubSession({ id: 'lost', status: 'failed', lostContact: true }),
      makeSubSession({ id: 'c', status: 'cancelled' }),
    ];
    const onAcknowledge = vi.fn();
    renderChips({
      tasks,
      fleet: { subSessions: tasks, onAcknowledge },
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[data-kind="session"]')!
        .click(),
    );
    const rowText = (task: DaemonSessionSubSessionTaskStatus) =>
      container.querySelector(
        `[data-testid="composer-task-row"][data-session-id="${task.sessionId}"]`,
      )?.textContent ?? '';
    expect(rowText(interrupted)).toContain('Interrupted');
    expect(rowText(interrupted)).not.toContain('Status unknown');
    expect(rowText(tasks[4]!)).toContain('Status unknown');
    expect(rowText(tasks[4]!)).not.toContain('Interrupted');
    expect(rowText(tasks[2]!)).toContain('Input');
    expect(rowText(tasks[2]!)).not.toContain('Needs your answer');
    expect(rowText(tasks[3]!)).toContain('reconnecting to task stream');
    expect(onAcknowledge).not.toHaveBeenCalled();
    const buttons = Array.from(container.querySelectorAll('button'));
    const single = buttons.filter((b) => b.textContent === 'Acknowledge');
    expect(single).toHaveLength(3);
    act(() => single[0]!.click());
    expect(onAcknowledge).toHaveBeenCalledWith([failed]);
    act(() =>
      buttons.find((b) => b.textContent === 'Acknowledge all issues')!.click(),
    );
    expect(onAcknowledge).toHaveBeenLastCalledWith([
      failed,
      interrupted,
      tasks[4],
    ]);
  });

  it('shows compact running, waiting, and failed fleet progress chips alongside other background tasks', () => {
    const runningTasks = Array.from({ length: 5 }, (_, index) =>
      makeSubSession({ id: `r-${index}`, status: 'running' }),
    );
    const cancelledTasks = Array.from({ length: 5 }, (_, index) =>
      makeSubSession({ id: `c-${index}`, status: 'cancelled' }),
    );
    const allTen = [...runningTasks, ...cancelledTasks];

    renderChips({
      tasks: [...allTen, makeShell('s-1')],
      fleet: { subSessions: allTen },
    });

    const chips = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="composer-task-chips"] button[data-kind]',
      ),
    );
    expect(chips.map((c) => c.textContent)).toEqual([
      '5 sub-sessions (0/10)',
      'BG 1 shell',
    ]);
    expect(chips[0]!.getAttribute('data-fleet')).toBe('true');
    expect(chips[0]!.querySelector('[data-running-ring]')).not.toBeNull();
    expect(
      chips[1]!.querySelector('svg.lucide-square-terminal'),
    ).not.toBeNull();
    expect(chips[0]!.getAttribute('title')).toContain('5 running');
    expect(chips[0]!.getAttribute('title')).toContain('out of 10');

    // Failed-only fleet stays visible even when zero sessions are running.
    const failedFleet = [
      makeSubSession({ id: 'f-1', status: 'failed' }),
      makeSubSession({ id: 'd-1', status: 'completed' }),
    ];
    renderChips({
      tasks: failedFleet,
      fleet: { subSessions: failedFleet },
    });
    const failedChip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    );
    expect(failedChip?.textContent).toBe('1 sub-session failed (1/2)');
    expect(failedChip?.hasAttribute('data-failed')).toBe(true);
    expect(failedChip?.hasAttribute('data-waiting')).toBe(false);

    // Waiting outranks running and failed on the collapsed chip.
    const mixedFleet = [
      makeSubSession({ id: 'w-1', status: 'running', waitingForInput: true }),
      makeSubSession({ id: 'r-1', status: 'running' }),
      makeSubSession({ id: 'f-2', status: 'failed' }),
      makeSubSession({ id: 'd-2', status: 'completed' }),
    ];
    renderChips({
      tasks: mixedFleet,
      fleet: { subSessions: mixedFleet },
    });
    const waitingChip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    );
    expect(waitingChip?.textContent).toBe('1 sub-session waiting (1/4)');
    expect(waitingChip?.querySelector('[data-running-ring]')).toBeNull();
    expect(waitingChip?.hasAttribute('data-waiting')).toBe(true);
    expect(waitingChip?.hasAttribute('data-failed')).toBe(false);

    // Running + failed (no waiting) surfaces both counts.
    const runningFailedFleet = [
      makeSubSession({ id: 'r-1', status: 'running' }),
      makeSubSession({ id: 'f-2', status: 'failed' }),
    ];
    renderChips({
      tasks: runningFailedFleet,
      fleet: { subSessions: runningFailedFleet },
    });
    const runningFailedChip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    );
    expect(runningFailedChip?.textContent).toBe(
      '1 sub-session · 1 failed (0/2)',
    );
    expect(runningFailedChip?.hasAttribute('data-failed')).toBe(true);
  });

  it('expands a bottom fleet popover with progress bar, priority order, PR/location signals, stop, and fleet panel opener', () => {
    const waiting = makeSubSession({
      id: 'w-1',
      sessionId: 'sess-wait',
      label: 'Needs Approval',
      status: 'running',
      waitingForInput: true,
    });
    const localRunning = makeSubSession({
      id: 'r-1',
      sessionId: 'sess-local',
      label: 'Local Worker',
      status: 'running',
      workspaceCwd: '/work/other-repo',
    });
    const remoteRunning = makeSubSession({
      id: 'r-remote',
      sessionId: 'sess-remote',
      label: 'Remote Worker',
      status: 'running',
      daemonLink: 'devbox',
    });
    const completed = makeSubSession({
      id: 'c-1',
      sessionId: 'sess-done',
      label: 'Finished Worker',
      status: 'completed',
    });

    const summaries = new Map<string, DaemonSessionSummary>([
      [
        subSessionSummaryKey('sess-local', '/work/other-repo'),
        {
          sessionId: 'sess-local',
          workspaceCwd: '/work/other-repo',
          prs: [
            {
              number: 42,
              url: 'https://github.com/org/repo/pull/42',
              state: 'open',
              source: 'branch',
              failingChecksCount: 1,
            },
          ],
        },
      ],
    ]);

    const onSelectTask = vi.fn();
    const onCancelSubSession = vi.fn();
    const onOpenPanel = vi.fn();
    const fleetTasks = [completed, remoteRunning, localRunning, waiting];

    renderChips({
      tasks: fleetTasks,
      onSelectTask,
      withPortalSlot: true,
      fleet: {
        subSessions: fleetTasks,
        baseWorkspaceCwd: '/work/qwen-code',
        catalogSummaries: summaries,
        onCancelSubSession,
        onOpenPanel,
      },
    });

    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    act(() => chip.click());

    const slot = container.querySelector('[data-testid="portal-slot"]')!;
    const list = slot.querySelector<HTMLElement>(
      '[data-testid="composer-task-list"]',
    );
    expect(list).not.toBeNull();
    expect(list?.getAttribute('data-fleet')).toBe('true');

    // Initial keyboard focus lands on the first task opener, not Fleet panel.
    const firstOpen = list!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    );
    expect(document.activeElement).toBe(firstOpen);

    // Progress bar reflects completed/total.
    const progress = list!.querySelector('[role="progressbar"]');
    expect(progress?.getAttribute('aria-valuenow')).toBe('1');
    expect(progress?.getAttribute('aria-valuemax')).toBe('4');

    // Priority order: waiting -> running (input order preserved) -> completed.
    const rows = Array.from(
      list!.querySelectorAll<HTMLElement>('[data-testid="composer-task-row"]'),
    );
    expect(rows.map((r) => r.getAttribute('data-session-id'))).toEqual([
      'sess-wait',
      'sess-remote',
      'sess-local',
      'sess-done',
    ]);

    expect(
      rows.map((row) => !!row.querySelector('[data-running-ring]')),
    ).toEqual([false, true, true, false]);

    // Location badge + PR quick signal render for local cross-workspace worker.
    const localRow = rows[2]!;
    expect(localRow.textContent).toContain('other-repo');
    expect(
      localRow.querySelector('[data-testid="pr-quick-signal"]')?.textContent,
    ).toContain('#42');

    // Remote daemonLink worker has location badge and omits Stop button.
    const remoteRow = rows[1]!;
    expect(remoteRow.textContent).toContain('devbox');
    expect(
      remoteRow.querySelector('[data-testid="composer-fleet-stop"]'),
    ).toBeNull();

    // Local running row Stop button cancels without closing the popover.
    const stopButton = localRow.querySelector<HTMLButtonElement>(
      '[data-testid="composer-fleet-stop"]',
    )!;
    expect(stopButton.getAttribute('aria-label')).toBe(
      'Stop Local Worker · other-repo · r-1',
    );
    act(() => stopButton.click());
    expect(onCancelSubSession).toHaveBeenCalledWith(localRunning);
    expect(
      slot.querySelector('[data-testid="composer-task-list"]'),
    ).not.toBeNull();

    // Fleet panel button closes popover and opens panel.
    const panelButton = list!.querySelector<HTMLButtonElement>(
      '[data-testid="composer-fleet-open-panel"]',
    )!;
    act(() => panelButton.click());
    expect(onOpenPanel).toHaveBeenCalledTimes(1);
    expect(slot.querySelector('[data-testid="composer-task-list"]')).toBeNull();

    // Reopen and click a row to open that sub-session.
    act(() => chip.click());
    const openButtons = slot.querySelectorAll<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    );
    act(() => openButtons[0]!.click());
    expect(onSelectTask).toHaveBeenCalledWith(waiting);
    expect(slot.querySelector('[data-testid="composer-task-list"]')).toBeNull();
  });

  it('routes fleet row activation through onOpenSubSession when provided', () => {
    const a = makeSubSession({ id: 'a', sessionId: 'sess-a' });
    const b = makeSubSession({ id: 'b', sessionId: 'sess-b' });
    const onSelectTask = vi.fn();
    const onOpenSubSession = vi.fn();
    renderChips({
      tasks: [a, b],
      onSelectTask,
      withPortalSlot: true,
      fleet: {
        subSessions: [a, b],
        onOpenSubSession,
      },
    });

    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    act(() => chip.click());
    const slot = container.querySelector('[data-testid="portal-slot"]')!;
    const openButtons = slot.querySelectorAll<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    );
    act(() => openButtons[1]!.click());

    expect(onOpenSubSession).toHaveBeenCalledWith(b);
    expect(onSelectTask).not.toHaveBeenCalled();
    expect(slot.querySelector('[data-testid="composer-task-list"]')).toBeNull();
  });

  it('counts waiting remote runs in the fleet chip label', () => {
    const local = makeSubSession({ id: 'local', sessionId: 'sess-local' });
    const done = makeSubSession({
      id: 'done',
      sessionId: 'sess-done',
      status: 'completed',
      endTime: 5,
    });
    const remoteRun: SessionAgentRunFrame = {
      type: 'run',
      sessionId: 'parent-1',
      runId: 'remote-wait',
      author: { agentId: 'reviewer', name: 'Reviewer' },
      executionMode: 'managed-host',
      status: 'awaiting_approval',
      activityAt: 100,
    };
    renderChips({
      tasks: [local, ...getRemoteRunChipTasks([remoteRun])],
      fleet: {
        subSessions: [local, done],
      },
    });

    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    expect(chip.textContent).toBe('1 sub-session (1/2) · 1 run waiting');
    expect(chip.getAttribute('title')).toContain('1 run waiting');
    act(() => chip.click());
    const slot = container.querySelector('[data-testid="composer-task-list"]')!;
    expect(slot.textContent).toContain('1 run waiting');
    expect(
      slot.querySelector('[role="progressbar"]')?.getAttribute('aria-label'),
    ).toContain('1 run waiting');
  });

  it('keeps the sub-session failure count and failed styling when a remote run is waiting', () => {
    const failed = makeSubSession({
      id: 'failed',
      sessionId: 'sess-failed',
      status: 'failed',
    });
    const done = makeSubSession({
      id: 'done',
      sessionId: 'sess-done',
      status: 'completed',
    });
    const remoteRun: SessionAgentRunFrame = {
      type: 'run',
      sessionId: 'parent-1',
      runId: 'remote-wait',
      author: { agentId: 'reviewer', name: 'Reviewer' },
      executionMode: 'managed-host',
      status: 'awaiting_approval',
      activityAt: 100,
    };
    renderChips({
      tasks: [failed, ...getRemoteRunChipTasks([remoteRun])],
      fleet: { subSessions: [failed, done] },
    });

    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    expect(chip.textContent).toBe('1 sub-session failed (1/2) · 1 run waiting');
    expect(chip.hasAttribute('data-failed')).toBe(true);
    expect(chip.hasAttribute('data-waiting')).toBe(false);
  });

  it('opens the fleet popover with only one chip-eligible session task', () => {
    const running = makeSubSession({ id: 'run', status: 'running' });
    const done = makeSubSession({
      id: 'done',
      status: 'completed',
      endTime: 5,
    });
    renderChips({
      tasks: [running, done],
      fleet: { subSessions: [running, done] },
    });

    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    expect(chip.textContent).toBe('1 sub-session (1/2)');
    act(() => chip.click());

    const list = container.querySelector<HTMLElement>(
      '[data-testid="composer-task-list"]',
    );
    expect(list).not.toBeNull();
    expect(
      list!.querySelectorAll('[data-testid="composer-task-row"]'),
    ).toHaveLength(2);
  });

  it('resets popover state on session switch, supports zh-CN, and keeps coexisting remote-run rows', () => {
    const a = makeSubSession({
      id: 'a',
      sessionId: 'sess-a',
      status: 'running',
    });
    const b = makeSubSession({
      id: 'b',
      sessionId: 'sess-b',
      status: 'completed',
    });
    const remoteRun: SessionAgentRunFrame = {
      type: 'run',
      sessionId: 'parent-1',
      runId: 'remote-1',
      author: { agentId: 'reviewer', name: 'Reviewer' },
      executionMode: 'managed-host',
      status: 'running',
      activityAt: 100,
    };

    const onCancel = vi.fn();
    renderChips({
      language: 'zh-CN',
      sessionKey: 'parent-1',
      tasks: [a, b, ...getRemoteRunChipTasks([remoteRun])],
      fleet: {
        subSessions: [a, b],
        cancellingSubSessionIds: new Set(['sess-a']),
        onCancelSubSession: onCancel,
        onOpenPanel: vi.fn(),
      },
    });

    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    expect(chip.textContent).toBe('1 个子会话 (1/2)');
    act(() => chip.click());

    const list = container.querySelector('[data-testid="composer-task-list"]')!;
    expect(list.textContent).toContain('子任务集群 (1/2)');
    expect(list.textContent).toContain('集群面板');
    expect(list.textContent).toContain('Reviewer');
    const stopBtn = list.querySelector<HTMLButtonElement>(
      '[data-testid="composer-fleet-stop"]',
    )!;
    expect(stopBtn.getAttribute('aria-disabled')).toBe('true');
    expect(stopBtn.textContent).toContain('停止中…');
    act(() => stopBtn.click());
    expect(onCancel).not.toHaveBeenCalled();

    // Switching sessions collapses the open popover.
    renderChips({
      language: 'zh-CN',
      sessionKey: 'parent-2',
      tasks: [a, b],
      fleet: {
        subSessions: [a, b],
      },
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  it('clears failed fleet chip after recovery and shows Running when manually resumed via live summary', () => {
    const t0 = Date.parse('2027-01-02T02:26:06.000Z');
    const done2 = makeSubSession({
      id: 's2',
      status: 'completed',
      endTime: t0,
    });
    const recovered = [
      makeSubSession({
        id: 's1:1',
        sessionId: 's1',
        status: 'failed',
        endTime: t0,
      }),
      makeSubSession({
        id: 's1:2',
        sessionId: 's1',
        status: 'completed',
        endTime: t0 + 1000,
      }),
      done2,
    ];
    renderChips({ tasks: recovered, fleet: { subSessions: recovered } });
    expect(
      container.querySelector('[data-testid="composer-task-chips"]'),
    ).toBeNull();

    const resumed = [
      makeSubSession({
        id: 's1-fail',
        sessionId: 's1',
        label: 'Resumed Worker',
        status: 'failed',
        endTime: t0,
      }),
      done2,
    ];
    const summaries = new Map<string, DaemonSessionSummary>([
      [
        subSessionSummaryKey('s1', '/work/qwen-code'),
        {
          sessionId: 's1',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: true,
          hasTurnError: false,
        },
      ],
    ]);
    renderChips({
      tasks: resumed,
      fleet: { subSessions: resumed, catalogSummaries: summaries },
    });
    const chip = container.querySelector<HTMLButtonElement>(
      'button[data-kind="session"]',
    )!;
    expect(chip.textContent).toBe('1 sub-session (1/2)');
    expect(chip.hasAttribute('data-failed')).toBe(false);
    act(() => chip.click());
    const list = container.querySelector('[data-testid="composer-task-list"]')!;
    expect(list.textContent).toContain('Resumed Worker');
    expect(list.textContent).toContain('Running');
    expect(list.textContent).not.toContain('Failed');
  });
});
