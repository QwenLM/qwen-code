/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '../daemon/session/types.js';
import { useRetainedWorktree } from './use-retained-worktree.js';

afterEach(cleanup);

function fixture(summary?: DaemonSessionSummary) {
  const target = { sessionId: 'a', workspaceCwd: '/secondary' };
  const connection = {
    ...target,
    status: 'error',
    retainedWorktree: target,
    sessionContext: { kind: 'workspace', cwd: target.workspaceCwd },
    capabilities: { features: ['session_worktree_restore_v1'] },
  } as DaemonConnectionState;
  const restored = {
    ...target,
    restoreStrategy: { kind: 'workspace' },
    detach: vi.fn().mockResolvedValue(undefined),
  };
  const actions = {
    restoreWorktreeSession: vi.fn().mockResolvedValue(restored),
    loadSession: vi.fn().mockResolvedValue(undefined),
  };
  const failed = vi.fn();
  const current = vi.fn(() => true);
  const hook = renderHook(
    (state) => useRetainedWorktree(state, actions, current, failed, summary),
    { initialProps: connection },
  );
  return { ...hook, actions, connection, restored, failed, current };
}

it('hands off exactly one scoped client on repeated activation', async () => {
  const { result, actions, restored, connection } = fixture();
  expect(actions.restoreWorktreeSession).not.toHaveBeenCalled();
  await act(async () => {
    await Promise.all([result.current!.restore(), result.current!.restore()]);
  });
  expect(actions.restoreWorktreeSession).toHaveBeenCalledExactlyOnceWith('a', {
    workspaceCwd: '/secondary',
  });
  expect(actions.loadSession).toHaveBeenCalledExactlyOnceWith('a', {
    workspaceCwd: '/secondary',
    sessionContext: connection.sessionContext,
    restoredSession: restored,
  });
  expect(restored.detach).not.toHaveBeenCalled();
});

it.each(['workspace', 'session', 'navigation', 'unmount'])(
  'detaches a stale result after %s changes',
  async (change) => {
    const { result, actions, restored, current, unmount, failed } = fixture();
    let request!: Promise<void>;
    act(() => {
      request = result.current!.restore();
    });
    expect(result.current?.busy).toBe(true);
    if (change === 'workspace') restored.workspaceCwd = '/primary';
    if (change === 'session') restored.sessionId = 'b';
    if (change === 'navigation') current.mockReturnValue(false);
    if (change === 'unmount') unmount();
    await act(async () => request);
    expect(restored.detach).toHaveBeenCalledOnce();
    expect(actions.loadSession).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(
      ['workspace', 'session'].includes(change) ? 1 : 0,
    );
  },
);

it('does not act on stale state or a missing capability', async () => {
  const { result, actions, connection, rerender } = fixture();
  const stale = result.current!;
  rerender({ ...connection, workspaceCwd: '/primary' });
  expect(result.current).toBeUndefined();
  await stale.restore();
  rerender({ ...connection, capabilities: undefined });
  await result.current!.restore();
  expect(actions.restoreWorktreeSession).not.toHaveBeenCalled();
});

it.each([
  ['a', '/secondary', false],
  ['a', '/primary', true],
  ['b', '/secondary', true],
] as const)(
  'honors canRestore=false only for the matching session and workspace (%s in %s)',
  async (sessionId, workspaceCwd, enabled) => {
    const { result, actions } = fixture({
      sessionId,
      workspaceCwd,
      worktree: {
        path: '/removed',
        slug: 'removed',
        branch: 'topic',
        worktreeRemoved: { archiveKey: 'missing' },
        canRestore: false,
      },
    });
    expect(result.current?.canRestore).toBe(enabled);
    await act(async () => result.current!.restore());
    expect(actions.restoreWorktreeSession).toHaveBeenCalledTimes(
      enabled ? 1 : 0,
    );
  },
);

it('releases the guard after failure without retrying automatically', async () => {
  const { result, actions, failed } = fixture();
  const error = new Error('restore failed');
  actions.restoreWorktreeSession.mockRejectedValueOnce(error);
  await act(async () => result.current!.restore());
  expect(failed).toHaveBeenCalledWith(error);
  expect(result.current?.busy).toBe(false);
  expect(actions.restoreWorktreeSession).toHaveBeenCalledOnce();
  await act(async () => result.current!.restore());
  expect(actions.loadSession).toHaveBeenCalledOnce();
});
