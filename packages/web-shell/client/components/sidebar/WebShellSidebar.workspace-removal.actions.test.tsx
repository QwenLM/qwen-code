// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import workspaceStyles from './WorkspaceSection.module.css';
import sidebarStyles from './WebShellSidebar.module.css';
import {
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  active,
  archiveSessionsData,
  capabilities,
  connection,
  deleteSessionsData,
  exportArchivedSession,
  exportSession,
  refreshSessionCatalogQueries,
  refreshWorkspaceSessionCatalog,
  unarchiveSessionsData,
  updateSessionOrganization,
  useChannels,
  workspace,
  workspaceActions,
} from '../../test/workspaceRemovalSidebarHarness';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => createDaemonSdkMock());
vi.mock('../../session-catalog/session-catalog-hooks', () =>
  createSessionCatalogHooksMock(),
);

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

let container: HTMLDivElement;

const {
  renderSidebar,
  workspaceAction,
  menuItemLabels,
  click,
  setInputValue,
  ensureWorkspaceExpanded,
  expandWorkspace,
  archiveButtonFor,
  openArchiveSettings,
  switchSessionSource,
  enableChannelOrganization,
  openSessionSearch,
  sessionAction,
  inlineSessionAction,
  selectSessionMenuItem,
  openSessionMenuItems,
} = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (value) => {
      container = value;
    },
  },
);

