// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  searchWorkspaceSessions: true,
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  workspaceActions,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
} = mocks;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useStreamingState: () => 'idle',
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => null,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
const { hasWorkspaceMenuActions, WorkspaceMenu } = await import(
  './WorkspaceMenu'
);
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

describe('WorkspaceMenu worktrees entry', () => {
  let container: HTMLDivElement;
  let portalRoot: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.remove();
    portalRoot.remove();
  });

  it('recognizes openWorktrees in hasWorkspaceMenuActions and renders it only when passed', async () => {
    expect(hasWorkspaceMenuActions({})).toBe(false);
    expect(hasWorkspaceMenuActions({ openWorktrees: () => {} })).toBe(true);

    const openWorktrees = vi.fn();
    root = createRoot(container);
    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider language="en">
            <WorkspaceMenu
              workspace={{
                id: 'ws-1',
                cwd: '/work/repo',
                primary: true,
                trusted: true,
              }}
              touchFriendly
              actions={{ openWorktrees }}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace actions"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      trigger!.click();
      await Promise.resolve();
    });

    const item = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-workspace-menu-worktrees]',
    );
    expect(item).not.toBeNull();
    expect(item!.textContent).toContain('Worktrees…');
    expect(item!.className).toContain('min-h-11');

    await act(async () => {
      click(item!, true);
      await Promise.resolve();
    });
    expect(openWorktrees).toHaveBeenCalledTimes(1);
  });

  it('omits Worktrees when openWorktrees is not passed', async () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider language="en">
            <WorkspaceMenu
              workspace={{
                id: 'ws-1',
                cwd: '/work/repo',
                primary: true,
                trusted: true,
              }}
              actions={{ copyPath: vi.fn() }}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace actions"]',
    );
    await act(async () => {
      trigger!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      trigger!.click();
      await Promise.resolve();
    });
    expect(
      portalRoot.querySelector('[data-web-shell-workspace-menu-worktrees]'),
    ).toBeNull();
  });
});

