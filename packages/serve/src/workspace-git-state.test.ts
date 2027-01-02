/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  getGitWorkingTreeStatus,
  type GitWorkingTreeStatus,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import {
  resolveBranchName,
  watchRepoBranch,
} from '@qwen-code/qwen-code-core/utils/gitDirect.js';
import type { WorkspaceEventPublisher } from './acp-session-bridge.js';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';
import { WorkspaceGitState } from './workspace-git-state.js';

vi.mock('@qwen-code/qwen-code-core/utils/gitDiff.js', () => ({
  getGitWorkingTreeStatus: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/utils/gitDirect.js', () => ({
  resolveBranchName: vi.fn(),
  watchRepoBranch: vi.fn(),
}));

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

const getGitWorkingTreeStatusMock = vi.mocked(getGitWorkingTreeStatus);
const resolveBranchNameMock = vi.mocked(resolveBranchName);
const watchRepoBranchMock = vi.mocked(watchRepoBranch);
const writeStderrLineSafeMock = vi.mocked(writeStderrLineSafe);

function summary(
  overrides: Partial<GitWorkingTreeStatus> = {},
): GitWorkingTreeStatus {
  return {
    branch: 'main',
    detached: false,
    hasUpstream: true,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    stashCount: 0,
    ...overrides,
    hasHead: overrides.hasHead ?? true,
  };
}

function bridgeWith(publishWorkspaceEvent = vi.fn()) {
  return {
    bridge: { publishWorkspaceEvent } satisfies WorkspaceEventPublisher,
    publishWorkspaceEvent,
  };
}

