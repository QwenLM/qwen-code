// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionTasksStatus,
  DaemonSessionTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
  DaemonSessionWorkflowTaskStatus,
  DaemonSessionWorkflowTasksStatus,
} from '@qwen-code/sdk/daemon';
import { TASKS_STATUS_ACTIVE_EVENT } from '../components/messages/TasksStatusMessage';
import { useBackgroundTasks } from './useBackgroundTasks';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

const sdkMock = vi.hoisted(() => ({
  ownerVersion: 0,
  availability: 'available',
  ownerGuard: { capture: vi.fn() },
  actions: {
    getTasks: vi.fn(),
    getWorkflowTasks: vi.fn(),
  },
}));

vi.mock('../daemon/availability-context', () => ({
  useDaemonAvailability: () => sdkMock.availability,
  useDaemonAvailabilityController: () => undefined,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => sdkMock.actions,
  useDaemonSessionOwnerGuard: () => sdkMock.ownerGuard,
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let sessionId: string | undefined = 'session-a';
let connected = true;
let taskActivityKey = 'monitor:running';
/** The activity fact the transcript walk would report for the key above. */
let taskActivityActive = false;
let refreshTrigger = 0;
let workflowsEnabled = false;
let scheduledTaskActivityKey = '';
let hasRunningBackgroundTasks = false;
const videoTasksHandler = vi.fn();
const scheduledTasksHandler = vi.fn();
let latestTasks: DaemonSessionTaskWithWorkflowStatus[] = [];

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  if (!resolve) throw new Error('deferred promise did not initialize');
  return { promise, resolve };
}

function snapshot(
  id: string,
  tasks: DaemonSessionTaskStatus[] = [],
): DaemonSessionTasksStatus {
  return {
    v: 1,
    sessionId: id,
    now: Date.now(),
    tasks,
  };
}

function workflowSnapshot(
  id: string,
  tasks: DaemonSessionTaskWithWorkflowStatus[] = [],
): DaemonSessionWorkflowTasksStatus {
  return {
    v: 1,
    sessionId: id,
    now: Date.now(),
    tasks,
  };
}

function monitor(
  id: string,
  status: 'running' | 'completed',
): DaemonSessionTaskStatus {
  return {
    kind: 'monitor',
    id,
    label: id,
    description: id,
    status,
    startTime: Date.now(),
    runtimeMs: 1,
    command: `echo ${id}`,
    eventCount: 0,
    droppedLines: 0,
    lastEventTime: 0,
  };
}

const onSnapshotReceived = vi.fn();
let snapshotCallback: (at: number) => void = onSnapshotReceived;
const renderedSessions: Array<{
  sessionId: string | undefined;
  taskIds: string[];
}> = [];

function Harness() {
  latestTasks = useBackgroundTasks(
    sessionId,
    taskActivityKey,
    taskActivityActive,
    connected,
    refreshTrigger,
    workflowsEnabled,
    scheduledTasksHandler,
    scheduledTaskActivityKey,
    snapshotCallback,
    false,
    hasRunningBackgroundTasks,
    videoTasksHandler,
  );
  renderedSessions.push({
    sessionId,
    taskIds: latestTasks.map((task) => task.id),
  });
  return null;
}

async function renderHarness() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<Harness />);
  });
}

