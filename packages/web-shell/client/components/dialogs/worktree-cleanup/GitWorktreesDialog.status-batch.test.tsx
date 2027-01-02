// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const {
  workspaceGitWorktrees,
  workspaceGitWorktreeStatus,
  workspaceGitWorktreeStatuses,
  workspaceGitRemoveWorktree,
  listWorkspaceSessions,
  workspaceClient,
} = vi.hoisted(() => {
  const workspaceGitWorktrees = vi.fn();
  const workspaceGitWorktreeStatus = vi.fn();
  const workspaceGitWorktreeStatuses = vi.fn();
  const workspaceGitRemoveWorktree = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const workspaceClient = {
    workspaceByCwd: () => ({
      workspaceGitWorktrees,
      workspaceGitWorktreeStatus,
      workspaceGitWorktreeStatuses,
      workspaceGitRemoveWorktree,
      listWorkspaceSessions,
    }),
  };
  return {
    workspaceGitWorktrees,
    workspaceGitWorktreeStatus,
    workspaceGitWorktreeStatuses,
    workspaceGitRemoveWorktree,
    listWorkspaceSessions,
    workspaceClient,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: workspaceClient }),
}));

const { classifiedPaths } = vi.hoisted(() => ({
  classifiedPaths: [] as string[],
}));

// Counting wrapper over the real classifier: the cache must re-classify only
// the paths a chunk carried, not the whole list on every arrival.
vi.mock('./worktree-cleanup-model', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./worktree-cleanup-model')>();
  return {
    ...actual,
    classifyWorktreeGovernance: (
      ...args: Parameters<typeof actual.classifyWorktreeGovernance>
    ) => {
      classifiedPaths.push(args[0].path);
      return actual.classifyWorktreeGovernance(...args);
    },
  };
});

const { GitWorktreesContent } = await import('../GitWorktreesDialog');

let container: HTMLDivElement;
let root: Root;

function mount(workspaceCwd = '/repo') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <GitWorktreesContent workspaceCwd={workspaceCwd} />
      </I18nProvider>,
    );
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function rows(): Element[] {
  return Array.from(
    container.querySelectorAll('[data-testid="git-worktree-row"]'),
  );
}

function rowFor(text: string): Element {
  const match = rows().find((row) => row.textContent?.includes(text));
  if (!match) throw new Error(`no row "${text}"`);
  return match;
}

function button(label: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent === label || b.getAttribute('aria-label') === label,
  );
  if (!match) throw new Error(`no button "${label}"`);
  return match;
}

function listPayload(
  worktrees: unknown[],
  workspaceCwd = '/repo',
  available = true,
) {
  return { v: 1 as const, workspaceCwd, available, worktrees };
}

function status(path: string, overrides: Record<string, unknown> = {}) {
  return {
    v: 1 as const,
    path,
    available: true,
    branch: 'x',
    detached: false,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    ahead: 0,
    behind: 0,
    ...overrides,
  };
}

function batchItem(path: string, overrides: Record<string, unknown> = {}) {
  return {
    path,
    available: true as const,
    branch: 'x',
    detached: false,
    hasHead: true,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    ahead: 0,
    behind: 0,
    ...overrides,
  };
}