describe('WebShellSidebar workspace removal', () => {
  it('requires workspace_qualified_rest_core for locked secondary destructive and organization controls', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        'multi_workspace_sessions',
        'session_archive',
        'session_organization',
        'workspace_session_export',
      ],
    };
    const secondaryDelete = vi.fn();
    const secondaryOrganization = vi.fn();
    const secondaryArchive = vi.fn();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'without-rest',
                workspaceCwd: cwd,
                displayName: 'Without rest capability',
              },
            ]
          : [],
      ),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData: secondaryArchive,
      unarchiveSessionsData,
      deleteSessionsData: secondaryDelete,
      updateSessionOrganization: secondaryOrganization,
      exportSession,
      exportArchivedSession,
    }));

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: {
        items: ['pin', 'group', 'archive', 'delete', 'export', 'details'],
        inlineItems: ['pin', 'delete'],
      },
    });
    await expandWorkspace('other');
    await openArchiveSettings();

    expect(refreshSessionCatalogQueries).not.toHaveBeenCalled();

    expect(
      inlineSessionAction('Without rest capability', 'Pin'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Without rest capability', 'Archive'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Without rest capability', 'Delete'),
    ).toBeUndefined();
    const trigger = sessionAction('Without rest capability');
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });
    const items = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).map((item) => item.textContent);
    expect(items).not.toContain('Pin');
    expect(items).not.toContain('Archive');
    expect(items).not.toContain('Session group');
    expect(items).not.toContain('Delete');
    expect(secondaryDelete).not.toHaveBeenCalled();
    expect(secondaryOrganization).not.toHaveBeenCalled();
    expect(secondaryArchive).not.toHaveBeenCalled();
  });

  it('keeps a trusted locked workspace New Task available without session organization', async () => {
    connection.capabilities = {
      ...capabilities,
      features: capabilities.features.filter(
        (feature) => feature !== 'session_organization',
      ),
    };
    const onNewSession = vi.fn(() => true);
    renderSidebar({ lockedWorkspaceCwd: '/tmp/other', onNewSession });
    await expandWorkspace('other');

    expect(
      container.querySelector('button[aria-label="Create session group"]'),
    ).toBeNull();
    const workspaceSection = Array.from(
      container.querySelectorAll<HTMLElement>(`.${workspaceStyles.section}`),
    ).find((section) => section.querySelector('[title="/tmp/other"]'))!;
    const newTask = workspaceSection.querySelector<HTMLButtonElement>(
      'button[aria-label="New session: other"]',
    );
    expect(newTask).not.toBeNull();
    await act(async () => {
      click(newTask!);
      await Promise.resolve();
    });
    expect(onNewSession).toHaveBeenCalledWith('/tmp/other');
  });

  it('refreshes the primary workspace after a cwd-less New Task', async () => {
    const onNewSession = vi.fn(() => true);
    renderSidebar({ onNewSession });
    const globalNewTask = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    );
    expect(globalNewTask).not.toBeNull();

    await act(async () => {
      click(globalNewTask!);
      await Promise.resolve();
    });

    expect(onNewSession).toHaveBeenCalledWith(undefined);
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/project',
    );
  });

  it('hides runtime management but keeps global workspace actions outside workspace contexts', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    const workspaceGit = vi.fn().mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
    });
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit,
    }));
    renderSidebar({
      projectFeaturesEnabled: false,
      onOpenAddWorkspace: vi.fn(),
      onOpenWorkspacesOverview: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('button[aria-label="Plugins"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Channels"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Settings"]')).toBeNull();
    expect(
      container.querySelector('button[aria-label="Add workspace"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="manage-workspaces"]'),
    ).not.toBeNull();
    expect(workspaceGit).not.toHaveBeenCalled();
  });

  it('delegates labeled New workspace to the Add workspace dialog', async () => {
    const onOpenAddWorkspace = vi.fn();
    renderSidebar({ onOpenAddWorkspace, newWorkspaceLabeled: true });

    const newButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New workspace"]',
    );
    expect(newButton).not.toBeNull();
    expect(newButton?.className).toBe(sidebarStyles.projectsHeaderNewWorkspace);
    expect(newButton?.textContent).toBe('New workspace');
    expect(
      container.querySelector('button[aria-label="Add workspace"]'),
    ).toBeNull();
    await act(async () => click(newButton!));

    expect(onOpenAddWorkspace).toHaveBeenCalledOnce();
  });

  it('hides the labeled New workspace entry in a locked workspace context', () => {
    renderSidebar({
      onOpenAddWorkspace: vi.fn(),
      newWorkspaceLabeled: true,
      lockedWorkspaceCwd: '/tmp/project',
    });

    expect(
      container.querySelector('button[aria-label="New workspace"]'),
    ).toBeNull();
  });

  it('keeps workspace navigation reachable outside workspace contexts', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    const onNewSession = vi.fn(() => true);
    renderSidebar({ projectFeaturesEnabled: false, onNewSession });

    expect(workspaceActions.listSessionGroups).toHaveBeenCalled();

    // The row's own New task is the way back into a workspace, so it must
    // survive a context that hides every project-only control.
    const rowNewTask = workspaceAction(
      '/tmp/project',
    )?.parentElement?.querySelector<HTMLButtonElement>(
      'button[aria-label="New session: project"]',
    );
    expect(rowNewTask).toBeDefined();
    await act(async () => {
      click(rowNewTask!);
      await Promise.resolve();
    });

    expect(onNewSession).toHaveBeenLastCalledWith('/tmp/project');
  });

  it('keeps channel grouping when project features hide while the channel source is active', async () => {
    enableChannelOrganization();
    renderSidebar();
    await switchSessionSource('Channels');
    expect(useChannels).toHaveBeenLastCalledWith(
      expect.objectContaining({ autoLoad: true, enabled: true }),
    );

    renderSidebar({ projectFeaturesEnabled: false });

    expect(useChannels).toHaveBeenLastCalledWith(
      expect.objectContaining({ autoLoad: true, enabled: true }),
    );
  });

  it('clears project search state while project features are hidden', async () => {
    active.sessions = [
      {
        sessionId: 'visible-session',
        displayName: 'Visible session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const searchInput = await openSessionSearch();
    await act(async () => {
      setInputValue(searchInput, 'missing');
      await Promise.resolve();
    });

    renderSidebar({ projectFeaturesEnabled: false });
    renderSidebar({ projectFeaturesEnabled: true });
    await act(async () => Promise.resolve());

    expect(
      document.querySelector(
        '[role="dialog"] input[aria-label="Search sessions"]',
      ),
    ).toBeNull();
    expect(container.textContent).toContain('Visible session');
  });

  it.each([
    { cwd: '/tmp/project', locked: false },
    { cwd: '/tmp/other', locked: false },
    { cwd: '/tmp/other', locked: true },
  ])(
    'creates a group through the workspace menu in $cwd (locked: $locked)',
    async ({ cwd, locked }) => {
      connection.capabilities = {
        ...capabilities,
        features: [...capabilities.features, 'session_organization'],
      };
      const group = { id: 'created-group', name: 'My group', color: 'blue' };
      const createSecondaryGroup = vi.fn().mockResolvedValue(group);
      workspaceActions.listSessionGroups.mockResolvedValue({
        groups: [],
        colorOptions: ['blue'],
      });
      workspaceActions.createSessionGroup.mockResolvedValue(group);
      const defaultWorkspaceByCwd =
        workspace.client.workspaceByCwd.getMockImplementation()!;
      workspace.client.workspaceByCwd.mockImplementation(
        (workspaceCwd: string) => ({
          ...defaultWorkspaceByCwd(),
          listSessionGroups: vi
            .fn()
            .mockResolvedValue({ groups: [], colorOptions: ['blue'] }),
          ...(workspaceCwd === '/tmp/other'
            ? { createSessionGroup: createSecondaryGroup }
            : {}),
        }),
      );
      const onNewSession = vi.fn(() => true);
      renderSidebar({
        lockedWorkspaceCwd: locked ? cwd : undefined,
        onNewSession,
      });
      await ensureWorkspaceExpanded(cwd.split('/').at(-1)!);

      expect(
        container.querySelector('button[aria-label="Create group"]'),
      ).toBeNull();
      const trigger = workspaceAction(cwd);
      expect(trigger).toBeDefined();
      const newSession =
        trigger!.parentElement!.querySelector<HTMLButtonElement>(
          `button[aria-label="New session: ${cwd.split('/').at(-1)}"]`,
        );
      expect(newSession).not.toBeNull();
      await act(async () => click(newSession!));
      expect(onNewSession).toHaveBeenCalledWith(cwd);

      await act(async () => click(trigger!));
      expect(menuItemLabels()).toContain('Create group');
      if (locked) expect(menuItemLabels()).toEqual(['Create group']);
      const createGroupItem = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((item) => item.textContent === 'Create group');
      await act(async () => {
        click(createGroupItem!);
        await Promise.resolve();
      });
      expect(document.body.querySelector('[role="menu"]')).toBeNull();
      const groupName = document.body.querySelector<HTMLInputElement>(
        '#session-group-name',
      );
      expect(groupName).not.toBeNull();
      await act(async () => setInputValue(groupName!, 'My group'));
      await act(async () => {
        groupName!.form!.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      const expectedClient =
        cwd === '/tmp/project'
          ? workspaceActions.createSessionGroup
          : createSecondaryGroup;
      const otherClient =
        cwd === '/tmp/project'
          ? createSecondaryGroup
          : workspaceActions.createSessionGroup;
      expect(expectedClient).toHaveBeenCalledExactlyOnceWith({
        name: 'My group',
        color: 'blue',
      });
      expect(otherClient).not.toHaveBeenCalled();
      expect(document.body.querySelector('#session-group-name')).toBeNull();
    },
  );

  it.each([
    { cwd: '/tmp/other', enabled: false, items: ['group'] as const },
    { cwd: '/tmp/other', enabled: true, items: [] as const },
    { cwd: '/tmp/danger', enabled: true, items: ['group'] as const },
  ])(
    'omits group creation when unavailable ($cwd, enabled: $enabled, items: $items)',
    async ({ cwd, enabled, items }) => {
      connection.capabilities = {
        ...capabilities,
        features: [
          ...capabilities.features,
          ...(enabled ? ['session_organization'] : []),
        ],
      };
      renderSidebar({ sessionActions: { items: [...items] } });
      await act(async () => click(workspaceAction(cwd)!));
      expect(menuItemLabels()).not.toContain('Create group');
    },
  );

  it('applies items and inlineItems consistently to locked normal, pinned, and archived rows', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_session_export',
        'workspace_archived_session_export',
      ],
    };
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi
        .fn()
        .mockImplementation(
          (options?: { group?: string; archiveState?: string }) => {
            if (cwd !== '/tmp/other') return [];
            if (options?.group === 'pinned') {
              return [
                {
                  sessionId: 'configured-pinned',
                  workspaceCwd: cwd,
                  displayName: 'Configured pinned',
                  isPinned: true,
                },
              ];
            }
            if (options?.archiveState === 'archived') {
              return [
                {
                  sessionId: 'configured-archived',
                  workspaceCwd: cwd,
                  displayName: 'Configured archived',
                  isArchived: true,
                },
              ];
            }
            return [
              {
                sessionId: 'configured-normal',
                workspaceCwd: cwd,
                displayName: 'Configured normal',
              },
            ];
          },
        ),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession,
      exportArchivedSession,
    }));
    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: {
        items: ['details', 'pin', 'group', 'archive', 'export', 'delete'],
        inlineItems: ['pin'],
      },
    });
    await expandWorkspace('other');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container.querySelector('button[aria-label="Create group"]'),
    ).toBeNull();
    await act(async () => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).toEqual(['Create group']);
    await act(async () => {
      document.body
        .querySelector('[role="menu"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    expect(inlineSessionAction('Configured normal', 'Pin')).toBeDefined();
    expect(inlineSessionAction('Configured normal', 'Archive')).toBeUndefined();
    const normalItems = await openSessionMenuItems('Configured normal');
    expect(normalItems).toEqual(
      expect.arrayContaining([
        'Archive',
        'Group',
        'Export conversation record',
        'Delete',
      ]),
    );
    expect(normalItems).not.toContain('Details');

    expect(inlineSessionAction('Configured pinned', 'Unpin')).toBeDefined();
    expect(inlineSessionAction('Configured pinned', 'Archive')).toBeUndefined();

    await openArchiveSettings();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const archivedItems = await openSessionMenuItems('Configured archived');
    expect(archivedItems).toEqual(['Delete']);
    expect(
      inlineSessionAction('Configured archived', 'Export conversation record'),
    ).toBeDefined();
    expect(inlineSessionAction('Configured archived', 'Restore')).toBeDefined();
    expect(archivedItems).not.toContain('Pin');
    expect(archivedItems).not.toContain('Group');
    expect(archivedItems).not.toContain('Details');
  });

  it('renders locked normal, pinned, and archived rows action-free when no items are configured', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_session_export',
        'workspace_archived_session_export',
      ],
    };
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi
        .fn()
        .mockImplementation(
          (options?: { group?: string; archiveState?: string }) => {
            if (cwd !== '/tmp/other') return [];
            if (options?.group === 'pinned') {
              return [
                {
                  sessionId: 'empty-actions-pinned',
                  workspaceCwd: cwd,
                  displayName: 'Empty actions pinned',
                  isPinned: true,
                },
              ];
            }
            if (options?.archiveState === 'archived') {
              return [
                {
                  sessionId: 'empty-actions-archived',
                  workspaceCwd: cwd,
                  displayName: 'Empty actions archived',
                  isArchived: true,
                },
              ];
            }
            return [
              {
                sessionId: 'empty-actions-normal',
                workspaceCwd: cwd,
                displayName: 'Empty actions normal',
                groupId: 'empty-actions-group',
              },
            ];
          },
        ),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [
          {
            id: 'empty-actions-group',
            name: 'Empty actions group',
            color: 'blue',
          },
        ],
      }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession,
      exportArchivedSession,
    }));

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: { items: [] },
    });
    await expandWorkspace('other');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    for (const label of ['Empty actions normal', 'Empty actions pinned']) {
      expect(sessionAction(label)).toBeUndefined();
      expect(inlineSessionAction(label, 'Pin')).toBeUndefined();
      expect(archiveButtonFor(label)).toBeUndefined();
    }
    expect(container.textContent).toContain('Empty actions group');
    expect(
      container.querySelector('button[aria-label="Create group"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Rename group"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Delete group"]'),
    ).toBeNull();

    await openArchiveSettings();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionAction('Empty actions archived')).toBeUndefined();
    expect(
      inlineSessionAction(
        'Empty actions archived',
        'Export conversation record',
      ),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Empty actions archived', 'Restore'),
    ).toBeUndefined();
    expect(archiveSessionsData).not.toHaveBeenCalled();
    expect(unarchiveSessionsData).not.toHaveBeenCalled();
    expect(deleteSessionsData).not.toHaveBeenCalled();
    expect(updateSessionOrganization).not.toHaveBeenCalled();
    expect(exportSession).not.toHaveBeenCalled();
    expect(exportArchivedSession).not.toHaveBeenCalled();
  });

  it('gates primary group header controls on the live organization policy', async () => {
    const organizedCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    connection.capabilities = organizedCapabilities;
    workspace.capabilities = organizedCapabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        {
          id: 'primary-policy-group',
          name: 'Primary policy group',
          color: 'blue',
        },
      ],
      colorOptions: ['blue'],
    });

    renderSidebar({ sessionActions: { items: ['group'] } });
    await act(async () => {
      await workspaceActions.listSessionGroups.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Primary policy group');
    expect(
      container.querySelector('button[aria-label="Rename group"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Delete group"]'),
    ).not.toBeNull();

    renderSidebar({ sessionActions: { items: [] } });
    expect(container.textContent).toContain('Primary policy group');
    expect(
      container.querySelector('button[aria-label="Rename group"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Delete group"]'),
    ).toBeNull();

    connection.capabilities = {
      ...organizedCapabilities,
      features: organizedCapabilities.features.filter(
        (feature) => feature !== 'session_organization',
      ),
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar({ sessionActions: { items: ['group'] } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('button[aria-label="Rename group"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Delete group"]'),
    ).toBeNull();
  });

  it('keeps equal-id active export and current state isolated by workspace cwd', async () => {
    const exportResult = {
      content: '<p>export</p>',
      filename: 'shared.html',
      mimeType: 'text/html',
      format: 'html' as const,
    };
    let resolveSecondaryExport:
      | ((value: typeof exportResult) => void)
      | undefined;
    const secondaryExport = vi.fn(
      () =>
        new Promise<typeof exportResult>((resolve) => {
          resolveSecondaryExport = resolve;
        }),
    );
    connection.sessionId = 'shared-active';
    connection.workspaceCwd = '/tmp/other';
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_export',
        'workspace_session_export',
      ],
    };
    active.sessions.push({
      sessionId: 'shared-active',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary shared active',
    });
    active.exportSession.mockResolvedValue(exportResult);
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: async () =>
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'shared-active',
                workspaceCwd: cwd,
                displayName: 'Secondary shared active',
              },
            ]
          : [],
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession: secondaryExport,
      exportArchivedSession,
    }));
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:shared'),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    await act(async () => {
      await Promise.resolve();
    });
    await ensureWorkspaceExpanded('other');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('Secondary shared active');
    await selectSessionMenuItem(
      'Secondary shared active',
      'Export conversation record',
    );
    expect(secondaryExport).toHaveBeenCalledOnce();

    connection.workspaceCwd = '/tmp/project';
    renderSidebar();
    const primaryRow = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((row) => row.textContent?.includes('Primary shared active'));
    expect(primaryRow?.getAttribute('aria-current')).toBe('page');
    await selectSessionMenuItem(
      'Primary shared active',
      'Export conversation record',
    );
    await act(async () => {
      await active.exportSession.mock.results.at(-1)?.value;
      resolveSecondaryExport?.(exportResult);
      await Promise.resolve();
    });
    expect(active.exportSession).toHaveBeenCalledWith('shared-active', 'html');
    await vi.waitFor(
      () => expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2),
      { timeout: 2000 },
    );
  });
});