describe('WorkspaceGitState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no working-tree summary, so getStatus returns the branch-only
    // v2 shape. Tests that exercise enriched fields override this.
    getGitWorkingTreeStatusMock.mockResolvedValue(null);
  });

  it('returns the current branch and publishes only real changes', async () => {
    let onChange: (() => void) | undefined;
    const dispose = vi.fn();
    const publishWorkspaceEvent = vi.fn();
    resolveBranchNameMock
      .mockResolvedValueOnce('main')
      .mockResolvedValueOnce('main')
      .mockResolvedValueOnce('feature/web-shell');
    watchRepoBranchMock.mockImplementation(async (_cwd, callback) => {
      onChange = callback;
      return dispose;
    });
    const state = new WorkspaceGitState();

    await expect(
      state.getStatus('/workspace', {
        publishWorkspaceEvent,
      } satisfies WorkspaceEventPublisher),
    ).resolves.toEqual({
      v: 2,
      workspaceCwd: '/workspace',
      branch: 'main',
    });

    onChange?.();
    await vi.waitFor(() =>
      expect(resolveBranchNameMock).toHaveBeenCalledTimes(2),
    );
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();

    onChange?.();
    await vi.waitFor(() =>
      expect(publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'git_branch_changed',
        data: { workspaceCwd: '/workspace', branch: 'feature/web-shell' },
      }),
    );

    state.dispose();
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  });

  it('degrades to the branch-only shape when the working-tree summary throws', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    // Not a graceful `null` — an actual rejection (e.g. an unexpected
    // child_process failure). The `.catch(() => null)` in getStatus must
    // convert it into the branch-only v2 response instead of a thrown error
    // that would 500 every `GET /workspace/git`.
    getGitWorkingTreeStatusMock.mockRejectedValueOnce(
      new Error('git exploded'),
    );
    const state = new WorkspaceGitState();

    await expect(
      state.getStatus(
        '/workspace',
        {
          publishWorkspaceEvent: vi.fn(),
        } satisfies WorkspaceEventPublisher,
        { wait: true },
      ),
    ).resolves.toEqual({
      v: 2,
      workspaceCwd: '/workspace',
      branch: 'main',
    });
  });

  it('returns null and keeps the watcher shared for a non-git workspace', async () => {
    resolveBranchNameMock.mockResolvedValue(undefined);
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    const [first, second] = await Promise.all([
      state.getStatus('/plain', bridge),
      state.getStatus('/plain', bridge),
    ]);

    expect(first.branch).toBeNull();
    expect(second.branch).toBeNull();
    expect(resolveBranchNameMock).toHaveBeenCalledOnce();
    expect(watchRepoBranchMock).toHaveBeenCalledOnce();
  });

  it.each([
    { branch: 'main', detached: false },
    { branch: null, detached: true },
  ])(
    'keeps Git counts across reflog events when direct HEAD lookup fails (detached=$detached)',
    async ({ branch, detached }) => {
      resolveBranchNameMock.mockResolvedValue(undefined);
      watchRepoBranchMock.mockResolvedValue(() => {});
      getGitWorkingTreeStatusMock.mockResolvedValue(
        summary({ branch, detached, staged: 2 }),
      );
      const state = new WorkspaceGitState();
      const { bridge, publishWorkspaceEvent } = bridgeWith();
      const refresh = () =>
        state.getStatus('/workspace', bridge, { wait: true });

      const first = await refresh();
      expect(first).toMatchObject({
        branch,
        detached,
        staged: 2,
        computedAt: expect.any(Number),
      });
      const [, onChange] = watchRepoBranchMock.mock.calls[0];
      onChange();
      await Promise.resolve();
      await expect(state.getStatus('/workspace', bridge)).resolves.toEqual(
        first,
      );
      await expect(refresh()).resolves.toMatchObject({ branch, staged: 2 });
      if (!detached) {
        expect(publishWorkspaceEvent).toHaveBeenCalledWith({
          type: 'git_branch_changed',
          data: { workspaceCwd: '/workspace', branch },
        });
      }
      expect(publishWorkspaceEvent).toHaveBeenLastCalledWith({
        type: 'git_status_changed',
        data: first,
      });
      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(detached ? 1 : 2);
      state.dispose();
    },
  );

  function detachedRefresh() {
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    onTestFinished(() => state.dispose());
    const { bridge, publishWorkspaceEvent } = bridgeWith();
    const refresh = (staged: number) => {
      getGitWorkingTreeStatusMock.mockResolvedValueOnce(
        summary({ branch: null, detached: true, staged }),
      );
      return state.getStatus('/workspace', bridge, { wait: true });
    };
    const fast = () => state.getStatus('/workspace', bridge);
    return { refresh, publishWorkspaceEvent, fast };
  }

  it.each([
    { initial: 'a1b2c3d', before: undefined, after: 'a1b2c3d' },
    { initial: 'a1b2c3d', before: 'a1b2c3d', after: undefined },
    { initial: undefined, before: 'a1b2c3d', after: undefined },
    { initial: 'e4f5a6b', before: 'a1b2c3d', after: undefined },
  ])(
    'keeps detached counts across a failed HEAD read (initial=$initial, before=$before, after=$after)',
    async ({ initial, before, after }) => {
      const { refresh, publishWorkspaceEvent, fast } = detachedRefresh();
      if (initial) {
        resolveBranchNameMock.mockResolvedValue(initial);
        expect((await refresh(0)).branch).toBe(initial);
        publishWorkspaceEvent.mockClear();
      }
      resolveBranchNameMock
        .mockResolvedValueOnce(before)
        .mockResolvedValueOnce(after)
        .mockResolvedValue('a1b2c3d');
      const current = await refresh(2);
      expect.soft(current).toMatchObject({
        branch: 'a1b2c3d',
        detached: true,
        staged: 2,
        computedAt: expect.any(Number),
      });
      expect(publishWorkspaceEvent).not.toHaveBeenCalledWith({
        type: 'git_branch_changed',
        data: { workspaceCwd: '/workspace', branch: null },
      });
      expect(publishWorkspaceEvent).toHaveBeenLastCalledWith({
        type: 'git_status_changed',
        data: current,
      });
      await expect(fast()).resolves.toEqual(current);
    },
  );

  it.each([undefined, 'e4f5a6b'])(
    'withholds detached counts when neither read confirms the cached SHA (end=%s)',
    async (end) => {
      const { refresh } = detachedRefresh();
      resolveBranchNameMock.mockResolvedValue('a1b2c3d');
      expect((await refresh(0)).branch).toBe('a1b2c3d');
      resolveBranchNameMock
        .mockResolvedValueOnce(undefined)
        .mockResolvedValue(end);
      await expect(refresh(2)).resolves.toEqual({
        v: 2,
        workspaceCwd: '/workspace',
        branch: end ?? 'a1b2c3d',
      });
    },
  );

  it('does not label a detached summary with the branch read before checkout', async () => {
    const { refresh } = detachedRefresh();
    resolveBranchNameMock
      .mockResolvedValueOnce('main')
      .mockResolvedValue(undefined);
    await expect(refresh(2)).resolves.toEqual({
      v: 2,
      workspaceCwd: '/workspace',
      branch: null,
    });
  });

  it('does not use a cached branch as an unreadable detached HEAD', async () => {
    resolveBranchNameMock.mockResolvedValue(undefined);
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock
      .mockResolvedValueOnce(summary())
      .mockResolvedValueOnce(
        summary({ branch: null, detached: true, staged: 3 }),
      );
    const state = new WorkspaceGitState();
    const { bridge } = bridgeWith();
    const refresh = () => state.getStatus('/workspace', bridge, { wait: true });

    await expect(refresh()).resolves.toMatchObject({ branch: 'main' });
    await expect(refresh()).resolves.toMatchObject({
      branch: null,
      detached: true,
      staged: 3,
    });
    state.dispose();
  });

  it('retries after entry creation fails', async () => {
    resolveBranchNameMock
      .mockRejectedValueOnce(new Error('git unavailable'))
      .mockResolvedValueOnce('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    await expect(state.getStatus('/retry', bridge)).rejects.toThrow(
      'git unavailable',
    );
    await expect(state.getStatus('/retry', bridge)).resolves.toEqual({
      v: 2,
      workspaceCwd: '/retry',
      branch: 'main',
    });
    expect(resolveBranchNameMock).toHaveBeenCalledTimes(2);
    expect(watchRepoBranchMock).toHaveBeenCalledOnce();
  });

  it('merges the working-tree summary into the v2 status', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue({
      branch: 'main',
      detached: false,
      hasHead: true,
      hasUpstream: true,
      ahead: 2,
      behind: 1,
      staged: 3,
      unstaged: 4,
      untracked: 5,
      conflicted: 7,
      stashCount: 6,
      operation: 'rebase',
    });
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    const status = await state.getStatus('/workspace', bridge, { wait: true });
    expect(status).toMatchObject({
      v: 2,
      workspaceCwd: '/workspace',
      branch: 'main',
      detached: false,
      hasHead: true,
      hasUpstream: true,
      ahead: 2,
      behind: 1,
      staged: 3,
      unstaged: 4,
      untracked: 5,
      conflicted: 7,
      stashCount: 6,
      operation: 'rebase',
    });
    expect(typeof status.computedAt).toBe('number');
  });

  it('omits operation when no operation is in progress', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue({
      branch: 'main',
      detached: false,
      hasHead: true,
      hasUpstream: false,
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      stashCount: 0,
    });
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    const status = await state.getStatus('/workspace', bridge, { wait: true });
    expect(status).not.toHaveProperty('operation');
  });

  it('prefers the watcher branch over the summary branch when detached', async () => {
    // resolveBranchName yields the short SHA for a detached HEAD; the summary
    // reports branch=null + detached. The chip should still show the SHA.
    resolveBranchNameMock.mockResolvedValue('a1b2c3d');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue({
      branch: null,
      detached: true,
      hasHead: true,
      hasUpstream: false,
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      stashCount: 0,
    });
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toMatchObject({
      branch: 'a1b2c3d',
      detached: true,
      hasHead: true,
    });
  });

  it('disposes only the removed workspace watcher', async () => {
    const firstDispose = vi.fn();
    const secondDispose = vi.fn();
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock
      .mockResolvedValueOnce(firstDispose)
      .mockResolvedValueOnce(secondDispose);
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;
    await state.getStatus('/first', bridge);
    await state.getStatus('/second', bridge);

    state.disposeWorkspace('/first');
    await vi.waitFor(() => expect(firstDispose).toHaveBeenCalledOnce());
    expect(secondDispose).not.toHaveBeenCalled();

    state.dispose();
    await vi.waitFor(() => expect(secondDispose).toHaveBeenCalledOnce());
  });

  it('keeps a replacement entry when the disposed creation later fails', async () => {
    let rejectFirst!: (error: Error) => void;
    const firstBranch = new Promise<string>((_resolve, reject) => {
      rejectFirst = reject;
    });
    resolveBranchNameMock
      .mockReturnValueOnce(firstBranch)
      .mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(vi.fn());
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    const first = state.getStatus('/same', bridge);
    state.disposeWorkspace('/same');
    await expect(state.getStatus('/same', bridge)).resolves.toMatchObject({
      branch: 'main',
    });
    rejectFirst(new Error('old watcher failed'));
    await expect(first).rejects.toThrow('old watcher failed');

    await expect(state.getStatus('/same', bridge)).resolves.toMatchObject({
      branch: 'main',
    });
    expect(resolveBranchNameMock).toHaveBeenCalledTimes(2);
    state.dispose();
  });

  it('serves branch-only on a cold cache, then publishes the computed summary', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue(summary({ staged: 2 }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    // Fast path: last-known (nothing yet) without waiting for `git status`.
    await expect(state.getStatus('/workspace', bridge)).resolves.toEqual({
      v: 2,
      workspaceCwd: '/workspace',
      branch: 'main',
    });

    await vi.waitFor(() =>
      expect(publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'git_status_changed',
        data: expect.objectContaining({
          workspaceCwd: '/workspace',
          branch: 'main',
          staged: 2,
        }),
      }),
    );

    // Warm cache: the fast path now returns the enriched last-known status.
    const warm = await state.getStatus('/workspace', bridge);
    expect(warm).toMatchObject({ staged: 2 });
    expect(typeof warm.computedAt).toBe('number');
    state.dispose();
  });

  it('publishes a follow-up event only when the summary changes', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue(summary({ staged: 1 }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    await state.getStatus('/workspace', bridge);
    await vi.waitFor(() =>
      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1),
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Past the throttle window: a refresh runs but an unchanged summary
      // must not re-publish (clients poll on a 30s cadence; a per-poll event
      // would needlessly re-render).
      vi.setSystemTime(Date.now() + 2_000);
      await state.getStatus('/workspace', bridge);
      await vi.waitFor(() =>
        expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2),
      );
      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1);

      getGitWorkingTreeStatusMock.mockResolvedValue(summary({ staged: 3 }));
      vi.setSystemTime(Date.now() + 2_000);
      await state.getStatus('/workspace', bridge);
      await vi.waitFor(() =>
        expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2),
      );
      expect(publishWorkspaceEvent).toHaveBeenLastCalledWith({
        type: 'git_status_changed',
        data: expect.objectContaining({ staged: 3 }),
      });
    } finally {
      vi.useRealTimers();
    }
    state.dispose();
  });

  it('publishes when the only delta is hasHead (the first commit)', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue(summary({ hasHead: false }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    await state.getStatus('/workspace', bridge);
    await vi.waitFor(() =>
      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1),
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // The first commit flips hasHead without touching any counter; the
      // worktree default waits for exactly this transition.
      getGitWorkingTreeStatusMock.mockResolvedValue(summary({ hasHead: true }));
      vi.setSystemTime(Date.now() + 2_000);
      await state.getStatus('/workspace', bridge);
      await vi.waitFor(() =>
        expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2),
      );
      expect(publishWorkspaceEvent).toHaveBeenLastCalledWith({
        type: 'git_status_changed',
        data: expect.objectContaining({ hasHead: true }),
      });

      // One-sided absence is not a change: a summary omitting the field
      // must not storm against the cached hasHead:true.
      const withoutHasHead = summary({ hasHead: true });
      delete (withoutHasHead as Partial<GitWorkingTreeStatus>).hasHead;
      getGitWorkingTreeStatusMock.mockResolvedValue(withoutHasHead);
      vi.setSystemTime(Date.now() + 2_000);
      await state.getStatus('/workspace', bridge);
      await vi.waitFor(() =>
        expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(3),
      );
      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
    state.dispose();
  });

  it('shares one in-flight computation across concurrent fast callers', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue(summary());
    const state = new WorkspaceGitState();
    const { bridge } = bridgeWith();

    await Promise.all([
      state.getStatus('/workspace', bridge),
      state.getStatus('/workspace', bridge),
      state.getStatus('/workspace', bridge),
    ]);
    await vi.waitFor(() =>
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1),
    );

    // Within the throttle window another fast call does not refresh again.
    await state.getStatus('/workspace', bridge);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);
    state.dispose();
  });

  it('wait:true joins an already in-flight fast-path refresh', async () => {
    let resolveGit!: (value: GitWorkingTreeStatus | null) => void;
    getGitWorkingTreeStatusMock.mockImplementation(
      () =>
        new Promise<GitWorkingTreeStatus | null>((resolve) => {
          resolveGit = resolve;
        }),
    );
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    const { bridge } = bridgeWith();

    // Fast path kicks a background refresh, setting statusPromise.
    const fastPromise = state.getStatus('/workspace', bridge);
    await vi.waitFor(() =>
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1),
    );

    // wait:true should join the in-flight computation, not spawn a second one.
    const waitPromise = state.getStatus('/workspace', bridge, { wait: true });

    resolveGit(summary({ staged: 3 }));

    const [fast, wait] = await Promise.all([fastPromise, waitPromise]);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);
    expect(fast.branch).toBe('main');
    expect(wait.staged).toBe(3);
    state.dispose();
  });

  it('wait:true awaits a fresh computation and bypasses the throttle', async () => {
    let resolveGit!: (value: GitWorkingTreeStatus | null) => void;
    getGitWorkingTreeStatusMock.mockImplementation(
      () =>
        new Promise<GitWorkingTreeStatus | null>((resolve) => {
          resolveGit = resolve;
        }),
    );
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    const { bridge } = bridgeWith();

    let settled = false;
    const pending = state
      .getStatus('/workspace', bridge, { wait: true })
      .then((status) => {
        settled = true;
        return status;
      });
    await vi.waitFor(() =>
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalled(),
    );
    expect(settled).toBe(false);

    resolveGit(summary({ ahead: 4 }));
    await expect(pending).resolves.toMatchObject({ ahead: 4 });

    // A second wait:true right after still forces a fresh computation.
    getGitWorkingTreeStatusMock.mockResolvedValue(summary({ ahead: 5 }));
    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toMatchObject({ ahead: 5 });
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2);
    state.dispose();
  });

  it.each([
    { from: 'main', to: 'feature', detached: false },
    { from: 'a1b2c3d', to: 'e4f5a6b', detached: true },
  ])(
    'recovers a checkout from $from to $to without a watcher notification',
    async ({ from, to, detached }) => {
      resolveBranchNameMock.mockResolvedValue(from);
      watchRepoBranchMock.mockResolvedValue(() => {});
      // A detached checkout can change only the SHA, not the counters.
      const initial = detached
        ? summary({ branch: null, detached: true, staged: 2 })
        : summary({ branch: from, hasHead: false });
      getGitWorkingTreeStatusMock.mockResolvedValueOnce(initial);
      const state = new WorkspaceGitState();
      const { bridge, publishWorkspaceEvent } = bridgeWith();
      const refresh = () =>
        state.getStatus('/workspace', bridge, { wait: true });
      await expect(refresh()).resolves.toMatchObject({
        branch: from,
        staged: initial.staged,
      });
      publishWorkspaceEvent.mockClear();

      resolveBranchNameMock.mockResolvedValue(to);
      getGitWorkingTreeStatusMock.mockResolvedValue(
        summary({ branch: detached ? null : to, detached, staged: 2 }),
      );
      const current = await refresh();
      expect(current).toMatchObject({ branch: to, staged: 2, hasHead: true });
      await expect(state.getStatus('/workspace', bridge)).resolves.toEqual(
        current,
      );
      await expect(refresh()).resolves.toMatchObject({ branch: to, staged: 2 });
      expect(publishWorkspaceEvent.mock.calls).toEqual([
        [
          {
            type: 'git_branch_changed',
            data: { workspaceCwd: '/workspace', branch: to },
          },
        ],
        [{ type: 'git_status_changed', data: current }],
      ]);
      state.dispose();
    },
  );

  it('ignores a late watcher read after a refresh finds a newer checkout', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValueOnce(summary());
    const state = new WorkspaceGitState();
    const { bridge } = bridgeWith();
    const refresh = () => state.getStatus('/workspace', bridge, { wait: true });
    await refresh();
    let finish!: (branch: string) => void;
    resolveBranchNameMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const [, onChange] = watchRepoBranchMock.mock.calls[0];
    onChange();
    resolveBranchNameMock.mockResolvedValue('feature');
    getGitWorkingTreeStatusMock.mockResolvedValueOnce(
      summary({ branch: 'feature' }),
    );
    const current = await refresh();
    expect(current.branch).toBe('feature');
    finish('main');
    await expect(state.getStatus('/workspace', bridge)).resolves.toEqual(
      current,
    );
    state.dispose();
  });

  it('drops detached counts if HEAD moves during a silent refresh', async () => {
    resolveBranchNameMock.mockResolvedValue('a1b2c3d');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockImplementationOnce(async () => {
      resolveBranchNameMock.mockResolvedValue('e4f5a6b');
      return summary({ branch: null, detached: true, staged: 3 });
    });
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();
    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toEqual({ v: 2, workspaceCwd: '/workspace', branch: 'e4f5a6b' });
    expect(publishWorkspaceEvent).toHaveBeenCalledOnce();
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'git_branch_changed',
      data: { workspaceCwd: '/workspace', branch: 'e4f5a6b' },
    });
    state.dispose();
  });

  it.each([
    { head: 'main', branch: 'main', detached: false, live: 'feature' },
    { head: 'main', branch: 'main', detached: false, live: undefined },
    { head: 'a1b2c3d', branch: null, detached: true, live: 'feature' },
  ])(
    'never relabels cached or in-flight counts from $head after checkout (HEAD=$live)',
    async ({ head, branch, detached, live }) => {
      resolveBranchNameMock.mockResolvedValue(head);
      watchRepoBranchMock.mockResolvedValue(() => {});
      getGitWorkingTreeStatusMock.mockResolvedValueOnce(
        summary({ branch, detached, staged: 3 }),
      );
      const state = new WorkspaceGitState();
      const { bridge, publishWorkspaceEvent } = bridgeWith();
      const fast = () => state.getStatus('/workspace', bridge);
      const refresh = () =>
        state.getStatus('/workspace', bridge, { wait: true });
      const original = await refresh();
      expect(original).toMatchObject({ branch: head, staged: 3 });
      await expect(fast()).resolves.toEqual(original);

      let finish!: (status: GitWorkingTreeStatus) => void;
      getGitWorkingTreeStatusMock.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const pending = refresh();
      await vi.waitFor(() =>
        expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2),
      );

      resolveBranchNameMock.mockResolvedValue('feature');
      const [, onChange] = watchRepoBranchMock.mock.calls[0];
      onChange();
      await vi.waitFor(() =>
        expect(publishWorkspaceEvent).toHaveBeenCalledWith({
          type: 'git_branch_changed',
          data: { workspaceCwd: '/workspace', branch: 'feature' },
        }),
      );

      const branchOnly = {
        v: 2,
        workspaceCwd: '/workspace',
        branch: 'feature',
      };
      await expect(fast()).resolves.toEqual(branchOnly);
      resolveBranchNameMock.mockResolvedValueOnce(live);
      finish(summary({ branch, detached, staged: 3, unstaged: 1 }));
      await expect(pending).resolves.toEqual(branchOnly);
      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2);
      await expect(fast()).resolves.toEqual(branchOnly);

      getGitWorkingTreeStatusMock.mockResolvedValueOnce(null);
      await expect(refresh()).resolves.toEqual(branchOnly);
      await expect(fast()).resolves.toEqual(branchOnly);

      getGitWorkingTreeStatusMock.mockResolvedValueOnce(
        summary({ branch: 'feature', staged: 3 }),
      );
      await refresh();
      expect(publishWorkspaceEvent).toHaveBeenLastCalledWith({
        type: 'git_status_changed',
        data: expect.objectContaining({ branch: 'feature', staged: 3 }),
      });
      state.dispose();
    },
  );

  it('rechecks the branch if a checkout follows publication before the waiter resumes', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValueOnce(summary({ staged: 3 }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();
    publishWorkspaceEvent.mockImplementationOnce(() => {
      resolveBranchNameMock.mockResolvedValue('feature');
      const [, onChange] = watchRepoBranchMock.mock.calls[0];
      onChange();
    });

    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toEqual({ v: 2, workspaceCwd: '/workspace', branch: 'feature' });
    expect(publishWorkspaceEvent).toHaveBeenNthCalledWith(1, {
      type: 'git_status_changed',
      data: expect.objectContaining({ branch: 'main', staged: 3 }),
    });
    state.dispose();
  });

  it('omits stale counts for failed waiters but keeps the fast-path cache', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValueOnce(
      summary({ untracked: 1 }),
    );
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();
    const refresh = () => state.getStatus('/workspace', bridge, { wait: true });
    const dirty = await refresh();
    expect(dirty.untracked).toBe(1);

    getGitWorkingTreeStatusMock.mockResolvedValueOnce(null);
    const branchOnly = { v: 2, workspaceCwd: '/workspace', branch: 'main' };
    await expect(Promise.all([refresh(), refresh()])).resolves.toEqual([
      branchOnly,
      branchOnly,
    ]);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2);
    await expect(state.getStatus('/workspace', bridge)).resolves.toEqual(dirty);
    expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1);

    getGitWorkingTreeStatusMock.mockResolvedValueOnce(summary());
    await expect(refresh()).resolves.toMatchObject({ untracked: 0 });
    expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2);
    state.dispose();
  });

  it('returns only the branch on rejection but retains the cached summary', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValueOnce(summary({ staged: 1 }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toMatchObject({ staged: 1 });
    expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1);

    getGitWorkingTreeStatusMock.mockRejectedValueOnce(
      new Error('git exploded'),
    );
    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toEqual({ v: 2, workspaceCwd: '/workspace', branch: 'main' });
    expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1);
    expect(writeStderrLineSafeMock).toHaveBeenCalledWith(
      expect.stringContaining('git status failed'),
    );
    await expect(state.getStatus('/workspace', bridge)).resolves.toMatchObject({
      staged: 1,
    });
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2);
    state.dispose();
  });

  it('does not publish when a refresh finishes after dispose', async () => {
    let resolveGit!: (value: GitWorkingTreeStatus | null) => void;
    getGitWorkingTreeStatusMock.mockImplementation(
      () =>
        new Promise<GitWorkingTreeStatus | null>((resolve) => {
          resolveGit = resolve;
        }),
    );
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    const pending = state.getStatus('/workspace', bridge, { wait: true });
    await vi.waitFor(() =>
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalled(),
    );
    state.dispose();
    resolveGit(summary({ staged: 5 }));
    await pending;
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  it('does not publish git_branch_changed when the watcher fires after dispose', async () => {
    let onChange: (() => void) | undefined;
    const dispose = vi.fn();
    resolveBranchNameMock
      .mockResolvedValueOnce('main')
      .mockResolvedValueOnce('feature');
    watchRepoBranchMock.mockImplementation(async (_cwd, callback) => {
      onChange = callback;
      return dispose;
    });
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    await state.getStatus('/workspace', bridge);
    state.dispose();
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());

    onChange?.();
    await vi.waitFor(() =>
      expect(resolveBranchNameMock).toHaveBeenCalledTimes(2),
    );
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  it('keeps the cache and resolves wait:true when publishWorkspaceEvent throws', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue(summary({ staged: 2 }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();
    publishWorkspaceEvent.mockImplementationOnce(() => {
      throw new Error('sse down');
    });

    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toMatchObject({ staged: 2 });

    const fast = await state.getStatus('/workspace', bridge);
    expect(fast.computedAt).toBeDefined();
    state.dispose();
  });
});