async function rerenderHarness() {
  await act(async () => {
    root?.render(<Harness />);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  sessionId = 'session-a';
  connected = true;
  sdkMock.availability = 'available';
  taskActivityKey = 'monitor:running';
  taskActivityActive = false;
  refreshTrigger = 0;
  workflowsEnabled = false;
  scheduledTaskActivityKey = '';
  hasRunningBackgroundTasks = false;
  scheduledTasksHandler.mockReset();
  latestTasks = [];
  snapshotCallback = onSnapshotReceived;
  renderedSessions.length = 0;
  sdkMock.actions.getTasks.mockReset();
  sdkMock.actions.getWorkflowTasks.mockReset();
  sdkMock.ownerVersion = 0;
  sdkMock.ownerGuard.capture.mockImplementation(() => {
    const version = sdkMock.ownerVersion;
    return { isCurrent: () => sdkMock.ownerVersion === version };
  });
});

it('keeps task rows while paused and reloads after the daemon and session reconnect', async () => {
  sdkMock.actions.getTasks.mockResolvedValue(
    snapshot('session-a', [monitor('m1', 'running')]),
  );
  await renderHarness();
  expect(latestTasks.map((task) => task.id)).toEqual(['m1']);
  sdkMock.availability = 'unavailable';
  connected = false;
  await rerenderHarness();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
  expect(latestTasks.map((task) => task.id)).toEqual(['m1']);
  sdkMock.actions.getTasks.mockResolvedValue(
    snapshot('session-a', [monitor('m2', 'running')]),
  );
  sdkMock.availability = 'available';
  await rerenderHarness();
  expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
  expect(latestTasks.map((task) => task.id)).toEqual(['m1']);
  connected = true;
  await rerenderHarness();
  expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  expect(latestTasks.map((task) => task.id)).toEqual(['m2']);
});

it.each(['completed', 'paused', 'submission_unknown'])(
  'polls a running video and stops on %s',
  async (phase) => {
    const task = {
      sessionId: 'session-a',
      taskId: 'vid_a',
      phase: 'running',
      active: true,
    };
    sdkMock.actions.getTasks.mockResolvedValue({
      ...snapshot('session-a'),
      videoTasks: [task],
    });
    await renderHarness();
    await act(async () => vi.advanceTimersByTimeAsync(9000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(4);
    const stopped = { ...task, phase, active: false };
    sdkMock.actions.getTasks.mockResolvedValue({
      ...snapshot('session-a'),
      videoTasks: [stopped],
    });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(videoTasksHandler).toHaveBeenLastCalledWith([stopped]);
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(5);
  },
);

it('distinguishes an unsupported legacy snapshot from a supported empty one', async () => {
  sdkMock.actions.getTasks.mockResolvedValue(snapshot('session-a'));
  await renderHarness();
  expect(scheduledTasksHandler).not.toHaveBeenCalled();

  sdkMock.actions.getTasks.mockResolvedValue({
    ...snapshot('session-a'),
    scheduledTasks: [],
  });
  await act(async () => vi.advanceTimersByTimeAsync(3_000));
  expect(scheduledTasksHandler).toHaveBeenCalledExactlyOnceWith([]);
});

it('uses the opt-in task snapshot when workflows are enabled', async () => {
  const workflow: DaemonSessionWorkflowTaskStatus = {
    kind: 'workflow',
    id: 'workflow-1',
    label: 'review-and-fix',
    description: 'Review and fix',
    status: 'running',
    startTime: Date.now(),
    runtimeMs: 1,
    isBackgrounded: true,
    currentPhase: 'Review',
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
  };
  workflowsEnabled = true;
  sdkMock.actions.getWorkflowTasks.mockResolvedValue({
    v: 1,
    sessionId: 'session-a',
    now: Date.now(),
    tasks: [workflow],
  });

  await renderHarness();

  expect(sdkMock.actions.getWorkflowTasks).toHaveBeenCalledWith({
    silent: true,
  });
  expect(sdkMock.actions.getTasks).not.toHaveBeenCalled();
  expect(latestTasks).toEqual([workflow]);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
});

describe('useBackgroundTasks', () => {
  it('keeps polling while an active workflow is waiting to register', async () => {
    taskActivityKey = 'workflow-call:in_progress';
    taskActivityActive = true;
    workflowsEnabled = true;
    const runningWorkflow = {
      kind: 'workflow' as const,
      id: 'wf-live',
      label: 'Live workflow',
      description: 'Live workflow',
      status: 'running' as const,
      startTime: Date.now(),
      runtimeMs: 1,
      isBackgrounded: false,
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
    sdkMock.actions.getWorkflowTasks
      .mockResolvedValueOnce(workflowSnapshot('session-a'))
      .mockResolvedValueOnce(workflowSnapshot('session-a'))
      .mockResolvedValue(workflowSnapshot('session-a', [runningWorkflow]));

    await renderHarness();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(sdkMock.actions.getWorkflowTasks).toHaveBeenCalledTimes(3);
    expect(latestTasks).toEqual([runningWorkflow]);
  });

  it('keeps polling past a terminal snapshot while workflow activity is live', async () => {
    taskActivityKey = 'workflow-call:in_progress';
    taskActivityActive = true;
    workflowsEnabled = true;
    const terminalWorkflow = {
      kind: 'workflow' as const,
      id: 'wf-old',
      label: 'Old workflow',
      description: 'Old workflow',
      status: 'completed' as const,
      startTime: Date.now() - 100,
      endTime: Date.now(),
      runtimeMs: 100,
      isBackgrounded: false,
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
    const runningWorkflow = {
      ...terminalWorkflow,
      id: 'wf-new',
      status: 'running' as const,
      endTime: undefined,
      runtimeMs: 1,
    };
    sdkMock.actions.getWorkflowTasks
      .mockResolvedValueOnce(workflowSnapshot('session-a', [terminalWorkflow]))
      .mockResolvedValueOnce(workflowSnapshot('session-a', [terminalWorkflow]))
      .mockResolvedValue(
        workflowSnapshot('session-a', [terminalWorkflow, runningWorkflow]),
      );

    await renderHarness();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(sdkMock.actions.getWorkflowTasks).toHaveBeenCalledTimes(3);
    expect(latestTasks).toContainEqual(runningWorkflow);
  });

  it('only pauses polling for a task panel in the same session', async () => {
    const runningMonitor = monitor('monitor-a', 'running');
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [runningMonitor]),
    );
    await renderHarness();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: true, sessionId: 'session-b' },
        }),
      );
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: true, sessionId: 'session-a' },
        }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  });

  it('stops polling when a workflow call is unobservable through the legacy endpoint', async () => {
    // Flag off: the hook polls getTasks(), which never carries workflow
    // tasks. Holding activity open on a live workflow call made the
    // empty-snapshot branch return before the counter and the terminal
    // branch require !active — neither could fire, so the 3s poll ran for
    // the rest of the run. The caller now reports the workflow call as
    // unobservable, and the empty-poll budget ends it.
    taskActivityKey = 'workflow-call:in_progress';
    taskActivityActive = false;
    workflowsEnabled = false;
    sdkMock.actions.getTasks.mockResolvedValue(snapshot('session-a'));

    await renderHarness();
    // One tick per act: React flushes the stop between them, where a single
    // long advance would run every interval before re-rendering once.
    for (let tick = 0; tick < 8; tick += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
    }

    // The mount call plus one more before the empty-poll budget ends it.
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(sdkMock.actions.getWorkflowTasks).not.toHaveBeenCalled();
  });

  it('rearms polling when task activity becomes active', async () => {
    taskActivityKey = 'workflow-call:stable';
    taskActivityActive = false;
    sdkMock.actions.getTasks.mockResolvedValue(snapshot('session-a'));
    await renderHarness();
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);

    taskActivityActive = true;
    await rerenderHarness();

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(3);
  });

  it('rearms polling on the workflow endpoint when workflows become enabled', async () => {
    taskActivityKey = 'workflow-call:stable';
    sdkMock.actions.getTasks.mockResolvedValue(snapshot('session-a'));
    sdkMock.actions.getWorkflowTasks.mockResolvedValue(
      workflowSnapshot('session-a', [
        {
          kind: 'workflow',
          id: 'wf-rearmed',
          label: 'Rearmed workflow',
          description: 'Rearmed workflow',
          status: 'running',
          startTime: Date.now(),
          runtimeMs: 1,
          isBackgrounded: false,
          currentPhase: null,
          phaseVisits: [],
          dispatches: [],
          agentsDispatched: 0,
          agentsCompleted: 0,
          tokensSpent: 0,
          tokenBudgetTotal: null,
          recentLogs: [],
          pendingApprovalCount: 0,
        },
      ]),
    );
    await renderHarness();
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);

    workflowsEnabled = true;
    await rerenderHarness();

    expect(sdkMock.actions.getWorkflowTasks).toHaveBeenCalledOnce();
    expect(latestTasks.map((task) => task.id)).toEqual(['wf-rearmed']);
  });

  it('resumes polling for a new session after a panel left open in the old one', async () => {
    // Split view keeps the previous session's pane mounted, so switching
    // primary fires no `active: false`, and when that pane's panel finally
    // closes its event carries the OLD sessionId and is filtered out. With
    // the latch never reset, the new session's polling stays blocked for
    // good — the guard outranks every refreshTrigger bump.
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [monitor('monitor-a', 'running')]),
    );
    await renderHarness();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: true, sessionId: 'session-a' },
        }),
      );
    });

    sdkMock.actions.getTasks.mockClear();
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-b', [monitor('monitor-b', 'running')]),
    );
    sessionId = 'session-b';
    await rerenderHarness();

    // The stale pane's panel closes only now, naming the session it was
    // opened in.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: false, sessionId: 'session-a' },
        }),
      );
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(sdkMock.actions.getTasks.mock.calls.length).toBeGreaterThan(0);
    // `monitor()` stamps startTime from the clock, so compare identity.
    expect(latestTasks.map((task) => task.id)).toEqual(['monitor-b']);
    expect(
      renderedSessions
        .filter((rendered) => rendered.sessionId === 'session-b')
        .every((rendered) => !rendered.taskIds.includes('monitor-a')),
    ).toBe(true);
  });

  it('does not rearm polling when the snapshot receipt callback identity changes', async () => {
    onSnapshotReceived.mockClear();
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [monitor('m1', 'running')]),
    );
    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    expect(onSnapshotReceived).toHaveBeenCalledTimes(1);
    const nextCallback = vi.fn();
    snapshotCallback = nextCallback;
    await rerenderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(nextCallback).toHaveBeenCalledTimes(1);
    expect(onSnapshotReceived).toHaveBeenCalledTimes(1);
  });

  it('keeps same-session polling paused across an attachment change', async () => {
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [monitor('monitor-a', 'running')]),
    );
    await renderHarness();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: true, sessionId: 'session-a' },
        }),
      );
    });
    sdkMock.actions.getTasks.mockClear();

    sdkMock.ownerVersion += 1;
    await rerenderHarness();
    await act(async () => vi.advanceTimersByTimeAsync(3_000));

    expect(sdkMock.actions.getTasks).not.toHaveBeenCalled();
  });

  it('rearms polling from the durable live flag after a disconnect failure when the task panel closes', async () => {
    taskActivityKey = '';
    taskActivityActive = false;
    hasRunningBackgroundTasks = true;
    const running = monitor('bg-rearm', 'running');
    sdkMock.actions.getTasks
      .mockRejectedValueOnce(
        new Error('Get tasks failed: Daemon session is not connected'),
      )
      .mockResolvedValue(snapshot('session-a', [running]));

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.resolve();
    });
    expect(latestTasks).toEqual([]);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: true, sessionId: 'session-a' },
        }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: false, sessionId: 'session-a' },
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(latestTasks).toEqual([running]);
  });

  it('keeps polling after a transient task refresh failure', async () => {
    const runningMonitor = monitor('monitor-a', 'running');
    sdkMock.actions.getTasks
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValue(snapshot('session-a', [runningMonitor]));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(latestTasks).toEqual([runningMonitor]);
    warn.mockRestore();
  });

  it('stops polling when the session is disconnected', async () => {
    sdkMock.actions.getTasks.mockRejectedValue(
      new Error('Get tasks failed: Daemon session is not connected'),
    );

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
  });

  it('starts polling when an out-of-band task triggers a refresh', async () => {
    taskActivityKey = '';
    taskActivityActive = false;
    const runningFork = {
      kind: 'agent' as const,
      id: 'fork-agent-1',
      label: 'Review current changes',
      description: 'Review current changes',
      status: 'running' as const,
      startTime: Date.now(),
      runtimeMs: 1,
      isBackgrounded: true,
    };
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [runningFork]),
    );

    await renderHarness();
    expect(sdkMock.actions.getTasks).not.toHaveBeenCalled();

    refreshTrigger = 1;
    await rerenderHarness();

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    expect(latestTasks).toEqual([runningFork]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  });

  it('ignores an old response and starts polling the new session immediately', async () => {
    onSnapshotReceived.mockClear();
    const sessionA = deferred<DaemonSessionTasksStatus>();
    const sessionB = deferred<DaemonSessionTasksStatus>();
    const runningMonitor = monitor('monitor-b', 'running');
    sdkMock.actions.getTasks
      .mockReturnValueOnce(sessionA.promise)
      .mockReturnValueOnce(sessionB.promise)
      .mockResolvedValue(snapshot('session-b', [runningMonitor]));

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    expect(sdkMock.actions.getTasks).toHaveBeenLastCalledWith({
      silent: true,
    });

    sessionId = 'session-b';
    sdkMock.ownerVersion += 1;
    await rerenderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(sdkMock.actions.getTasks).toHaveBeenLastCalledWith({
      silent: true,
    });

    await act(async () => {
      sessionA.resolve(
        snapshot('session-a', [monitor('monitor-a', 'completed')]),
      );
      await sessionA.promise;
    });
    expect(latestTasks).toEqual([]);
    expect(onSnapshotReceived).not.toHaveBeenCalled();

    await act(async () => {
      sessionB.resolve(snapshot('session-b', [runningMonitor]));
      await sessionB.promise;
    });
    expect(onSnapshotReceived).toHaveBeenCalledExactlyOnceWith(Date.now());

    expect(latestTasks).toEqual([runningMonitor]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(3);
    expect(sdkMock.actions.getTasks).toHaveBeenLastCalledWith({
      silent: true,
    });
  });

  it('hides previous owner tasks on the switch render', async () => {
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [monitor('monitor-a', 'running')]),
    );
    await renderHarness();
    expect(latestTasks.map((task) => task.id)).toEqual(['monitor-a']);
    sdkMock.actions.getTasks.mockReturnValueOnce(new Promise(() => {}));
    renderedSessions.length = 0;
    sdkMock.ownerVersion += 1;
    await rerenderHarness();
    expect(renderedSessions.length).toBeGreaterThan(0);
    expect(
      renderedSessions.every(
        (rendered) => !rendered.taskIds.includes('monitor-a'),
      ),
    ).toBe(true);
  });

  it('ignores an old attachment response when the session id is unchanged', async () => {
    const request = deferred<DaemonSessionTasksStatus>();
    sdkMock.actions.getTasks.mockReturnValueOnce(request.promise);
    await renderHarness();

    sdkMock.ownerVersion += 1;
    await act(async () => {
      request.resolve(
        snapshot('session-a', [monitor('stale-monitor', 'running')]),
      );
      await request.promise;
    });

    expect(latestTasks).toEqual([]);
  });

  it('starts polling a replacement attachment while the old request hangs', async () => {
    const oldRequest = deferred<DaemonSessionTasksStatus>();
    const runningMonitor = monitor('replacement-monitor', 'running');
    sdkMock.actions.getTasks
      .mockReturnValueOnce(oldRequest.promise)
      .mockResolvedValueOnce(snapshot('session-a', [runningMonitor]));

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    sdkMock.ownerVersion += 1;
    await rerenderHarness();

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(latestTasks).toEqual([runningMonitor]);

    await act(async () => {
      oldRequest.resolve(
        snapshot('session-a', [monitor('stale-monitor', 'completed')]),
      );
      await oldRequest.promise;
    });
    expect(latestTasks).toEqual([runningMonitor]);
  });

  it('opens the shared snapshot channel for scheduled-task activity without a second request path', async () => {
    taskActivityKey = '';
    sdkMock.actions.getTasks.mockResolvedValue({
      ...snapshot('session-a'),
      scheduledTasks: [
        {
          id: 'session-wakeup-1',
          source: 'wakeup',
          cronExpr: '@wakeup',
          prompt: 'continue checking',
          recurring: false,
          createdAt: 100,
          expiresAt: null,
          lastFiredAt: null,
          nextRunAt: 10_000,
        },
      ],
    });
    await renderHarness();
    expect(sdkMock.actions.getTasks).not.toHaveBeenCalled();

    scheduledTaskActivityKey = 'wakeup:create:completed';
    await rerenderHarness();

    expect(sdkMock.actions.getTasks).toHaveBeenCalledExactlyOnceWith({
      silent: true,
    });
    expect(scheduledTasksHandler).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ id: 'session-wakeup-1', source: 'wakeup' }),
    ]);
  });

  it('keeps the background-task cadence when schedules are also pending', async () => {
    vi.useFakeTimers();
    sdkMock.actions.getTasks.mockResolvedValue({
      ...snapshot('session-a', [monitor('monitor-live', 'running')]),
      scheduledTasks: [
        {
          id: 'pending-cron',
          source: 'cron',
          cronExpr: '*/5 * * * *',
          prompt: 'keep polling',
          recurring: true,
          createdAt: 100,
          expiresAt: null,
          lastFiredAt: null,
          nextRunAt: 90_000,
          enabled: true,
        },
      ],
    });
    taskActivityActive = true;
    scheduledTaskActivityKey = 'create-cron';
    await renderHarness();

    await act(() => vi.advanceTimersByTimeAsync(2_999));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(3);
  });

  it('uses a bounded 30-second cadence for pending schedules and settles after an external stop', async () => {
    vi.useFakeTimers();
    let pending = true;
    sdkMock.actions.getTasks.mockImplementation(() => {
      const result = snapshot('session-a', [
        monitor('settled-background', 'completed'),
      ]);
      result.scheduledTasks = pending
        ? [
            {
              id: 'pending-wakeup',
              source: 'wakeup',
              cronExpr: '@wakeup',
              prompt: 'continue checking',
              recurring: false,
              createdAt: 100,
              expiresAt: null,
              lastFiredAt: null,
              nextRunAt: 90_000,
              enabled: true,
            },
          ]
        : [];
      return Promise.resolve(result);
    });
    taskActivityKey = 'scheduled-activity';
    scheduledTaskActivityKey = 'create-wakeup';
    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(29_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    pending = false;
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(scheduledTasksHandler).toHaveBeenLastCalledWith([]);

    // Even with a retained terminal task row, the external stop is observed
    // before polling settles; no later read may resurrect it.
    await act(() => vi.advanceTimersByTimeAsync(9_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  });

  it('re-syncs immediately when scheduledTaskActivityKey changes while polling at 30s cadence', async () => {
    vi.useFakeTimers();
    sdkMock.actions.getTasks.mockImplementation(() => {
      const result = snapshot('session-a', []);
      result.scheduledTasks = [
        {
          id: 'active-cron',
          source: 'cron',
          cronExpr: '*/5 * * * *',
          prompt: 'watch',
          recurring: true,
          createdAt: 100,
          expiresAt: null,
          lastFiredAt: null,
          nextRunAt: 90_000,
          enabled: true,
        },
      ];
      return Promise.resolve(result);
    });
    scheduledTaskActivityKey = 'create-1';
    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    // Settled at the 30s cadence; a new cron_delete/cron_create bumps
    // scheduledTaskActivityKey and must trigger an immediate refresh without
    // waiting for the 30s timer.
    scheduledTaskActivityKey = 'create-1|delete-1';
    await rerenderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  });

  it('fetches and polls immediately on cold start when taskActivityKey is empty but hasRunningBackgroundTasks is true', async () => {
    taskActivityKey = '';
    taskActivityActive = false;
    hasRunningBackgroundTasks = true;
    const runningShell: DaemonSessionTaskStatus = {
      kind: 'shell',
      id: 'shell-cold',
      label: 'Watch CI',
      description: 'Watch PR checks',
      status: 'running',
      startTime: Date.now(),
      runtimeMs: 12_000,
      command: 'node ~/.qwen/scripts/gh-pr-watch.mjs 20427',
      cwd: '/work/qwen-code',
    };
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [runningShell]),
    );

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    expect(latestTasks).toEqual([runningShell]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  });

  it('wakes polling on false -> true transition and settles on true -> false', async () => {
    taskActivityKey = '';
    taskActivityActive = false;
    hasRunningBackgroundTasks = false;
    const running = monitor('m-wake', 'running');
    const finished = monitor('m-wake', 'completed');
    sdkMock.actions.getTasks
      .mockResolvedValueOnce(snapshot('session-a', [running]))
      .mockResolvedValueOnce(snapshot('session-a', [finished]));

    await renderHarness();
    expect(sdkMock.actions.getTasks).not.toHaveBeenCalled();

    hasRunningBackgroundTasks = true;
    await rerenderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    expect(latestTasks).toEqual([running]);

    hasRunningBackgroundTasks = false;
    await rerenderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(latestTasks).toEqual([finished]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  });

  it('keeps polling while hasRunningBackgroundTasks stays true across sequential tasks', async () => {
    taskActivityKey = '';
    taskActivityActive = false;
    hasRunningBackgroundTasks = true;
    const runningA = monitor('bg-A', 'running');
    const doneA = monitor('bg-A', 'completed');
    const runningB = monitor('bg-B', 'running');
    sdkMock.actions.getTasks
      .mockResolvedValueOnce(snapshot('session-a', [runningA]))
      .mockResolvedValueOnce(snapshot('session-a', [doneA]))
      .mockResolvedValue(snapshot('session-a', [runningB]));

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    expect(latestTasks).toEqual([runningA]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(latestTasks).toEqual([doneA]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(3);
    expect(latestTasks).toEqual([runningB]);
  });

  it('keeps polling through empty snapshots while hasRunningBackgroundTasks stays true', async () => {
    taskActivityKey = '';
    taskActivityActive = false;
    hasRunningBackgroundTasks = true;
    const runningB = monitor('bg-B', 'running');
    let calls = 0;
    sdkMock.actions.getTasks.mockImplementation(async () => {
      calls += 1;
      return calls <= 4
        ? snapshot('session-a', [])
        : snapshot('session-a', [runningB]);
    });

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    expect(latestTasks).toEqual([]);

    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
    }
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(5);
    expect(latestTasks).toEqual([runningB]);
  });

  it('cleans up stale session responses and resumes polling cleanly across session switches and disconnects', async () => {
    taskActivityKey = '';
    taskActivityActive = false;
    hasRunningBackgroundTasks = true;
    const reqA = deferred<DaemonSessionTasksStatus>();
    const runningB = monitor('m-b', 'running');
    sdkMock.actions.getTasks
      .mockReturnValueOnce(reqA.promise)
      .mockResolvedValue(snapshot('session-b', [runningB]));

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    sessionId = 'session-b';
    sdkMock.ownerVersion += 1;
    await rerenderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(latestTasks).toEqual([runningB]);

    // Late response for session-a must not overwrite session-b tasks.
    await act(async () => {
      reqA.resolve(snapshot('session-a', [monitor('m-a', 'running')]));
      await reqA.promise;
    });
    expect(latestTasks).toEqual([runningB]);

    // Disconnect pauses polling; reconnect resumes immediately while flag stays true.
    connected = false;
    await rerenderHarness();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);

    connected = true;
    await rerenderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(3);
  });
});
