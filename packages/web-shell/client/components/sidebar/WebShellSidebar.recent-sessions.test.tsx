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
import sidebarStyles from './WebShellSidebar.module.css';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  sidebarSessionPage,
  selectSidebarView,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  workspaceActions,
  active,
  pinned,
  archived,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;

const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useStreamingState: () => 'idle',
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => sessionCatalogController,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;

function enableRecentSessions(workspaces?: DaemonWorkspaceCapability[]) {
  const capabilities = {
    qwenCodeVersion: '1.2.3',
    features: [
      'session_organization',
      'session_archive',
      'workspace_qualified_rest_core',
      'standalone_sessions_v1',
    ],
    ...(workspaces ? { workspaces } : {}),
  };
  connection.capabilities = capabilities;
  workspace.capabilities = capabilities;
}

function renderSidebar(
  props: {
    lockedWorkspaceCwd?: string;
    onLoadStandaloneSession?: (
      sessionId: string,
      displayName?: string,
    ) => Promise<void> | void;
    onStandaloneNotice?: (message: string) => void;
    onSelectCurrentSession?: () => void;
    onError?: React.ComponentProps<typeof WebShellSidebar>['onError'];
  } = {},
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          collapsed={false}
          lockedWorkspaceCwd={props.lockedWorkspaceCwd}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenWorkflows={() => {}}
          onOpenGoals={() => {}}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onNewSession={() => false}
          onLoadSession={loadSession}
          onLoadStandaloneSession={props.onLoadStandaloneSession}
          onStandaloneNotice={props.onStandaloneNotice}
          onSelectCurrentSession={props.onSelectCurrentSession}
          onError={props.onError ?? (() => {})}
        />
      </I18nProvider>,
    );
  });
}

