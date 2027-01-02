// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionMonitorTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
  DaemonSessionWorkflowTasksStatus,
  DaemonSessionWorkflowTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';
import coreStyles from '../../tasks-core/tasks-core.module.css';

type DaemonSessionTasksStatus = DaemonSessionWorkflowTasksStatus;

// Mock the daemon SDK hook so the unit test doesn't pull the whole connection
// graph. Hoisted so tests can assert on / reprogram the mocks across renders.
const {
  getTasksMock,
  getWorkflowTasksMock,
  cancelTaskMock,
  controlWorkflowTaskMock,
} = vi.hoisted(() => ({
  getTasksMock: vi.fn(),
  getWorkflowTasksMock: vi.fn(),
  cancelTaskMock: vi.fn(),
  controlWorkflowTaskMock: vi.fn(),
}));
const retryVideoDownload = vi.fn();
let retryHistorical: boolean | undefined = true;
const connectionState = {
  status: 'connected',
  sessionId: 'session-1',
  commandsSessionId: 'session-1',
  workflowsEnabled: true,
  captureRun: true,
};
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => ({
    retryVideoDownload,
    getTasks: getTasksMock,
    getWorkflowTasks: getWorkflowTasksMock,
    cancelTask: cancelTaskMock,
    controlWorkflowTask: controlWorkflowTaskMock,
  }),
  useConnection: () => ({
    status: connectionState.status,
    sessionId: connectionState.sessionId,
    supportedCommands: {
      sessionId: connectionState.commandsSessionId,
      workflowsEnabled: connectionState.workflowsEnabled,
      workflowToolFeatures: {
        retryHistorical,
        captureRun: connectionState.captureRun,
      },
    },
  }),
}));

const { TasksStatusMessage } = await import('./TasksStatusMessage');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  retryVideoDownload.mockReset();
  getTasksMock.mockReset();
  getWorkflowTasksMock.mockReset();
  cancelTaskMock.mockReset();
  controlWorkflowTaskMock.mockReset();
  retryHistorical = true;
  Object.assign(connectionState, {
    status: 'connected',
    sessionId: 'session-1',
    commandsSessionId: 'session-1',
    workflowsEnabled: true,
    captureRun: true,
  });
  vi.useRealTimers();
});

function agentTask(
  id: string,
  overrides: Partial<DaemonSessionAgentTaskStatus> = {},
): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id,
    label: `label-${id}`,
    description: `desc-${id}`,
    status: 'running',
    startTime: 1_000,
    runtimeMs: 5_000,
    isBackgrounded: true,
    subagentType: 'general-purpose',
    ...overrides,
  };
}

function monitorTask(
  overrides: Partial<DaemonSessionMonitorTaskStatus> = {},
): DaemonSessionMonitorTaskStatus {
  return {
    kind: 'monitor',
    id: 'monitor-1',
    label: 'monitor-label',
    description: 'watch server log',
    status: 'running',
    startTime: 1_000,
    runtimeMs: 5_000,
    command: 'tail -f server.log',
    eventCount: 3,
    lastEventTime: 5_000,
    droppedLines: 0,
    ...overrides,
  };
}

function workflowTask(
  overrides: Partial<DaemonSessionWorkflowTaskStatus> = {},
): DaemonSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id: 'workflow-1',
    workflowName: 'review-and-fix',
    label: 'review-and-fix',
    description: 'Review and fix',
    status: 'running',
    startTime: 1_000,
    runtimeMs: 5_000,
    isBackgrounded: true,
    currentPhase: 'Review',
    phaseVisits: [
      {
        id: 'phase-1',
        index: 0,
        title: 'Review',
        startedAt: 1_000,
      },
    ],
    dispatches: [
      {
        id: 'dispatch-1',
        phaseVisitId: 'phase-1',
        label: 'Correctness',
        prompt: 'Review behavior regressions',
        status: 'running',
        dependsOn: [],
        queuedAt: 1_010,
        startedAt: 1_020,
      },
    ],
    agentsDispatched: 1,
    agentsCompleted: 0,
    tokensSpent: 120,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    pendingApprovals: [],
    ...overrides,
  };
}

async function confirmRecovery(trigger: HTMLButtonElement) {
  const before = controlWorkflowTaskMock.mock.calls.length;
  await act(async () => trigger.click());
  expect(controlWorkflowTaskMock).toHaveBeenCalledTimes(before);
  const confirm = document.querySelector<HTMLButtonElement>(
    '[data-slot="alert-dialog-action"]',
  )!;
  await act(async () => {
    confirm.click();
    confirm.click();
  });
  expect(controlWorkflowTaskMock).toHaveBeenCalledTimes(before + 1);
}

function renderPanel(
  tasks: DaemonSessionTaskWithWorkflowStatus[],
  options: {
    embedded?: boolean;
    keyboardShortcuts?: boolean;
    syncSnapshot?: boolean;
    includeWorkflows?: boolean;
    taskView?: 'all' | 'workflow-active' | 'workflow-history';
    videoTasks?: DaemonSessionWorkflowTasksStatus['videoTasks'];
    sessionId?: string;
    onTasksChange?: (snapshot: DaemonSessionWorkflowTasksStatus) => void;
    onWorkflowRunStarted?: () => void;
    planTodos?: readonly TodoItem[];
    agentTools?: readonly ACPToolCall[];
    onOpenSubagent?: (tool: ACPToolCall) => void;
    onOpenMonitor?: (task: DaemonSessionMonitorTaskStatus) => void;
    renderMode?: TranscriptRenderMode;
    language?: WebShellLanguage;
  } = {},
): HTMLElement {
  const snapshot: DaemonSessionWorkflowTasksStatus = {
    v: 1,
    videoTasks: options.videoTasks,
    sessionId: options.sessionId ?? 'session-1',
    now: 10_000,
    tasks,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language={options.language ?? 'en'}>
        <TranscriptRenderModeProvider
          value={options.renderMode ?? 'interactive'}
        >
          <TasksStatusMessage
            message={{ snapshot }}
            embedded={options.embedded}
            keyboardShortcuts={options.keyboardShortcuts}
            syncSnapshot={options.syncSnapshot}
            includeWorkflows={options.includeWorkflows}
            taskView={options.taskView}
            manageActiveEvent={false}
            planTodos={options.planTodos}
            agentTools={options.agentTools}
            onOpenSubagent={options.onOpenSubagent}
            onOpenMonitor={options.onOpenMonitor}
            onTasksChange={options.onTasksChange}
            onWorkflowRunStarted={options.onWorkflowRunStarted}
          />
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  });
  return container;
}

it('retries only the owned video download with no regular tasks', async () => {
  retryVideoDownload.mockResolvedValue({ retried: true });
  const task = {
    sessionId: 'session-1',
    taskId: 'vid_1',
    toolCallId: 't1',
    operation: 'text',
    phase: 'download_failed' as const,
    createdAt: 1,
    outputs: [],
    active: false,
    canRetry: true,
  };
  const panel = renderPanel([], {
    videoTasks: [
      {
        ...task,
        phase: 'partial',
        outputs: [
          {
            role: 'video',
            state: 'registered',
            workspacePath: 'generated-videos/exact.mp4',
          },
          { role: 'lastFrame', state: 'download_failed' },
        ],
      },
      { ...task, sessionId: 'other', taskId: 'foreign' },
    ],
  });
  const buttons = Array.from(panel.querySelectorAll('button')).filter(
    (button) => button.textContent === 'Retry download',
  );
  expect(panel.textContent).toContain('Partial');
  expect(panel.textContent).toContain('generated-videos/exact.mp4');
  expect(buttons).toHaveLength(1);
  await act(async () => buttons[0]!.click());
  expect(retryVideoDownload).toHaveBeenCalledWith('session-1', 'vid_1');
  const translated = renderPanel([], {
    language: 'zh-CN',
    renderMode: 'document',
    videoTasks: [
      { ...task, outputs: [{ role: 'lastFrame', state: 'unavailable' }] },
    ],
  });
  expect(translated.textContent).toContain('下载失败');
  expect(translated.textContent).toContain('尾帧 · 不可用');
  expect(translated.textContent).not.toContain('重试下载');
  expect(cancelTaskMock).not.toHaveBeenCalled();
});

