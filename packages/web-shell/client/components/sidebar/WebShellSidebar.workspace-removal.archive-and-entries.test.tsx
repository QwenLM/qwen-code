// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { type DaemonSessionSummary } from '@qwen-code/sdk/daemon';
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
  listWorkspaceSessions,
  sessionActions,
  unarchiveSessionsData,
  updateSessionOrganization,
  workspace,
} from '../../test/workspaceRemovalSidebarHarness';
import { isSessionCatalogArchived } from '../../session-catalog/session-catalog-store';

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
  ensureWorkspaceExpanded,
  expandWorkspace,
  archiveButtonFor,
  openArchiveSettings,
  sessionAction,
  inlineSessionAction,
  selectSessionMenuItem,
  openSessionMenuItem,
  openSessionMenuItems,
  useWorkspaceSessionCatalog,
  dialogButton,
} = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (value) => {
      container = value;
    },
  },
);

describe('WebShellSidebar non-primary archive', () => {
  it('archives a trusted secondary session and reconciles its workspace catalogs', async () => {
    useWorkspaceSessionCatalog(async (cwd, options) => {
      if (cwd === '/tmp/other' && options?.archiveState === 'active') {
        return [
          {
            sessionId: 'secondary-active',
            workspaceCwd: cwd,
            displayName: 'Secondary active',
          },
        ];
      }
      return [];
    });
    archiveSessionsData.mockResolvedValue({
      archived: ['secondary-active'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });

    renderSidebar({
      sessionActions: { items: ['archive'], inlineItems: [] },
    });
    await expandWorkspace('other');
    await openArchiveSettings();
    const archiveButton = archiveButtonFor('Secondary active');
    expect(archiveButton).toBeUndefined();
    const menuItems = await openSessionMenuItems('Secondary active');
    expect(menuItems).toEqual(['Archive']);
    const archiveItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Archive');
    expect(archiveItem).toBeDefined();

    await act(async () => {
      click(archiveItem!);
      await archiveSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith('/tmp/other');
    expect(archiveSessionsData).toHaveBeenCalledWith(['secondary-active']);
    expect(
      isSessionCatalogArchived(
        workspace.client,
        'secondary-active',
        '/tmp/other',
      ),
    ).toBe(true);
    expect(active.reload).not.toHaveBeenCalled();
    expect(archived.reload).not.toHaveBeenCalled();
    expect(
      listWorkspaceSessions.mock.calls.filter(
        ([cwd, options]) =>
          cwd === '/tmp/other' && options?.archiveState === 'active',
      ).length,
    ).toBeGreaterThan(1);
    expect(
      listWorkspaceSessions.mock.calls.some(
        ([cwd, options]) =>
          cwd === '/tmp/other' && options?.archiveState === 'archived',
      ),
    ).toBe(true);
  });

  it('does not mark a secondary session archived when the daemon reports notFound', async () => {
    const onError = vi.fn();
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-missing',
              workspaceCwd: cwd,
              displayName: 'Secondary missing',
            },
          ]
        : [],
    );
    archiveSessionsData.mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: ['secondary-missing'],
      errors: [],
    });

    renderSidebar({
      onError,
      sessionActions: { items: ['archive'], inlineItems: [] },
    });
    await expandWorkspace('other');
    await selectSessionMenuItem('Secondary missing', 'Archive');
    await act(async () => {
      await archiveSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Failed to archive session' }),
      'Failed to archive session',
    );
    expect(
      isSessionCatalogArchived(
        workspace.client,
        'secondary-missing',
        '/tmp/other',
      ),
    ).toBe(false);
  });

  it('surfaces a partial restore error and reconciles every catalog', async () => {
    const onError = vi.fn();
    useWorkspaceSessionCatalog(async (cwd, options) => {
      if (cwd === '/tmp/other' && options?.archiveState === 'archived') {
        return [
          {
            sessionId: 'secondary-archived',
            workspaceCwd: cwd,
            displayName: 'Secondary archived',
            isArchived: true,
          },
        ];
      }
      return [];
    });
    unarchiveSessionsData.mockResolvedValue({
      unarchived: ['secondary-archived'],
      alreadyActive: [],
      notFound: [],
      errors: [
        {
          sessionId: 'secondary-archived',
          error: 'scheduled task restore failed',
        },
      ],
    });

    renderSidebar({ onError });
    await expandWorkspace('other');
    await openArchiveSettings();
    const restoreItem = inlineSessionAction('Secondary archived', 'Restore');
    expect(restoreItem).toBeDefined();

    await act(async () => {
      click(restoreItem!);
      await unarchiveSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(unarchiveSessionsData).toHaveBeenCalledWith(['secondary-archived']);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'scheduled task restore failed' }),
      'Failed to restore session',
    );
    expect(active.reload).not.toHaveBeenCalled();
    expect(archived.reload).not.toHaveBeenCalled();
    expect(
      listWorkspaceSessions.mock.calls.filter(
        ([cwd, options]) =>
          cwd === '/tmp/other' && options?.archiveState === 'active',
      ).length,
    ).toBeGreaterThan(1);
  });

  it('surfaces a failed primary restore', async () => {
    const onError = vi.fn();
    archived.sessions.push({
      sessionId: 'primary-archived-failed',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary archived failed',
      isArchived: true,
    });
    archived.unarchiveSession.mockResolvedValue(false);

    renderSidebar({ onError });
    await openArchiveSettings();
    const restoreItem = inlineSessionAction(
      'Primary archived failed',
      'Restore',
    );
    expect(restoreItem).toBeDefined();

    await act(async () => {
      click(restoreItem!);
      await archived.unarchiveSession.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(archived.unarchiveSession).toHaveBeenCalledWith(
      'primary-archived-failed',
    );
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Failed to restore session' }),
      'Failed to restore session',
    );
  });

  it('reports a secondary restore notFound and drops the missing row on refresh', async () => {
    const onError = vi.fn();
    let missing = false;
    useWorkspaceSessionCatalog(async (cwd, options) => {
      if (cwd === '/tmp/other' && options?.archiveState === 'archived') {
        if (missing) return [];
        return [
          {
            sessionId: 'secondary-archived-missing',
            workspaceCwd: cwd,
            displayName: 'Secondary archived missing',
            isArchived: true,
          },
        ];
      }
      return [];
    });
    unarchiveSessionsData.mockResolvedValue({
      unarchived: [],
      alreadyActive: [],
      notFound: ['secondary-archived-missing'],
      errors: [],
    });

    renderSidebar({ onError });
    await expandWorkspace('other');
    await openArchiveSettings();
    const restoreItem = inlineSessionAction(
      'Secondary archived missing',
      'Restore',
    );
    expect(restoreItem).toBeDefined();
    missing = true;
    listWorkspaceSessions.mockClear();

    await act(async () => {
      click(restoreItem!);
      await unarchiveSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(unarchiveSessionsData).toHaveBeenCalledWith([
      'secondary-archived-missing',
    ]);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Failed to restore session' }),
      'Failed to restore session',
    );
    expect(listWorkspaceSessions).toHaveBeenCalledWith(
      '/tmp/other',
      expect.objectContaining({ archiveState: 'archived' }),
    );
    expect(container.textContent).not.toContain('Secondary archived missing');
  });

  it('surfaces secondary batch errors and still reconciles catalogs', async () => {
    const onError = vi.fn();
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-error',
              workspaceCwd: cwd,
              displayName: 'Secondary error',
            },
          ]
        : [],
    );
    archiveSessionsData.mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: [],
      errors: [
        {
          sessionId: 'secondary-error',
          error: 'agent close failed',
        },
      ],
    });

    renderSidebar({
      onError,
      sessionActions: { inlineItems: ['pin'] },
    });
    await expandWorkspace('other');
    await selectSessionMenuItem('Secondary error', 'Archive');
    await act(async () => {
      await archiveSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'agent close failed' }),
      'Failed to archive session',
    );
    expect(active.reload).not.toHaveBeenCalled();
    expect(archived.reload).not.toHaveBeenCalled();
    expect(
      listWorkspaceSessions.mock.calls.filter(
        ([cwd, options]) =>
          cwd === '/tmp/other' && options?.archiveState === 'active',
      ).length,
    ).toBeGreaterThan(1);
  });

  it('allows primary archive but gates secondary archive without the plural capability', async () => {
    connection.capabilities = {
      ...capabilities,
      features: ['session_archive'],
    };
    active.sessions.push({
      sessionId: 'primary-active',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary active',
    });
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-active',
              workspaceCwd: cwd,
              displayName: 'Secondary active',
            },
          ]
        : [],
    );

    renderSidebar({
      sessionActions: { inlineItems: ['pin'] },
    });
    await ensureWorkspaceExpanded('project');
    await expandWorkspace('other');
    expect(await openSessionMenuItems('Primary active')).toContain('Archive');
    expect(sessionAction('Secondary active')).toBeUndefined();
    await openArchiveSettings();
    expect(
      listWorkspaceSessions.mock.calls.some(
        ([, options]) => options?.archiveState === 'archived',
      ),
    ).toBe(false);
  });

  it('disables the archive menu item while a session has a running turn', async () => {
    active.sessions.push({
      sessionId: 'primary-running',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary running',
      hasActivePrompt: true,
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const trigger = sessionAction('Primary running');
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });
    const archiveItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.startsWith('Archive'));
    expect(
      archiveItem?.querySelector('[data-web-shell-action-disabled-reason]')
        ?.textContent,
    ).toBe(archiveItem?.title);
    expect(archiveItem).toBeDefined();
    expect(archiveItem?.getAttribute('data-disabled')).not.toBeNull();
    expect(archiveItem?.title).toBe(
      'A running session cannot be archived; archiving would stop its work',
    );

    await act(async () => {
      click(archiveItem!);
      await Promise.resolve();
    });
    expect(active.archiveSession).not.toHaveBeenCalled();
  });

  it('hides archive UI when session_archive is absent', async () => {
    connection.capabilities = {
      ...capabilities,
      features: ['workspace_qualified_rest_core'],
    };
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-active',
              workspaceCwd: cwd,
              displayName: 'Secondary active',
            },
          ]
        : [],
    );

    renderSidebar();
    await expandWorkspace('other');
    expect(await openSessionMenuItems('Secondary active')).not.toContain(
      'Archive',
    );
    expect(container.textContent).not.toContain('Archived');
  });

  it('keeps a locked untrusted secondary active row read-only', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/danger' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'untrusted-active',
              workspaceCwd: cwd,
              displayName: 'Untrusted active',
            },
          ]
        : [],
    );

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/danger',
      sessionActions: { inlineItems: ['pin'] },
    });
    await ensureWorkspaceExpanded('danger');
    expect(container.textContent).toContain('Untrusted active');
    expect(sessionAction('Untrusted active')).toBeUndefined();
    expect(inlineSessionAction('Untrusted active', 'Pin')).toBeUndefined();
    expect(inlineSessionAction('Untrusted active', 'Delete')).toBeUndefined();
    expect(archiveButtonFor('Untrusted active')).toBeUndefined();
    expect(archiveSessionsData).not.toHaveBeenCalled();
    expect(deleteSessionsData).not.toHaveBeenCalled();
    expect(updateSessionOrganization).not.toHaveBeenCalled();
  });

  it('keeps an untrusted primary active row read-only and action-free', async () => {
    connection.sessionId = 'untrusted-primary-active';
    connection.workspaceCwd = '/tmp/project';
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'session_export',
      ],
      workspaces: capabilities.workspaces.map((entry) =>
        entry.primary ? { ...entry, trusted: false } : entry,
      ),
    };
    workspace.capabilities = connection.capabilities;
    active.sessions.push({
      sessionId: 'untrusted-primary-active',
      workspaceCwd: '/tmp/project',
      displayName: 'Untrusted primary active',
    });

    renderSidebar({
      sessionActions: {
        items: [
          'details',
          'rename',
          'pin',
          'group',
          'archive',
          'export',
          'delete',
        ],
        inlineItems: ['rename', 'pin', 'export', 'delete'],
      },
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('Untrusted primary active');
    // Active read-only rows have no action menu.
    expect(sessionAction('Untrusted primary active')).toBeUndefined();
    expect(
      inlineSessionAction('Untrusted primary active', 'Pin'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Untrusted primary active', 'Delete'),
    ).toBeUndefined();
    expect(
      inlineSessionAction(
        'Untrusted primary active',
        'Export conversation record',
      ),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Untrusted primary active', 'Rename'),
    ).toBeUndefined();
    expect(archiveButtonFor('Untrusted primary active')).toBeUndefined();
    expect(sessionActions.renameSession).not.toHaveBeenCalled();
    expect(active.archiveSession).not.toHaveBeenCalled();
    expect(active.deleteSession).not.toHaveBeenCalled();
    expect(active.exportSession).not.toHaveBeenCalled();
  });

  it('surfaces a locked-secondary delete item error without falling back to primary', async () => {
    const onError = vi.fn();
    deleteSessionsData.mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [
        {
          sessionId: 'locked-delete-error',
          error: 'daemon denied delete',
        },
      ],
    });
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'locked-delete-error',
              workspaceCwd: cwd,
              displayName: 'Locked delete error',
            },
          ]
        : [],
    );

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      onError,
      sessionActions: { items: ['delete'], inlineItems: ['delete'] },
    });
    await ensureWorkspaceExpanded('other');
    const deleteButton = inlineSessionAction('Locked delete error', 'Delete');
    expect(deleteButton).toBeDefined();

    await act(async () => {
      click(deleteButton!);
      await Promise.resolve();
    });
    await act(async () => {
      click(dialogButton('Delete'));
      await deleteSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(deleteSessionsData).toHaveBeenCalledWith(['locked-delete-error']);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'daemon denied delete' }),
      'Failed to delete session',
    );
    expect(active.deleteSession).not.toHaveBeenCalled();
    expect(active.reload).not.toHaveBeenCalled();
    expect(archived.reload).not.toHaveBeenCalled();
    expect(inlineSessionAction('Locked delete error', 'Delete')?.disabled).toBe(
      false,
    );
  });

  it('treats an idempotent secondary archive as success despite a matching current id', async () => {
    const onError = vi.fn();
    connection.sessionId = 'shared-session';
    connection.workspaceCwd = '/tmp/project';
    active.sessions.push({
      sessionId: 'shared-session',
      displayName: 'Legacy primary shared',
    } as DaemonSessionSummary);
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'shared-session',
              workspaceCwd: cwd,
              displayName: 'Secondary shared',
            },
          ]
        : [],
    );
    archiveSessionsData.mockResolvedValue({
      archived: [],
      alreadyArchived: ['shared-session'],
      notFound: [],
      errors: [],
    });

    renderSidebar({
      onError,
      sessionActions: { inlineItems: ['pin'] },
    });
    await ensureWorkspaceExpanded('project');
    await expandWorkspace('other');
    expect(
      (
        await openSessionMenuItem('Legacy primary shared', 'Archive')
      ).getAttribute('aria-disabled'),
    ).toBe('true');
    await selectSessionMenuItem('Secondary shared', 'Archive');
    await act(async () => {
      await archiveSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(archiveSessionsData).toHaveBeenCalledWith(['shared-session']);
    expect(onError).not.toHaveBeenCalled();
    expect(active.reload).not.toHaveBeenCalled();
    expect(archived.reload).not.toHaveBeenCalled();
  });

  it('keeps equal-id archive busy state scoped to its workspace', async () => {
    let finishArchive!: (result: {
      archived: string[];
      alreadyArchived: string[];
      notFound: string[];
      errors: [];
    }) => void;
    archiveSessionsData.mockReturnValue(
      new Promise((resolve) => {
        finishArchive = resolve;
      }),
    );
    active.sessions.push({
      sessionId: 'shared-pending',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary pending',
    });
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'shared-pending',
              workspaceCwd: cwd,
              displayName: 'Secondary pending',
            },
          ]
        : [],
    );

    renderSidebar({
      sessionActions: { inlineItems: ['pin'] },
    });
    await ensureWorkspaceExpanded('project');
    await expandWorkspace('other');
    await selectSessionMenuItem('Secondary pending', 'Archive');

    expect(
      (await openSessionMenuItem('Secondary pending', 'Archive')).getAttribute(
        'aria-disabled',
      ),
    ).toBe('true');
    expect(
      (await openSessionMenuItem('Primary pending', 'Archive')).hasAttribute(
        'data-disabled',
      ),
    ).toBe(false);

    await act(async () => {
      finishArchive({
        archived: ['shared-pending'],
        alreadyArchived: [],
        notFound: [],
        errors: [],
      });
      await archiveSessionsData.mock.results.at(-1)?.value;
    });
  });
});

