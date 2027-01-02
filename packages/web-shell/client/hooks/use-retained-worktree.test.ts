/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '../daemon/session/types.js';
import { useRetainedWorktree } from './use-retained-worktree.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('locks immediately, delays only progress and ignores late samples after retry', async () => {
  vi.useFakeTimers();
  const s = fixture();
  let reject!: (error: Error) => void;
  s.actions.restoreWorktreeSession.mockImplementation(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  );
  act(() => {
    void s.result.current!.restore();
  });
  const report = s.actions.restoreWorktreeSession.mock.calls[0][1].onProgress;
  expect(s.result.current!.busy).toBe(true);
  act(() => {
    report({ stage: 'extracting', percent: 27 });
    vi.advanceTimersByTime(799);
  });
  expect(s.result.current!.progress).toBeUndefined();
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(s.result.current!.progress).toEqual({
    stage: 'extracting',
    percent: 27,
  });
  act(() => report({ stage: 'verifying' }));
  expect(s.result.current!.progress).toEqual({ stage: 'verifying' });
  await act(async () => reject(new Error('busy')));
  expect(s.result.current!.failureKind).toBe('retryable');
  expect(s.result.current!.progress).toBeUndefined();
  act(() => {
    void s.result.current!.restore();
  });
  act(() => report({ stage: 'loading' }));
  expect(s.result.current!.progress).toBeUndefined();
  act(() => {
    vi.advanceTimersByTime(800);
  });
  expect(s.result.current!.progress).toEqual({ stage: 'preparing' });
  await act(async () => reject(new Error('again')));
  expect(s.result.current!.failureKind).toBe('retryable');
  expect(vi.getTimerCount()).toBe(0);
});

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
    clientId: 'bound',
    worktreeState: 'persisted-v1',
    worktree: { path: '/secondary/topic', slug: 'topic', branch: '' },
    restoreStrategy: { kind: 'workspace' },
    detach: vi.fn().mockResolvedValue(undefined),
  };
  const actions = {
    restoreWorktreeSession: vi.fn().mockResolvedValue(restored),
    loadSession: vi.fn().mockResolvedValue(undefined),
  };
  const failed = vi.fn();
  const current = vi.fn(() => true);
  const client = { listWorkspaceSessionsPage: vi.fn() };
  const submit = vi.fn(() => true);
  const hook = renderHook(
    (state) =>
      useRetainedWorktree(
        state,
        actions,
        current,
        failed,
        client,
        submit,
        Boolean(state.loadingTranscript),
        summary,
      ),
    { initialProps: connection },
  );
  client.listWorkspaceSessionsPage.mockResolvedValue({
    sessions: [
      {
        ...target,
        worktree: {
          ...restored.worktree,
          canRestore: true,
          worktreeRemoved: { archiveKey: 'snapshot' },
        },
      },
    ],
  });
  const commit = vi.fn();
  const send = () =>
    hook.result.current!.send('hello', undefined, undefined, commit, {
      isCurrentDraft: () => true,
    });
  const bound: DaemonConnectionState = {
    ...connection,
    status: 'connected',
    clientId: restored.clientId,
    retainedWorktree: undefined,
  };
  return {
    ...hook,
    actions,
    connection,
    restored,
    failed,
    current,
    client,
    send,
    submit,
    commit,
    bound,
  };
}

it.each(['success', 'workspace', 'session', 'client', 'navigation'])(
  'waits for the committed binding: %s',
  async (change) => {
    const s = fixture();
    s.client.listWorkspaceSessionsPage.mockResolvedValueOnce({
      sessions: [],
      nextCursor: 'next',
    });
    let finish!: () => void;
    s.actions.loadSession.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () => {
      expect(s.send()).toBe(false);
      s.send();
      await s.result.current!.restore();
    });
    expect(s.actions.restoreWorktreeSession).toHaveBeenCalledOnce();
    expect(s.actions.loadSession).toHaveBeenCalledOnce();
    expect(s.client.listWorkspaceSessionsPage).toHaveBeenLastCalledWith(
      '/secondary',
      { cursor: 'next' },
    );
    s.rerender({ ...s.bound, status: 'connecting' });
    if (change === 'workspace')
      s.rerender({ ...s.bound, workspaceCwd: '/other' });
    if (change === 'session') s.rerender({ ...s.bound, sessionId: 'b' });
    if (change === 'navigation') s.current.mockReturnValue(false);
    await act(async () => finish());
    expect(s.submit).not.toHaveBeenCalled();
    if (change === 'client') s.rerender({ ...s.bound, clientId: 'unrelated' });
    s.rerender({ ...s.bound, loadingTranscript: true });
    expect(s.submit).not.toHaveBeenCalled();
    s.rerender(s.bound);
    s.rerender({ ...s.bound });
    expect(s.submit).toHaveBeenCalledTimes(change === 'success' ? 1 : 0);
    expect(s.commit).toHaveBeenCalledTimes(change === 'success' ? 1 : 0);
  },
);

