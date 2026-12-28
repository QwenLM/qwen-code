// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  active,
  archived,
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
  useSessions,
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
  click,
  setInputValue,
  ensureWorkspaceExpanded,
  expandWorkspace,
  openArchiveSettings,
  sessionAction,
  inlineSessionAction,
  selectSessionMenuItem,
  openSessionMenuItem,
  dialogButton,
} = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (value) => {
      container = value;
    },
  },
);

describe('WebShellSidebar workspace removal', () => {
  it('marks each remote workspace folder', () => {
    workspace.baseUrl = 'https://remote.example.com';

    renderSidebar();

    expect(
      container.querySelectorAll(
        '[data-testid="remote-workspace-folder-icon"]',
      ),
    ).toHaveLength(capabilities.workspaces.length);
  });

  it('leaves local workspace folders unmarked', () => {
    workspace.baseUrl = window.location.origin;

    renderSidebar();

    expect(
      container.querySelectorAll(
        '[data-testid="remote-workspace-folder-icon"]',
      ),
    ).toHaveLength(0);
  });

  it('delegates Add workspace to the App-owned dialog', () => {
    const onOpenAddWorkspace = vi.fn();
    renderSidebar({ onOpenAddWorkspace });

    const addButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add workspace"]',
    );
    expect(addButton).not.toBeNull();
    act(() => click(addButton!));

    expect(onOpenAddWorkspace).toHaveBeenCalledOnce();
  });

  it('scopes pinned and archived sessions to a locked secondary workspace', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    active.sessions.push({
      sessionId: 'primary-pinned',
      displayName: 'Primary pinned',
      workspaceCwd: '/tmp/project',
    });
    archived.sessions.push({
      sessionId: 'primary-archived',
      displayName: 'Primary archived',
      workspaceCwd: '/tmp/project',
      isArchived: true,
    });
    const listSecondarySessions = vi.fn(
      async (options?: {
        archiveState?: string;
        group?: string;
        sourceType?: string;
        pageSize?: number;
      }) => {
        if (options?.group === 'pinned') {
          return [
            {
              sessionId: 'secondary-pinned',
              displayName: 'Secondary pinned',
            },
          ];
        }
        if (options?.archiveState === 'archived') {
          return [
            {
              sessionId: 'secondary-archived',
              displayName: 'Secondary archived',
              isArchived: true,
            },
          ];
        }
        return [];
      },
    );
    workspace.client.workspaceByCwd.mockImplementation(() => ({
      listWorkspaceSessions: listSecondarySessions,
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      exportArchivedSession,
    }));

    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    const pinnedCallIndex = listSecondarySessions.mock.calls.findIndex(
      ([options]) => options?.group === 'pinned',
    );
    expect(pinnedCallIndex).toBeGreaterThanOrEqual(0);
    await act(async () => {
      await listSecondarySessions.mock.results[pinnedCallIndex]?.value;
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Secondary pinned');
    expect(container.textContent).not.toContain('Primary pinned');

    await openArchiveSettings();
    expect(refreshSessionCatalogQueries).toHaveBeenCalledWith([
      expect.objectContaining({
        routeKind: 'qualified',
        workspaceCwd: '/tmp/other',
        options: expect.objectContaining({ archiveState: 'archived' }),
      }),
    ]);
    expect(refreshSessionCatalogQueries).not.toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ routeKind: 'legacy' }),
      ]),
    );
    const archivedCallIndex = listSecondarySessions.mock.calls.findIndex(
      ([options]) => options?.archiveState === 'archived',
    );
    expect(archivedCallIndex).toBeGreaterThanOrEqual(0);
    await act(async () => {
      await listSecondarySessions.mock.results[archivedCallIndex]?.value;
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Secondary archived');
    expect(container.textContent).not.toContain('Primary archived');
    expect(
      useSessions.mock.calls.every(([options]) =>
        options?.archiveState === 'archived'
          ? options?.sourceType === undefined
          : options?.sourceType === 'default',
      ),
    ).toBe(true);
    const ordinaryCalls = listSecondarySessions.mock.calls.filter(
      ([options]) => options?.pageSize !== 100,
    );
    expect(ordinaryCalls.length).toBeGreaterThan(0);
    expect(
      ordinaryCalls.every(([options]) =>
        options?.archiveState === 'archived'
          ? options?.sourceType === undefined
          : options?.sourceType === 'default',
      ),
    ).toBe(true);
    const closedActivityCalls = listSecondarySessions.mock.calls.filter(
      ([options]) => options?.pageSize === 100,
    );
    // Legacy daemon without workspace_session_live_state retains one bounded
    // unfiltered root for closed-Activity attention.
    expect(closedActivityCalls).toHaveLength(1);
    const activityButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="View activity"]',
    );
    expect(activityButton).not.toBeNull();
    await act(async () => {
      click(activityButton!);
      await Promise.resolve();
    });
    const activityCalls = listSecondarySessions.mock.calls.filter(
      ([options]) => options?.pageSize === 100,
    );
    // This mock records each subscription without the shared store's cache.
    expect(activityCalls).toHaveLength(closedActivityCalls.length + 1);
    for (const [options] of activityCalls) {
      expect(options).toEqual({
        pageSize: 100,
        archiveState: 'active',
        view: 'organized',
        group: 'all',
      });
    }
  });

  it('gives a locked trusted secondary active row normal actions through its workspace', async () => {
    const exportResult = {
      content: '<p>secondary export</p>',
      filename: 'secondary.html',
      mimeType: 'text/html',
      format: 'html' as const,
    };
    connection.sessionId = 'current-secondary';
    connection.workspaceCwd = '/tmp/other';
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_session_export',
      ],
    };
    const primaryOrganization = vi.fn().mockResolvedValue({});
    const primaryArchive = vi.fn().mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const primaryExport = vi.fn().mockResolvedValue(exportResult);
    const secondaryOrganization = vi.fn().mockResolvedValue({});
    const secondaryArchive = vi.fn().mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const secondaryExport = vi.fn().mockResolvedValue(exportResult);
    const makeClient = (
      cwd: string,
      actions: {
        organization: ReturnType<typeof vi.fn>;
        archive: ReturnType<typeof vi.fn>;
        export: ReturnType<typeof vi.fn>;
      },
    ) => ({
      listWorkspaceSessions: async (options?: { archiveState?: string }) =>
        cwd === '/tmp/other' && options?.archiveState === 'active'
          ? [
              {
                sessionId: 'current-secondary',
                workspaceCwd: cwd,
                displayName: 'Current secondary',
              },
              {
                sessionId: 'other-secondary',
                workspaceCwd: cwd,
                displayName: 'Other secondary',
              },
            ]
          : [],
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [
          {
            id: 'secondary-group',
            name: 'Secondary group',
            color: 'blue',
          },
        ],
        colorOptions: ['blue'],
      }),
      archiveSessionsData: actions.archive,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization: actions.organization,
      exportSession: actions.export,
      exportArchivedSession,
    });
    const primaryClient = makeClient('/tmp/project', {
      organization: primaryOrganization,
      archive: primaryArchive,
      export: primaryExport,
    });
    const secondaryClient = makeClient('/tmp/other', {
      organization: secondaryOrganization,
      archive: secondaryArchive,
      export: secondaryExport,
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) =>
      cwd === '/tmp/other' ? secondaryClient : primaryClient,
    );
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:secondary-export'),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: { inlineItems: ['pin'] },
    });
    await act(async () => {
      await Promise.resolve();
    });
    await ensureWorkspaceExpanded('other');

    expect(inlineSessionAction('Current secondary', 'Pin')).toBeDefined();
    expect(sessionAction('Current secondary')).toBeDefined();
    expect(sessionAction('Other secondary')).toBeDefined();

    await act(async () => {
      click(inlineSessionAction('Current secondary', 'Pin')!);
      await secondaryOrganization.mock.results.at(-1)?.value;
    });
    expect(secondaryOrganization).toHaveBeenCalledWith('current-secondary', {
      isPinned: true,
    });
    expect(primaryOrganization).not.toHaveBeenCalled();

    await selectSessionMenuItem('Current secondary', 'Export');
    await act(async () => {
      await secondaryExport.mock.results.at(-1)?.value;
    });
    expect(secondaryExport).toHaveBeenCalledWith('current-secondary', {
      format: 'html',
    });
    expect(primaryExport).not.toHaveBeenCalled();

    await selectSessionMenuItem('Other secondary', 'Archive');
    await act(async () => {
      await secondaryArchive.mock.results.at(-1)?.value;
    });
    expect(secondaryArchive).toHaveBeenCalledWith(['other-secondary']);
    expect(primaryArchive).not.toHaveBeenCalled();
    await vi.waitFor(
      () =>
        expect(URL.revokeObjectURL).toHaveBeenCalledWith(
          'blob:secondary-export',
        ),
      { timeout: 2000 },
    );
  }, 15000);

  it('shows rename for current and non-current locked-secondary sessions', async () => {
    connection.sessionId = 'locked-current';
    connection.workspaceCwd = '/tmp/other';
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'locked-current',
                workspaceCwd: cwd,
                displayName: 'Locked current',
              },
              {
                sessionId: 'locked-other',
                workspaceCwd: cwd,
                displayName: 'Locked other',
              },
            ]
          : [],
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
        items: ['rename', 'delete', 'archive'],
        inlineItems: ['rename', 'delete'],
      },
    });
    await expandWorkspace('other');

    // Current-session delete is allowed while the session is idle (#12619);
    // archive keeps its current-session restriction.
    expect(inlineSessionAction('Locked current', 'Delete')?.disabled).toBe(
      false,
    );
    expect(
      (await openSessionMenuItem('Locked current', 'Archive')).getAttribute(
        'aria-disabled',
      ),
    ).toBe('true');
    expect(inlineSessionAction('Locked other', 'Rename')?.disabled).toBe(false);
    expect(inlineSessionAction('Locked current', 'Rename')?.disabled).toBe(
      false,
    );
  });

  it('does not assign a created group after its locked workspace unlocks', async () => {
    let resolveCreate!: (group: {
      id: string;
      name: string;
      color: 'blue';
    }) => void;
    const createSessionGroup = vi.fn(
      () =>
        new Promise<{ id: string; name: string; color: 'blue' }>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const secondaryOrganization = vi.fn().mockResolvedValue({});
    const primaryOrganization = vi.fn().mockResolvedValue({});
    const onError = vi.fn();
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [],
      colorOptions: ['blue'],
    });
    Object.assign(workspaceActions, {
      updateSessionOrganization: primaryOrganization,
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'group-target',
                workspaceCwd: cwd,
                displayName: 'Locked group target',
              },
            ]
          : [],
      ),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['blue'],
      }),
      createSessionGroup,
      updateSessionGroup: vi.fn(),
      deleteSessionGroup: vi.fn(),
      updateSessionOrganization: secondaryOrganization,
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      exportSession,
      exportArchivedSession,
    }));
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_qualified_rest_core',
      ],
    };

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      onError,
      sessionActions: { items: ['group'] },
    });
    await ensureWorkspaceExpanded('other');
    const groupTrigger = sessionAction('Locked group target');
    expect(groupTrigger).toBeDefined();
    await act(async () => {
      click(groupTrigger!);
      await Promise.resolve();
    });
    const groupItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Group'));
    expect(groupItem).toBeDefined();
    await act(async () => {
      click(groupItem!);
      await Promise.resolve();
      await Promise.resolve();
    });

    const createGroup = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]',
      ),
    ).find((button) => button.textContent?.includes('Create group'));
    expect(createGroup).toBeDefined();
    await act(async () => {
      click(createGroup!);
      await Promise.resolve();
    });

    const groupName = document.body.querySelector<HTMLInputElement>(
      '#session-group-name',
    );
    expect(groupName).not.toBeNull();
    const groupForm = groupName!.closest('form')!;
    await act(async () => {
      setInputValue(groupName!, 'Created during unlock');
      groupForm.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(createSessionGroup).toHaveBeenCalledWith({
      name: 'Created during unlock',
      color: 'blue',
    });

    renderSidebar({ sessionActions: { items: ['group'] } });
    await act(async () => {
      await Promise.resolve();
      resolveCreate({
        id: 'created-during-unlock',
        name: 'Created during unlock',
        color: 'blue',
      });
      await createSessionGroup.mock.results[0]?.value;
      await Promise.resolve();
    });

    expect(secondaryOrganization).not.toHaveBeenCalled();
    expect(primaryOrganization).not.toHaveBeenCalled();
    expect(
      document.body.querySelector<HTMLInputElement>('#session-group-name'),
    ).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      'Group created, but failed to move session into it',
    );
    await act(async () => {
      groupForm.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(createSessionGroup).toHaveBeenCalledTimes(1);
  });

  it('routes locked secondary delete, archive, color, and pinned mutations only to its client', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_session_export',
      ],
    };
    const primaryDelete = vi.fn().mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [],
    });
    const primaryArchive = vi.fn().mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const primaryOrganization = vi.fn().mockResolvedValue({});
    const secondaryDelete = vi.fn().mockResolvedValue({
      removed: ['locked-delete'],
      notFound: [],
      errors: [],
    });
    const secondaryArchive = vi.fn().mockResolvedValue({
      archived: ['locked-archive'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const secondaryOrganization = vi.fn().mockResolvedValue({});
    const makeClient = (
      cwd: string,
      actions: {
        delete: ReturnType<typeof vi.fn>;
        archive: ReturnType<typeof vi.fn>;
        organization: ReturnType<typeof vi.fn>;
      },
    ) => ({
      listWorkspaceSessions: vi
        .fn()
        .mockImplementation((options?: { group?: string }) =>
          cwd !== '/tmp/other'
            ? []
            : options?.group === 'pinned'
              ? [
                  {
                    sessionId: 'locked-pinned',
                    workspaceCwd: cwd,
                    displayName: 'Locked pinned',
                    isPinned: true,
                  },
                ]
              : [
                  {
                    sessionId: 'locked-delete',
                    workspaceCwd: cwd,
                    displayName: 'Locked delete',
                  },
                  {
                    sessionId: 'locked-archive',
                    workspaceCwd: cwd,
                    displayName: 'Locked archive',
                  },
                  {
                    sessionId: 'locked-color',
                    workspaceCwd: cwd,
                    displayName: 'Locked color',
                  },
                ],
        ),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups:
          cwd === '/tmp/other'
            ? [
                {
                  id: 'secondary-group',
                  name: 'Secondary group',
                  color: 'blue',
                },
              ]
            : [],
        colorOptions: ['blue'],
      }),
      archiveSessionsData: actions.archive,
      unarchiveSessionsData,
      deleteSessionsData: actions.delete,
      updateSessionOrganization: actions.organization,
      exportSession,
      exportArchivedSession,
    });
    const primaryClient = makeClient('/tmp/project', {
      delete: primaryDelete,
      archive: primaryArchive,
      organization: primaryOrganization,
    });
    const secondaryClient = makeClient('/tmp/other', {
      delete: secondaryDelete,
      archive: secondaryArchive,
      organization: secondaryOrganization,
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) =>
      cwd === '/tmp/other' ? secondaryClient : primaryClient,
    );

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: {
        items: ['pin', 'group', 'archive', 'delete'],
        inlineItems: ['pin'],
      },
    });
    await expandWorkspace('other');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    refreshWorkspaceSessionCatalog.mockClear();

    await selectSessionMenuItem('Locked delete', 'Delete');
    await act(async () => {
      click(dialogButton('Delete'));
      await secondaryDelete.mock.results.at(-1)?.value;
    });
    expect(secondaryDelete).toHaveBeenCalledWith(['locked-delete']);
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
    refreshWorkspaceSessionCatalog.mockClear();

    await selectSessionMenuItem('Locked archive', 'Archive');
    await act(async () => {
      await secondaryArchive.mock.results.at(-1)?.value;
    });
    expect(secondaryArchive).toHaveBeenCalledWith(['locked-archive']);
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
    refreshWorkspaceSessionCatalog.mockClear();

    await selectSessionMenuItem('Locked color', 'Group');
    const blue = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ).find((button) => button.textContent?.includes('Blue'));
    expect(blue).toBeDefined();
    await act(async () => {
      click(blue!);
      await secondaryOrganization.mock.results.at(-1)?.value;
    });
    expect(secondaryOrganization).toHaveBeenCalledWith('locked-color', {
      color: 'blue',
      groupId: null,
    });
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
    refreshWorkspaceSessionCatalog.mockClear();

    await selectSessionMenuItem('Locked color', 'Group');
    const namedGroup = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ).find((button) => button.textContent?.includes('Secondary group'));
    expect(namedGroup).toBeDefined();
    await act(async () => {
      click(namedGroup!);
      await secondaryOrganization.mock.results.at(-1)?.value;
    });
    expect(secondaryOrganization).toHaveBeenCalledWith('locked-color', {
      groupId: 'secondary-group',
      color: null,
    });
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
    refreshWorkspaceSessionCatalog.mockClear();

    await act(async () => {
      click(inlineSessionAction('Locked pinned', 'Unpin')!);
      await secondaryOrganization.mock.results.at(-1)?.value;
    });
    expect(secondaryOrganization).toHaveBeenCalledWith('locked-pinned', {
      isPinned: false,
    });
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
    expect(primaryDelete).not.toHaveBeenCalled();
    expect(primaryArchive).not.toHaveBeenCalled();
    expect(primaryOrganization).not.toHaveBeenCalled();
  }, 15000);
});
