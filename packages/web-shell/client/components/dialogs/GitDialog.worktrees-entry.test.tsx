// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  getSwitchableWorktreesWorkspaces,
  resolveDaemonStatusWorktreesWorkspaceCwd,
} from './GitWorktreesWorkspaceSwitcher';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (typeof HTMLElement !== 'undefined') {
  HTMLElement.prototype.hasPointerCapture ??= () => false;
  HTMLElement.prototype.setPointerCapture ??= () => {};
  HTMLElement.prototype.releasePointerCapture ??= () => {};
}

const {
  mockClient,
  workspaceByCwd,
  workspaceGitDiff,
  workspaceGitLog,
  workspaceGitHubPullRequests,
  workspaceGitWorktrees,
  workspaceGitWorktreeStatus,
  listWorkspaceSessions,
  mockState,
} = vi.hoisted(() => {
  const workspaceGitDiff = vi.fn();
  const workspaceGitLog = vi.fn();
  const workspaceGitHubPullRequests = vi.fn();
  const workspaceGitWorktrees = vi.fn();
  const workspaceGitWorktreeStatus = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const workspaceByCwd = vi.fn((cwd: string) => ({
    workspaceGitDiff: (...args: unknown[]) => workspaceGitDiff(cwd, ...args),
    workspaceGitDiffFile: vi.fn(),
    workspaceGitLog: (...args: unknown[]) => workspaceGitLog(cwd, ...args),
    workspaceGitLogCommit: vi.fn(),
    workspaceGitHubPullRequests: (...args: unknown[]) =>
      workspaceGitHubPullRequests(cwd, ...args),
    workspaceGitWorktrees: (...args: unknown[]) =>
      workspaceGitWorktrees(cwd, ...args),
    workspaceGitWorktreeStatus: (...args: unknown[]) =>
      workspaceGitWorktreeStatus(cwd, ...args),
    workspaceGitRemoveWorktree: vi.fn(),
    listWorkspaceSessions: (...args: unknown[]) =>
      listWorkspaceSessions(cwd, ...args),
  }));
  const mockClient = { workspaceByCwd };
  const mockState: {
    capabilities: {
      features?: string[];
      workspaces?: DaemonWorkspaceCapability[];
    };
  } = {
    capabilities: {
      features: ['workspace_git_worktrees', 'workspace_github_prs'],
      workspaces: [],
    },
  };
  return {
    mockClient,
    workspaceByCwd,
    workspaceGitDiff,
    workspaceGitLog,
    workspaceGitHubPullRequests,
    workspaceGitWorktrees,
    workspaceGitWorktreeStatus,
    listWorkspaceSessions,
    mockState,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: mockClient,
    capabilities: mockState.capabilities,
  }),
  useActions: () => ({}),
  useConnection: () => ({ capabilities: mockState.capabilities }),
}));

const { GitDialog } = await import('./GitDialog');