it('keeps polling workflow tasks when an enabled panel opens empty', async () => {
  vi.useFakeTimers();
  getWorkflowTasksMock.mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    now: 13_000,
    tasks: [workflowTask()],
  });
  renderPanel([], { includeWorkflows: true });

  await act(async () => vi.advanceTimersByTimeAsync(3_000));

  expect(getWorkflowTasksMock).toHaveBeenCalledOnce();
  expect(getTasksMock).not.toHaveBeenCalled();
});

describe('shell task command direction', () => {
  it.each(['interactive', 'document'] as const)(
    'isolates only the command in %s rows and detail headings',
    (renderMode) => {
      const command = 'مجلد/run.sh --name "ملف عربي"';
      const container = renderPanel(
        [
          {
            kind: 'shell',
            id: 'shell-rtl',
            label: command,
            description: command,
            status: 'running',
            startTime: 1000,
            runtimeMs: 500,
            command,
            cwd: '/tmp',
          },
          agentTask('orphan', {
            parentAgentId: 'gone',
            parentName: 'المحرر',
            depth: 2,
          }),
        ],
        { language: 'ar', renderMode },
      );
      const name = Array.from(
        container.querySelectorAll('[class*="nameCell"]'),
      ).find((node) => node.textContent?.includes(command));
      expect(name?.querySelector('bdi[dir="ltr"]')?.textContent).toBe(command);
      expect(name?.hasAttribute('dir')).toBe(false);
      expect(
        container.querySelector('[class*="orphanNote"]')?.closest('bdi'),
      ).toBeNull();
      if (renderMode === 'interactive') {
        const row = name?.closest('[role="button"]') as HTMLElement;
        expect(row.textContent).toContain(command);
        act(() => row.click());
      }
      if (renderMode === 'interactive') {
        const title = Array.from(
          container.querySelectorAll('[class*="title"]'),
        ).find((node) => node.querySelector('bdi')?.textContent === command);
        expect(title?.querySelector('bdi')?.getAttribute('dir')).toBe('ltr');
        expect(title?.hasAttribute('dir')).toBe(false);
        expect(title?.textContent).toContain(' › ' + command);
      }
      expect(container.textContent).not.toContain('[object Object]');
    },
  );
});

describe('TasksStatusMessage monitor details', () => {
  it('pins explicit machine details but not localized agent type in Arabic documents', () => {
    const container = renderPanel(
      [
        agentTask('agent-rtl', { outputFile: '/tmp/نتيجة/output.json' }),
        monitorTask({ command: 'tail -f /tmp/سجل/server.log' }),
      ],
      { renderMode: 'document', language: 'ar' },
    );
    const values = Array.from(
      container.querySelectorAll('[class*="detailContent"]'),
    );
    for (const text of [
      '/tmp/نتيجة/output.json',
      'tail -f /tmp/سجل/server.log',
    ]) {
      expect(
        values.find((value) => value.textContent === text)?.getAttribute('dir'),
      ).toBe('ltr');
    }
    expect(
      values.some((value) => value.textContent && !value.hasAttribute('dir')),
    ).toBe(true);
  });

  it('renders a complete inert snapshot without polling in document mode', () => {
    vi.useFakeTimers();
    const tasks = Array.from({ length: 10 }, (_, index) =>
      agentTask(`task-${index}`, {
        prompt:
          index === 9
            ? Array.from(
                { length: 6 },
                (_value, line) => `prompt-line-${line}`,
              ).join('\n')
            : undefined,
        recentActivities:
          index === 9
            ? Array.from({ length: 8 }, (_value, activity) => ({
                name: 'read_file',
                description: `activity-${activity}.ts`,
                at: activity,
              }))
            : undefined,
      }),
    );
    const container = renderPanel(tasks, { renderMode: 'document' });

    act(() => vi.advanceTimersByTime(6_000));

    expect(getTasksMock).not.toHaveBeenCalled();
    expect(cancelTaskMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain('label-task-0');
    expect(container.textContent).toContain('label-task-9');
    expect(container.textContent).toContain('activity-0.ts');
    expect(container.textContent).toContain('activity-7.ts');
    expect(container.textContent).toContain('prompt-line-0');
    expect(container.textContent).toContain('prompt-line-5');
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });

  it('opens an embedded monitor in the right-panel callback', () => {
    const onOpenMonitor = vi.fn();
    const task = monitorTask();
    const container = renderPanel([task], {
      embedded: true,
      onOpenMonitor,
    });
    const label = Array.from(container.querySelectorAll('span')).find(
      (node) => node.textContent === '[monitor] watch server log',
    );
    expect(label?.parentElement).not.toBeNull();

    act(() => {
      label?.parentElement?.click();
    });

    expect(onOpenMonitor).toHaveBeenCalledOnce();
    expect(onOpenMonitor).toHaveBeenCalledWith(task);
    expect(container.textContent).not.toContain('tail -f server.log');
  });

  it('labels an MCP event subscription by its source', () => {
    const container = renderPanel(
      [
        monitorTask({
          description: 'new issues',
          source: { type: 'mcp_events', server: 'tracker', event: 'created' },
        }),
      ],
      { embedded: false },
    );
    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) =>
      candidate.textContent?.includes('[mcp events] new issues'),
    );
    expect(row).toBeDefined();

    act(() => row!.click());

    expect(container.textContent).toContain('MCP events › new issues');
    expect(container.textContent).not.toContain('Monitor ›');
  });

  it('keeps the existing inline detail when no panel callback is provided', () => {
    const container = renderPanel([monitorTask()], { embedded: true });
    const label = Array.from(container.querySelectorAll('span')).find(
      (node) => node.textContent === '[monitor] watch server log',
    );

    act(() => {
      label?.parentElement?.click();
    });

    expect(container.textContent).toContain('tail -f server.log');
  });
});

