// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Suspense, act, startTransition, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import { usePrWatchTasks } from './use-pr-watch-tasks';

interface ProbeConfig {
  workspaceIds: ReadonlyArray<string>;
  suspended: boolean;
}

type TaskActions = Parameters<typeof usePrWatchTasks>[0];
type TaskResolver = (items: DaemonScheduledTask[]) => void;

const EMPTY_LISTS = new Map();
let updateConfig: (next: ProbeConfig) => void = () => undefined;
let root: Root;
let container: HTMLDivElement;

const probeText = (testId: 'pending' | 'tasks') =>
  container.querySelector(`[data-testid="${testId}"]`)?.textContent;

function deferredList() {
  const resolvers: TaskResolver[] = [];
  const listScheduledTasks = vi.fn(
    () =>
      new Promise<DaemonScheduledTask[]>((resolve) => {
        resolvers.push(resolve);
      }),
  );
  return {
    actions: { listScheduledTasks } as unknown as TaskActions,
    listScheduledTasks,
    resolvers,
  };
}

function Probe({
  actions,
  workspaceIds,
  suspended,
}: {
  actions: TaskActions;
  workspaceIds: ReadonlyArray<string>;
  suspended: boolean;
}) {
  const state = usePrWatchTasks(actions, workspaceIds, EMPTY_LISTS);
  if (suspended) {
    throw new Promise<void>(() => undefined);
  }
  return (
    <>
      <span data-testid="pending">{[...state.pendingKeys].join(',')}</span>
      <span data-testid="tasks">{[...state.tasks.keys()].join(',')}</span>
    </>
  );
}

function Harness({ actions }: { actions: TaskActions }) {
  const [config, setConfig] = useState<ProbeConfig>({
    workspaceIds: ['a'],
    suspended: false,
  });
  updateConfig = setConfig;
  return (
    <Suspense fallback={<span data-testid="fallback" />}>
      <Probe
        actions={actions}
        workspaceIds={config.workspaceIds}
        suspended={config.suspended}
      />
    </Suspense>
  );
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it('keeps task rows settled across a suspended workspace-key render that never commits', async () => {
  const { actions, listScheduledTasks, resolvers } = deferredList();
  await act(async () => {
    root.render(<Harness actions={actions} />);
  });
  expect(probeText('pending')).toBe('a');
  expect(listScheduledTasks).toHaveBeenCalledTimes(1);

  await act(async () => {
    startTransition(() =>
      updateConfig({ workspaceIds: ['b'], suspended: true }),
    );
  });
  expect(probeText('pending')).toBe('a');

  await act(async () => {
    updateConfig({ workspaceIds: ['a'], suspended: false });
  });
  await act(async () => {
    resolvers[0]?.([]);
    await Promise.resolve();
  });
  expect(probeText('pending')).toBe('');
  expect(probeText('tasks')).toBe('a');
  expect(listScheduledTasks).toHaveBeenCalledTimes(1);
});

it('starts a fresh task read and drops stale results when revisiting a workspace set', async () => {
  const { actions, listScheduledTasks, resolvers } = deferredList();
  await act(async () => {
    root.render(<Harness actions={actions} />);
  });
  expect(listScheduledTasks).toHaveBeenCalledTimes(1);

  await act(async () => {
    updateConfig({ workspaceIds: ['b'], suspended: false });
  });
  expect(probeText('pending')).toBe('b');
  expect(listScheduledTasks).toHaveBeenCalledTimes(2);

  await act(async () => {
    updateConfig({ workspaceIds: ['a'], suspended: false });
  });
  expect(probeText('pending')).toBe('a');
  expect(listScheduledTasks).toHaveBeenCalledTimes(3);

  await act(async () => {
    resolvers[0]?.([]);
    resolvers[1]?.([]);
    await Promise.resolve();
  });
  expect(probeText('pending')).toBe('a');

  await act(async () => {
    resolvers[2]?.([]);
    await Promise.resolve();
  });
  expect(probeText('pending')).toBe('');
  expect(probeText('tasks')).toBe('a');
  expect(listScheduledTasks).toHaveBeenCalledTimes(3);
});
