/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonChannelEventList } from '../types.js';

const { actions, client, context, qualifiedWorkspace } = vi.hoisted(() => {
  const qualifiedWorkspace = { workspaceChannelEvents: vi.fn() };
  const client = { workspaceByCwd: vi.fn(() => qualifiedWorkspace) };
  return {
    actions: { listChannelEvents: vi.fn() },
    client,
    context: {
      current: { workspaceCwd: '/workspace-a' as string | undefined },
    },
    qualifiedWorkspace,
  };
});

vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspace: () => ({
    ...context.current,
    client,
    actions,
  }),
}));

const { useDaemonChannelEvents } = await import('./useDaemonChannelEvents.js');

function journal(channel: string): DaemonChannelEventList {
  return {
    events: [
      {
        at: '2026-11-02T00:00:00.000Z',
        channel,
        type: 'poll',
        outcome: 'ok',
      },
    ],
    truncated: false,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useDaemonChannelEvents', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    context.current = { workspaceCwd: '/workspace-a' };
    actions.listChannelEvents.mockReset();
    qualifiedWorkspace.workspaceChannelEvents.mockReset();
    client.workspaceByCwd.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('restores displaced activity once per workspace without reviving stale session links', async () => {
    const read = qualifiedWorkspace.workspaceChannelEvents;
    const quiet = journal('quiet').events[0]!;
    const task = {
      ...quiet,
      channel: 'busy',
      type: 'task',
      outcome: 'delivered',
    };
    read
      .mockResolvedValueOnce({ events: Array(500).fill(task), truncated: true })
      .mockResolvedValueOnce({
        events: [
          {
            ...quiet,
            type: 'outbound',
            outcome: 'posted',
            sessionId: 'old',
            sessionWorkspaceCwd: '/workspace-b',
          },
        ],
        truncated: false,
      });
    let result: ReturnType<typeof useDaemonChannelEvents> | undefined;
    function Probe() {
      result = useDaemonChannelEvents({
        workspaceCwd: '/workspace-b',
        types: ['inbound', 'outbound', 'poll', 'task'],
        limit: 500,
        activityLimit: 200,
      });
      return null;
    }
    await act(async () => root.render(<Probe />));
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith({
      types: ['inbound', 'outbound', 'poll'],
      limit: 200,
    });
    expect(actions.listChannelEvents).not.toHaveBeenCalled();
    expect(result?.data?.events).toHaveLength(500);
    expect(result?.activity?.[0]?.channel).toBe('quiet');

    const fresh = {
      events: [
        {
          ...quiet,
          at: '2026-11-03T00:00:00.000Z',
          type: 'inbound' as const,
          outcome: 'accepted',
          sessionId: 'new',
        },
        { ...task, at: '2026-11-03T00:00:01.000Z' },
      ],
      truncated: true,
    };
    read
      .mockResolvedValueOnce(fresh)
      .mockRejectedValueOnce(new Error('activity unavailable'));
    await act(async () => {
      await result!.reload();
    });
    expect(read).toHaveBeenCalledTimes(4);
    expect(result?.data).toEqual(fresh);
    expect(result?.activity).toBeNull();
    expect(result?.error).toBeFalsy();
  });

  it('reuses restored activity across unchanged crowded polls', async () => {
    const read = qualifiedWorkspace.workspaceChannelEvents;
    const quiet = {
      ...journal('quiet').events[0]!,
      type: 'inbound' as const,
      outcome: 'accepted',
    };
    const task = {
      ...journal('busy').events[0]!,
      type: 'task' as const,
      outcome: 'delivered',
    };
    const shared = { events: Array(500).fill(task), truncated: true };
    const activity = { events: [quiet], truncated: false };
    read
      .mockResolvedValueOnce(shared)
      .mockResolvedValueOnce(activity)
      .mockResolvedValueOnce(shared)
      .mockResolvedValueOnce({
        events: [quiet, ...Array(499).fill(task)],
        truncated: true,
      })
      .mockResolvedValueOnce(activity);
    let result: ReturnType<typeof useDaemonChannelEvents> | undefined;
    function Probe() {
      result = useDaemonChannelEvents({
        workspaceCwd: '/workspace-b',
        types: ['inbound', 'outbound', 'poll', 'task'],
        limit: 500,
        activityLimit: 200,
      });
      return null;
    }
    await act(async () => root.render(<Probe />));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => {
      await result!.reload();
    });
    expect(read).toHaveBeenCalledTimes(3);
    expect(result?.activity?.[0]?.channel).toBe('quiet');
    await act(async () => {
      await result!.reload();
    });
    expect(read).toHaveBeenCalledTimes(5);
    expect(result?.activity?.[0]?.channel).toBe('quiet');
  });

  it('does not backfill complete, taskless or full non-task windows', async () => {
    const read = qualifiedWorkspace.workspaceChannelEvents;
    const task = {
      ...journal('busy').events[0]!,
      type: 'task' as const,
      outcome: 'delivered',
    };
    const activity = {
      ...journal('quiet').events[0]!,
      type: 'inbound' as const,
      outcome: 'accepted',
    };
    const cases = [
      {
        events: [task],
        truncated: false,
        types: ['inbound', 'outbound', 'poll', 'task'] as const,
      },
      {
        events: [...Array(200).fill(activity), ...Array(300).fill(task)],
        truncated: true,
        types: ['inbound', 'outbound', 'poll', 'task'] as const,
      },
      {
        events: [task],
        truncated: true,
        types: ['inbound', 'outbound', 'poll'] as const,
      },
    ];
    let probe = 0;
    function Probe({ id }: { id: number }) {
      useDaemonChannelEvents({
        workspaceCwd: '/workspace-b',
        types: cases[id]!.types,
        limit: 500,
        activityLimit: 200,
      });
      return null;
    }
    for (const [index, item] of cases.entries()) {
      read.mockReset();
      read.mockResolvedValueOnce({
        events: item.events,
        truncated: item.truncated,
      });
      probe += 1;
      await act(async () => root.render(<Probe key={probe} id={index} />));
      expect(read).toHaveBeenCalledTimes(1);
    }
  });

  it('hides restored activity while the next query is pending', async () => {
    const read = qualifiedWorkspace.workspaceChannelEvents;
    const task = {
      ...journal('busy').events[0]!,
      type: 'task' as const,
      outcome: 'delivered',
    };
    const activity = {
      ...journal('quiet').events[0]!,
      type: 'inbound' as const,
      outcome: 'accepted',
    };
    const pending = deferred<DaemonChannelEventList>();
    read
      .mockResolvedValueOnce({ events: Array(500).fill(task), truncated: true })
      .mockResolvedValueOnce({ events: [activity], truncated: false })
      .mockReturnValueOnce(pending.promise);
    let result: ReturnType<typeof useDaemonChannelEvents> | undefined;
    function Probe({ cwd }: { cwd: string }) {
      result = useDaemonChannelEvents({
        workspaceCwd: cwd,
        types: ['inbound', 'outbound', 'poll', 'task'],
        limit: 500,
        activityLimit: 200,
      });
      return null;
    }
    await act(async () => root.render(<Probe cwd="/a" />));
    expect(result?.activity?.[0]?.channel).toBe('quiet');
    await act(async () => root.render(<Probe cwd="/b" />));
    expect(result?.data).toBeUndefined();
    expect(result?.activity).toBeUndefined();
    await act(async () => {
      pending.resolve(journal('beta'));
    });
    expect(result?.data?.events[0]?.channel).toBe('beta');
    expect(result?.activity).toBeUndefined();
  });

  it('forwards bounded activity filters and does not refetch equal query values', async () => {
    actions.listChannelEvents.mockResolvedValue(journal('alpha-bot'));
    let result: ReturnType<typeof useDaemonChannelEvents> | undefined;

    function TestComponent({
      types,
      limit,
    }: {
      types: readonly ('inbound' | 'outbound' | 'poll')[];
      limit: number;
    }) {
      result = useDaemonChannelEvents({
        workspaceCwd: '/workspace-a',
        types,
        limit,
      });
      return null;
    }

    await act(async () =>
      root.render(
        <TestComponent types={['inbound', 'outbound', 'poll']} limit={200} />,
      ),
    );
    expect(result?.data?.events).toHaveLength(1);
    expect(actions.listChannelEvents).toHaveBeenLastCalledWith({
      limit: 200,
      types: ['inbound', 'outbound', 'poll'],
    });
    const calls = actions.listChannelEvents.mock.calls.length;
    await act(async () =>
      root.render(
        <TestComponent types={['inbound', 'outbound', 'poll']} limit={200} />,
      ),
    );
    expect(actions.listChannelEvents).toHaveBeenCalledTimes(calls);
    await act(async () =>
      root.render(<TestComponent types={['poll']} limit={50} />),
    );
    expect(actions.listChannelEvents).toHaveBeenLastCalledWith({
      limit: 50,
      types: ['poll'],
    });
  });

  it('hides the previous workspace events while the next request is pending', async () => {
    actions.listChannelEvents.mockResolvedValue(journal('alpha-bot'));
    const pending = deferred<DaemonChannelEventList>();
    qualifiedWorkspace.workspaceChannelEvents.mockReturnValue(pending.promise);
    let result: ReturnType<typeof useDaemonChannelEvents> | undefined;

    function TestComponent({ cwd }: { cwd: string }) {
      result = useDaemonChannelEvents({ workspaceCwd: cwd });
      return null;
    }

    await act(async () =>
      root.render((<TestComponent cwd="/workspace-a" />) as ReactNode),
    );
    expect(result?.data?.events.map((event) => event.channel)).toEqual([
      'alpha-bot',
    ]);

    await act(async () =>
      root.render((<TestComponent cwd="/workspace-b" />) as ReactNode),
    );
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/workspace-b');
    expect(result?.data).toBeUndefined();
    expect(result?.loading).toBe(true);

    await act(async () => {
      pending.resolve(journal('beta-bot'));
    });
    expect(result?.data?.events.map((event) => event.channel)).toEqual([
      'beta-bot',
    ]);
  });

  it('hides the previous workspace events when the next request fails', async () => {
    actions.listChannelEvents.mockResolvedValue(journal('alpha-bot'));
    const failing = deferred<DaemonChannelEventList>();
    qualifiedWorkspace.workspaceChannelEvents.mockReturnValue(failing.promise);
    let result: ReturnType<typeof useDaemonChannelEvents> | undefined;

    function TestComponent({ cwd }: { cwd: string }) {
      result = useDaemonChannelEvents({ workspaceCwd: cwd });
      return null;
    }

    await act(async () =>
      root.render((<TestComponent cwd="/workspace-a" />) as ReactNode),
    );
    expect(result?.data?.events).toHaveLength(1);

    await act(async () =>
      root.render((<TestComponent cwd="/workspace-b" />) as ReactNode),
    );
    await act(async () => {
      failing.reject(new Error('workspace-b unavailable'));
    });

    expect(result?.data).toBeUndefined();
    expect(result?.error?.message).toBe('workspace-b unavailable');
  });

  it('does not poll while the tab is hidden and resumes when it is visible', async () => {
    const setVisibility = (value: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => value,
      });
    };
    actions.listChannelEvents.mockResolvedValue(journal('alpha-bot'));

    function TestComponent() {
      useDaemonChannelEvents({ workspaceCwd: '/workspace-a' });
      return null;
    }

    vi.useFakeTimers();
    setVisibility('hidden');
    try {
      await act(async () => root.render((<TestComponent />) as ReactNode));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(actions.listChannelEvents).not.toHaveBeenCalled();

      setVisibility('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(actions.listChannelEvents).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(actions.listChannelEvents).toHaveBeenCalledTimes(2);

      setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(actions.listChannelEvents).toHaveBeenCalledTimes(2);
    } finally {
      setVisibility('visible');
      vi.useRealTimers();
    }
  });

  it('keeps one polling loop when visibility is restored mid-request', async () => {
    const setVisibility = (value: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => value,
      });
    };
    // Every request stays pending until the test releases it, so a visibility
    // restore lands in the middle of an in-flight cycle.
    const pending: Array<{ resolve: (value: DaemonChannelEventList) => void }> =
      [];
    actions.listChannelEvents.mockImplementation(() => {
      const d = deferred<DaemonChannelEventList>();
      pending.push(d);
      return d.promise;
    });

    function TestComponent() {
      useDaemonChannelEvents({ workspaceCwd: '/workspace-a' });
      return null;
    }
    const release = async () => {
      const d = pending.shift();
      expect(d).toBeDefined();
      await act(async () => {
        d!.resolve(journal('alpha-bot'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    };

    vi.useFakeTimers();
    setVisibility('visible');
    try {
      await act(async () => root.render((<TestComponent />) as ReactNode));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(actions.listChannelEvents).toHaveBeenCalledTimes(1);

      // Three overlapping hide/show cycles while that request is pending. Each
      // one used to start another run, and every run schedules its own timer.
      for (let cycle = 0; cycle < 3; cycle += 1) {
        setVisibility('hidden');
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
        setVisibility('visible');
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
      }
      expect(actions.listChannelEvents).toHaveBeenCalledTimes(1);

      await release();
      // One request per interval, not one per overlapping cycle.
      for (let interval = 0; interval < 3; interval += 1) {
        const before = actions.listChannelEvents.mock.calls.length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5_000);
        });
        expect(actions.listChannelEvents.mock.calls.length - before).toBe(1);
        await release();
      }
      expect(pending).toHaveLength(0);
    } finally {
      setVisibility('visible');
      vi.useRealTimers();
    }
  });
});