describe('TasksStatusMessage workflow details', () => {
  it('makes embedded workflow rows keyboard-accessible', () => {
    const container = renderPanel([workflowTask()], {
      embedded: true,
      keyboardShortcuts: false,
      taskView: 'workflow-active',
    });
    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('review-and-fix'));

    expect(row).toBeDefined();
    expect(row?.tabIndex).toBe(0);
    expect(row?.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      row?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(row?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Review behavior regressions');
    expect(container.textContent).not.toContain('Runtime 5s');
    expect(container.textContent?.match(/120 tokens/gi)).toHaveLength(1);
  });

  it('switches expanded embedded rows with one focus-and-click gesture', () => {
    const taskA = workflowTask({ id: 'workflow-a', label: 'run-a' });
    const taskB = workflowTask({
      id: 'workflow-b',
      label: 'run-b',
      dispatches: [
        {
          ...workflowTask().dispatches[0]!,
          id: 'dispatch-b',
          prompt: 'prompt-for-b',
        },
      ],
    });
    const container = renderPanel([taskA, taskB], {
      embedded: true,
      keyboardShortcuts: false,
      taskView: 'workflow-active',
    });
    const findRow = (label: string) =>
      Array.from(
        container.querySelectorAll<HTMLElement>('[role="button"]'),
      ).find((candidate) => candidate.textContent?.includes(label));

    act(() => {
      findRow('run-a')?.focus();
      findRow('run-a')?.click();
    });
    expect(container.textContent).toContain('Review behavior regressions');

    act(() => findRow('run-b')?.focus());
    act(() => findRow('run-b')?.click());

    expect(findRow('run-b')?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('prompt-for-b');
  });

  it('closes filtered detail instead of selecting a different workflow', () => {
    const taskA = workflowTask({
      id: 'workflow-a',
      label: 'run-a',
      startTime: 2_000,
      dispatches: [
        {
          ...workflowTask().dispatches[0]!,
          id: 'dispatch-a',
          prompt: 'prompt-for-a',
        },
      ],
    });
    const taskB = workflowTask({
      id: 'workflow-b',
      label: 'run-b',
      startTime: 1_000,
      dispatches: [
        {
          ...workflowTask().dispatches[0]!,
          id: 'dispatch-b',
          prompt: 'prompt-for-b',
        },
      ],
    });
    const container = renderPanel([taskA, taskB], {
      embedded: true,
      keyboardShortcuts: false,
      syncSnapshot: true,
      taskView: 'workflow-active',
    });
    const rowA = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('run-a'));
    act(() => rowA?.click());
    expect(container.textContent).toContain('prompt-for-a');

    const nextSnapshot: DaemonSessionTasksStatus = {
      v: 1,
      sessionId: 'session-1',
      now: 11_000,
      tasks: [{ ...taskA, status: 'completed', endTime: 11_000 }, taskB],
    };
    const root = mounted.at(-1)!.root;
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value="interactive">
            <TasksStatusMessage
              message={{ snapshot: nextSnapshot }}
              embedded
              keyboardShortcuts={false}
              manageActiveEvent={false}
              syncSnapshot
              taskView="workflow-active"
            />
          </TranscriptRenderModeProvider>
        </I18nProvider>,
      );
    });

    const rowB = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('run-b'));
    expect(rowB?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('prompt-for-a');
    expect(container.textContent).not.toContain('prompt-for-b');
  });

  it('ignores a stale polling response from the previous session', async () => {
    vi.useFakeTimers();
    const onTasksChange = vi.fn();
    let resolveSessionA!: (snapshot: DaemonSessionTasksStatus) => void;
    const pendingSessionA = new Promise<DaemonSessionTasksStatus>((resolve) => {
      resolveSessionA = resolve;
    });
    getWorkflowTasksMock.mockReturnValueOnce(pendingSessionA);
    const sessionATask = workflowTask({ id: 'workflow-a', label: 'run-a' });
    const sessionBTask = workflowTask({ id: 'workflow-b', label: 'run-b' });
    const container = renderPanel([sessionATask], {
      embedded: true,
      keyboardShortcuts: false,
      syncSnapshot: true,
      taskView: 'workflow-active',
      sessionId: 'session-a',
      onTasksChange,
    });
    await act(async () => vi.advanceTimersByTime(3_000));
    expect(getWorkflowTasksMock).toHaveBeenCalledOnce();
    expect(getTasksMock).not.toHaveBeenCalled();

    const sessionBSnapshot: DaemonSessionTasksStatus = {
      v: 1,
      sessionId: 'session-b',
      now: 11_000,
      tasks: [sessionBTask],
    };
    const root = mounted.at(-1)!.root;
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value="interactive">
            <TasksStatusMessage
              message={{ snapshot: sessionBSnapshot }}
              embedded
              keyboardShortcuts={false}
              manageActiveEvent={false}
              syncSnapshot
              taskView="workflow-active"
              onTasksChange={onTasksChange}
            />
          </TranscriptRenderModeProvider>
        </I18nProvider>,
      );
    });

    await act(async () => {
      resolveSessionA({
        v: 1,
        sessionId: 'session-a',
        now: 12_000,
        tasks: [sessionATask],
      });
      await pendingSessionA;
    });

    expect(container.textContent).toContain('run-b');
    expect(container.textContent).not.toContain('run-a');
    expect(onTasksChange).not.toHaveBeenCalled();

    // Dropping the stale response is only half of it. The polling effect
    // deliberately keeps sessionId out of its deps and re-reads the ref per
    // tick, so a refactor that "fixes" staleness by tearing the interval
    // down on a session switch — without re-arming it — leaves the mounted
    // panel never refreshing again: running workflows render as running
    // forever and onTasksChange never fires for the new session.
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-b',
      now: 13_000,
      tasks: [sessionBTask],
    });
    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });

    expect(getWorkflowTasksMock).toHaveBeenCalledTimes(2);
    expect(onTasksChange).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-b' }),
    );
  });

  it('cancels the row the user focused, not the one selection started on', async () => {
    // Rows became focusable in this PR while `x` still routes to the
    // SELECTED task, so without syncing selection on focus the two cursors
    // diverge: Tab to task B, press x, and task A — which the user never
    // pointed at — is the one that stops.
    const taskA = workflowTask({ id: 'workflow-a', label: 'run-a' });
    const taskB = workflowTask({ id: 'workflow-b', label: 'run-b' });
    cancelTaskMock.mockResolvedValue({ cancelled: true });
    const container = renderPanel([taskA, taskB], {
      embedded: true,
      keyboardShortcuts: true,
      taskView: 'workflow-active',
    });
    const findRow = (label: string) =>
      Array.from(
        container.querySelectorAll<HTMLElement>('[role="button"]'),
      ).find((candidate) => candidate.textContent?.includes(label));

    // The global keydown listener attaches after a 50 ms guard delay.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    act(() => findRow('run-b')?.focus());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' }));
    });

    expect(cancelTaskMock).toHaveBeenCalledWith(
      'workflow-b',
      'workflow',
      undefined,
      'session-1',
    );
  });

  it('opens the live graph and stops the workflow through the task API', async () => {
    const task = workflowTask();
    cancelTaskMock.mockResolvedValue({ cancelled: true });
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 10_100,
      tasks: [{ ...task, status: 'cancelled' }],
    });
    const container = renderPanel([task]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;

    act(() => row?.click());

    expect(container.textContent).toContain('Review behavior regressions');
    const stop = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Stop');
    expect(stop).toBeDefined();

    await act(async () => stop!.click());

    expect(cancelTaskMock).toHaveBeenCalledWith(
      'workflow-1',
      'workflow',
      undefined,
      'session-1',
    );
  });

  it('pauses and resumes a background workflow through the task API', async () => {
    const task = workflowTask();
    controlWorkflowTaskMock.mockResolvedValue({
      changed: true,
      status: 'pausing',
    });
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 10_100,
      tasks: [{ ...task, status: 'pausing' }],
    });
    const container = renderPanel([task]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;

    act(() => row?.click());
    const pause = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Pause');

    await act(async () => pause!.click());

    expect(controlWorkflowTaskMock).toHaveBeenCalledWith(
      'workflow-1',
      'pause',
      'session-1',
    );
    // A second action must still be accepted. `busy` is released only by
    // the session-guarded finally; stuck true, every handler returns early
    // on `if (busy) return` and every control renders disabled until
    // remount — and no other test touches that, so the regression ships
    // green. Asserted through a different control because Pause itself is
    // status-disabled once the run reports 'pausing'.
    cancelTaskMock.mockResolvedValue({ cancelled: true });
    const stop = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Stop');
    expect(stop).toBeDefined();
    expect(stop!.disabled).toBe(false);
    await act(async () => stop!.click());
    expect(cancelTaskMock).toHaveBeenCalledWith(
      'workflow-1',
      'workflow',
      undefined,
      'session-1',
    );

    controlWorkflowTaskMock.mockResolvedValue({
      changed: true,
      status: 'running',
    });
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 10_200,
      tasks: [{ ...task, status: 'running' }],
    });
    const pausedContainer = renderPanel([workflowTask({ status: 'paused' })]);
    const pausedRow = Array.from(pausedContainer.querySelectorAll('span')).find(
      (node) => node.textContent?.includes('review-and-fix'),
    )?.parentElement;
    act(() => pausedRow?.click());
    const resume = Array.from(
      pausedContainer.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Resume');

    await confirmRecovery(resume!);

    expect(controlWorkflowTaskMock).toHaveBeenLastCalledWith(
      'workflow-1',
      'resume',
      'session-1',
    );
  });

  it('ignores a workflow action that settles after switching sessions', async () => {
    let resolveControl!: (value: {
      changed: boolean;
      status: 'pausing';
    }) => void;
    controlWorkflowTaskMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveControl = resolve;
      }),
    );
    const sessionATask = workflowTask({ id: 'workflow-a', label: 'run-a' });
    const sessionBTask = workflowTask({ id: 'workflow-b', label: 'run-b' });
    Object.assign(connectionState, {
      sessionId: 'session-a',
      commandsSessionId: 'session-a',
    });
    const container = renderPanel([sessionATask], {
      embedded: true,
      keyboardShortcuts: false,
      syncSnapshot: true,
      taskView: 'workflow-active',
      sessionId: 'session-a',
    });
    const rowA = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('run-a'));
    act(() => rowA?.click());
    const pause = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Pause');
    act(() => pause?.click());

    const sessionBSnapshot: DaemonSessionTasksStatus = {
      v: 1,
      sessionId: 'session-b',
      now: 11_000,
      tasks: [sessionBTask],
    };
    Object.assign(connectionState, {
      sessionId: 'session-b',
      commandsSessionId: 'session-b',
    });
    const root = mounted.at(-1)!.root;
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value="interactive">
            <TasksStatusMessage
              message={{ snapshot: sessionBSnapshot }}
              embedded
              keyboardShortcuts={false}
              manageActiveEvent={false}
              syncSnapshot
              taskView="workflow-active"
            />
          </TranscriptRenderModeProvider>
        </I18nProvider>,
      );
    });

    await act(async () => {
      resolveControl({ changed: true, status: 'pausing' });
      await Promise.resolve();
    });

    expect(container.textContent).toContain('run-b');
    expect(container.textContent).not.toContain('run-a');
    expect(getTasksMock).not.toHaveBeenCalled();
    expect(getWorkflowTasksMock).not.toHaveBeenCalled();

    // The stale action's finally skips releasing `busy` (its session guard
    // no longer matches), so the [snapshot.sessionId] reset effect is the
    // only thing that frees the new session's panel. Without it every
    // control here renders disabled and every handler no-ops until unmount.
    const rowB = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('run-b'));
    expect(rowB).toBeDefined();
    act(() => rowB!.click());
    const pauseB = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Pause');
    expect(pauseB).toBeDefined();
    expect(pauseB!.disabled).toBe(false);

    controlWorkflowTaskMock.mockResolvedValue({
      changed: true,
      status: 'pausing',
    });
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-b',
      now: 12_000,
      tasks: [sessionBTask],
    });
    await act(async () => pauseB!.click());

    expect(controlWorkflowTaskMock).toHaveBeenLastCalledWith(
      'workflow-b',
      'pause',
      'session-b',
    );
  });

  it('allows capture when only the UUID owner casing differs', () => {
    const sessionId = 'a5aa07cb-19b0-4d66-aa05-3153ce68066b';
    Object.assign(connectionState, { sessionId, commandsSessionId: sessionId });
    const task = workflowTask({
      id: 'wf_abc',
      status: 'completed',
      parentSessionId: sessionId.toUpperCase(),
      workflowName: undefined,
      captureAvailable: true,
    });
    const container = renderPanel([task], { embedded: true, sessionId });
    act(() => container.querySelector<HTMLElement>('[aria-expanded]')!.click());
    expect(container.textContent).toContain('Save as workflow');
  });

  it.each([
    [{}, true],
    [{ workflowName: 'named' }, false],
    [{ parentSessionId: 'other' }, false],
    [{ captureAvailable: undefined }, false],
    [{ status: 'failed' }, false],
  ] as const)('gates capture in expanded detail %j', (patch, visible) => {
    const task = workflowTask({
      id: 'wf_abc',
      status: 'completed',
      parentSessionId: 'session-1',
      workflowName: undefined,
      captureAvailable: true,
      ...patch,
    });
    const container = renderPanel([task], { embedded: true });
    expect(container.textContent).not.toContain('Save as workflow');
    act(() => container.querySelector<HTMLElement>('[aria-expanded]')!.click());
    expect(container.textContent?.includes('Save as workflow')).toBe(visible);
  });

  it.each([
    [{}, true],
    [{ status: 'disconnected' }, false],
    [{ sessionId: 'other' }, false],
    [{ commandsSessionId: 'other' }, false],
    [{ workflowsEnabled: false }, false],
    [{ captureRun: false }, false],
  ] as const)('gates capture on the connection state %j', (patch, visible) => {
    Object.assign(connectionState, patch);
    const task = workflowTask({
      id: 'wf_abc',
      status: 'completed',
      parentSessionId: 'session-1',
      workflowName: undefined,
      captureAvailable: true,
    });
    const container = renderPanel([task], { embedded: true });
    expect(container.textContent).not.toContain('Save as workflow');
    act(() => container.querySelector<HTMLElement>('[aria-expanded]')!.click());
    expect(container.textContent?.includes('Save as workflow')).toBe(visible);
  });

  it.each([
    ['failed', 'Retry failed path', 'same run ID'],
    ['completed', 'Rerun all', 'No previous results'],
    ['paused', 'Resume', 'paused run online'],
  ] as const)(
    'previews %s recovery without dispatch or private data',
    async (status, label, explanation) => {
      const task = workflowTask({
        status,
        isHistorical: status !== 'paused',
        agentsCompleted: 732,
      });
      const container = renderPanel([task], { embedded: true });
      act(() =>
        container.querySelector<HTMLElement>('[aria-expanded]')!.click(),
      );
      const trigger = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent === label,
      )!;
      await act(async () => trigger.click());
      const dialog = document.querySelector('[role="alertdialog"]')!;
      expect(dialog.textContent).toContain(explanation);
      expect(dialog.textContent).toContain(task.id);
      expect(dialog.textContent).not.toContain('Review behavior regressions');
      expect(dialog.textContent).not.toContain('732');
      if (status === 'failed') {
        expect(dialog.textContent).toContain('all later calls');
        expect(dialog.textContent).toContain('unknown');
      }
      if (status !== 'paused') {
        expect(dialog.textContent).toContain(
          'one-time limits and default model',
        );
        expect(dialog.textContent).toContain('external requests may repeat');
      } else {
        expect(dialog.textContent).not.toContain('one-time limits');
      }
      await act(async () =>
        dialog
          .querySelector<HTMLButtonElement>(
            '[data-slot="alert-dialog-cancel"]',
          )!
          .click(),
      );
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(controlWorkflowTaskMock).not.toHaveBeenCalled();
    },
  );

  it('hides Resume on historical paused tasks and hides recovery actions on stale sessions', () => {
    const historicalPaused = renderPanel(
      [workflowTask({ status: 'paused', isHistorical: true })],
      { embedded: true },
    );
    act(() =>
      historicalPaused.querySelector<HTMLElement>('[aria-expanded]')!.click(),
    );
    expect(
      Array.from(historicalPaused.querySelectorAll('button')).map(
        (b) => b.textContent,
      ),
    ).not.toContain('Resume');

    Object.assign(connectionState, {
      sessionId: 'session-2',
      commandsSessionId: 'session-2',
    });
    for (const [status, isHistorical, label] of [
      ['paused', false, 'Resume'],
      ['failed', true, 'Retry failed path'],
      ['completed', true, 'Rerun all'],
    ] as const) {
      const container = renderPanel([workflowTask({ status, isHistorical })], {
        embedded: true,
      });
      act(() =>
        container.querySelector<HTMLElement>('[aria-expanded]')!.click(),
      );
      const labels = Array.from(container.querySelectorAll('button')).map(
        (b) => b.textContent,
      );
      expect(labels).not.toContain(label);
      if (isHistorical) expect(labels).not.toContain('Delete saved run');
    }
    const running = renderPanel(
      [workflowTask({ status: 'running', isBackgrounded: true })],
      { embedded: true },
    );
    act(() => running.querySelector<HTMLElement>('[aria-expanded]')!.click());
    const runningLabels = Array.from(running.querySelectorAll('button')).map(
      (b) => b.textContent,
    );
    expect(runningLabels).not.toContain('Pause');
    expect(runningLabels).not.toContain('Stop');
  });

  it('ignores the x shortcut on a stale session without reporting already stopped', async () => {
    vi.useFakeTimers();
    Object.assign(connectionState, {
      sessionId: 'session-2',
      commandsSessionId: 'session-2',
    });
    const container = renderPanel([agentTask('bg-stale')]);
    expect(container.textContent).not.toContain('x stop');
    const event = new KeyboardEvent('keydown', { key: 'x', cancelable: true });
    await act(async () => {
      vi.advanceTimersByTime(100);
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(cancelTaskMock).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Task already stopped');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    });
    expect(container.textContent).not.toContain('x stop');
  });

  it.each(['list', 'detail'])(
    'disarms a foreground stop when the mounted %s loses its session',
    async (view) => {
      vi.useFakeTimers();
      const tasks = [agentTask('fg', { isBackgrounded: false })];
      const snapshot = {
        v: 1,
        sessionId: 'session-1',
        now: 10_000,
        tasks,
      } as const;
      const container = renderPanel(tasks);
      const { root } = mounted.at(-1)!;
      const connect = (sessionId: string) => {
        Object.assign(connectionState, {
          sessionId,
          commandsSessionId: sessionId,
        });
        act(() =>
          root.render(
            <I18nProvider language="en">
              <TranscriptRenderModeProvider value="interactive">
                <TasksStatusMessage
                  message={{ snapshot }}
                  manageActiveEvent={false}
                />
              </TranscriptRenderModeProvider>
            </I18nProvider>,
          ),
        );
      };
      const press = async (key: string) => {
        act(() => vi.advanceTimersByTime(100));
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key }));
        });
      };
      if (view === 'detail') await press('Enter');
      expect(container.textContent).toContain('x stop');
      await press('x');
      expect(container.textContent).toContain('x again to confirm stop');
      connect('session-2');
      expect(container.textContent).not.toContain('x again to confirm stop');
      expect(container.textContent).not.toContain('x stop');
      await press('x');
      expect(cancelTaskMock).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('Task already stopped');
      connect('session-1');
      expect(container.textContent).toContain('x stop');
      await press('x');
      expect(cancelTaskMock).not.toHaveBeenCalled();
      expect(container.textContent).toContain('x again to confirm stop');
      cancelTaskMock.mockResolvedValue({ cancelled: true });
      getTasksMock.mockResolvedValue({ ...snapshot, tasks: [] });
      await press('x');
      expect(cancelTaskMock).toHaveBeenCalledExactlyOnceWith(
        'fg',
        'agent',
        undefined,
        'session-1',
      );
    },
  );

  it('closes an open recovery dialog when the same task updates to another session in place', async () => {
    const task = workflowTask({ status: 'failed', isHistorical: true });
    const container = renderPanel([task], {
      embedded: true,
      sessionId: 'session-1',
    });
    const entry = mounted.at(-1)!;
    act(() => container.querySelector<HTMLElement>('[aria-expanded]')!.click());
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent === 'Retry failed path')!
        .click(),
    );
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();

    Object.assign(connectionState, {
      sessionId: 'session-2',
      commandsSessionId: 'session-2',
    });
    const actGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    actGlobal.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      flushSync(() =>
        entry.root.render(
          <I18nProvider language="en">
            <TranscriptRenderModeProvider value="interactive">
              <TasksStatusMessage
                embedded
                manageActiveEvent={false}
                message={{
                  snapshot: {
                    v: 1,
                    sessionId: 'session-2',
                    now: 10_000,
                    tasks: [task],
                  },
                }}
              />
            </TranscriptRenderModeProvider>
          </I18nProvider>,
        ),
      );
    } finally {
      actGlobal.IS_REACT_ACT_ENVIRONMENT = true;
    }
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    await act(async () => {});
    expect(controlWorkflowTaskMock).not.toHaveBeenCalled();
  });

  it('refuses a retry the daemon says is no longer valid', async () => {
    // The daemon answers { changed: false } when the transition is no
    // longer valid — e.g. Retry clicked while a concurrent 3s poll is
    // finalizing the run. No `changed: false` occurs anywhere else in the
    // suite, so dropping the guard would fire onWorkflowRunStarted for a
    // run that never started (App bumps its refresh trigger on it) and the
    // user would never see why the click did nothing.
    const onWorkflowRunStarted = vi.fn();
    const failed = workflowTask({
      status: 'failed',
      error: 'Architecture review failed',
      dispatches: [
        {
          ...workflowTask().dispatches[0]!,
          status: 'failed',
          error: 'Architecture review failed',
        },
      ],
    });
    controlWorkflowTaskMock.mockResolvedValue({ changed: false });
    const container = renderPanel([failed], { onWorkflowRunStarted });
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;

    act(() => row?.click());
    const retry = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Retry failed path');
    expect(retry).toBeDefined();

    await confirmRecovery(retry!);

    expect(controlWorkflowTaskMock).toHaveBeenCalledWith(
      'workflow-1',
      'retry',
      'session-1',
    );
    expect(onWorkflowRunStarted).not.toHaveBeenCalled();
    expect(getWorkflowTasksMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'Workflow state changed before the action',
    );
  });

  it('retries a failed workflow path and refreshes the graph', async () => {
    const onWorkflowRunStarted = vi.fn();
    const failed = workflowTask({
      status: 'failed',
      error: 'Architecture review failed',
      dispatches: [
        {
          ...workflowTask().dispatches[0]!,
          status: 'failed',
          error: 'Architecture review failed',
        },
      ],
    });
    controlWorkflowTaskMock.mockResolvedValue({
      changed: true,
      status: 'running',
    });
    getWorkflowTasksMock.mockImplementation(() => {
      expect(onWorkflowRunStarted).toHaveBeenCalledOnce();
      return Promise.resolve({
        v: 1,
        sessionId: 'session-1',
        now: 10_200,
        tasks: [workflowTask()],
      });
    });
    const container = renderPanel([failed], { onWorkflowRunStarted });
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;

    act(() => row?.click());
    const retry = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Retry failed path');
    expect(retry).toBeDefined();

    await confirmRecovery(retry!);

    expect(controlWorkflowTaskMock).toHaveBeenCalledWith(
      'workflow-1',
      'retry',
      'session-1',
    );
    expect(onWorkflowRunStarted).toHaveBeenCalledOnce();
    expect(getWorkflowTasksMock).toHaveBeenCalledOnce();
    expect(getTasksMock).not.toHaveBeenCalled();
  });

  it('reruns a failed workflow from scratch and opens the new run', async () => {
    const onWorkflowRunStarted = vi.fn();
    const failed = workflowTask({
      status: 'failed',
      error: 'Architecture review failed',
    });
    const rerun = workflowTask({
      id: 'workflow-2',
      sourceRunId: failed.id,
      startMode: 'rerun',
      startTime: 2_000,
      dispatches: [
        {
          ...workflowTask().dispatches[0]!,
          id: 'dispatch-2',
          prompt: 'Fresh run agent',
        },
      ],
    });
    controlWorkflowTaskMock.mockResolvedValue({
      changed: true,
      status: 'running',
      taskId: rerun.id,
    });
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 10_200,
      tasks: [failed, rerun, agentTask('newer-agent', { startTime: 3_000 })],
    });
    const container = renderPanel([failed], { onWorkflowRunStarted });
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;

    act(() => row?.click());
    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    );
    expect(
      buttons.find((button) => button.textContent === 'Retry failed path'),
    ).toBeDefined();
    const rerunAll = buttons.find(
      (button) => button.textContent === 'Rerun all',
    );
    expect(rerunAll).toBeDefined();

    await confirmRecovery(rerunAll!);

    expect(controlWorkflowTaskMock).toHaveBeenCalledWith(
      'workflow-1',
      'rerun',
      'session-1',
    );
    expect(onWorkflowRunStarted).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Fresh run agent');
    expect(container.textContent).toContain('Compare runs');
  });

  it('offers a full rerun, but not a path retry, after completion', () => {
    const container = renderPanel([
      workflowTask({ status: 'completed', endTime: 9_000 }),
    ]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;

    act(() => row?.click());

    expect(container.textContent).toContain('Rerun all');
    expect(container.textContent).not.toContain('Retry failed path');
  });

  it('shows saved workflow history and offers to restart a restored failed run', () => {
    const current = workflowTask({ id: 'workflow-current' });
    const historical = workflowTask({
      id: 'workflow-saved',
      isHistorical: true,
      status: 'failed',
      startTime: 500,
      endTime: 1_000,
      runtimeMs: 500,
    });
    const container = renderPanel([current, historical]);
    const currentRow = Array.from(container.querySelectorAll('span')).find(
      (node) => node.textContent?.includes('review-and-fix'),
    )?.parentElement;

    act(() => currentRow?.click());
    const history = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Run history (1)');
    expect(history).toBeDefined();
    act(() => history!.click());

    expect(container.textContent).toContain('workflow-saved');

    const savedContainer = renderPanel([historical]);
    const savedRow = Array.from(savedContainer.querySelectorAll('span')).find(
      (node) => node.textContent?.includes('review-and-fix'),
    )?.parentElement;
    act(() => savedRow?.click());

    expect(savedContainer.textContent).toContain('Saved run');
    // A restart from history is how a run a daemon restart interrupted is
    // picked up again.
    expect(savedContainer.textContent).toContain('Retry failed path');
    expect(savedContainer.textContent).toContain('Rerun all');
  });

  // An older daemon answers `retry` / `rerun` for history with
  // `{changed: false}`. Without reading the capability the panel would offer
  // a button that cannot work.
  // A refusal the daemon explains — the run is live in another process, its
  // args were not kept — says what to do instead. The generic message threw
  // that away.
  it('shows the daemon reason for a refused restart, and keeps the generic message for anything else', async () => {
    const refusal = Object.assign(new Error('Conflict'), {
      status: 409,
      body: {
        code: 'workflow_run_live_elsewhere',
        error:
          'Workflow run wf_1234abcd is recorded as running in another process (host builder-07, pid 4242). Rerun it instead.',
      },
    });
    const historical = () =>
      workflowTask({
        id: 'wf_1234abcd',
        isHistorical: true,
        status: 'failed',
        startTime: 500,
        endTime: 1_000,
        runtimeMs: 500,
      });
    const clickRetry = async (container: HTMLElement) => {
      const row = Array.from(container.querySelectorAll('span')).find((node) =>
        node.textContent?.includes('review-and-fix'),
      )?.parentElement;
      act(() => row?.click());
      const retry = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Retry failed path',
      );
      await confirmRecovery(retry!);
    };

    controlWorkflowTaskMock.mockRejectedValue(refusal);
    const explained = renderPanel([historical()]);
    await clickRetry(explained);
    expect(explained.textContent).toContain('host builder-07, pid 4242');
    expect(explained.textContent).not.toContain(
      'Could not update the workflow',
    );

    controlWorkflowTaskMock.mockRejectedValue(new Error('socket hang up'));
    const generic = renderPanel([historical()]);
    await clickRetry(generic);
    expect(generic.textContent).toContain('Could not update the workflow');
    expect(generic.textContent).not.toContain('socket hang up');

    // Nothing started because the record that keeps a second runner off the
    // journal could not be written. It arrives as a 503, and it is the one
    // refusal whose advice is to make the same call again.
    controlWorkflowTaskMock.mockRejectedValue(
      Object.assign(new Error('Service Unavailable'), {
        status: 503,
        body: {
          code: 'workflow_not_recorded',
          error:
            'Could not record that workflow run wf_1234abcd is running again, so another process could start it a second time. Nothing was started; try again.',
        },
      }),
    );
    const unrecorded = renderPanel([historical()]);
    await clickRetry(unrecorded);
    expect(unrecorded.textContent).toContain('Nothing was started; try again.');
    expect(unrecorded.textContent).not.toContain(
      'Could not update the workflow',
    );

    // A conflict from somewhere else in the daemon is not a sentence about
    // this action.
    controlWorkflowTaskMock.mockRejectedValue(
      Object.assign(new Error('Conflict'), {
        status: 409,
        body: { code: 'session_busy', error: 'The session is busy.' },
      }),
    );
    const unrelated = renderPanel([historical()]);
    await clickRetry(unrelated);
    expect(unrelated.textContent).toContain('Could not update the workflow');
    expect(unrelated.textContent).not.toContain('The session is busy');
  });

  it('offers no restart for a restored run when the daemon does not take history restarts', () => {
    retryHistorical = undefined;
    const container = renderPanel([
      workflowTask({
        id: 'workflow-saved',
        isHistorical: true,
        status: 'failed',
        startTime: 500,
        endTime: 1_000,
        runtimeMs: 500,
      }),
    ]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;
    act(() => row?.click());

    expect(container.textContent).toContain('Saved run');
    expect(container.textContent).not.toContain('Retry failed path');
    expect(container.textContent).not.toContain('Rerun all');
  });

  // A live run is not history: its controls never depended on the flag.
  it('still offers a restart for a live failed run without the capability', () => {
    retryHistorical = undefined;
    const container = renderPanel([
      workflowTask({ status: 'failed', endTime: 9_000 }),
    ]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;
    act(() => row?.click());

    expect(container.textContent).toContain('Retry failed path');
    expect(container.textContent).toContain('Rerun all');
  });

  it('offers no restart for a restored run whose args were not kept', () => {
    const container = renderPanel([
      workflowTask({
        id: 'workflow-saved',
        isHistorical: true,
        argsOmitted: true,
        argsUnavailable: true,
        status: 'failed',
        startTime: 500,
        endTime: 1_000,
        runtimeMs: 500,
      }),
    ]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;
    act(() => row?.click());

    expect(container.textContent).toContain('Saved run');
    expect(container.textContent).not.toContain('Retry failed path');
    expect(container.textContent).not.toContain('Rerun all');
  });

  // An older daemon sends the reason and not the answer. Reading only the
  // answer would put back a Retry this client had learned to hide.
  it('offers no restart for a restored run a daemon older than argsUnavailable refused', () => {
    const container = renderPanel([
      workflowTask({
        id: 'workflow-old-daemon',
        isHistorical: true,
        argsOmitted: true,
        status: 'failed',
        startTime: 500,
        endTime: 1_000,
        runtimeMs: 500,
      }),
    ]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;
    act(() => row?.click());

    expect(container.textContent).toContain('Saved run');
    expect(container.textContent).not.toContain('Retry failed path');
    expect(container.textContent).not.toContain('Rerun all');
    // Hiding the buttons takes away where the daemon's reason used to
    // appear, so the reason has to stand on its own.
    expect(container.textContent).toContain(
      'No restart: its history does not have the args it was launched with.',
    );
  });

  // Written before the daemon kept args: it cannot say whether the run had
  // any, so a restart is refused -- and `argsOmitted` is not set to say why.
  it('offers no restart for a restored run recorded before args were kept', () => {
    const container = renderPanel([
      workflowTask({
        id: 'workflow-legacy',
        isHistorical: true,
        argsUnavailable: true,
        status: 'failed',
        startTime: 500,
        endTime: 1_000,
        runtimeMs: 500,
      }),
    ]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;
    act(() => row?.click());

    expect(container.textContent).toContain('Saved run');
    expect(container.textContent).not.toContain('Retry failed path');
    expect(container.textContent).not.toContain('Rerun all');
    expect(container.textContent).toContain(
      'No restart: its history does not have the args it was launched with.',
    );
  });

  it('says nothing about args for a restored run that can be restarted', () => {
    const container = renderPanel([
      workflowTask({
        id: 'workflow-restartable',
        isHistorical: true,
        status: 'failed',
        startTime: 500,
        endTime: 1_000,
        runtimeMs: 500,
      }),
    ]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;
    act(() => row?.click());

    expect(container.textContent).toContain('Retry failed path');
    expect(container.textContent).not.toContain('No restart:');
  });

  it('does not group workflow history by a shared display label', () => {
    const current = workflowTask({
      id: 'workflow-deploy',
      workflowName: 'deploy',
      label: 'Deploy',
    });
    const otherDefinition = workflowTask({
      id: 'workflow-deploy-v2',
      workflowName: 'deploy-v2',
      label: 'Deploy',
      isHistorical: true,
      status: 'failed',
      endTime: 2_000,
    });
    const container = renderPanel([current, otherDefinition]);
    const currentRow = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('Deploy'));

    act(() => currentRow?.click());

    expect(container.textContent).not.toContain('Run history (1)');
    expect(container.textContent).not.toContain('Delete saved run');
  });

  it('refuses a history delete the daemon says is no longer valid', async () => {
    // The sibling !result.changed branch. Without the guard the panel would
    // reload and clear the row as if the delete had happened, and the user
    // would never learn the saved run was already gone.
    const historical = workflowTask({
      id: 'wf-abcd',
      isHistorical: true,
      status: 'failed',
      startTime: 500,
      endTime: 1_000,
      runtimeMs: 500,
    });
    controlWorkflowTaskMock.mockResolvedValue({ changed: false });
    const container = renderPanel([historical]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;
    act(() => row?.click());

    const remove = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Delete saved run',
    );
    act(() => remove?.click());
    const confirm = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Confirm delete',
    );
    await act(async () => confirm?.click());

    expect(controlWorkflowTaskMock).toHaveBeenCalledWith(
      'wf-abcd',
      'delete-history',
      'session-1',
    );
    expect(getWorkflowTasksMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'The saved run is no longer available',
    );
  });

  it('deletes a restored run after confirmation and refreshes the task list', async () => {
    const historical = workflowTask({
      id: 'wf-abcd',
      isHistorical: true,
      status: 'failed',
      startTime: 500,
      endTime: 1_000,
      runtimeMs: 500,
    });
    controlWorkflowTaskMock.mockResolvedValue({ changed: true });
    getWorkflowTasksMock.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      now: 2_000,
      tasks: [],
    });
    const container = renderPanel([historical]);
    const row = Array.from(container.querySelectorAll('span')).find((node) =>
      node.textContent?.includes('review-and-fix'),
    )?.parentElement;
    act(() => row?.click());

    const remove = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Delete saved run',
    );
    act(() => remove?.click());
    expect(controlWorkflowTaskMock).not.toHaveBeenCalled();
    const confirm = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Confirm delete',
    );
    await act(async () => confirm?.click());

    expect(controlWorkflowTaskMock).toHaveBeenCalledWith(
      'wf-abcd',
      'delete-history',
      'session-1',
    );
    expect(getWorkflowTasksMock).toHaveBeenCalledOnce();
    expect(getTasksMock).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Saved run');
  });
});