function rejection(body: Record<string, unknown>, statusCode?: number): Error {
  return Object.assign(new Error('request failed'), {
    body,
    ...(statusCode !== undefined ? { status: statusCode } : {}),
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

const MAIN = {
  path: '/repo',
  head: 'a'.repeat(40),
  branch: 'main',
  detached: false,
  bare: false,
  isMain: true,
  isWorkspace: true,
  ownerWorkspaceCwd: '/repo',
};
const FEATURE = {
  path: '/repo/.qwen/worktrees/swift-fox',
  head: 'b'.repeat(40),
  branch: 'qwen/swift-fox',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  ownerWorkspaceCwd: '/repo',
  slug: 'swift-fox',
};

describe('GitWorktreesDialog batched status probing', () => {
  it('probes this-workspace paths first in batches and applies chunks progressively', async () => {
    const thisLinked = Array.from({ length: 69 }, (_, index) => {
      const slug = `this-${String(index).padStart(2, '0')}`;
      return {
        path: `/repo/.qwen/worktrees/${slug}`,
        head: 'c'.repeat(40),
        branch: `qwen/${slug}`,
        detached: false,
        bare: false,
        isMain: false,
        isWorkspace: false,
        ownerWorkspaceCwd: '/repo',
        slug,
      };
    });
    const otherLinked = Array.from({ length: 30 }, (_, index) => {
      const slug = `other-${String(index).padStart(2, '0')}`;
      return {
        path: `/repo-b/.qwen/worktrees/${slug}`,
        head: 'd'.repeat(40),
        branch: `qwen/${slug}`,
        detached: false,
        bare: false,
        isMain: false,
        isWorkspace: false,
        ownerWorkspaceCwd: '/repo-b',
        slug,
      };
    });
    const dirtyPath = thisLinked[1]!.path;
    workspaceGitWorktrees.mockResolvedValue(
      listPayload([...otherLinked, ...thisLinked, MAIN]),
    );
    listWorkspaceSessions.mockResolvedValue([]);
    let releaseSecond: (() => void) | undefined;
    let batchCalls = 0;
    workspaceGitWorktreeStatuses.mockImplementation((paths: string[]) => {
      const items = paths.map((path) =>
        batchItem(path, path === dirtyPath ? { unstaged: 2 } : {}),
      );
      batchCalls += 1;
      if (batchCalls === 2) {
        return new Promise((resolve) => {
          releaseSecond = () => resolve({ v: 1 as const, items });
        });
      }
      return Promise.resolve({ v: 1 as const, items });
    });

    mount();
    await flush();
    await flush();

    expect(workspaceGitWorktreeStatus).not.toHaveBeenCalled();
    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(2);
    const firstBatch = workspaceGitWorktreeStatuses.mock
      .calls[0]![0] as string[];
    const secondBatch = workspaceGitWorktreeStatuses.mock
      .calls[1]![0] as string[];
    expect(firstBatch).toHaveLength(64);
    expect(firstBatch.every((path) => path.includes('/worktrees/this-'))).toBe(
      true,
    );
    expect(secondBatch).toHaveLength(36);
    expect(
      secondBatch.slice(0, 6).every((path) => !path.includes('/repo-b/')),
    ).toBe(true);
    expect(
      secondBatch.slice(6).every((path) => path.includes('/repo-b/')),
    ).toBe(true);

    // First chunk landed: its dirty row is rendered while second-chunk rows
    // still show the loading spinner.
    expect(rowFor('this-01').textContent).toContain('2 change(s)');
    const pendingStatus = rowFor('this-68').querySelector(
      '[data-testid="worktree-status"]',
    );
    expect(pendingStatus?.textContent).toBe('');
    expect(rowFor('this-01').textContent).not.toContain('clean');

    await act(async () => {
      releaseSecond?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(rowFor('this-68').textContent).toContain('clean');
    expect(workspaceGitWorktreeStatus).not.toHaveBeenCalled();
    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(2);

    const scopeAll = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-scope-all"]',
    )!;
    act(() => scopeAll.click());
    expect(rowFor('other-00').textContent).toContain('clean');
  });

  it('re-classifies only the paths a status chunk carried', async () => {
    const linked = Array.from({ length: 69 }, (_, index) => {
      const slug = `wt-${String(index).padStart(2, '0')}`;
      return {
        path: `/repo/.qwen/worktrees/${slug}`,
        head: 'c'.repeat(40),
        branch: `qwen/${slug}`,
        detached: false,
        bare: false,
        isMain: false,
        isWorkspace: false,
        ownerWorkspaceCwd: '/repo',
        slug,
      };
    });
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, ...linked]));
    listWorkspaceSessions.mockResolvedValue([]);
    let releaseSecond: (() => void) | undefined;
    let batchCalls = 0;
    workspaceGitWorktreeStatuses.mockImplementation((paths: string[]) => {
      const items = paths.map((path) => batchItem(path));
      batchCalls += 1;
      if (batchCalls === 2) {
        return new Promise((resolve) => {
          releaseSecond = () => resolve({ v: 1 as const, items });
        });
      }
      return Promise.resolve({ v: 1 as const, items });
    });

    mount();
    await flush();
    await flush();
    const secondBatch = workspaceGitWorktreeStatuses.mock
      .calls[1]![0] as string[];
    expect(secondBatch).toHaveLength(6);

    classifiedPaths.length = 0;
    await act(async () => {
      releaseSecond?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The other 64 rows keep their entry object, so `memo(WorktreeRow)` is
    // not handed a fresh `governance` prop on this arrival.
    expect([...classifiedPaths].sort()).toEqual([...secondBatch].sort());
    expect(rowFor('wt-68').textContent).toContain('clean');
  });

  it('removes a deleted worktree locally without refetching the list or re-probing', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatuses.mockImplementation(
      async (paths: string[]) => ({
        v: 1 as const,
        items: paths.map((path) =>
          batchItem(path, path === MAIN.path ? { unstaged: 3 } : {}),
        ),
      }),
    );
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
    });

    mount();
    await flush();
    await flush();
    expect(rowFor('main').textContent).toContain('3 change(s)');
    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(1);

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    expect(workspaceGitWorktrees).toHaveBeenCalledTimes(1);
    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(1);
    expect(workspaceGitWorktreeStatus).not.toHaveBeenCalled();
    expect(() => rowFor('swift-fox')).toThrow();
    expect(rowFor('main').textContent).toContain('3 change(s)');
  });

  it('keeps existing statuses across a refresh and only probes newly missing paths', async () => {
    const NEW = {
      ...FEATURE,
      path: '/repo/.qwen/worktrees/new-owl',
      branch: 'qwen/new-owl',
      slug: 'new-owl',
    };
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE, NEW]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatuses.mockImplementation(
      async (paths: string[]) => ({
        v: 1 as const,
        items: paths.map((path) =>
          batchItem(path, path === MAIN.path ? { unstaged: 1 } : {}),
        ),
      }),
    );
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ code: 'worktree_dirty', error: 'dirty', changes: 4 }),
    );

    mount();
    await flush();
    await flush();
    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(1);
    expect(workspaceGitWorktreeStatuses.mock.calls[0]![0]).toEqual([
      MAIN.path,
      FEATURE.path,
    ]);

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    await flush();

    expect(workspaceGitWorktrees).toHaveBeenCalledTimes(2);
    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(2);
    expect(workspaceGitWorktreeStatuses.mock.calls[1]![0]).toEqual([NEW.path]);
    expect(workspaceGitWorktreeStatus).not.toHaveBeenCalled();
    expect(rowFor('main').textContent).toContain('1 change(s)');
    expect(rowFor('new-owl').textContent).toContain('clean');
  });

  it('removes batch-cleanup targets locally without refetching list or statuses', async () => {
    const MERGED = {
      ...FEATURE,
      path: '/repo/.qwen/worktrees/merged-wt',
      branch: 'qwen/merged-wt',
      slug: 'merged-wt',
    };
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, MERGED]));
    listWorkspaceSessions.mockResolvedValue([
      {
        sessionId: 's-merged',
        workspaceCwd: '/repo',
        displayName: 'Merged PR task',
        updatedAt: '2026-12-01T00:00:00.000Z',
        worktree: {
          slug: 'merged-wt',
          path: MERGED.path,
          branch: 'qwen/merged-wt',
        },
        prs: [
          {
            number: 100,
            url: 'https://github.com/org/repo/pull/100',
            state: 'merged',
          },
        ],
      },
    ]);
    workspaceGitWorktreeStatuses.mockImplementation(
      async (paths: string[]) => ({
        v: 1 as const,
        items: paths.map((path) => batchItem(path)),
      }),
    );
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: MERGED.path,
    });

    mount();
    await flush();
    await flush();

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-safe-cleanup-trigger"]',
    )!;
    act(() => trigger.click());
    const confirm = container.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-batch-confirm"]',
    )!;
    await act(async () => {
      confirm.click();
    });
    await flush();

    expect(workspaceGitWorktrees).toHaveBeenCalledTimes(1);
    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(1);
    expect(workspaceGitWorktreeStatus).not.toHaveBeenCalled();
    expect(() => rowFor('merged-wt')).toThrow();
    expect(rowFor('main').textContent).toContain('clean');
  });

  it('falls back to single-path probing when the batch route is unsupported', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatuses.mockRejectedValue(
      rejection({ code: 'not_found', error: 'no such route' }, 404),
    );
    workspaceGitWorktreeStatus.mockImplementation(async (path: string) =>
      status(path, path === FEATURE.path ? { unstaged: 2 } : {}),
    );

    mount();
    await flush();
    await flush();

    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(1);
    expect(workspaceGitWorktreeStatus).toHaveBeenCalledTimes(2);
    expect(workspaceGitWorktreeStatus).toHaveBeenCalledWith(MAIN.path);
    expect(workspaceGitWorktreeStatus).toHaveBeenCalledWith(FEATURE.path);
    expect(rowFor('swift-fox').textContent).toContain('2 change(s)');
  });

  it('shows status unavailable for batch error items while keeping available ones', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatuses.mockResolvedValue({
      v: 1 as const,
      items: [
        batchItem(MAIN.path),
        { path: FEATURE.path, error: 'status_unavailable' },
      ],
    });

    mount();
    await flush();
    await flush();

    expect(rowFor('main').textContent).toContain('clean');
    expect(rowFor('swift-fox').textContent).toContain('status unavailable');
    expect(workspaceGitWorktreeStatus).not.toHaveBeenCalled();
  });

  it('retries paths whose batch status probe failed transiently on refresh', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ code: 'worktree_dirty', error: 'dirty', changes: 4 }),
    );
    workspaceGitWorktreeStatuses
      .mockRejectedValueOnce(
        rejection({ code: 'internal', error: 'boom' }, 500),
      )
      .mockImplementation(async (paths: string[]) => ({
        v: 1 as const,
        items: paths.map((path) => batchItem(path)),
      }));

    mount();
    await flush();
    await flush();
    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(1);
    expect(rowFor('swift-fox').textContent).toContain('status unavailable');

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    await flush();

    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(2);
    expect(rowFor('swift-fox').textContent).toContain('clean');
  });

  it('re-probes surviving paths when a removal settles with an in-flight batch rejection', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    const statuses = Promise.withResolvers<never>();
    const removal = Promise.withResolvers<{ removed: true; path: string }>();
    workspaceGitWorktreeStatuses
      .mockImplementationOnce(() => statuses.promise)
      .mockResolvedValueOnce({
        v: 1 as const,
        items: [batchItem(MAIN.path)],
      });
    workspaceGitRemoveWorktree.mockReturnValue(removal.promise);

    mount();
    await flush();
    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(1);
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });

    await act(async () => {
      removal.resolve({ removed: true, path: FEATURE.path });
      statuses.reject(rejection({ code: 'internal', error: 'boom' }, 500));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(2);
    expect(workspaceGitWorktreeStatuses.mock.calls[1]![0]).toEqual([MAIN.path]);
    expect(rowFor('main').textContent).toContain('clean');
    expect(rowFor('main').textContent).not.toContain('status unavailable');
  });

  it.each(['batch', 'single'])(
    'blocks force during a %s status retry after removal',
    async (mode) => {
      const clean = { ...FEATURE, slug: 'clean', path: '/repo/clean' };
      workspaceGitWorktrees
        .mockResolvedValueOnce(listPayload([MAIN, FEATURE, clean]))
        .mockResolvedValue(listPayload([MAIN, FEATURE]));
      listWorkspaceSessions.mockResolvedValue([]);
      workspaceGitRemoveWorktree.mockResolvedValue({
        removed: true,
        path: clean.path,
      });
      const retry = Promise.withResolvers<void>();
      if (mode === 'batch') {
        workspaceGitWorktreeStatuses
          .mockResolvedValueOnce({
            v: 1,
            items: [
              batchItem(MAIN.path),
              { path: FEATURE.path, error: 'status_unavailable' },
              batchItem(clean.path),
            ],
          })
          .mockImplementationOnce(async () => {
            await retry.promise;
            return { v: 1, items: [batchItem(FEATURE.path, { ahead: 2 })] };
          });
      } else {
        workspaceGitWorktreeStatuses.mockRejectedValue(rejection({}, 404));
        workspaceGitWorktreeStatus.mockImplementation(async (path: string) => {
          if (path !== FEATURE.path) return status(path);
          if (workspaceGitWorktrees.mock.calls.length === 1)
            return status(path, { unstaged: 1 });
          await retry.promise;
          return status(path, { ahead: 2 });
        });
      }

      mount();
      await flush();
      expect(button('Force remove (1)').disabled).toBe(false);
      act(() => button('Safe remove (1)').click());
      await act(async () => button('Confirm removal (1)').click());
      if (mode === 'batch') {
        expect(workspaceGitWorktreeStatuses).toHaveBeenLastCalledWith([
          FEATURE.path,
        ]);
      } else {
        expect(workspaceGitWorktreeStatus).toHaveBeenCalledTimes(5);
      }
      const force = () =>
        container.querySelector(
          '[data-testid="worktree-force-cleanup-trigger"]',
        );
      expect(rowFor('swift-fox').textContent).toContain('Checking Git status');
      expect(force()).toBeNull();
      await act(async () => retry.resolve());
      expect(rowFor('swift-fox').textContent).toContain('Ahead ↑ 2');
      expect(force()).toBeNull();
      expect(button('Select worktree swift-fox').disabled).toBe(true);
      expect(workspaceGitRemoveWorktree).toHaveBeenCalledExactlyOnceWith(
        clean.path,
        { force: false },
      );
    },
  );

  it('resets statuses and probes again when the workspace changes', async () => {
    const OTHER_MAIN = {
      ...MAIN,
      path: '/repo-b',
      branch: 'main',
      ownerWorkspaceCwd: '/repo-b',
    };
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN], '/repo'))
      .mockResolvedValueOnce(listPayload([OTHER_MAIN], '/repo-b'));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatuses.mockImplementation(
      async (paths: string[]) => ({
        v: 1 as const,
        items: paths.map((path) => batchItem(path)),
      }),
    );

    mount('/repo');
    await flush();
    await flush();
    expect(workspaceGitWorktreeStatuses.mock.calls[0]![0]).toEqual([MAIN.path]);

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitWorktreesContent workspaceCwd="/repo-b" />
        </I18nProvider>,
      );
    });
    await flush();
    await flush();

    expect(workspaceGitWorktreeStatuses).toHaveBeenCalledTimes(2);
    expect(workspaceGitWorktreeStatuses.mock.calls[1]![0]).toEqual([
      OTHER_MAIN.path,
    ]);
    expect(rowFor('/repo-b').textContent).toContain('clean');
  });
});