describe('WebShellSidebar goals entry', () => {
  it('renders the Goals footer button and invokes onOpenGoals', () => {
    const onOpenGoals = vi.fn();
    renderSidebar({ onOpenGoals });
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Goals"]',
    );
    expect(button).not.toBeNull();
    click(button!);
    expect(onOpenGoals).toHaveBeenCalledTimes(1);
  });
});

describe('WebShellSidebar workflows entry', () => {
  it.each(['draft', 'standalone', 'live', 'workspace', 'legacy'] as const)(
    'uses the project or session Workflows capability for %s',
    (context) => {
      const onOpenWorkflows = vi.fn();
      workspace.capabilities = {
        ...capabilities,
        workspaces: capabilities.workspaces.map((entry) =>
          entry.primary ? { ...entry, workflowsEnabled: true } : entry,
        ),
      };
      connection.capabilities = workspace.capabilities;
      connection.supportedCommands = { workflowsEnabled: false };
      if (context !== 'draft') {
        connection.sessionId = `${context}-session`;
        if (context !== 'legacy') {
          connection.sessionContext =
            context === 'workspace'
              ? { kind: 'workspace', cwd: '/tmp/project' }
              : { kind: context };
        }
        if (context === 'standalone' || context === 'live') {
          connection.workspaceCwd = '';
        }
      }
      renderSidebar({ onOpenWorkflows });
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Workflows"]',
      );
      if (context === 'workspace' || context === 'legacy') {
        expect(button).toBeNull();
        return;
      }
      expect(button).not.toBeNull();
      click(button!);
      expect(onOpenWorkflows).toHaveBeenCalledTimes(1);
    },
  );

  it('hides workflows when the current session has not enabled them', () => {
    renderSidebar();

    expect(
      container.querySelector('button[aria-label="Workflows"]'),
    ).toBeNull();
  });
});

describe('WebShellSidebar primary workspace header', () => {
  it('does not tag the primary workspace with a redundant "Primary" badge', () => {
    // Multi-workspace sidebar: the primary section used to append a "Primary"
    // badge to its header. The workspace selector's checkmark already conveys
    // the default target, so the badge was dropped. Assert it is gone while the
    // primary workspace ('/tmp/project') still renders by its folder name — so
    // a regression re-adding the badge would flip this red.
    renderSidebar();
    const primaryBadges = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.textContent === 'Primary',
    );
    expect(primaryBadges).toHaveLength(0);
    expect(container.textContent).toContain('project');
  });
});