async function hoverRow(row: HTMLElement) {
  await act(async () => {
    row.dispatchEvent(new Event('pointerover', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
}

async function unhoverRow(row: HTMLElement) {
  await act(async () => {
    row.dispatchEvent(new Event('pointerout', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
}

async function openDisplayMenu() {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Display options"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => {
    click(trigger!, true);
    await Promise.resolve();
  });
}

async function selectView(
  label: 'Workspace' | 'Recently visited' | 'Recent activity',
) {
  await selectSidebarView(container, label);
  await flushSidebar();
}

async function selectWorkspaceFilter(label: string) {
  await openDisplayMenu();
  const submenu = [
    ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((item) => item.textContent?.startsWith('Workspace'));
  expect(submenu).toBeDefined();
  await act(async () => {
    submenu!.focus();
    submenu!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
    await Promise.resolve();
  });
  const item = [
    ...document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  ].find((candidate) => candidate.textContent === label);
  expect(item).toBeDefined();
  await act(async () => {
    click(item!, true);
    await Promise.resolve();
  });
  await flushSidebar();
}

describe('WebShellSidebar Recent sessions cross-workspace, hover, and navigation coverage', () => {
  beforeEach(() => {
    window.localStorage.clear();
    connection.status = 'connected';
    connection.sessionId = 'session-primary';
    connection.workspaceCwd = '/tmp/project';
    connection.error = undefined;
    connection.loadingTranscript = false;
    connection.sessionContext = undefined;
    connection.capabilities = undefined;
    workspace.capabilities = undefined;

    const primarySession = makeSession('session-primary', {
      workspaceCwd: '/tmp/project',
      displayName: 'Primary chat',
      updatedAt: '2026-10-20T10:00:00.000Z',
    });
    active.sessions = [primarySession];
    active.data = [primarySession];
    active.archiveSession.mockReset();
    pinned.sessions = [];
    pinned.data = [];
    archived.sessions = [];
    archived.data = [];

    loadSession.mockReset();
    loadSession.mockResolvedValue(undefined);
    workspaceActions.updateSessionOrganization.mockReset();
    workspaceActions.updateSessionOrganization.mockResolvedValue(undefined);
    workspace.client.listWorkspaceSessionsPage.mockReset();
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [],
    });
    workspace.client.listStandaloneSessionsPage.mockReset();
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [],
    });
    workspace.client.workspaceByCwd.mockReset();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      suggestSessionTitle: workspace.client.suggestSessionTitle,
      listWorkspaceSessions: vi.fn().mockResolvedValue([]),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: [],
      }),
      updateSessionMetadata: vi.fn().mockResolvedValue({ prs: [] }),
      updateSessionOrganization: vi.fn().mockResolvedValue(undefined),
      archiveSessionsData: vi.fn().mockResolvedValue({
        archived: [],
        alreadyArchived: [],
        errors: [],
      }),
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: cwd,
        available: true,
        pullRequests: [],
      }),
    }));

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('forwards the artifact count when opening a counted recent session', async () => {
    enableRecentSessions();
    connection.sessionId = null;
    active.sessions = [
      makeSession('session-a', { displayName: 'API review', artifactCount: 3 }),
    ];
    active.data = active.sessions;
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: active.sessions,
    });
    renderSidebar();
    await flushSidebar();
    await act(async () =>
      click(
        container.querySelector<HTMLButtonElement>(
          '[data-session-view-header] button[aria-expanded]',
        )!,
      ),
    );
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    await act(async () =>
      click(
        recent.querySelector<HTMLElement>(`div.${sidebarStyles.sessionRow}`)!,
      ),
    );
    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project', 3);
    connection.sessionId = 'session-a';
    renderSidebar();
    await flushSidebar();
    expect(
      recent.querySelector('[aria-current="page"]')?.textContent,
    ).toContain('API review');
    expect(recent.getAttribute('aria-label')).toBe('Recent activity');
  });

  it('supplements only rows hidden by the workspace preview or folding, even after a visit', async () => {
    connection.sessionId = null;
    enableRecentSessions([
      { id: 'p', cwd: '/tmp/project', primary: true, trusted: true },
      { id: 's', cwd: '/tmp/second', primary: false, trusted: true },
    ]);
    active.sessions = Array.from({ length: 6 }, (_, index) =>
      makeSession(`row-${index}`, { displayName: `Primary ${index}` }),
    );
    active.data = active.sessions;
    const other = makeSession('row-0', {
      displayName: 'Other workspace',
      workspaceCwd: '/tmp/second',
    });
    const byCwd = workspace.client.workspaceByCwd.getMockImplementation()!;
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...byCwd(cwd),
      listWorkspaceSessions: vi.fn().mockResolvedValue([other]),
    }));
    const list = workspace.client.listWorkspaceSessionsPage;
    list.mockImplementation(async (cwd: string) => ({
      sessions: cwd === '/tmp/second' ? [other] : active.sessions,
    }));
    renderSidebar();
    await flushSidebar();
    const primary = container.querySelector(
      '[data-sidebar-workspace="/tmp/project"]',
    )!;
    const second = container.querySelector(
      '[data-sidebar-workspace="/tmp/second"]',
    )!;
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    expect(primary.textContent).toContain('Primary 0');
    expect(primary.textContent).not.toContain('Primary 5');
    expect(second.textContent).toContain('Other workspace');
    expect(recent.textContent).toContain('Primary 5');
    expect(recent.textContent).not.toContain('Primary 0');
    expect(recent.textContent).not.toContain('Other workspace');
    list.mockClear();
    await act(async () =>
      click(second.querySelector('button[aria-expanded]')!),
    );
    expect(recent.textContent).toContain('Other workspace');
    expect(recent.textContent).not.toContain('Primary 0');
    await act(async () =>
      click(primary.querySelector(`.${sidebarStyles.showAllSessions}`)!),
    );
    expect(primary.textContent).toContain('Primary 5');
    expect(recent.textContent).not.toContain('Primary 5');
    expect(list).not.toHaveBeenCalled();
    await act(async () =>
      click(second.querySelector('button[aria-expanded]')!),
    );
    expect(
      container.querySelector('[data-testid="recent-sessions"]'),
    ).toBeNull();
    connection.sessionId = 'row-0';
    renderSidebar();
    await flushSidebar();
    expect(
      container.querySelector('[data-testid="recent-sessions"]'),
    ).toBeNull();
    expect(
      primary.querySelector('[aria-current="page"]')?.textContent,
    ).toContain('Primary 0');
  });

  it('keeps the same current row and returns keyboard focus when its supplement disappears', async () => {
    enableRecentSessions();
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: active.sessions,
    });
    renderSidebar();
    await flushSidebar();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-session-view-header] button[aria-expanded]',
    )!;
    await act(async () => click(toggle));
    const current = container.querySelector<HTMLElement>(
      '[data-testid="recent-sessions"] [aria-current="page"]',
    )!;
    expect(current.textContent).toContain('Primary chat');
    current.focus();
    expect(document.activeElement).toBe(current);
    await act(async () => click(toggle));
    expect(
      container.querySelector('[data-testid="recent-sessions"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(toggle);
    expect(
      container.querySelector('[data-sidebar-workspace] [aria-current="page"]')
        ?.textContent,
    ).toContain('Primary chat');
  });

  it('routes open, archive, and pin for a Recent row from a second trusted workspace through its workspace scope', async () => {
    const workspaces: DaemonWorkspaceCapability[] = [
      { id: 'ws-primary', cwd: '/tmp/project', primary: true, trusted: true },
      { id: 'ws-second', cwd: '/tmp/second', primary: false, trusted: true },
    ];
    enableRecentSessions(workspaces);

    const secondarySession = makeSession('second-chat', {
      workspaceCwd: '/tmp/second',
      displayName: 'Second workspace chat',
      updatedAt: '2026-10-20T12:00:00.000Z',
    });
    const secondaryPinSession = makeSession('second-pin', {
      workspaceCwd: '/tmp/second',
      displayName: 'Second pin chat',
      updatedAt: '2026-10-20T11:00:00.000Z',
    });
    workspace.client.listWorkspaceSessionsPage.mockImplementation(
      async (cwd: string) => ({
        sessions:
          cwd === '/tmp/second'
            ? [secondarySession, secondaryPinSession]
            : active.sessions,
      }),
    );

    const secondaryArchiveSessionsData = vi.fn().mockResolvedValue({
      archived: ['second-chat'],
      alreadyArchived: [],
      errors: [],
    });
    const secondaryUpdateSessionOrganization = vi
      .fn()
      .mockResolvedValue(undefined);
    const defaultByCwd =
      workspace.client.workspaceByCwd.getMockImplementation()!;
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => {
      const base = defaultByCwd(cwd);
      if (cwd !== '/tmp/second') return base;
      return {
        ...base,
        archiveSessionsData: secondaryArchiveSessionsData,
        updateSessionOrganization: secondaryUpdateSessionOrganization,
      };
    });

    renderSidebar();
    await flushSidebar();

    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const sidebarOrder = () =>
      Array.from(
        container.querySelectorAll(
          '[data-sidebar-workspace], [data-testid="recent-sessions"]',
        ),
        (node) =>
          node.hasAttribute('data-sidebar-workspace')
            ? 'workspace'
            : node.getAttribute('aria-label'),
      );
    expect(sidebarOrder()).toEqual([
      'workspace',
      'workspace',
      'Recent activity',
    ]);
    expect(recent.textContent).not.toContain('Primary chat');
    expect(recent.textContent).toContain('Second workspace chat');
    await selectView('Recently visited');
    expect(sidebarOrder()).toEqual(['Recently visited']);
    expect(recent.textContent).toContain('Primary chat');
    expect(recent.textContent).not.toContain('Second workspace chat');
    expect(recent.querySelector('[aria-current="page"]')).not.toBeNull();
    await selectView('Recent activity');
    expect(sidebarOrder()).toEqual(['Recent activity']);
    expect(recent.textContent).toContain('Primary chat');
    const secondaryRow = [
      ...recent.querySelectorAll<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      ),
    ].find((row) => row.textContent?.includes('Second workspace chat'))!;
    const pinRow = [
      ...recent.querySelectorAll<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      ),
    ].find((row) => row.textContent?.includes('Second pin chat'))!;
    expect(secondaryRow).toBeDefined();
    expect(pinRow).toBeDefined();

    await act(async () => click(secondaryRow));
    await flushSidebar();
    expect(loadSession).toHaveBeenCalledWith('second-chat', '/tmp/second');

    await act(async () => {
      click(
        secondaryRow.querySelector<HTMLButtonElement>(
          '[aria-label="Archive"]',
        )!,
      );
    });
    await flushSidebar();
    expect(secondaryArchiveSessionsData).toHaveBeenCalledWith(['second-chat']);
    expect(active.archiveSession).not.toHaveBeenCalled();

    await act(async () => {
      click(pinRow.querySelector<HTMLButtonElement>('[aria-label="Pin"]')!);
    });
    await flushSidebar();
    expect(secondaryUpdateSessionOrganization).toHaveBeenCalledWith(
      'second-pin',
      { isPinned: true },
    );
    expect(workspaceActions.updateSessionOrganization).not.toHaveBeenCalled();
  });

  it('restricts Recent sessions to the locked workspace when lockedWorkspaceCwd is set', async () => {
    const workspaces: DaemonWorkspaceCapability[] = [
      { id: 'ws-primary', cwd: '/tmp/project', primary: true, trusted: true },
      { id: 'ws-second', cwd: '/tmp/second', primary: false, trusted: true },
    ];
    enableRecentSessions(workspaces);

    const secondarySession = makeSession('locked-chat', {
      workspaceCwd: '/tmp/second',
      displayName: 'Locked workspace chat',
      updatedAt: '2026-10-20T12:00:00.000Z',
    });
    workspace.client.listWorkspaceSessionsPage.mockImplementation(
      async (cwd: string) => ({
        sessions: cwd === '/tmp/second' ? [secondarySession] : active.sessions,
      }),
    );

    const secondaryArchiveSessionsData = vi.fn().mockResolvedValue({
      archived: ['locked-chat'],
      alreadyArchived: [],
      errors: [],
    });
    const defaultByCwd =
      workspace.client.workspaceByCwd.getMockImplementation()!;
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => {
      const base = defaultByCwd(cwd);
      if (cwd !== '/tmp/second') return base;
      return {
        ...base,
        archiveSessionsData: secondaryArchiveSessionsData,
      };
    });

    renderSidebar({ lockedWorkspaceCwd: '/tmp/second' });
    await flushSidebar();

    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    expect(recent.textContent).toContain('Locked workspace chat');
    expect(recent.textContent).not.toContain('Primary chat');

    const lockedRow = recent.querySelector<HTMLElement>(
      `div.${sidebarStyles.sessionRow}`,
    )!;
    await act(async () => {
      click(
        lockedRow.querySelector<HTMLButtonElement>('[aria-label="Archive"]')!,
      );
    });
    await flushSidebar();
    expect(secondaryArchiveSessionsData).toHaveBeenCalledWith(['locked-chat']);
    expect(active.archiveSession).not.toHaveBeenCalled();
  });

  it('shows the workspace path in hover details for a workspace Recent row and No workspace for a standalone Recent row', async () => {
    const workspaces: DaemonWorkspaceCapability[] = [
      { id: 'ws-primary', cwd: '/tmp/project', primary: true, trusted: true },
      { id: 'ws-second', cwd: '/tmp/second', primary: false, trusted: true },
    ];
    enableRecentSessions(workspaces);

    const secondarySession = makeSession('second-hover', {
      workspaceCwd: '/tmp/second',
      displayName: 'Workspace hover chat',
      updatedAt: '2026-10-20T12:00:00.000Z',
    });
    const standaloneSession = makeSession('standalone-hover', {
      sourceType: 'standalone',
      workspaceCwd: '/conversations',
      displayName: 'Standalone hover chat',
      updatedAt: '2026-10-20T11:00:00.000Z',
    });
    workspace.client.listWorkspaceSessionsPage.mockImplementation(
      async (cwd: string) => ({
        sessions: cwd === '/tmp/second' ? [secondarySession] : [],
      }),
    );
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [standaloneSession],
    });

    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await flushSidebar();

    await selectView('Recent activity');
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    const rows = [
      ...recent.querySelectorAll<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      ),
    ];
    const workspaceRow = rows.find((row) =>
      row.textContent?.includes('Workspace hover chat'),
    )!;
    const standaloneRow = rows.find((row) =>
      row.textContent?.includes('Standalone hover chat'),
    )!;
    expect(workspaceRow).toBeDefined();
    expect(standaloneRow).toBeDefined();

    await hoverRow(workspaceRow);
    const workspaceDialog = document.querySelector('[role="dialog"]');
    expect(workspaceDialog?.textContent).toContain('Workspace hover chat');
    expect(workspaceDialog?.textContent).toContain('/tmp/second');
    await unhoverRow(workspaceRow);

    await hoverRow(standaloneRow);
    const standaloneDialog = document.querySelector('[role="dialog"]');
    expect(standaloneDialog?.textContent).toContain('Standalone hover chat');
    expect(standaloneDialog?.textContent).toContain('No workspace');
    expect(standaloneDialog?.textContent).not.toContain('/conversations');
  });

  it('re-attempts onLoadStandaloneSession when clicking the current standalone Recent row after a connection error', async () => {
    enableRecentSessions();
    connection.sessionId = 'standalone-retry';
    connection.sessionContext = { kind: 'standalone' };
    connection.error = new Error('restore failed');

    const standalone = makeSession('standalone-retry', {
      sourceType: 'standalone',
      workspaceCwd: '/conversations',
      displayName: 'Standalone retry chat',
    });
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [standalone],
    });

    const onLoadStandaloneSession = vi.fn().mockResolvedValue(undefined);
    const onSelectCurrentSession = vi.fn();
    renderSidebar({
      onLoadStandaloneSession,
      onSelectCurrentSession,
      onStandaloneNotice: vi.fn(),
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-testid="recent-sessions"]'),
    ).toBeNull();
    await selectView('Recent activity');
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const row = recent.querySelector<HTMLElement>(
      `div.${sidebarStyles.sessionRow}`,
    )!;
    await act(async () => click(row));
    await flushSidebar();

    expect(onLoadStandaloneSession).toHaveBeenCalledTimes(1);
    expect(onLoadStandaloneSession).toHaveBeenCalledWith(
      'standalone-retry',
      'Standalone retry chat',
    );
    expect(onSelectCurrentSession).not.toHaveBeenCalled();
  });

  it('forwards displayName when opening a non-current standalone Recent row and reports switchFailed when a workspace Recent row load rejects', async () => {
    enableRecentSessions();
    connection.sessionId = 'session-primary';

    const otherWorkspaceSession = makeSession('session-other', {
      workspaceCwd: '/tmp/project',
      displayName: 'Failing workspace chat',
      updatedAt: '2026-10-20T12:00:00.000Z',
    });
    const standaloneSession = makeSession('standalone-other', {
      sourceType: 'standalone',
      workspaceCwd: '/conversations',
      displayName: 'Standalone target title',
      updatedAt: '2026-10-20T11:00:00.000Z',
    });
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [otherWorkspaceSession],
    });
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [standaloneSession],
    });

    const switchError = new Error('load failed');
    loadSession.mockRejectedValueOnce(switchError);
    const onLoadStandaloneSession = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();

    renderSidebar({
      onLoadStandaloneSession,
      onStandaloneNotice: vi.fn(),
      onError,
    });
    await flushSidebar();

    await selectView('Recent activity');
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    const rows = [
      ...recent.querySelectorAll<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      ),
    ];
    const standaloneRow = rows.find((row) =>
      row.textContent?.includes('Standalone target title'),
    )!;
    const workspaceRow = rows.find((row) =>
      row.textContent?.includes('Failing workspace chat'),
    )!;

    await act(async () => click(standaloneRow));
    await flushSidebar();
    expect(onLoadStandaloneSession).toHaveBeenCalledTimes(1);
    expect(onLoadStandaloneSession).toHaveBeenCalledWith(
      'standalone-other',
      'Standalone target title',
    );

    await act(async () => click(workspaceRow));
    await flushSidebar();
    expect(loadSession).toHaveBeenCalledWith('session-other', '/tmp/project');
    expect(onError).toHaveBeenCalledWith(
      switchError,
      'Failed to switch session',
    );
  });

  it('forwards displayName from Recent even when the standalone group list has not loaded that session yet', async () => {
    enableRecentSessions();
    connection.sessionId = 'session-primary';

    const recentOnlyStandalone = makeSession('standalone-recent-only', {
      sourceType: 'standalone',
      workspaceCwd: '/conversations',
      displayName: 'Recent-only standalone title',
      updatedAt: '2026-10-20T12:00:00.000Z',
    });
    // StandaloneRecents reads first with an empty list; RecentSessions reads
    // second and discovers the standalone session.
    workspace.client.listStandaloneSessionsPage
      .mockResolvedValueOnce({ sessions: [] })
      .mockResolvedValue({ sessions: [recentOnlyStandalone] });

    const onLoadStandaloneSession = vi.fn().mockResolvedValue(undefined);
    renderSidebar({
      onLoadStandaloneSession,
      onStandaloneNotice: vi.fn(),
    });
    await flushSidebar();

    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const standaloneRow = recent.querySelector<HTMLElement>(
      `div.${sidebarStyles.sessionRow}`,
    )!;
    expect(standaloneRow.textContent).toContain('Recent-only standalone title');

    await act(async () => click(standaloneRow));
    await flushSidebar();
    expect(onLoadStandaloneSession).toHaveBeenCalledTimes(1);
    expect(onLoadStandaloneSession).toHaveBeenCalledWith(
      'standalone-recent-only',
      'Recent-only standalone title',
    );
  });

  it('records visits under a workspace filter and shows them in Recently visited when the filter clears', async () => {
    const workspaces: DaemonWorkspaceCapability[] = [
      { id: 'ws-primary', cwd: '/tmp/project', primary: true, trusted: true },
      { id: 'ws-second', cwd: '/tmp/second', primary: false, trusted: true },
    ];
    enableRecentSessions(workspaces);
    const host = (workspace.baseUrl || window.location.origin).replace(
      /\/+$/,
      '',
    );
    localStorage.setItem(
      `web-shell:workspace-filter:${host}`,
      'workspace:/tmp/second',
    );
    const primarySession = makeSession('session-primary', {
      workspaceCwd: '/tmp/project',
      displayName: 'Primary chat',
      updatedAt: '2026-10-20T12:00:00.000Z',
    });
    active.sessions = [primarySession];
    active.data = [primarySession];
    workspace.client.listWorkspaceSessionsPage.mockImplementation(
      async (cwd: string) => ({
        sessions: cwd === '/tmp/project' ? [primarySession] : [],
      }),
    );
    renderSidebar();
    await flushSidebar();
    await selectView('Recently visited');
    expect(
      container.querySelector('[data-testid="recent-sessions"]')?.textContent,
    ).toContain('No sessions.');
    await selectWorkspaceFilter('All');
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    expect(recent.getAttribute('aria-label')).toBe('Recently visited');
    expect(recent.textContent).toContain('Primary chat');
  });

  it('records a standalone visit while a workspace filter hides standalone sessions', async () => {
    const workspaces: DaemonWorkspaceCapability[] = [
      { id: 'ws-primary', cwd: '/tmp/project', primary: true, trusted: true },
      { id: 'ws-second', cwd: '/tmp/second', primary: false, trusted: true },
    ];
    enableRecentSessions(workspaces);
    const host = (workspace.baseUrl || window.location.origin).replace(
      /\/+$/,
      '',
    );
    localStorage.setItem(
      `web-shell:workspace-filter:${host}`,
      'workspace:/tmp/second',
    );
    connection.sessionId = 'standalone-filtered';
    connection.sessionContext = { kind: 'standalone' };
    const standalone = makeSession('standalone-filtered', {
      sourceType: 'standalone',
      workspaceCwd: '/conversations',
      displayName: 'Filtered standalone chat',
    });
    active.sessions = [standalone];
    active.data = [standalone];
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [standalone],
    });
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await flushSidebar();
    await selectView('Recently visited');
    expect(
      container.querySelector('[data-testid="recent-sessions"]')?.textContent,
    ).toContain('No sessions.');
    await selectWorkspaceFilter('All');
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    expect(recent.getAttribute('aria-label')).toBe('Recently visited');
    expect(recent.textContent).toContain('Filtered standalone chat');
  });
});