it('reports a submit error after the restored session has opened as a send failure', async () => {
  const s = fixture();
  const error = new Error('send failed');
  s.actions.loadSession.mockImplementationOnce(async () => s.rerender(s.bound));
  s.submit.mockImplementationOnce(() => {
    throw error;
  });
  await act(async () => {
    s.send();
  });
  expect(s.submit).toHaveBeenCalledOnce();
  expect(s.failed).toHaveBeenCalledExactlyOnceWith(error, 'send');
  expect(s.commit).not.toHaveBeenCalled();
});

it.each(['resolve', 'reject'])(
  'allows a fresh send after editing during a page lookup: %s',
  async (outcome) => {
    const s = fixture();
    const page = Promise.withResolvers<{ sessions: [] }>();
    s.client.listWorkspaceSessionsPage
      .mockResolvedValueOnce({ sessions: [], nextCursor: 'next' })
      .mockReturnValueOnce(page.promise);
    let current = true;
    const oldCommit = vi.fn();
    await act(async () => {
      s.result.current!.send('old', undefined, undefined, oldCommit, {
        isCurrentDraft: () => current,
      });
    });
    expect(s.client.listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    current = false;
    await act(async () => {
      s.send();
      await s.result.current!.restore();
      if (outcome === 'reject') page.reject(new Error('stale page'));
      else page.resolve({ sessions: [] });
    });
    expect(s.client.listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(s.actions.restoreWorktreeSession).not.toHaveBeenCalled();
    expect(s.failed).not.toHaveBeenCalled();
    s.actions.loadSession.mockImplementationOnce(async () =>
      s.rerender(s.bound),
    );
    await act(async () => {
      s.send();
      s.send();
    });
    expect(s.client.listWorkspaceSessionsPage).toHaveBeenCalledTimes(3);
    expect(s.actions.restoreWorktreeSession).toHaveBeenCalledOnce();
    s.rerender(s.bound);
    expect(s.submit).toHaveBeenCalledOnce();
    expect(s.commit).toHaveBeenCalledOnce();
    expect(oldCommit).not.toHaveBeenCalled();
  },
);

it('requires manual recovery after a catalog page fails', async () => {
  const s = fixture();
  const result = s.result;
  const error = new Error('catalog unavailable');
  s.client.listWorkspaceSessionsPage
    .mockResolvedValueOnce({ sessions: [], nextCursor: 'next' })
    .mockRejectedValueOnce(error);
  await act(async () => {
    s.send();
  });
  expect(s.failed).toHaveBeenCalledWith(error, 'restore');
  await act(async () => {
    s.send();
  });
  expect(s.client.listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
  expect(result.current?.failureKind).toBe('retryable');
  expect(s.actions.restoreWorktreeSession).not.toHaveBeenCalled();
  expect(s.submit).not.toHaveBeenCalled();
  expect(s.commit).not.toHaveBeenCalled();
  await act(async () => s.result.current!.restore());
  expect(s.actions.loadSession).toHaveBeenCalledOnce();
  s.rerender(s.bound);
  expect(s.submit).not.toHaveBeenCalled();
});

it.each(['unknown', 'checkout', 'missing'])(
  'never retries a failed send: %s',
  async (failure) => {
    const s = fixture();
    if (failure === 'unknown')
      s.actions.restoreWorktreeSession.mockRejectedValue(new Error('unknown'));
    if (failure === 'checkout') s.restored.worktree.path = '/secondary';
    if (failure === 'missing')
      s.client.listWorkspaceSessionsPage.mockResolvedValue({ sessions: [] });
    await act(async () => {
      s.send();
    });
    if (failure === 'missing')
      expect(s.result.current?.failureKind).toBe('snapshot-missing');
    if (failure === 'unknown')
      expect(s.result.current?.failureKind).toBe('retryable');
    await act(async () => {
      s.send();
    });
    expect(s.failed).toHaveBeenCalledOnce();
    expect(s.actions.restoreWorktreeSession).toHaveBeenCalledTimes(
      failure === 'missing' ? 0 : 1,
    );
    expect(s.restored.detach).toHaveBeenCalledTimes(
      failure === 'checkout' ? 1 : 0,
    );
    expect(s.actions.loadSession).not.toHaveBeenCalled();
    expect(s.submit).not.toHaveBeenCalled();
    expect(s.commit).not.toHaveBeenCalled();
  },
);

it('consumes the automatic attempt when the snapshot lookup fails', async () => {
  const s = fixture();
  s.client.listWorkspaceSessionsPage.mockRejectedValueOnce(
    new Error('offline'),
  );
  await act(async () => {
    s.send();
  });
  expect(s.failed).toHaveBeenCalledOnce();
  expect(s.client.listWorkspaceSessionsPage).toHaveBeenCalledOnce();
  await act(async () => {
    s.send();
  });
  expect(s.client.listWorkspaceSessionsPage).toHaveBeenCalledOnce();
  expect(s.actions.restoreWorktreeSession).not.toHaveBeenCalled();
});

it('hands off exactly one scoped client on repeated activation', async () => {
  const { result, actions, restored, connection } = fixture();
  expect(actions.restoreWorktreeSession).not.toHaveBeenCalled();
  await act(async () => {
    await Promise.all([result.current!.restore(), result.current!.restore()]);
  });
  expect(actions.restoreWorktreeSession).toHaveBeenCalledExactlyOnceWith('a', {
    workspaceCwd: '/secondary',
    onProgress: expect.any(Function),
    released: expect.any(Promise),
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

it.each(['workspace', 'session'])(
  'drops visible and late progress across %s switches',
  async (change) => {
    vi.useFakeTimers();
    const s = fixture();
    let finish!: () => void;
    s.actions.restoreWorktreeSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(s.restored);
        }),
    );
    act(() => {
      void s.result.current!.restore();
    });
    const report = s.actions.restoreWorktreeSession.mock.calls[0][1].onProgress;
    act(() => {
      vi.advanceTimersByTime(800);
      report({ stage: 'extracting', percent: 24 });
    });
    expect(s.result.current?.progress?.percent).toBe(24);
    const target =
      change === 'workspace'
        ? { workspaceCwd: '/primary', sessionId: 'a' }
        : { workspaceCwd: '/secondary', sessionId: 'b' };
    s.rerender({
      ...s.connection,
      ...target,
      retainedWorktree: target,
      sessionContext: { kind: 'workspace', cwd: target.workspaceCwd },
    });
    expect(s.result.current?.busy).toBe(false);
    act(() => {
      report({ stage: 'verifying' });
    });
    expect(s.result.current?.progress).toBeUndefined();
    s.rerender({
      ...s.connection,
      status: 'connecting',
      retainedWorktree: undefined,
      loadingTranscript: true,
    });
    expect(s.result.current?.busy).toBe(true);
    expect(s.result.current?.progress).toBeUndefined();
    act(() => {
      vi.advanceTimersByTime(800);
    });
    expect(s.result.current?.progress).toEqual({ stage: 'preparing' });
    s.rerender(s.connection);
    expect(s.result.current?.busy).toBe(true);
    expect(s.result.current?.progress).toEqual({ stage: 'preparing' });
    await act(async () => finish());
    expect(s.result.current?.progress).toBeUndefined();
    expect(s.restored.detach).toHaveBeenCalledOnce();
  },
);

it('does not show a generic flash when a revisit finishes within 800ms', async () => {
  vi.useFakeTimers();
  const s = fixture();
  let finish!: () => void;
  s.actions.restoreWorktreeSession.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(s.restored);
      }),
  );
  act(() => {
    void s.result.current!.restore();
  });
  const report = s.actions.restoreWorktreeSession.mock.calls[0][1].onProgress;
  act(() => {
    vi.advanceTimersByTime(800);
    report({ stage: 'extracting', percent: 24 });
  });
  s.rerender({
    ...s.connection,
    sessionId: 'b',
    retainedWorktree: undefined,
    sessionContext: { kind: 'workspace', cwd: '/secondary' },
  });
  s.rerender({
    ...s.connection,
    status: 'connecting',
    retainedWorktree: undefined,
    loadingTranscript: true,
  });
  expect(s.result.current?.busy).toBe(true);
  expect(s.result.current?.progress).toBeUndefined();
  act(() => {
    vi.advanceTimersByTime(799);
  });
  expect(s.result.current?.progress).toBeUndefined();
  await act(async () => finish());
  expect(s.result.current?.busy ?? false).toBe(false);
  expect(s.result.current?.progress).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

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

it('only allows an explicit retry after manual restore fails', async () => {
  const { result, actions, failed, send, client } = fixture();
  const error = new Error('restore failed');
  actions.restoreWorktreeSession.mockRejectedValueOnce(error);
  await act(async () => result.current!.restore());
  expect(failed).toHaveBeenCalledWith(error, 'restore');
  expect(result.current?.busy).toBe(false);
  expect(result.current?.failureKind).toBe('retryable');
  await act(async () => {
    send();
  });
  expect(client.listWorkspaceSessionsPage).not.toHaveBeenCalled();
  expect(actions.restoreWorktreeSession).toHaveBeenCalledOnce();
  await act(async () => result.current!.restore());
  expect(actions.loadSession).toHaveBeenCalledOnce();
  expect(result.current?.failureKind).toBeUndefined();
  expect(result.current?.failureMessageKey).toBeUndefined();
});

it('reports a load failure after a returned client as an open failure', async () => {
  const { result, actions, failed } = fixture();
  const error = new Error('open failed');
  actions.loadSession.mockRejectedValueOnce(error);
  await act(async () => result.current!.restore());
  expect(failed).toHaveBeenCalledExactlyOnceWith(error, 'open');
  expect(actions.restoreWorktreeSession).toHaveBeenCalledOnce();
  expect(result.current?.busy).toBe(false);
  expect(result.current?.failureKind).toBe('open');
});

it('keeps an open failure visible after loadSession clears the retained target', async () => {
  const s = fixture();
  s.actions.loadSession.mockRejectedValueOnce(new Error('open failed'));
  await act(async () => s.result.current!.restore());
  expect(s.result.current?.failureKind).toBe('open');
  await act(async () => {
    s.rerender({
      ...s.connection,
      status: 'connecting',
      retainedWorktree: undefined,
      sessionId: 'a',
    });
  });
  expect(s.result.current?.failureKind).toBe('open');
  expect(s.result.current?.manualOnly).toBe(true);
  expect(s.result.current?.busy).toBe(false);
  expect(s.result.current?.canRestore).toBe(false);
  await act(async () => {
    s.rerender({ ...s.bound });
  });
  expect(s.result.current).toBeUndefined();
});

it('clears a lingering open failure when navigation changes', async () => {
  const s = fixture();
  s.actions.loadSession.mockRejectedValueOnce(new Error('open failed'));
  await act(async () => s.result.current!.restore());
  expect(s.result.current?.failureKind).toBe('open');
  s.current.mockReturnValue(false);
  await act(async () => {
    s.rerender({
      ...s.connection,
      status: 'error',
      retainedWorktree: undefined,
    });
  });
  expect(s.result.current).toBeUndefined();
});

it('keeps an endpoint 409 worktree_restore_unavailable retryable', async () => {
  const { result, actions, failed } = fixture();
  const error = new DaemonHttpError(
    409,
    { code: 'worktree_restore_unavailable' },
    'restore state changed',
  );
  actions.restoreWorktreeSession.mockRejectedValueOnce(error);
  await act(async () => result.current!.restore());
  expect(failed).toHaveBeenCalledWith(error, 'restore');
  expect(result.current?.failureKind).toBe('retryable');
  expect(result.current?.failureMessageKey).toBeUndefined();
});

it.each([
  [
    new DaemonHttpError(403, { code: 'untrusted_workspace' }, 'denied'),
    'worktreeRestore.untrusted',
  ],
  [
    new DaemonHttpError(
      501,
      { code: 'ssh_workspace_operation_unsupported' },
      'denied',
    ),
    'worktreeRestore.unsupported',
  ],
  [
    new DaemonHttpError(409, { code: 'session_archived' }, 'archived'),
    'worktreeRestore.session',
  ],
  [
    new DaemonHttpError(409, { code: 'worktree_checkout_missing' }, 'missing'),
    'worktreeRestore.checkout',
  ],
])(
  'classifies permanent restore failures without retry: %s',
  async (error, messageKey) => {
    const { result, actions, failed } = fixture();
    actions.restoreWorktreeSession.mockRejectedValueOnce(error);
    await act(async () => result.current!.restore());
    expect(failed).toHaveBeenCalledWith(error, 'restore');
    expect(result.current?.failureKind).toBe('permanent');
    expect(result.current?.failureMessageKey).toBe(messageKey);
  },
);

it('attempts restore when snapshot eligibility is unknown', async () => {
  const s = fixture();
  s.client.listWorkspaceSessionsPage.mockResolvedValue({
    sessions: [
      {
        sessionId: 'a',
        workspaceCwd: '/secondary',
        worktree: {
          ...s.restored.worktree,
          worktreeRemoved: { archiveKey: 'snapshot' },
        },
      },
    ],
  });
  await act(async () => {
    s.send();
  });
  expect(s.actions.restoreWorktreeSession).toHaveBeenCalledOnce();
  expect(s.failed).not.toHaveBeenCalled();
  expect(s.result.current?.failureKind).toBeUndefined();
});
