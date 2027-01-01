// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import type {
  ManagedAgentSessionSummary,
  ManagedSessionWorktree,
} from './managed-agent-provider';
import { useManagedGitCatalogSync } from './managed-git-session';
import { makeManagedSessionSummary } from './managed-sessions-page.test-helpers';

function row(
  branch?: string,
  gitOperations: ManagedSessionWorktree['gitOperations'] = ['preview', 'stage'],
) {
  return makeManagedSessionSummary('s1', {
    workspace: { workspaceId: 'ws', cwdRelative: '.', state: 'ready' },
    worktree: branch
      ? {
          sessionId: 's1',
          workspaceId: 'ws',
          cwdRelative: '.',
          id: 'tree',
          operationId: 'op',
          revision: 1,
          branch,
          baseCommit: 'a'.repeat(40),
          state: 'ready',
          gitInspect: false,
          gitOperations,
        }
      : undefined,
  });
}

function setup(discovery = false) {
  vi.useFakeTimers();
  const root = createRoot(document.createElement('div'));
  onTestFinished(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });
  const fetchSession =
    vi.fn<
      (id: string, signal: AbortSignal) => Promise<ManagedAgentSessionSummary>
    >();
  let resolved: ManagedAgentSessionSummary | undefined;
  function Host({
    detail,
    listed,
  }: {
    detail?: ManagedAgentSessionSummary;
    listed?: ManagedAgentSessionSummary;
  }) {
    resolved = useManagedGitCatalogSync(
      detail,
      listed,
      (id, signal) => fetchSession(id, signal),
      discovery,
    );
    return null;
  }

  return {
    fetchSession,
    tree: () => resolved?.worktree,
    render: async (
      detail?: ManagedAgentSessionSummary,
      listed?: ManagedAgentSessionSummary,
    ) => act(async () => root.render(<Host detail={detail} listed={listed} />)),
    advance: async (ms: number) =>
      act(async () => vi.advanceTimersByTimeAsync(ms)),
  };
}

it.each([undefined, 'main'])(
  'never refreshes an unchanged read-only session (%s)',
  async (branch) => {
    const h = setup();
    await h.render(row(branch, []), row(branch, []));
    await h.advance(60_000);
    expect(h.fetchSession).not.toHaveBeenCalled();
  },
);

it.each(['A', 'B'])(
  'confirms %s in one slow read whether the list or the detail is stale',
  async (branch) => {
    const h = setup();
    const pending = Promise.withResolvers<ManagedAgentSessionSummary>();
    h.fetchSession.mockReturnValue(pending.promise);
    for (let i = 0; i < 10; i++) {
      await h.render(row('A'), row('B'));
      await h.advance(500);
    }
    expect(h.tree()).toBeUndefined();
    expect(h.fetchSession).toHaveBeenCalledWith('s1', expect.any(AbortSignal));
    expect(h.fetchSession.mock.calls[0][1].aborted).toBe(false);
    await act(async () => pending.resolve(row(branch)));
    await h.advance(60_000);
    expect(h.fetchSession).toHaveBeenCalledTimes(1);
    expect(h.tree()).toMatchObject({
      branch,
      gitOperations: ['preview', 'stage'],
    });
  },
);

it.each([false, true])(
  'keeps the list grant when confirming a branch (discovery %s)',
  async (discovery) => {
    const h = setup(discovery);
    h.fetchSession.mockResolvedValue(row('B'));
    await h.render(row('B'), row('A', []));
    expect(h.tree()).toMatchObject({ branch: 'B', gitOperations: [] });
    await h.advance(60_000);
    expect(h.fetchSession).toHaveBeenCalledTimes(1);
  },
);

it('invalidates both pending and confirmed results on equal-timestamp list changes', async () => {
  const h = setup();
  const first = Promise.withResolvers<ManagedAgentSessionSummary>();
  const second = Promise.withResolvers<ManagedAgentSessionSummary>();
  h.fetchSession
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  await h.render(row('B'), row('A'));
  await h.render(row('B'), row('C'));
  expect(h.fetchSession.mock.calls[0][1].aborted).toBe(true);
  await act(async () => first.resolve(row('B')));
  expect(h.tree()).toBeUndefined();
  await act(async () => second.resolve(row('C')));
  expect(h.tree()?.branch).toBe('C');

  const newer = row('C', []);
  newer.worktree!.revision++;
  await h.render(row('B'), newer);
  expect(h.tree()).toBeUndefined();
  expect(h.fetchSession).toHaveBeenCalledTimes(2);
});

it('retries transient failures after cooldown without overlap', async () => {
  const h = setup();
  h.fetchSession
    .mockRejectedValueOnce(new Error('temporary failure'))
    .mockResolvedValueOnce(row('B'));
  await h.render(row('B'), row('A'));
  await h.advance(1_999);
  expect(h.fetchSession).toHaveBeenCalledTimes(1);
  await h.advance(1);
  expect(h.tree()?.branch).toBe('B');
  await h.advance(10_000);
  expect(h.fetchSession).toHaveBeenCalledTimes(2);
});

it('aborts on close and requires a new confirmation on reopen', async () => {
  const h = setup();
  const pending = Promise.withResolvers<ManagedAgentSessionSummary>();
  h.fetchSession
    .mockResolvedValueOnce(row('B'))
    .mockReturnValueOnce(pending.promise);
  await h.render(row('B'), row('A'));
  expect(h.tree()?.branch).toBe('B');
  await h.render();
  await h.render(row('B'), row('A'));
  expect(h.tree()).toBeUndefined();
  await h.render();
  expect(h.fetchSession.mock.calls[1][1].aborted).toBe(true);
  await act(async () => pending.resolve(row('B')));
  await h.advance(60_000);
  expect(h.tree()).toBeUndefined();
  expect(h.fetchSession).toHaveBeenCalledTimes(2);
});

it('stops on a permanent failure without authorizing the conflicting tree', async () => {
  const h = setup();
  h.fetchSession.mockRejectedValue({ status: 404 });
  await h.render(row('B'), row('A'));
  await h.advance(60_000);
  expect(h.fetchSession).toHaveBeenCalledTimes(1);
  expect(h.tree()).toBeUndefined();
});

it.each([false, true])(
  'retries after timeout and ignores expired results (provider observes abort %s)',
  async (cooperative) => {
    const h = setup();
    const first = Promise.withResolvers<ManagedAgentSessionSummary>();
    const second = Promise.withResolvers<ManagedAgentSessionSummary>();
    h.fetchSession
      .mockImplementationOnce((_, signal) => {
        if (cooperative)
          signal.addEventListener('abort', () =>
            first.reject(new Error('aborted')),
          );
        return first.promise;
      })
      .mockReturnValueOnce(second.promise);
    await h.render(row('B'), row('A'));
    await h.advance(30_001);
    expect(h.fetchSession.mock.calls[0][1].aborted).toBe(true);
    expect(h.fetchSession).toHaveBeenCalledTimes(2);
    await act(async () => first.resolve(row('A')));
    expect(h.tree()).toBeUndefined();
    await act(async () => second.resolve(row('B')));
    expect(h.tree()?.branch).toBe('B');
    await h.advance(60_000);
    expect(h.fetchSession).toHaveBeenCalledTimes(2);
  },
);