describe('TasksStatusMessage paused agent controls', () => {
  it('keeps the abandon hint distinct from workflow stop', () => {
    const container = renderPanel([
      agentTask('paused-agent', { status: 'paused' }),
    ]);

    expect(container.textContent).toContain('x abandon');
    expect(container.textContent).not.toContain('x stop');
  });
});

describe('TasksStatusMessage nested-agent tree', () => {
  it('leaves workflow and subagent buttons in control of their keyboard input', async () => {
    const onOpenSubagent = vi.fn();
    const tool: ACPToolCall = {
      callId: 'call-build',
      toolName: 'Agent',
      title: 'Build agent',
      status: 'in_progress',
      args: { todo_id: 'build' },
    };
    const container = renderPanel(
      [agentTask('build', { toolUseId: tool.callId })],
      {
        planTodos: [
          { id: 'build', content: 'Build the feature', status: 'in_progress' },
        ],
        agentTools: [tool],
        onOpenSubagent,
      },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    const node = container.querySelector<HTMLButtonElement>(
      '[data-plan-node-id="build"]',
    )!;
    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => node.dispatchEvent(enter));
    expect(enter.defaultPrevented).toBe(false);
    act(() => node.click());

    const details = container.querySelector('[data-plan-step-details]')!;
    const execution = Array.from(
      details.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Build agent'))!;
    const executionEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => execution.dispatchEvent(executionEnter));
    expect(executionEnter.defaultPrevented).toBe(false);
    act(() => execution.click());
    expect(onOpenSubagent).toHaveBeenCalledWith(tool);
    expect(cancelTaskMock).not.toHaveBeenCalled();
  });

  it('groups a child directly beneath its parent across the sort order', () => {
    // Active sort alone renders newest-first: child(3000), other(2000),
    // parent(1000). The tree post-pass must pull the child up under its
    // parent without disturbing the other root's earned position.
    const container = renderPanel([
      agentTask('parent', { startTime: 1_000 }),
      agentTask('other', { startTime: 2_000 }),
      agentTask('child', {
        startTime: 3_000,
        parentAgentId: 'parent',
        parentName: 'general-purpose',
        depth: 1,
      }),
    ]);
    const text = container.textContent ?? '';
    const posOther = text.indexOf('label-other');
    const posParent = text.indexOf('label-parent');
    const posChild = text.indexOf('label-child');
    expect(posOther).toBeGreaterThanOrEqual(0);
    expect(posParent).toBeGreaterThan(posOther);
    expect(posChild).toBeGreaterThan(posParent);
  });

  it('marks nested rows with the ↳ marker and indents by visible depth', () => {
    const container = renderPanel([
      agentTask('parent'),
      agentTask('child', { parentAgentId: 'parent', depth: 1 }),
    ]);
    expect(container.textContent).toContain('↳');
    const indented = container.querySelector(
      'span[style*="padding-inline-start"]',
    ) as HTMLElement | null;
    expect(indented).not.toBeNull();
    expect(indented!.style.paddingInlineStart).toBe('16px');
    expect(indented!.textContent).toContain('label-child');
  });

  it('annotates an orphaned row with its departed parent instead of indenting', () => {
    const container = renderPanel([
      agentTask('orphan', {
        parentAgentId: 'gone',
        parentName: 'editor',
        depth: 2,
      }),
    ]);
    const text = container.textContent ?? '';
    expect(text).toContain('↳');
    expect(text).toContain('from editor');
    expect(
      container.querySelector('span[style*="padding-inline-start"]'),
    ).toBeNull();
  });

  it('closes the Arabic panel with the arrow its hint advertises', async () => {
    const container = renderPanel([agentTask('solo')], { language: 'ar' });
    expect(container.textContent).toContain('→/Esc إغلاق');
    expect(container.textContent).not.toContain('←/Esc');

    // The global keydown listener attaches after a 50 ms guard delay.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('label-solo'))!;
    act(() => row.click());
    expect(container.textContent).toContain('→ رجوع');
    expect(container.textContent).not.toContain('← رجوع');

    // Changing step re-arms the listener after the same guard delay.
    const rearm = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
    await rearm();
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' })),
    );
    expect(container.textContent).toContain('→ رجوع');

    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })),
    );
    expect(container.textContent).toContain('→/Esc إغلاق');

    await rearm();
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })),
    );
    expect(container.querySelector('[data-keyboard-scope]')).toBeNull();
  });

  it('cancels a foreground child of a background parent on the first press', async () => {
    // The two-step confirm exists to warn "cancelling ends your turn".
    // A foreground child awaited by a background parent unblocks that
    // parent, not the user — first press must cancel immediately, same
    // as the TUI dialog's chain-aware gate.
    getTasksMock.mockResolvedValue({ tasks: [] });
    cancelTaskMock.mockResolvedValue({ cancelled: true });
    renderPanel([
      agentTask('bg-parent', { isBackgrounded: true, startTime: 2_000 }),
      agentTask('fg-child', {
        isBackgrounded: false,
        parentAgentId: 'bg-parent',
        depth: 1,
        startTime: 1_000,
      }),
    ]);
    // The global keydown listener attaches after a 50 ms guard delay.
    // Use 200 ms to keep a generous margin on slow CI runners.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    const press = (key: string) =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key }));
        // Each state change re-arms the delayed listener (50 ms guard);
        // wait it out so the next press isn't swallowed mid-re-attach.
        await new Promise((r) => setTimeout(r, 200));
      });
    await press('ArrowDown'); // select the child (row 2)
    await press('x');
    expect(cancelTaskMock).toHaveBeenCalledTimes(1);
    expect(cancelTaskMock).toHaveBeenCalledWith(
      'fg-child',
      'agent',
      undefined,
      'session-1',
    );
  });

  it('requires a second press to cancel a user-blocking agent', async () => {
    getTasksMock.mockResolvedValue({ tasks: [] });
    cancelTaskMock.mockResolvedValue({ cancelled: true });
    renderPanel([
      agentTask('fg-root', { isBackgrounded: false, startTime: 2_000 }),
      agentTask('fg-child', {
        isBackgrounded: false,
        parentAgentId: 'fg-root',
        depth: 1,
        startTime: 1_000,
      }),
    ]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    const press = (key: string) =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key }));
        // Each state change re-arms the delayed listener (50 ms guard);
        // wait it out so the next press isn't swallowed mid-re-attach.
        await new Promise((r) => setTimeout(r, 200));
      });
    await press('x'); // fully-foreground chain → arms the confirm instead
    expect(cancelTaskMock).not.toHaveBeenCalled();
    await press('x'); // second press confirms
    expect(cancelTaskMock).toHaveBeenCalledTimes(1);
    expect(cancelTaskMock).toHaveBeenCalledWith(
      'fg-root',
      'agent',
      undefined,
      'session-1',
    );
  });

  it('tags [blocking] only on a fully-foreground chain', () => {
    const container = renderPanel([
      agentTask('bg-parent', { isBackgrounded: true }),
      agentTask('fg-child', {
        isBackgrounded: false,
        parentAgentId: 'bg-parent',
        depth: 1,
      }),
      agentTask('fg-root', { isBackgrounded: false }),
    ]);
    const text = container.textContent ?? '';
    // fg-root's whole chain (itself) is foreground → tagged.
    expect(text).toContain('[blocking] label-fg-root');
    // fg-child is awaited by a background parent → blocks that parent,
    // not the user; must NOT be tagged.
    expect(text).not.toContain('[blocking] label-fg-child');
    expect(text).not.toContain('[blocking] label-bg-parent');
  });

  it('caps the detail progress list at the newest MAX_DISPLAYED_ACTIVITIES rows', async () => {
    const recentActivities = Array.from({ length: 8 }, (_, i) => ({
      name: 'read_file',
      description: `activity-${i}.ts`,
      at: i,
    }));
    const tasks = [agentTask('solo', { recentActivities })];
    // The 3 s poll would otherwise replace state; return the same task.
    getTasksMock.mockResolvedValue({ tasks });
    const container = renderPanel(tasks);
    // Global keydown listener attaches after a 50 ms guard delay.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    // Enter opens the detail view for the selected (only) task.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await new Promise((r) => setTimeout(r, 200));
    });
    const text = container.textContent ?? '';
    // Only the newest five (activity-3 … activity-7) render; older drop.
    expect(text).not.toContain('activity-2.ts');
    expect(text).toContain('activity-3.ts');
    expect(text).toContain('activity-7.ts');
  });
});

