// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type { SubSessionParentCandidate } from './sub-sessions-overview-model';
import type { UseSubSessionParentTasksResult } from './use-sub-session-parent-tasks';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceEventSignals: () => ({ subSessionTaskVersions: {} }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { useSubSessionParentTasks } = await import(
  './use-sub-session-parent-tasks'
);

const parentA: SubSessionParentCandidate = {
  key: 'local\u0000\u0000session-a',
  sessionId: 'session-a',
  workspaceCwd: '/ws',
  label: 'A',
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseSubSessionParentTasksResult | undefined;

function Harness({
  client,
  parents,
}: {
  client: Pick<DaemonClient, 'sessionTasks'> | undefined;
  parents: readonly SubSessionParentCandidate[];
}) {
  latest = useSubSessionParentTasks({
    client,
    parents,
    activeParentKeys: new Set(),
  });
  return null;
}

function render(
  client: Pick<DaemonClient, 'sessionTasks'> | undefined,
  parents: readonly SubSessionParentCandidate[],
): void {
  if (!root) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root!.render(<Harness client={client} parents={parents} />);
  });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
  latest = undefined;
});

describe('useSubSessionParentTasks', () => {
  it('drops a late response for a parent pruned while the fetch was in flight', async () => {
    let resolveTasks!: (value: { subSessions: [] }) => void;
    const sessionTasks = vi.fn(
      () =>
        new Promise<{ subSessions: [] }>((resolve) => {
          resolveTasks = resolve;
        }),
    );
    const client = {
      sessionTasks,
    } as unknown as Pick<DaemonClient, 'sessionTasks'>;
    render(client, [parentA]);
    await flushAsync();
    expect(latest?.snapshots.get(parentA.key)?.state).toBe('loading');

    render(client, []);
    await flushAsync();
    expect(latest?.snapshots.has(parentA.key)).toBe(false);

    await act(async () => {
      resolveTasks({ subSessions: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest?.snapshots.has(parentA.key)).toBe(false);
    expect(sessionTasks).toHaveBeenCalledTimes(1);
  });

  it('drops a late error for a parent pruned while the fetch was in flight', async () => {
    let rejectTasks!: (error: Error) => void;
    const sessionTasks = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectTasks = reject;
        }),
    );
    const client = {
      sessionTasks,
    } as unknown as Pick<DaemonClient, 'sessionTasks'>;
    render(client, [parentA]);
    await flushAsync();
    expect(latest?.snapshots.get(parentA.key)?.state).toBe('loading');

    render(client, []);
    await flushAsync();
    expect(latest?.snapshots.has(parentA.key)).toBe(false);

    await act(async () => {
      rejectTasks(new Error('late failure'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest?.snapshots.has(parentA.key)).toBe(false);
  });
});
