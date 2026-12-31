// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionShellTaskStatus } from '@qwen-code/sdk/daemon';
import {
  OptionalShellDetailsProvider,
  SessionShellDetailsProvider,
  ShellDetailsOpenerProvider,
  ShellDetailsProvider,
  openShellDetailsOnce,
  useShellDetails,
  useShellDetailsOpener,
  type ShellDetailsContextValue,
} from './shellDetailsContext';

function makeShellTask(
  id = 'bg_1234',
  overrides: Partial<DaemonSessionShellTaskStatus> = {},
): DaemonSessionShellTaskStatus {
  return {
    kind: 'shell',
    id,
    label: 'gh-pr-watch',
    description: 'Watch PR CI',
    command: 'node ~/.qwen/scripts/gh-pr-watch.mjs 20346',
    cwd: '/tmp/repo',
    status: 'running',
    startTime: 1_000,
    runtimeMs: 12_000,
    pid: 4321,
    ...overrides,
  };
}

describe('shellDetailsContext', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  it('serves live snapshots via getTask and opens directly from cached tasks', async () => {
    const task = makeShellTask('bg_live');
    const getTasks = vi.fn();
    const onOpenShell = vi.fn();
    const actions = { getTasks } as unknown as DaemonSessionActions;
    let latest: ShellDetailsContextValue | undefined;

    function Probe() {
      latest = useShellDetails();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <SessionShellDetailsProvider
          tasks={[task]}
          sessionId="sess-1"
          sessionActions={actions}
          onOpenShell={onOpenShell}
        >
          <Probe />
        </SessionShellDetailsProvider>,
      );
    });

    expect(latest?.getTask('bg_live')).toEqual(task);
    expect(latest?.getTask('bg_missing')).toBeUndefined();

    const opened = await latest!.onOpen({ taskId: 'bg_live' });
    expect(opened).toBe(true);
    expect(getTasks).not.toHaveBeenCalled();
    expect(onOpenShell).toHaveBeenCalledWith(task, 'sess-1', actions);
  });

  it('falls back to sessionActions.getTasks and guards against session switch races', async () => {
    const remoteTask = makeShellTask('bg_remote');
    let resolveTasks:
      | ((value: {
          sessionId: string;
          tasks: DaemonSessionShellTaskStatus[];
        }) => void)
      | undefined;
    const getTasks = vi.fn(
      () =>
        new Promise<{
          sessionId: string;
          tasks: DaemonSessionShellTaskStatus[];
        }>((resolve) => {
          resolveTasks = resolve;
        }),
    );
    const onOpenShell = vi.fn();
    const actions = { getTasks } as unknown as DaemonSessionActions;
    let latest: ShellDetailsContextValue | undefined;

    function Probe() {
      latest = useShellDetails();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderWithSession = (sessionId: string) => {
      act(() => {
        root!.render(
          <SessionShellDetailsProvider
            tasks={[]}
            sessionId={sessionId}
            sessionActions={actions}
            onOpenShell={onOpenShell}
          >
            <Probe />
          </SessionShellDetailsProvider>,
        );
      });
    };

    renderWithSession('sess-a');
    const pending = latest!.onOpen({ taskId: 'bg_remote' });
    // Switch to another session while getTasks is still in flight.
    renderWithSession('sess-b');
    resolveTasks?.({ sessionId: 'sess-a', tasks: [remoteTask] });
    expect(await pending).toBe(false);
    expect(onOpenShell).not.toHaveBeenCalled();

    // Rejects a mismatched snapshot.sessionId even when the active session did not change.
    const mismatched = latest!.onOpen({ taskId: 'bg_remote' });
    resolveTasks?.({ sessionId: 'sess-other', tasks: [remoteTask] });
    expect(await mismatched).toBe(false);
    expect(onOpenShell).not.toHaveBeenCalled();

    // When the session stays active and snapshot matches, open the shell panel.
    const second = latest!.onOpen({ taskId: 'bg_remote' });
    resolveTasks?.({ sessionId: 'sess-b', tasks: [remoteTask] });
    expect(await second).toBe(true);
    expect(onOpenShell).toHaveBeenCalledWith(remoteTask, 'sess-b', actions);
  });

  it('deduplicates concurrent open requests in openShellDetailsOnce', async () => {
    const onUnavailable = vi.fn();
    const requestRef: { current: object | null } = { current: null };
    let resolveOpen!: (opened: boolean) => void;
    const open = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveOpen = resolve;
        }),
    );

    openShellDetailsOnce(requestRef, open, onUnavailable);
    openShellDetailsOnce(requestRef, open, onUnavailable);
    expect(open).toHaveBeenCalledTimes(1);

    resolveOpen(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(requestRef.current).toBeNull();
    expect(onUnavailable).not.toHaveBeenCalled();

    const nextOpen = vi.fn().mockResolvedValue(true);
    openShellDetailsOnce(requestRef, nextOpen, onUnavailable);
    expect(nextOpen).toHaveBeenCalledTimes(1);
  });

  it('propagates ShellDetailsOpenerProvider and leaves OptionalShellDetailsProvider transparent when undefined', () => {
    const opener = vi.fn();
    let readOpener: unknown;
    let readDetails: unknown = 'sentinel';

    function Probe() {
      readOpener = useShellDetailsOpener();
      readDetails = useShellDetails();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <ShellDetailsOpenerProvider onOpenShell={opener}>
          <OptionalShellDetailsProvider value={undefined}>
            <Probe />
          </OptionalShellDetailsProvider>
        </ShellDetailsOpenerProvider>,
      );
    });

    expect(readOpener).toBe(opener);
    expect(readDetails).toBeUndefined();
  });

  it('ShellDetailsProvider exposes only the shell-opener fields', () => {
    const onOpen = vi.fn().mockResolvedValue(true);
    const getTask = vi.fn().mockReturnValue(undefined);
    let latest: ShellDetailsContextValue | undefined;

    function Probe() {
      latest = useShellDetails();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <ShellDetailsProvider onOpen={onOpen} getTask={getTask} canOpen>
          <Probe />
        </ShellDetailsProvider>,
      );
    });

    expect(latest).toEqual({ onOpen, getTask, canOpen: true });
    expect(latest?.sessionId).toBeUndefined();
    expect(latest?.runningShells).toBeUndefined();
  });

  it('refreshes snapshotAt only when the task snapshot changes', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const task = makeShellTask('bg_1a2b3c4d');
      const tasks = [task];
      const actions = {
        getTasks: vi.fn(),
      } as unknown as DaemonSessionActions;
      let latest: ShellDetailsContextValue | undefined;

      function Probe() {
        latest = useShellDetails();
        return null;
      }

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      const render = (
        nextTasks: DaemonSessionShellTaskStatus[],
        sessionActions: DaemonSessionActions,
      ) => {
        act(() => {
          root!.render(
            <SessionShellDetailsProvider
              tasks={nextTasks}
              sessionId="sess-snapshot"
              sessionActions={sessionActions}
              onOpenShell={() => undefined}
            >
              <Probe />
            </SessionShellDetailsProvider>,
          );
        });
      };

      render(tasks, actions);
      expect(latest?.snapshotAt).toBe(1_000);
      vi.setSystemTime(20_000);
      render(tasks, { getTasks: vi.fn() } as unknown as DaemonSessionActions);
      expect(latest?.snapshotAt).toBe(1_000);
      render([task], actions);
      expect(latest?.snapshotAt).toBe(20_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count legacy tasks without isBackgrounded as confirmed background shells', () => {
    const legacy = makeShellTask('bg_1a2b3c4d');
    delete legacy.isBackgrounded;
    let latest: ShellDetailsContextValue | undefined;

    function Probe() {
      latest = useShellDetails();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <SessionShellDetailsProvider
          tasks={[legacy]}
          sessionId="sess-legacy"
          sessionActions={
            { getTasks: vi.fn() } as unknown as DaemonSessionActions
          }
          onOpenShell={undefined}
        >
          <Probe />
        </SessionShellDetailsProvider>,
      );
    });

    expect(latest?.runningShells).toEqual([]);
  });

  it('sets canOpen=false when live tasks exist without an opener callback', () => {
    const task = makeShellTask('bg_ro');
    let latest: ReturnType<typeof useShellDetails>;

    function Probe() {
      latest = useShellDetails();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <SessionShellDetailsProvider
          tasks={[task]}
          sessionId="sess-ro"
          sessionActions={
            {
              getTasks: vi.fn(),
            } as unknown as DaemonSessionActions
          }
          onOpenShell={undefined}
        >
          <Probe />
        </SessionShellDetailsProvider>,
      );
    });

    expect(latest?.getTask('bg_ro')).toBe(task);
    expect(latest?.canOpen).toBe(false);
  });
});