async function flush(turns = 5) {
  for (let i = 0; i < turns; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('getSwitchableWorktreesWorkspaces', () => {
  it('filters out live, untrusted, SSH, relative, and duplicate workspaces and disambiguates labels', () => {
    const result = getSwitchableWorktreesWorkspaces([
      { id: 'ws-1', cwd: '/work/core/repo', primary: true, trusted: true },
      { id: 'ws-2', cwd: '/work/web/repo', primary: false, trusted: true },
      { id: 'ws-dup', cwd: '/work/web/repo', primary: false, trusted: true },
      {
        id: 'ws-live',
        cwd: '/work/live',
        primary: false,
        trusted: true,
        kind: 'live',
      },
      {
        id: 'ws-untrusted',
        cwd: '/work/untrusted',
        primary: false,
        trusted: false,
      },
      {
        id: 'ws-ssh',
        cwd: '/work/ssh-mirror',
        primary: false,
        trusted: true,
        ssh: { host: 'dev', directory: '/remote' },
      },
      { id: 'ws-rel', cwd: 'relative/path', primary: false, trusted: true },
    ]);

    expect(
      result.map((entry) => ({ cwd: entry.cwd, label: entry.label })),
    ).toEqual([
      { cwd: '/work/core/repo', label: 'repo (core)' },
      { cwd: '/work/web/repo', label: 'repo (web)' },
    ]);
  });

  it('returns an empty list when lockedWorkspaceCwd is set', () => {
    const result = getSwitchableWorktreesWorkspaces(
      [
        { id: 'ws-1', cwd: '/work/a', primary: true, trusted: true },
        { id: 'ws-2', cwd: '/work/b', primary: false, trusted: true },
      ],
      '/work/a',
    );
    expect(result).toEqual([]);
  });
});

describe('resolveDaemonStatusWorktreesWorkspaceCwd', () => {
  const repos: DaemonWorkspaceCapability[] = [
    { id: 'ws-home', cwd: '/home/user/Work', primary: true, trusted: true },
    {
      id: 'ws-code',
      cwd: '/home/user/Work/qwen-code',
      primary: false,
      trusted: true,
    },
  ];

  it('returns undefined when project features or worktrees capability are unavailable', () => {
    expect(
      resolveDaemonStatusWorktreesWorkspaceCwd({
        projectFeaturesAvailable: false,
        gitWorktreesSupported: true,
        gitDiffWorkspaceCwd: '/home/user/Work/qwen-code',
        workspaces: repos,
      }),
    ).toBeUndefined();
    expect(
      resolveDaemonStatusWorktreesWorkspaceCwd({
        projectFeaturesAvailable: true,
        gitWorktreesSupported: false,
        gitDiffWorkspaceCwd: '/home/user/Work/qwen-code',
        workspaces: repos,
      }),
    ).toBeUndefined();
  });

  it('keeps the active git workspace when it is eligible and not known non-git', () => {
    expect(
      resolveDaemonStatusWorktreesWorkspaceCwd({
        projectFeaturesAvailable: true,
        gitWorktreesSupported: true,
        gitDiffWorkspaceCwd: '/home/user/Work/qwen-code',
        activeWorkspaceCwd: '/home/user/Work/qwen-code',
        selectedWorkspaceGitStatus: {
          workspaceCwd: '/home/user/Work/qwen-code',
          branch: 'main',
        },
        workspaces: repos,
      }),
    ).toBe('/home/user/Work/qwen-code');
  });

  it('falls back to the first eligible registered workspace when on Session Overview (gitDiffWorkspaceCwd undefined)', () => {
    expect(
      resolveDaemonStatusWorktreesWorkspaceCwd({
        projectFeaturesAvailable: true,
        gitWorktreesSupported: true,
        gitDiffWorkspaceCwd: undefined,
        workspaces: [
          {
            id: 'ws-untrusted',
            cwd: '/work/untrusted',
            primary: false,
            trusted: false,
          },
          {
            id: 'ws-live',
            cwd: '/work/live',
            primary: false,
            trusted: true,
            kind: 'live',
          },
          { id: 'ws-repo', cwd: '/work/repo', primary: true, trusted: true },
        ],
      }),
    ).toBe('/work/repo');
  });

  it('skips a known non-git active workspace like ~/Work when another registered workspace exists', () => {
    expect(
      resolveDaemonStatusWorktreesWorkspaceCwd({
        projectFeaturesAvailable: true,
        gitWorktreesSupported: true,
        gitDiffWorkspaceCwd: '/home/user/Work',
        activeWorkspaceCwd: '/home/user/Work',
        selectedWorkspaceGitStatus: {
          workspaceCwd: '/home/user/Work',
          branch: null,
        },
        workspaces: repos,
      }),
    ).toBe('/home/user/Work/qwen-code');
  });

  it('keeps a detached-HEAD active workspace as valid git instead of skipping it', () => {
    expect(
      resolveDaemonStatusWorktreesWorkspaceCwd({
        projectFeaturesAvailable: true,
        gitWorktreesSupported: true,
        gitDiffWorkspaceCwd: '/home/user/Work',
        activeWorkspaceCwd: '/home/user/Work',
        selectedWorkspaceGitStatus: {
          workspaceCwd: '/home/user/Work',
          branch: null,
          detached: true,
        },
        workspaces: repos,
      }),
    ).toBe('/home/user/Work');
  });

  it('still falls back to the sole registered workspace if no alternate workspace exists', () => {
    expect(
      resolveDaemonStatusWorktreesWorkspaceCwd({
        projectFeaturesAvailable: true,
        gitWorktreesSupported: true,
        gitDiffWorkspaceCwd: '/home/user/Work',
        activeWorkspaceCwd: '/home/user/Work',
        selectedWorkspaceGitStatus: {
          workspaceCwd: '/home/user/Work',
          branch: null,
        },
        workspaces: [repos[0]!],
      }),
    ).toBe('/home/user/Work');
  });

  it('returns undefined when all listed workspaces are untrusted, SSH, or live', () => {
    expect(
      resolveDaemonStatusWorktreesWorkspaceCwd({
        projectFeaturesAvailable: true,
        gitWorktreesSupported: true,
        gitDiffWorkspaceCwd: undefined,
        fallbackWorkspaceCwd: '/home/user/Work',
        workspaces: [
          {
            id: 'ws-1',
            cwd: '/home/user/Work',
            primary: true,
            trusted: false,
          },
          {
            id: 'ws-2',
            cwd: '/home/user/ssh',
            primary: false,
            trusted: true,
            ssh: { host: 'box', directory: '/repo' },
          },
        ],
      }),
    ).toBeUndefined();
  });

  it('respects lockedWorkspaceCwd and legacy single-workspace daemons without a workspaces list', () => {
    expect(
      resolveDaemonStatusWorktreesWorkspaceCwd({
        projectFeaturesAvailable: true,
        gitWorktreesSupported: true,
        gitDiffWorkspaceCwd: undefined,
        workspaces: repos,
        lockedWorkspaceCwd: '/home/user/Work/qwen-code',
      }),
    ).toBe('/home/user/Work/qwen-code');

    expect(
      resolveDaemonStatusWorktreesWorkspaceCwd({
        projectFeaturesAvailable: true,
        gitWorktreesSupported: true,
        gitDiffWorkspaceCwd: undefined,
        workspaces: undefined,
        fallbackWorkspaceCwd: '/solo/repo',
      }),
    ).toBe('/solo/repo');
  });
});

describe('GitDialog Worktrees workspace switcher', () => {
  let container: HTMLDivElement;
  let portalRoot: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    workspaceByCwd.mockClear();
    workspaceGitDiff.mockReset().mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/core/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    workspaceGitLog.mockReset().mockResolvedValue({
      available: true,
      entries: [],
    });
    workspaceGitHubPullRequests.mockReset().mockResolvedValue({
      v: 1,
      workspaceCwd: '/work/core/repo',
      available: true,
      fetchedAt: Date.now(),
      pullRequests: [],
    });
    workspaceGitWorktreeStatus.mockReset().mockResolvedValue({
      dirtyCount: 0,
      hasUnmerged: false,
    });
    workspaceGitWorktrees.mockReset().mockImplementation((cwd: string) =>
      Promise.resolve({
        v: 1,
        workspaceCwd: cwd,
        available: true,
        worktrees: [
          {
            path: cwd,
            branch: 'main',
            head: '1111111',
            isMain: true,
            isCurrent: true,
            bare: false,
            detached: false,
            locked: false,
            prunable: false,
          },
          {
            path: `${cwd}/.qwen/worktrees/feat-a`,
            branch: 'feat/a',
            head: '2222222',
            isMain: false,
            isCurrent: false,
            bare: false,
            detached: false,
            locked: false,
            prunable: false,
          },
        ],
      }),
    );
    listWorkspaceSessions.mockReset().mockImplementation((cwd: string) =>
      Promise.resolve([
        {
          sessionId: cwd === '/work/web/repo' ? 'sess-web-1' : 'sess-core-1',
          workspaceCwd: cwd,
          displayName: cwd === '/work/web/repo' ? 'Web WT session' : 'Core WT',
          clientCount: 1,
          hasActivePrompt: false,
          worktree: {
            slug: 'feat-a',
            path: `${cwd}/.qwen/worktrees/feat-a`,
            branch: 'feat/a',
          },
        },
      ]),
    );
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.remove();
    portalRoot.remove();
  });

  function mount(props: Partial<React.ComponentProps<typeof GitDialog>> = {}) {
    root = createRoot(container);
    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider language="en">
            <GitDialog
              workspaceCwd="/work/core/repo"
              initialView="worktrees"
              onClose={vi.fn()}
              {...props}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
  }

  async function selectWorkspaceOption(labelText: string) {
    const trigger = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-worktrees-workspace-switcher]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      trigger!.click();
    });
    await flush(3);
    const option = Array.from(
      portalRoot.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((el) => el.textContent?.includes(labelText));
    expect(option).toBeDefined();
    await act(async () => {
      option!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      option!.dispatchEvent(
        new MouseEvent('pointerup', { bubbles: true, button: 0 }),
      );
      option!.click();
    });
    await flush(5);
  }

  it('hides the workspace switcher when fewer than 2 eligible workspaces exist or when workspace is locked', async () => {
    mockState.capabilities = {
      features: ['workspace_git_worktrees'],
      workspaces: [
        { id: 'ws-1', cwd: '/work/core/repo', primary: true, trusted: true },
        {
          id: 'ws-live',
          cwd: '/work/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
        {
          id: 'ws-untrusted',
          cwd: '/work/untrusted',
          primary: false,
          trusted: false,
        },
      ],
    };
    mount();
    await flush();
    expect(
      portalRoot.querySelector('[data-web-shell-worktrees-workspace-switcher]'),
    ).toBeNull();

    act(() => root?.unmount());
    root = undefined;

    mockState.capabilities = {
      features: ['workspace_git_worktrees'],
      workspaces: [
        { id: 'ws-1', cwd: '/work/core/repo', primary: true, trusted: true },
        { id: 'ws-2', cwd: '/work/web/repo', primary: false, trusted: true },
      ],
    };
    mount({ lockedWorkspaceCwd: '/work/core/repo' });
    await flush();
    expect(
      portalRoot.querySelector('[data-web-shell-worktrees-workspace-switcher]'),
    ).toBeNull();
  });

  it('switches worktrees workspace, updates subtitle and callbacks, and keeps diff/log/prs bound to the session workspace', async () => {
    mockState.capabilities = {
      features: ['workspace_git_worktrees', 'workspace_github_prs'],
      workspaces: [
        { id: 'ws-1', cwd: '/work/core/repo', primary: true, trusted: true },
        { id: 'ws-2', cwd: '/work/web/repo', primary: false, trusted: true },
      ],
    };
    const onOpenSession = vi.fn();
    const onNewWorktreeSession = vi.fn();
    mount({ onOpenSession, onNewWorktreeSession });
    await flush();

    const dialog = portalRoot.querySelector('[data-web-shell-dialog]');
    expect(dialog?.textContent).toContain('repo (core)');
    expect(workspaceGitWorktrees).toHaveBeenCalledWith('/work/core/repo');

    await selectWorkspaceOption('repo (web)');
    expect(workspaceGitWorktrees).toHaveBeenCalledWith('/work/web/repo');
    expect(dialog?.textContent).toContain('repo (web)');

    const sessionBtn = Array.from(
      portalRoot.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Web WT session'));
    expect(sessionBtn).toBeDefined();
    await act(async () => {
      sessionBtn!.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('sess-web-1', '/work/web/repo');

    const newWtBtn = Array.from(
      portalRoot.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('New worktree session'));
    expect(newWtBtn).toBeDefined();
    await act(async () => {
      newWtBtn!.click();
    });
    expect(onNewWorktreeSession).toHaveBeenCalledWith('/work/web/repo');

    const diffTab = portalRoot.querySelector<HTMLButtonElement>(
      '#git-dialog-tab-diff',
    );
    expect(diffTab).not.toBeNull();
    await act(async () => {
      diffTab!.click();
    });
    await flush();
    expect(
      portalRoot.querySelector('[data-web-shell-worktrees-workspace-switcher]'),
    ).toBeNull();
    expect(workspaceGitDiff).toHaveBeenCalledWith(
      '/work/core/repo',
      undefined,
      undefined,
    );
    expect(dialog?.textContent).toContain('repo (core)');

    const prsTab = portalRoot.querySelector<HTMLButtonElement>(
      '#git-dialog-tab-prs',
    );
    expect(prsTab).not.toBeNull();
    await act(async () => {
      prsTab!.click();
    });
    await flush();
    expect(
      portalRoot.querySelector('[data-web-shell-worktrees-workspace-switcher]'),
    ).toBeNull();
    expect(workspaceGitHubPullRequests).toHaveBeenCalledWith(
      '/work/core/repo',
      expect.anything(),
    );

    const logTab = portalRoot.querySelector<HTMLButtonElement>(
      '#git-dialog-tab-log',
    );
    expect(logTab).not.toBeNull();
    await act(async () => {
      logTab!.click();
    });
    await flush();
    expect(
      portalRoot.querySelector('[data-web-shell-worktrees-workspace-switcher]'),
    ).toBeNull();
    expect(workspaceGitLog).toHaveBeenCalledTimes(1);
    expect(workspaceGitLog.mock.calls[0]?.[0]).toBe('/work/core/repo');
    expect(
      workspaceGitDiff.mock.calls.every(
        (call) => call[0] === '/work/core/repo',
      ),
    ).toBe(true);
    expect(
      workspaceGitHubPullRequests.mock.calls.every(
        (call) => call[0] === '/work/core/repo',
      ),
    ).toBe(true);
    expect(
      workspaceGitLog.mock.calls.every((call) => call[0] === '/work/core/repo'),
    ).toBe(true);

    const worktreesTab = portalRoot.querySelector<HTMLButtonElement>(
      '#git-dialog-tab-worktrees',
    );
    expect(worktreesTab).not.toBeNull();
    await act(async () => {
      worktreesTab!.click();
    });
    await flush();
    expect(
      portalRoot.querySelector('[data-web-shell-worktrees-workspace-switcher]'),
    ).not.toBeNull();
    expect(dialog?.textContent).toContain('repo (web)');
  });

  it('forwards the owning workspace when clicking a sibling-workspace session chip while viewing another workspace', async () => {
    mockState.capabilities = {
      features: ['workspace_git_worktrees'],
      workspaces: [
        { id: 'ws-1', cwd: '/work/core/repo', primary: true, trusted: true },
        { id: 'ws-2', cwd: '/work/web/repo', primary: false, trusted: true },
      ],
    };
    workspaceGitWorktrees.mockImplementation((cwd: string) =>
      Promise.resolve({
        v: 1,
        workspaceCwd: cwd,
        available: true,
        worktrees: [
          {
            path: cwd,
            branch: 'main',
            head: '1111111',
            isMain: true,
            isCurrent: true,
            bare: false,
            detached: false,
            locked: false,
            prunable: false,
            isWorkspace: true,
            ownerWorkspaceCwd: cwd,
          },
          {
            path: '/work/web/repo/.qwen/worktrees/feat-b',
            branch: 'feat/b',
            head: '2222222',
            isMain: false,
            isCurrent: false,
            bare: false,
            detached: false,
            locked: false,
            prunable: false,
            isWorkspace: false,
            ownerWorkspaceCwd: '/work/web/repo',
            sessionSummary: {
              totalCount: 1,
              activeCount: 1,
              archivedCount: 0,
              runningCount: 0,
              primarySessionId: 'sess-web-sibling',
              primarySessionTitle: 'Web sibling session',
              primarySessionWorkspaceCwd: '/work/web/repo',
            },
          },
        ],
      }),
    );
    listWorkspaceSessions.mockResolvedValue([]);
    const onOpenSession = vi.fn();
    mount({ onOpenSession });
    await flush();

    const scopeAll = portalRoot.querySelector<HTMLButtonElement>(
      '[data-testid="worktree-scope-all"]',
    );
    expect(scopeAll).not.toBeNull();
    await act(async () => {
      scopeAll!.click();
    });
    await flush();

    const sessionBtn = Array.from(
      portalRoot.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Web sibling session'));
    expect(sessionBtn).toBeDefined();
    await act(async () => {
      sessionBtn!.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith(
      'sess-web-sibling',
      '/work/web/repo',
    );
  });

  it.each([
    {
      label: 'hides',
      features: ['workspace_git_worktrees'],
      expectedVisible: false,
    },
    {
      label: 'shows',
      features: [
        'workspace_git_worktrees',
        'workspace_git_worktree_artifact_release',
      ],
      expectedVisible: true,
    },
  ])(
    '$label release triggers based on workspace_git_worktree_artifact_release capability',
    async ({ features, expectedVisible }) => {
      const previousFeatures = mockState.capabilities.features;
      try {
        workspaceGitWorktrees.mockResolvedValue({
          v: 1,
          workspaceCwd: '/work/core/repo',
          available: true,
          worktrees: [
            {
              path: '/work/core/repo',
              branch: 'main',
              head: '1111111',
              isMain: true,
              isCurrent: true,
              bare: false,
              detached: false,
              locked: false,
              prunable: false,
              isWorkspace: true,
              ownerWorkspaceCwd: '/work/core/repo',
            },
            {
              path: '/work/core/repo/.qwen/worktrees/feat-a',
              branch: 'feat/a',
              head: '2222222',
              isMain: false,
              isCurrent: false,
              bare: false,
              detached: false,
              locked: false,
              prunable: false,
              isWorkspace: false,
              ownerWorkspaceCwd: '/work/core/repo',
            },
          ],
        });
        listWorkspaceSessions.mockResolvedValue([]);
        mockState.capabilities.features = features;
        mount();
        await flush();
        expect(
          portalRoot.querySelector(
            '[data-testid="worktree-release-preview-trigger"]',
          ) !== null,
        ).toBe(expectedVisible);
      } finally {
        mockState.capabilities.features = previousFeatures;
      }
    },
  );
});