it.each([true, false])(
  'opens workflow agents through the task callback (embedded=%s)',
  (embedded) => {
    const onOpenSubagent = vi.fn();
    const task = workflowTask({
      parentSessionId: 'original-chat-a',
      dispatches: [
        {
          id: 'dispatch-detail',
          phaseVisitId: null,
          label: 'Inspect details',
          prompt: 'Inspect workflow details',
          subagentId: 'workflow-agent-detail',
          status: 'running',
          dependsOn: [],
          queuedAt: 1_000,
        },
      ],
    });
    const container = renderPanel([task], {
      embedded,
      includeWorkflows: true,
      onOpenSubagent,
    });
    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('review-and-fix'));
    expect(row).toBeDefined();
    act(() => row!.click());
    const node = container.querySelector<HTMLButtonElement>(
      '[data-workflow-dispatch="dispatch-detail"]',
    );
    expect(node).not.toBeNull();
    act(() => node!.click());
    expect(onOpenSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ callId: 'workflow-agent-detail' }),
      'original-chat-a',
    );
  },
);

it('uses the shell task description in both the list row and detail dialog title', () => {
  const shellTask: DaemonSessionTaskWithWorkflowStatus = {
    kind: 'shell',
    id: 'bg_stage20',
    label: 'Capture review-pr completion (stage 20)',
    description: 'Capture review-pr completion (stage 20)',
    command: 'sleep 590 # intentional-sleep\ngh run view 46228674086',
    cwd: '/workspace',
    status: 'completed',
    startTime: 1_000,
    endTime: 601_000,
    runtimeMs: 600_000,
    exitCode: 0,
  };
  const container = renderPanel([shellTask], { embedded: false });
  const row = Array.from(
    container.querySelectorAll<HTMLElement>('[role="button"]'),
  ).find((candidate) =>
    candidate.textContent?.includes('Capture review-pr completion (stage 20)'),
  );
  expect(row).toBeDefined();
  act(() => row!.click());
  expect(container.textContent).toContain(
    'Shell › Capture review-pr completion (stage 20)',
  );
});