describe('WebShellSidebar workspace Worktrees entry', () => {
  let container: HTMLDivElement;
  let portalRoot: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    mocks.active.sessions = [];
    mocks.active.data = [];
    mocks.pinned.sessions = [];
    mocks.pinned.data = [];
    mocks.archived.sessions = [];
    mocks.archived.data = [];
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.remove();
    portalRoot.remove();
  });

  async function openMenuForWorkspaceIndex(
    workspaces: NonNullable<
      React.ComponentProps<typeof WebShellSidebar>['workspaces']
    >,
    features: string[],
    gitByCwd: Record<string, { branch: string | null; detached?: boolean }>,
    triggerIndex: number,
    props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
  ): Promise<HTMLElement[]> {
    const caps = {
      features,
      workspaces,
      workspaceCwd: workspaces[0]?.cwd ?? '/work/alpha',
    };
    connection.capabilities = caps as typeof connection.capabilities;
    workspace.capabilities = caps as typeof workspace.capabilities;
    workspace.workspaceCwd = workspaces[0]?.cwd ?? '/work/alpha';
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      workspaceGit: vi
        .fn()
        .mockResolvedValue(gitByCwd[cwd] ?? { branch: null }),
      listWorkspaceSessions: vi.fn().mockResolvedValue([]),
      listSessionGroups: workspaceActions.listSessionGroups,
      updateSessionMetadata: vi.fn(),
      updateSessionOrganization: vi.fn(),
    }));

    root = createRoot(container);
    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider language="en">
            <WebShellSidebar
              workspaces={workspaces}
              activeSessionId="sess-alpha"
              onSelectSession={vi.fn()}
              onLeaveCurrentStandaloneForDelete={async () => false}
              onNewSession={vi.fn()}
              {...props}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flushSidebar();

    const triggers = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Workspace actions"]',
      ),
    );
    expect(triggers.length).toBeGreaterThan(triggerIndex);
    await act(async () => {
      triggers[triggerIndex]!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      triggers[triggerIndex]!.dispatchEvent(
        new MouseEvent('pointerup', { bubbles: true }),
      );
      triggers[triggerIndex]!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
    });
    await flushSidebar();

    return Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    );
  }

  it('opens Worktrees targeting the clicked secondary git workspace and closes the mobile drawer', async () => {
    const onOpenGitWorktrees = vi.fn();
    const onMobileClose = vi.fn();
    const items = await openMenuForWorkspaceIndex(
      [
        { id: 'ws-a', cwd: '/work/alpha', primary: true, trusted: true },
        { id: 'ws-b', cwd: '/work/beta', primary: false, trusted: true },
      ],
      ['workspace_git_worktrees'],
      {
        '/work/alpha': { branch: 'main' },
        '/work/beta': { branch: 'develop' },
      },
      1,
      { onOpenGitWorktrees, onMobileClose, mobileOpen: true },
    );

    const worktreesItem = items.find((item) =>
      item.hasAttribute('data-web-shell-workspace-menu-worktrees'),
    );
    expect(worktreesItem?.textContent).toContain('Worktrees…');

    await act(async () => {
      click(worktreesItem!, true);
      await Promise.resolve();
    });
    expect(onOpenGitWorktrees).toHaveBeenCalledWith('/work/beta');
    expect(onMobileClose).toHaveBeenCalledTimes(1);
  });

  it('shows Worktrees for a detached-HEAD workspace and hides it for non-git, untrusted, SSH, or unsupported daemons', async () => {
    const detachedItems = await openMenuForWorkspaceIndex(
      [{ id: 'ws-det', cwd: '/work/detached', primary: true, trusted: true }],
      ['workspace_git_worktrees'],
      { '/work/detached': { branch: null, detached: true } },
      0,
      { onOpenGitWorktrees: vi.fn() },
    );
    expect(
      detachedItems.some((item) =>
        item.hasAttribute('data-web-shell-workspace-menu-worktrees'),
      ),
    ).toBe(true);

    const hiddenCases = [
      {
        name: 'non-git folder',
        ws: { id: 'ws-dir', cwd: '/work/plain', primary: true, trusted: true },
        features: ['workspace_git_worktrees'],
        git: { '/work/plain': { branch: null } },
      },
      {
        name: 'missing capability',
        ws: { id: 'ws-cap', cwd: '/work/repo', primary: true, trusted: true },
        features: [],
        git: { '/work/repo': { branch: 'main' } },
      },
      {
        name: 'SSH workspace',
        ws: {
          id: 'ws-ssh',
          cwd: '/work/ssh',
          primary: true,
          trusted: true,
          ssh: { host: 'box', directory: '/repo' },
        },
        features: ['workspace_git_worktrees'],
        git: { '/work/ssh': { branch: 'main' } },
      },
      {
        name: 'untrusted workspace',
        ws: {
          id: 'ws-untrusted',
          cwd: '/work/untrusted',
          primary: true,
          trusted: false,
          removable: true,
        },
        features: ['workspace_git_worktrees', 'workspace_trust_grant'],
        git: { '/work/untrusted': { branch: 'main' } },
      },
    ];

    for (const entry of hiddenCases) {
      act(() => root?.unmount());
      root = undefined;
      container.remove();
      portalRoot.remove();
      container = document.createElement('div');
      portalRoot = document.createElement('div');
      document.body.appendChild(container);
      document.body.appendChild(portalRoot);

      const items = await openMenuForWorkspaceIndex(
        [entry.ws],
        entry.features,
        entry.git,
        0,
        { onOpenGitWorktrees: vi.fn() },
      );
      expect(items.length).toBeGreaterThan(0);
      expect(
        items.some((item) =>
          item.hasAttribute('data-web-shell-workspace-menu-worktrees'),
        ),
      ).toBe(false);
    }
  });
});
