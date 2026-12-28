// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { type DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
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
  sessionActions,
  unarchiveSessionsData,
  updateSessionMetadata,
  updateSessionOrganization,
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
  expandWorkspace,
  openArchiveSettings,
  sessionAction,
  inlineSessionAction,
  openSessionMenuItems,
  useWorkspaceSessionCatalog,
} = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (value) => {
      container = value;
    },
  },
);

describe('WebShellSidebar workspace removal', () => {
  it('keeps the next rename editor when an earlier rename settles late', async () => {
    connection.sessionId = 'current-session';
    active.sessions.push(
      {
        sessionId: 'current-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Current session',
      },
      {
        sessionId: 'first-session',
        workspaceCwd: '/tmp/project',
        displayName: 'First session',
      },
      {
        sessionId: 'second-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Second session',
      },
    );
    let resolveFirstRename!: (value: unknown) => void;
    updateSessionMetadata
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRename = resolve;
          }),
      )
      .mockResolvedValue({});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');

    await act(async () => {
      click(inlineSessionAction('First session', 'Rename')!);
      await Promise.resolve();
    });
    const firstInput = container.querySelector<HTMLInputElement>('input');
    expect(firstInput).not.toBeNull();
    await act(async () => {
      setInputValue(firstInput!, 'First renamed');
      firstInput!
        .closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await Promise.resolve();
    });
    expect(updateSessionMetadata).toHaveBeenCalledTimes(1);

    await act(async () => {
      click(inlineSessionAction('Second session', 'Rename')!);
      await Promise.resolve();
    });
    const secondInput = container.querySelector<HTMLInputElement>('input');
    expect(secondInput).not.toBeNull();
    await act(async () => {
      setInputValue(secondInput!, 'Second renamed');
      await Promise.resolve();
    });

    await act(async () => {
      resolveFirstRename({ displayName: 'First renamed' });
      await updateSessionMetadata.mock.results[0]?.value;
      await Promise.resolve();
    });

    const survivor = container.querySelector<HTMLInputElement>('input');
    expect(survivor).not.toBeNull();
    expect(survivor!.value).toBe('Second renamed');
  });

  it('does not reopen a rename editor while that session is saving', async () => {
    active.sessions.push({
      sessionId: 'other-session',
      workspaceCwd: '/tmp/project',
      displayName: 'Other session',
    });
    let resolveRename!: (value: unknown) => void;
    updateSessionMetadata.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRename = resolve;
        }),
    );

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');
    await act(async () => {
      click(inlineSessionAction('Other session', 'Rename')!);
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    act(() => {
      input!
        .closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });

    act(() => click(inlineSessionAction('Other session', 'Rename')!));
    expect(container.querySelector<HTMLInputElement>('input')).toBeNull();

    await act(async () => {
      resolveRename({ displayName: 'Other session' });
      await updateSessionMetadata.mock.results[0]?.value;
      await Promise.resolve();
    });
    act(() => click(inlineSessionAction('Other session', 'Rename')!));
    expect(container.querySelector<HTMLInputElement>('input')).not.toBeNull();
  });

  it('keeps a persisted workspace collapse when sections remount', async () => {
    connection.workspaceCwd = '/tmp/other';
    connection.sessionId = 'secondary-session';

    renderSidebar();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // The current session lives in the secondary workspace, so it was
    // auto-expanded once.
    const secondaryHeader = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
      ).find((button) => button.textContent?.includes('other'));
    expect(secondaryHeader()?.getAttribute('aria-expanded')).toBe('true');

    // The user collapses it; the choice is persisted.
    await act(async () => {
      click(secondaryHeader()!);
      await Promise.resolve();
    });
    expect(secondaryHeader()?.getAttribute('aria-expanded')).toBe('false');
    expect(
      window.localStorage.getItem(
        'qwen.web-shell.sidebar.workspace-expanded:secondary',
      ),
    ).toBe('false');

    // Toggle the Projects header off/on: every workspace section remounts,
    // replaying the stale one-shot auto-expand.
    const projectsToggle = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
      ).find(
        (button) =>
          button.textContent?.includes('Workspaces') &&
          !button.textContent?.includes('other'),
      );
    expect(projectsToggle()).toBeDefined();
    await act(async () => {
      click(projectsToggle()!);
      await Promise.resolve();
    });
    await act(async () => {
      click(projectsToggle()!);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(secondaryHeader()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('hides non-current rename when workspace metadata is unsupported', async () => {
    connection.sessionId = 'current-session';
    connection.capabilities = {
      ...capabilities,
      features: capabilities.features.filter(
        (feature) => feature !== 'workspace_session_metadata',
      ),
    };
    active.sessions.push(
      {
        sessionId: 'current-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Current session',
      },
      {
        sessionId: 'other-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Other session',
      },
    );

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');

    expect(inlineSessionAction('Current session', 'Rename')).toBeDefined();
    expect(inlineSessionAction('Other session', 'Rename')).toBeUndefined();
  });

  it('honors a missing rename item for double-click editing', async () => {
    connection.sessionId = 'current-primary';
    active.sessions.push({
      sessionId: 'current-primary',
      workspaceCwd: '/tmp/project',
      displayName: 'Current primary',
    });
    renderSidebar({ sessionActions: { items: ['details'] } });

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('Current primary'));
    expect(row).toBeDefined();
    await act(async () => {
      row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await Promise.resolve();
    });

    expect(container.querySelector('input')).toBeNull();
    expect(sessionActions.renameSession).not.toHaveBeenCalled();
  });

  it('shows trusted secondary workspace actions', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.group === 'pinned'
        ? [
            {
              sessionId: 'pinned-secondary',
              workspaceCwd: cwd,
              displayName: 'Pinned secondary',
              isPinned: true,
            },
          ]
        : [],
    );

    renderSidebar({ sessionActions: { inlineItems: ['pin'] } });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(inlineSessionAction('Pinned secondary', 'Unpin')).toBeDefined();
    expect(inlineSessionAction('Pinned secondary', 'Delete')).toBeUndefined();
    expect(inlineSessionAction('Pinned secondary', 'Rename')).toBeUndefined();
    const items = await openSessionMenuItems('Pinned secondary');
    expect(items).toEqual(expect.arrayContaining(['Rename', 'Delete']));

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: { inlineItems: ['pin'] },
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(inlineSessionAction('Pinned secondary', 'Unpin')).toBeDefined();
    expect(sessionAction('Pinned secondary')).toBeDefined();
  });

  it('allows trusted unlocked secondary session actions', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_archived_session_export',
      ],
    };
    workspace.capabilities = connection.capabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [],
      colorOptions: ['blue'],
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi
        .fn()
        .mockImplementation(
          (options?: { archiveState?: string; group?: string }) => {
            if (cwd !== '/tmp/other') return [];
            if (options?.archiveState === 'archived') {
              return [
                {
                  sessionId: 'unlocked-archived',
                  workspaceCwd: cwd,
                  displayName: 'Unlocked archived',
                  isArchived: true,
                },
              ];
            }
            if (options?.group === 'pinned') {
              return [
                {
                  sessionId: 'unlocked-pinned',
                  workspaceCwd: cwd,
                  displayName: 'Unlocked pinned',
                  isPinned: true,
                },
              ];
            }
            return [
              {
                sessionId: 'unlocked-normal',
                workspaceCwd: cwd,
                displayName: 'Unlocked normal',
                groupId: 'restricted-group',
              },
            ];
          },
        ),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [
          {
            id: 'restricted-group',
            name: 'Restricted group',
            color: 'blue',
          },
        ],
        colorOptions: ['blue'],
      }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession,
      exportArchivedSession,
    }));

    renderSidebar({
      sessionActions: { inlineItems: ['pin'] },
    });
    await expandWorkspace('other');
    await openArchiveSettings();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(inlineSessionAction('Unlocked normal', 'Pin')).toBeDefined();
    expect(inlineSessionAction('Unlocked normal', 'Delete')).toBeUndefined();
    const activeItems = await openSessionMenuItems('Unlocked normal');
    expect(activeItems).toEqual(expect.arrayContaining(['Rename', 'Delete']));

    expect(activeItems).toContain('Archive');
    expect(inlineSessionAction('Unlocked pinned', 'Unpin')).toBeDefined();
    expect(await openSessionMenuItems('Unlocked pinned')).toContain('Archive');

    const archivedItems = await openSessionMenuItems('Unlocked archived');
    expect(archivedItems).toEqual(['Rename', 'Delete']);
    expect(
      inlineSessionAction('Unlocked archived', 'Export conversation record'),
    ).toBeDefined();
    expect(inlineSessionAction('Unlocked archived', 'Restore')).toBeDefined();
    expect(deleteSessionsData).not.toHaveBeenCalled();
    expect(updateSessionOrganization).not.toHaveBeenCalled();

    expect(container.textContent).toContain('Restricted group');
    expect(
      container.querySelector('button[aria-label="Create group"]'),
    ).toBeNull();
    await act(async () => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).toContain('Create group');
    expect(
      container.querySelector('button[aria-label="Rename group"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Delete group"]'),
    ).not.toBeNull();
  });

  it('does not carry an active rename edit across equal session ids in another workspace', async () => {
    connection.sessionId = 'shared-session';
    connection.workspaceCwd = '/tmp/other';
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    active.sessions.push({
      sessionId: 'shared-session',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary shared',
      isPinned: true,
    });
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.group === 'pinned'
        ? [
            {
              sessionId: 'shared-session',
              workspaceCwd: cwd,
              displayName: 'Secondary shared',
              isPinned: true,
            },
          ]
        : [],
    );

    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const secondaryRow = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((row) => row.textContent?.includes('Secondary shared'));
    expect(secondaryRow).toBeDefined();
    await act(async () => {
      secondaryRow?.dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(container.querySelector('input')).not.toBeNull();

    connection.workspaceCwd = '/tmp/project';
    await act(async () => {
      renderSidebar({ lockedWorkspaceCwd: '/tmp/project' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('Primary shared');
    expect(container.querySelector('input')).toBeNull();
    expect(sessionActions.renameSession).not.toHaveBeenCalled();
  });

  it('shows only the locked workspace without registration controls', () => {
    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });

    expect(container.textContent).toContain('other');
    expect(container.textContent).not.toContain('project');
    expect(container.textContent).not.toContain('danger');
    expect(
      container.querySelector('button[aria-label="Add workspace"]'),
    ).toBeNull();
    expect(workspaceAction('/tmp/other')).toBeUndefined();
  });

  it('uses custom workspace row content only when the workspace is locked', async () => {
    const render = vi.fn((ws: DaemonWorkspaceCapability) => (
      <span data-testid="custom-workspace">Custom {ws.cwd}</span>
    ));
    const lockedWorkspace = { render };

    renderSidebar({ lockedWorkspace });
    expect(render).not.toHaveBeenCalled();
    expect(container.textContent).toContain('project');

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      lockedWorkspace,
    });
    expect(render).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'secondary', cwd: '/tmp/other' }),
      { expanded: true },
    );
    expect(
      container.querySelector('[data-testid="custom-workspace"]')?.textContent,
    ).toBe('Custom /tmp/other');
    expect(
      container
        .querySelector('[data-testid="custom-workspace"]')
        ?.closest('button')
        ?.parentElement?.querySelectorAll('button'),
    ).toHaveLength(1);
    expect(container.textContent).not.toContain('project');

    await act(async () => {
      click(
        container
          .querySelector('[data-testid="custom-workspace"]')!
          .closest('button')!,
      );
      await Promise.resolve();
    });
    expect(render).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'secondary', cwd: '/tmp/other' }),
      { expanded: false },
    );
  });

  it('hides removal when the daemon does not publish the feature', () => {
    connection.capabilities = {
      ...capabilities,
      features: ['multi_workspace_sessions'],
    };
    renderSidebar();

    // The trusted row keeps its other workspace actions (including the
    // display-order moves); only Remove is gone.
    const trigger = workspaceAction('/tmp/other');
    expect(trigger).toBeDefined();
    act(() => click(trigger!));
    // Positive half first: the menu really opened with the surviving actions.
    expect(menuItemLabels()).toEqual([
      'New session',
      'Copy path',
      'Move up',
      'Move down',
      'Reload runtime',
    ]);
    expect(
      document.body.querySelector(
        '[aria-label="Remove workspace: /tmp/other"]',
      ),
    ).toBeNull();
    // An untrusted row has nothing but removal to offer.
    expect(workspaceAction('/tmp/danger')).toBeUndefined();
  });

  it('exposes removal for an untrusted removable workspace', () => {
    renderSidebar();

    const trigger = workspaceAction('/tmp/danger');
    expect(trigger).toBeDefined();

    act(() => click(trigger!));
    const item = document.body.querySelector(
      '[aria-label="Remove workspace: /tmp/danger"]',
    );
    const menu = item?.closest('[data-slot="dropdown-menu-content"]');
    expect(menu?.classList.contains('w-auto')).toBe(true);
    expect(menu?.classList.contains('min-w-40')).toBe(true);
    // Untrusted: no runtime to ask, so only Copy path and Remove.
    expect(menuItemLabels()).toEqual(['Copy path', 'Remove workspace']);
  });

  it('shows a disabled removal item with reason on the primary workspace menu', () => {
    // Even if a daemon reported the bound workspace as removable, the row
    // must keep removal disabled and explain why.
    renderSidebar({
      workspaces: capabilities.workspaces.map((entry) =>
        entry.id === 'primary' ? { ...entry, removable: true } : entry,
      ),
    });

    const trigger = workspaceAction('/tmp/project');
    expect(trigger).toBeDefined();
    act(() => click(trigger!));
    const labels = menuItemLabels();
    expect(labels).toContain('Copy path');
    expect(labels).toContain('New session');
    expect(labels).toContain('Reload runtime');
    expect(labels).not.toContain('Rename…');
    const removeItem = document.body.querySelector<HTMLElement>(
      '[aria-label^="Remove workspace: /tmp/project"]',
    );
    expect(removeItem).not.toBeNull();
    expect(removeItem?.getAttribute('aria-disabled')).toBe('true');
    expect(removeItem?.textContent).toContain(
      'Primary workspace cannot be removed',
    );
    act(() => click(removeItem!));
    expect(workspaceActions.removeWorkspace).not.toHaveBeenCalled();
  });

  it('offers rename only on dynamic-registration daemons and saves through the registry', async () => {
    renderSidebar();
    act(() => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).not.toContain('Rename…');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'dynamic_workspace_registration'],
    };
    workspaceActions.updateWorkspace.mockResolvedValueOnce({
      id: 'secondary',
      cwd: '/tmp/other',
      displayName: 'Other API',
      primary: false,
      trusted: true,
    });
    renderSidebar();
    act(() => click(workspaceAction('/tmp/other')!));
    const rename = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Rename…');
    expect(rename).toBeDefined();
    act(() => click(rename!));

    const input = document.querySelector<HTMLInputElement>(
      '#workspace-display-name',
    );
    expect(input).not.toBeNull();
    expect(input!.placeholder).toBe('other');
    act(() => setInputValue(input!, ' Other API '));
    await act(async () => {
      input!.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });

    expect(workspaceActions.updateWorkspace).toHaveBeenCalledWith('secondary', {
      displayName: 'Other API',
    });
    expect(workspace.refreshCapabilities).toHaveBeenCalled();
    expect(document.querySelector('#workspace-display-name')).toBeNull();
  });

  it('reloads a workspace runtime through its qualified client', async () => {
    const reload = vi.fn().mockResolvedValue({
      env: { updatedKeys: [], removedKeys: [] },
      changedKeys: [],
      childReloaded: true,
    });
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    // Only the clicked workspace's handle carries `reload`, so a call routed
    // through any other cwd cannot find it.
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      ...(cwd === '/tmp/other' ? { reload } : {}),
    }));
    const onError = vi.fn();
    renderSidebar({ onError });
    const handleCallsBefore = workspace.client.workspaceByCwd.mock.calls.filter(
      ([cwd]) => cwd === '/tmp/other',
    ).length;
    act(() => click(workspaceAction('/tmp/other')!));
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Reload runtime');
    expect(item).toBeDefined();
    await act(async () => {
      click(item!);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    // A successful reload bumps the reload token, so the row's per-workspace
    // queries (sessions, git, overview) refetch instead of waiting a tick.
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      workspace.client.workspaceByCwd.mock.calls.filter(
        ([cwd]) => cwd === '/tmp/other',
      ).length,
    ).toBeGreaterThan(handleCallsBefore + 1);
  });

  it('reports a runtime reload the client cannot perform', async () => {
    // The default fixture handle has no reload method (older SDK).
    const onError = vi.fn();
    renderSidebar({ onError });
    act(() => click(workspaceAction('/tmp/other')!));
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Reload runtime');
    await act(async () => {
      click(item!);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe(
      'Failed to reload workspace runtime',
    );
  });
});