describe('tasks-core detail field migration', () => {
  it('keeps tone-composed detail labels on the shared class alone (foreground), toning only the value', () => {
    const container = renderPanel(
      [
        agentTask('agent-blocked', {
          status: 'paused',
          resumeBlockedReason: 'Waiting for approval',
        }),
        monitorTask({ status: 'cancelled', error: 'Stopped by operator' }),
      ],
      { renderMode: 'document' },
    );

    const blockedValue = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="error"]'),
    ).find((node) => node.textContent === 'Waiting for approval');
    expect(blockedValue).toBeDefined();
    const blockedLabel = blockedValue!.previousElementSibling as HTMLElement;
    // Single shared class: the label colour can never be swung by the local
    // .error/.warning rules nor by cross-module CSS import order.
    expect(blockedLabel.className).toBe(coreStyles.detailFieldLabel);
    expect(blockedValue!.className).not.toBe(coreStyles.detailFieldLabel);

    const stoppedValue = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="warning"]'),
    ).find((node) => node.textContent === 'Stopped by operator');
    expect(stoppedValue).toBeDefined();
    const stoppedLabel = stoppedValue!.previousElementSibling as HTMLElement;
    expect(stoppedLabel.className).toBe(coreStyles.detailFieldLabel);
  });

  it('renders the agent prompt value with the shared detailContent class', () => {
    const container = renderPanel(
      [agentTask('agent-prompt', { prompt: 'Review the patch carefully' })],
      { renderMode: 'document' },
    );
    const promptValue = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="detailContent"]'),
    ).find((node) => node.textContent?.includes('Review the patch carefully'));
    expect(promptValue).toBeDefined();
    expect(promptValue!.classList.contains(coreStyles.detailContent)).toBe(
      true,
    );
    expect(container.querySelector('[class*="promptContent"]')).toBeNull();
  });
});
