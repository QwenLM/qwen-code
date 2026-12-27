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

const EMPTY_LISTS = new Map();

let updateConfig: (next: ProbeConfig) => void = () => undefined;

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

let root: Root;
let container: HTMLDivElement;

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
  let resolveTasks: ((items: DaemonScheduledTask[]) => void) | undefined;
  const listScheduledTasks = vi.fn(
    () =>
      new Promise<DaemonScheduledTask[]>((resolve) => {
        resolveTasks = resolve;
      }),
  );
  const actions = { listScheduledTasks } as unknown as TaskActions;

  await act(async () => {
    root.render(<Harness actions={actions} />);
  });
  expect(container.querySelector('[data-testid="pending"]')?.textContent).toBe(
    'a',
  );
  expect(listScheduledTasks).toHaveBeenCalledTimes(1);

  await act(async () => {
    startTransition(() =>
      updateConfig({ workspaceIds: ['b'], suspended: true }),
    );
  });
  expect(container.querySelector('[data-testid="pending"]')?.textContent).toBe(
    'a',
  );

  await act(async () => {
    updateConfig({ workspaceIds: ['a'], suspended: false });
  });
  await act(async () => {
    resolveTasks?.([]);
    await Promise.resolve();
  });

  expect(container.querySelector('[data-testid="pending"]')?.textContent).toBe(
    '',
  );
  expect(container.querySelector('[data-testid="tasks"]')?.textContent).toBe(
    'a',
  );
  expect(listScheduledTasks).toHaveBeenCalledTimes(1);
});

it('starts a fresh task read and drops stale results when revisiting a workspace set', async () => {
  const pending: Array<(items: DaemonScheduledTask[]) => void> = [];
  const listScheduledTasks = vi.fn(
    () =>
      new Promise<DaemonScheduledTask[]>((resolve) => {
        pending.push(resolve);
      }),
  );
  const actions = { listScheduledTasks } as unknown as TaskActions;

  await act(async () => {
    root.render(<Harness actions={actions} />);
  });
  expect(listScheduledTasks).toHaveBeenCalledTimes(1);

  await act(async () => {
    updateConfig({ workspaceIds: ['b'], suspended: false });
  });
  expect(container.querySelector('[data-testid="pending"]')?.textContent).toBe(
    'b',
  );
  expect(listScheduledTasks).toHaveBeenCalledTimes(2);

  await act(async () => {
    updateConfig({ workspaceIds: ['a'], suspended: false });
  });
  expect(container.querySelector('[data-testid="pending"]')?.textContent).toBe(
    'a',
  );
  expect(listScheduledTasks).toHaveBeenCalledTimes(3);

  await act(async () => {
    pending[0]?.([]);
    pending[1]?.([]);
    await Promise.resolve();
  });
  expect(container.querySelector('[data-testid="pending"]')?.textContent).toBe(
    'a',
  );

  await act(async () => {
    pending[2]?.([]);
    await Promise.resolve();
  });
  expect(container.querySelector('[data-testid="pending"]')?.textContent).toBe(
    '',
  );
  expect(container.querySelector('[data-testid="tasks"]')?.textContent).toBe(
    'a',
  );
  expect(listScheduledTasks).toHaveBeenCalledTimes(3);
});
