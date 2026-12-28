// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSubSessionTaskStatus as Task } from '@qwen-code/sdk/daemon';
import { useSubSessionAttention } from './use-sub-session-attention';

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    kind: 'session',
    id,
    sessionId: `child-${id}`,
    workspaceCwd: '/work/qwen-code',
    label: `Worker ${id}`,
    status: 'failed',
    startTime: 1000,
    runtimeMs: 500,
    endTime: 1500,
    byPerson: false,
    ...overrides,
  };
}

type Attention = ReturnType<typeof useSubSessionAttention>;

function Probe({
  tasks,
  daemon,
  parent,
  api,
}: {
  tasks: readonly Task[];
  daemon: string | undefined;
  parent: string | undefined;
  api: { current?: Attention };
}) {
  api.current = useSubSessionAttention(tasks, daemon, parent);
  return null;
}

function storageKey(daemon: string, parent: string) {
  return `qwen:sub-session-ack:${JSON.stringify([daemon, parent])}`;
}

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  window.localStorage.clear();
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
  vi.restoreAllMocks();
});

describe('useSubSessionAttention', () => {
  it('scopes acknowledgements by daemon and parent and ignores non-terminal tasks', () => {
    const failed = makeTask('f');
    const running = makeTask('r', { status: 'running', endTime: undefined });
    const waiting = makeTask('w', {
      status: 'running',
      waitingForInput: true,
      endTime: undefined,
    });
    const api: { current?: Attention } = {};
    const tasks = [failed, running, waiting];

    const render = (daemon: string, parent: string) =>
      act(() =>
        root!.render(
          <Probe tasks={tasks} daemon={daemon} parent={parent} api={api} />,
        ),
      );

    render('https://daemon-a', 'parent-1');
    expect(api.current!.acknowledged.size).toBe(0);
    act(() => api.current!.acknowledge!([waiting]));
    expect(api.current!.acknowledged.size).toBe(0);
    act(() => api.current!.acknowledge!([failed]));
    expect([...api.current!.acknowledged]).toEqual([failed]);

    act(() => root!.render(null));
    render('https://daemon-a', 'parent-1');
    expect([...api.current!.acknowledged]).toEqual([failed]);

    render('https://daemon-a', 'parent-2');
    expect(api.current!.acknowledged.size).toBe(0);

    render('https://daemon-b', 'parent-1');
    expect(api.current!.acknowledged.size).toBe(0);

    expect(
      window.localStorage.getItem(storageKey('https://daemon-a', 'parent-1')),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(storageKey('https://daemon-b', 'parent-1')),
    ).toBeNull();
  });

  it('withholds the acknowledgement control while the parent key is unresolved', () => {
    const failed = makeTask('f');
    const api: { current?: Attention } = {};
    act(() =>
      root!.render(
        <Probe
          tasks={[failed]}
          daemon="https://daemon-a"
          parent={undefined}
          api={api}
        />,
      ),
    );
    expect(api.current!.acknowledge).toBeUndefined();
    expect(api.current!.acknowledged.size).toBe(0);
  });

  it('syncs acknowledgements from another tab and keeps them when switching back', () => {
    const first = makeTask('f1');
    const second = makeTask('f2');
    const tasks = [first, second];
    const api: { current?: Attention } = {};
    const render = (parent: string) =>
      act(() =>
        root!.render(
          <Probe
            tasks={tasks}
            daemon="https://daemon-a"
            parent={parent}
            api={api}
          />,
        ),
      );

    render('parent-1');
    act(() => api.current!.acknowledge!([first]));
    expect([...api.current!.acknowledged]).toEqual([first]);

    const otherContainer = document.createElement('div');
    document.body.appendChild(otherContainer);
    const otherRoot = createRoot(otherContainer);
    const otherApi: { current?: Attention } = {};
    try {
      act(() =>
        otherRoot.render(
          <Probe
            tasks={tasks}
            daemon="https://daemon-a"
            parent="parent-1"
            api={otherApi}
          />,
        ),
      );
      act(() => otherApi.current!.acknowledge!([second]));
    } finally {
      act(() => otherRoot.unmount());
      otherContainer.remove();
    }

    expect([...api.current!.acknowledged]).toEqual([first]);
    act(() =>
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: storageKey('https://daemon-a', 'parent-1'),
        }),
      ),
    );
    expect([...api.current!.acknowledged]).toEqual([first, second]);

    render('parent-2');
    expect(api.current!.acknowledged.size).toBe(0);
    render('parent-1');
    expect([...api.current!.acknowledged]).toEqual([first, second]);
  });

  it('keeps an acknowledged attempt acknowledged when contact state changes', () => {
    const failed = makeTask('f');
    const unknown = { ...failed, lostContact: true };
    const api: { current?: Attention } = {};
    const render = (task: Task) =>
      act(() =>
        root!.render(
          <Probe
            tasks={[task]}
            daemon="https://daemon-a"
            parent="parent-1"
            api={api}
          />,
        ),
      );
    render(unknown);
    act(() => api.current!.acknowledge!([unknown]));
    expect([...api.current!.acknowledged]).toEqual([unknown]);
    render(failed);
    expect([...api.current!.acknowledged]).toEqual([failed]);
    render(unknown);
    expect([...api.current!.acknowledged]).toEqual([unknown]);
  });

  it('reconciles a concurrent write from another tab instead of losing local acknowledgements', () => {
    const first = makeTask('f1');
    const second = makeTask('f2');
    const third = makeTask('f3');
    const tasks = [first, second, third];
    const api: { current?: Attention } = {};
    act(() =>
      root!.render(
        <Probe
          tasks={tasks}
          daemon="https://daemon-a"
          parent="parent-1"
          api={api}
        />,
      ),
    );
    act(() => api.current!.acknowledge!([first]));

    const key = storageKey('https://daemon-a', 'parent-1');
    const versionOf = (task: Task) =>
      JSON.stringify([
        task.daemonLink,
        task.sessionId,
        task.id,
        task.startTime,
        task.status,
        task.endTime,
      ]);
    const secondVersion = versionOf(second);
    window.localStorage.setItem(key, JSON.stringify([secondVersion]));
    act(() => window.dispatchEvent(new StorageEvent('storage', { key })));

    const reconciled = JSON.parse(window.localStorage.getItem(key)!);
    expect(reconciled).toHaveLength(2);
    expect(reconciled).toContain(secondVersion);
    expect([...api.current!.acknowledged]).toHaveLength(2);

    const thirdVersion = versionOf(third);
    window.localStorage.setItem(key, JSON.stringify([thirdVersion]));
    act(() => window.dispatchEvent(new StorageEvent('storage', { key })));

    const reconciledAgain = JSON.parse(window.localStorage.getItem(key)!);
    expect(reconciledAgain).toHaveLength(3);
    expect(reconciledAgain).toContain(secondVersion);
    expect(reconciledAgain).toContain(thirdVersion);
    expect([...api.current!.acknowledged]).toHaveLength(3);
  });

  it('keeps the current view usable when storage is unavailable', () => {
    const failed = makeTask('f');
    const second = makeTask('g');
    const api: { current?: Attention } = {};
    const render = (parent: string) =>
      act(() =>
        root!.render(
          <Probe
            tasks={[failed, second]}
            daemon="https://daemon-a"
            parent={parent}
            api={api}
          />,
        ),
      );

    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new DOMException('quota', 'QuotaExceededError');
      });
    render('parent-write-fails');
    act(() => {
      api.current!.acknowledge!([failed]);
      api.current!.acknowledge!([second]);
    });
    expect([...api.current!.acknowledged]).toEqual([failed, second]);
    setItem.mockRestore();

    act(() => root!.render(null));
    render('parent-write-fails');
    expect(api.current!.acknowledged.size).toBe(0);

    const getItem = vi
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
    render('parent-read-fails');
    expect(api.current!.acknowledged.size).toBe(0);
    getItem.mockRestore();
  });
});
